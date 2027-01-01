package org.lnu.timetable.media;

import org.lnu.timetable.media.ImageRejectedException.Reason;
import org.lnu.timetable.security.AuthFailure;
import org.lnu.timetable.security.AuthenticationGraphQlInterceptor;
import org.lnu.timetable.security.Principal;
import org.lnu.timetable.security.TokenAuthenticator;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.io.Resource;
import org.springframework.core.io.buffer.DataBufferLimitException;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.codec.multipart.FilePart;
import org.springframework.http.codec.multipart.Part;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.server.ServerWebExchange;
import reactor.core.publisher.Mono;

import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * The two things about an image that are not GraphQL: sending the file in, and getting it out.
 *
 * <p>Everything else in this service is one endpoint with no controllers, and this is the exception
 * bytes make. GraphQL carries JSON; a file inside it is either base64, a third larger and held whole
 * in memory at both ends, or the unofficial multipart extension, which the people who wrote Apollo
 * Server came to advise against. So the file goes over plain HTTP and comes back as an id, and what
 * that id is <em>for</em> is said in GraphQL, where the permissions are.
 */
@RestController
public class MediaController {

    private static final Logger log = LoggerFactory.getLogger(MediaController.class);

    private final TokenAuthenticator authenticator;
    private final ImageService images;
    private final MediaUrls urls;

    public MediaController(TokenAuthenticator authenticator, ImageService images, MediaUrls urls) {
        this.authenticator = authenticator;
        this.images = images;
        this.urls = urls;
    }

    /**
     * {@code multipart/form-data} with one part, {@code file}. The body is not touched until the
     * caller is known: asking for the part as a method argument would have Spring read all of it to
     * disk first, for anybody at all.
     */
    @PostMapping("/media/images")
    public Mono<ResponseEntity<Map<String, Object>>> upload(ServerWebExchange exchange) {
        return authenticator.authenticate(exchange.getRequest().getHeaders().getFirst("Authorization"))
            .flatMap(caller -> {
                Principal principal = caller.principal();
                if (principal == null) return Mono.just(unauthenticated(caller.failure()));
                return exchange.getMultipartData()
                    .flatMap(parts -> parts.getFirst("file") instanceof FilePart file
                        ? images.upload(principal.userId(), file)
                        : Mono.error(new ImageRejectedException(Reason.NO_FILE, "No part named \"file\" in the request")))
                    .map(this::created)
                    .onErrorResume(e -> Mono.justOrEmpty(rejected(e)).switchIfEmpty(Mono.error(e)));
            });
    }

    private ResponseEntity<Map<String, Object>> created(ImageRepository.ImageRow image) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("id", image.id().toString());
        body.put("url", urls.urlOf(image.sha256(), image.extension(), image.width(), image.height(), null));
        body.put("originalName", image.originalName());
        body.put("contentType", image.contentType());
        body.put("width", image.width());
        body.put("height", image.height());
        body.put("sizeBytes", image.sizeBytes());
        return ResponseEntity.status(HttpStatus.CREATED).body(body);
    }

    private static ResponseEntity<Map<String, Object>> unauthenticated(AuthFailure failure) {
        ResponseEntity.BodyBuilder response = ResponseEntity.status(HttpStatus.UNAUTHORIZED);
        if (failure != null) response.header(AuthenticationGraphQlInterceptor.AUTH_ERROR_HEADER, failure.name());
        return response.body(error("UNAUTHENTICATED", "You must be signed in to do this."));
    }

    /** The refusal as an answer, or null for anything that is this service's fault rather than the file's. */
    private static ResponseEntity<Map<String, Object>> rejected(Throwable e) {
        ImageRejectedException refusal = e instanceof ImageRejectedException known ? known : fromMultipart(e);
        if (refusal == null) return null;
        HttpStatus status = switch (refusal.reason()) {
            case NO_FILE -> HttpStatus.BAD_REQUEST;
            case FILE_TOO_LARGE -> HttpStatus.valueOf(413);
            case UNSUPPORTED_FORMAT -> HttpStatus.UNSUPPORTED_MEDIA_TYPE;
            case TOO_MANY_PIXELS, CORRUPTED_IMAGE -> HttpStatus.valueOf(422);
            case TOO_MANY_UNUSED_IMAGES -> HttpStatus.TOO_MANY_REQUESTS;
            case BUSY -> HttpStatus.SERVICE_UNAVAILABLE;
        };
        log.debug("Upload refused: {}", refusal.reason(), refusal);
        return ResponseEntity.status(status).body(error(refusal.reason().name(), refusal.getMessage()));
    }

    /** What Spring's own multipart reader raises before this code is handed anything. */
    private static ImageRejectedException fromMultipart(Throwable e) {
        for (Throwable cause = e; cause != null; cause = cause.getCause()) {
            if (cause instanceof DataBufferLimitException) return ImageService.tooLarge(e);
        }
        return e instanceof ResponseStatusException status && status.getStatusCode().is4xxClientError()
            ? new ImageRejectedException(Reason.NO_FILE, "The request is not a readable multipart form", e) : null;
    }

    private static Map<String, Object> error(String status, String message) {
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("errorStatus", status);
        body.put("message", message);
        return body;
    }

    /**
     * No token is asked for: the signature in the address is the permission (see {@link MediaUrls}).
     * 404 whatever is wrong with it, since «expired» and «never existed» are the same advice — ask
     * GraphQL for a fresh one.
     */
    @GetMapping(MediaUrls.PATH + "{name}")
    public Mono<ResponseEntity<Resource>> serve(@PathVariable String name,
                                                @RequestParam(name = "e", required = false) String expires,
                                                @RequestParam(name = "s", required = false) String signature) {
        return Mono.justOrEmpty(urls.verify(name, expires, signature))
            .flatMap(target -> images.open(target).map(file -> ResponseEntity.ok()
                .contentType(target.extension().equals("png") ? MediaType.IMAGE_PNG : MediaType.IMAGE_JPEG)
                // The bytes behind one address never change, so there is nothing to revalidate.
                .cacheControl(CacheControl.maxAge(Duration.ofSeconds(target.maxAgeSeconds())).cachePrivate().immutable())
                // Everything stored was written by this service's own encoder or stripped by it, and
                // still nobody should be talked into treating it as anything but a picture.
                .header("X-Content-Type-Options", "nosniff")
                .header("Content-Security-Policy", "default-src 'none'; sandbox")
                .body(file)))
            .defaultIfEmpty(ResponseEntity.notFound().build());
    }
}
