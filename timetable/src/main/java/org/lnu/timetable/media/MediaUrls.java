package org.lnu.timetable.media;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Clock;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The addresses images are fetched from, signed and good for a limited time.
 *
 * <p>Everything else here needs a token in a header, and an {@code <img>} cannot send one. The
 * address itself therefore has to carry the permission: it is only ever handed out by GraphQL, to a
 * signed-in caller, and stops working on its own — so a portrait pasted into a chat does not stay
 * public for good, as it would at a fixed address however unguessable.
 *
 * <p>The expiry is rounded to half the lifetime, so the same picture keeps one address for hours and
 * the browser's cache is worth something: {@code private, immutable}, until the address dies.
 */
@Component
public class MediaUrls {

    public static final String PATH = "/media/images/";

    private static final Pattern NAME = Pattern.compile("([0-9a-f]{64})-(full|[1-9][0-9]{0,4})\\.(jpg|png)");

    /** What a valid address names. {@code size} is null for the full image. */
    public record Target(String sha256, Integer size, String extension, long maxAgeSeconds) {
        String fileName() {
            return fileNameOf(size, extension);
        }
    }

    private final SecretKeySpec key;
    private final long halfTtl;
    private final List<Integer> sizes;
    private final Clock clock;

    @org.springframework.beans.factory.annotation.Autowired
    public MediaUrls(@Value("${app.security.jwt-secret}") String secret, MediaProperties properties) {
        this(secret, properties, Clock.systemUTC());
    }

    MediaUrls(String secret, MediaProperties properties, Clock clock) {
        // A key of its own, derived from the one secret a deployment already has to set: a signature
        // made here can never be passed off as a login token, nor the other way round.
        this.key = new SecretKeySpec(
            hmac(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"), "media-url"), "HmacSHA256");
        this.halfTtl = properties.urlTtl().toSeconds() / 2;
        this.sizes = properties.renditionSizes();
        this.clock = clock;
    }

    /**
     * @param wanted the longest side it will be shown at, in device pixels; the smallest stored copy
     *               that is at least that large is chosen. Null for the image itself
     */
    public String urlOf(String sha256, String extension, int width, int height, Integer wanted) {
        int longest = Math.max(width, height);
        String size = wanted == null ? "full"
            : sizes.stream().filter(s -> s >= wanted && s < longest).findFirst().map(String::valueOf).orElse("full");
        String name = sha256 + "-" + size + "." + extension;
        long expires = (clock.instant().getEpochSecond() / halfTtl + 2) * halfTtl;
        return PATH + name + "?e=" + expires + "&s=" + signature(name, expires);
    }

    /** Empty when the address was not made here, has been altered, or has expired. */
    public Optional<Target> verify(String name, String expires, String signature) {
        Matcher matcher = NAME.matcher(name);
        if (!matcher.matches() || expires == null || signature == null || !expires.matches("[0-9]{1,12}")) {
            return Optional.empty();
        }
        long until = Long.parseLong(expires);
        long left = until - clock.instant().getEpochSecond();
        boolean genuine = MessageDigest.isEqual(signature(name, until).getBytes(StandardCharsets.US_ASCII),
            signature.getBytes(StandardCharsets.US_ASCII));
        if (left <= 0 || !genuine) return Optional.empty();
        Integer size = matcher.group(2).equals("full") ? null : Integer.valueOf(matcher.group(2));
        return Optional.of(new Target(matcher.group(1), size, matcher.group(3), left));
    }

    static String fileNameOf(Integer size, String extension) {
        return (size == null ? "full" : size.toString()) + "." + extension;
    }

    private String signature(String name, long expires) {
        return Base64.getUrlEncoder().withoutPadding()
            .encodeToString(Arrays.copyOf(hmac(key, name + "|" + expires), 16));
    }

    private static byte[] hmac(SecretKeySpec key, String text) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(key);
            return mac.doFinal(text.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("HmacSHA256 is required of every Java platform", e);
        }
    }
}
