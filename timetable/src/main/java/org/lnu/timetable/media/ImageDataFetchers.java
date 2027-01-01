package org.lnu.timetable.media;

import graphql.schema.DataFetcher;
import graphql.schema.DataFetchingEnvironment;
import io.r2dbc.spi.R2dbcException;
import org.dataloader.BatchLoaderEnvironment;
import org.dataloader.DataLoader;
import org.lnu.timetable.domain.Image;
import org.lnu.timetable.media.ImageRepository.Filter;
import org.lnu.timetable.media.ImageRepository.ImageRow;
import org.lnu.timetable.media.ImageRepository.LinkRow;
import org.lnu.timetable.security.AccessLevel;
import org.lnu.timetable.security.GraphQlAuthException;
import org.lnu.timetable.security.PermissionEvaluator;
import org.lnu.timetable.security.PermissionService;
import org.lnu.timetable.security.Principal;
import org.springframework.core.NestedExceptionUtils;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.graphql.execution.BatchLoaderRegistry;
import org.springframework.stereotype.Component;
import reactor.core.publisher.Mono;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * What GraphQL can ask and do about images; {@link ImageSchema} declares it.
 *
 * <h2>Who may do what</h2>
 * <ul>
 *   <li><b>See</b> an image: any signed-in caller once it is linked to something, since reading
 *       everything here is open to them; before that, only whoever has access to it.</li>
 *   <li><b>Link</b> one: {@code EDIT} on the image, and the right to edit what it is linked to —
 *       {@code EDIT} there too, or, for an account, being its owner or an administrator.</li>
 *   <li><b>Unlink</b>: only the second of those. Whoever edits a faculty may take down a picture
 *       they did not upload.</li>
 *   <li><b>Delete</b>: {@code FULL} on the image, and only while nothing links to it.</li>
 * </ul>
 */
@Component
public class ImageDataFetchers {

    private static final String LINKS_LOADER = "Image.links";
    private static final int MAX_PAGE = 200;

    private final ImageRepository repository;
    private final ImageService images;
    private final MediaUrls urls;
    private final PermissionService permissionService;

    public ImageDataFetchers(ImageRepository repository, ImageService images, MediaUrls urls,
                             PermissionService permissionService, BatchLoaderRegistry batchLoaders) {
        this.repository = repository;
        this.images = images;
        this.urls = urls;
        this.permissionService = permissionService;
        if (batchLoaders != null) registerLoaders(batchLoaders);
    }

    /** A page of two thousand lecturers asks for two thousand portraits; these make that one query. */
    private void registerLoaders(BatchLoaderRegistry batchLoaders) {
        for (ImageEntityType type : ImageEntityType.values()) {
            batchLoaders.<Long, Map<String, Object>>forName(profileLoader(type))
                .registerMappedBatchLoader((Set<Long> ids, BatchLoaderEnvironment env) ->
                    repository.profileImages(type, ids)
                        .collectMap(ImageRepository.ProfileRow::entityId, row -> imageToMap(row.image())));
        }
        batchLoaders.<Long, List<Map<String, Object>>>forName(LINKS_LOADER)
            .registerMappedBatchLoader((Set<Long> ids, BatchLoaderEnvironment env) ->
                repository.linksOfImages(ids).collectList().map(rows -> {
                    Map<Long, List<Map<String, Object>>> byImage = new HashMap<>();
                    for (Long id : ids) byImage.put(id, new ArrayList<>());
                    for (LinkRow row : rows) byImage.get(row.imageId()).add(linkToMap(row));
                    return byImage;
                }));
    }

    private static String profileLoader(ImageEntityType type) {
        return type.name() + ".profileImage";
    }

    // --- fields ---

    /** {@code Faculty.profileImage} and its siblings. The parent was already authorized. */
    public DataFetcher<?> profileImage(ImageEntityType type) {
        return env -> {
            Map<String, Object> source = env.getSource();
            DataLoader<Long, Map<String, Object>> loader = env.getDataLoader(profileLoader(type));
            return loader.load(asLong(source.get("id")));
        };
    }

    public DataFetcher<?> url() {
        return env -> {
            Map<String, Object> source = env.getSource();
            ImageRow image = (ImageRow) source.get("_row");
            return urls.urlOf(image.sha256(), image.extension(), image.width(), image.height(), env.getArgument("size"));
        };
    }

    public DataFetcher<?> links() {
        return env -> {
            Map<String, Object> source = env.getSource();
            DataLoader<Long, List<Map<String, Object>>> loader = env.getDataLoader(LINKS_LOADER);
            return loader.load(asLong(source.get("id")));
        };
    }

    public DataFetcher<?> linkImageField() {
        return env -> {
            Map<String, Object> source = env.getSource();
            return repository.findImage(asLong(source.get("imageId"))).map(this::imageToMap).toFuture();
        };
    }

    // --- queries ---

    public DataFetcher<?> image() {
        return env -> requirePrincipal(env).flatMap(principal -> {
            Long id = idArgument(env, "id");
            return repository.findImage(id).filterWhen(image -> image.isUsed() ? Mono.just(true)
                    : evaluatorOf(env, principal).levelFor(Image.class, id).hasElement())
                .map(this::imageToMap);
        }).toFuture();
    }

    public DataFetcher<?> images() {
        return env -> requirePrincipal(env).flatMap(principal -> {
            boolean all = "ALL".equals(env.getArgument("scope"));
            int limit = Math.min(MAX_PAGE, Math.max(1, env.<Integer>getArgument("limit")));
            int offset = Math.max(0, env.<Integer>getArgument("offset"));
            Filter filter = new Filter(all ? null : principal.userId(), env.getArgument("unused"),
                env.getArgument("olderThanMinutes"));
            return (all ? requireAdmin(env, principal) : Mono.just(true))
                .flatMap(ok -> Mono.zip(repository.listImages(filter, limit, offset).map(this::imageToMap).collectList(),
                    repository.countImages(filter)))
                .map(page -> {
                    boolean more = offset + page.getT1().size() < page.getT2();
                    Map<String, Object> pageInfo = new LinkedHashMap<>();
                    pageInfo.put("total", page.getT2());
                    pageInfo.put("hasNextPage", more);
                    pageInfo.put("nextPageOffset", more ? offset + limit : null);
                    return Map.<String, Object>of("nodes", page.getT1(), "pageInfo", pageInfo);
                });
        }).toFuture();
    }

    public DataFetcher<?> entityImages() {
        return env -> requirePrincipal(env).flatMap(principal -> {
            String role = env.getArgument("role");
            return repository.linksOfEntity(ImageEntityType.valueOf(env.getArgument("entityType")),
                    idArgument(env, "entityId"), role == null ? null : ImageRole.valueOf(role))
                .map(this::linkToMap).collectList();
        }).toFuture();
    }

    // --- mutations ---

    public DataFetcher<?> linkImage() {
        return env -> requirePrincipal(env).flatMap(principal -> {
            Long imageId = idArgument(env, "imageId");
            ImageEntityType type = ImageEntityType.valueOf(env.getArgument("entityType"));
            Long entityId = idArgument(env, "entityId");
            boolean profile = ImageRole.valueOf(env.getArgument("role")) == ImageRole.PROFILE;
            PermissionEvaluator evaluator = evaluatorOf(env, principal);
            return require(evaluator.allows(Image.class, imageId, AccessLevel.EDIT), "Using this image requires EDIT access to it.")
                .then(requireEntity(principal, evaluator, type, entityId))
                .then(Mono.defer(() -> profile
                    ? repository.setProfile(imageId, type, entityId, principal.userId())
                    : repository.addToGallery(imageId, type, entityId, principal.userId())))
                .flatMap(repository::findLink)
                .map(link -> result(null, linkToMap(link)))
                .onErrorResume(DataIntegrityViolationException.class, e -> Mono.justOrEmpty(missing(e))
                    .map(status -> result(status, null)).switchIfEmpty(Mono.error(e)));
        }).toFuture();
    }

    /** Two references can dangle and both report SQLSTATE 23503; only the trigger's message names the table. */
    private static String missing(Throwable e) {
        Throwable root = NestedExceptionUtils.getMostSpecificCause(e);
        if (!(root instanceof R2dbcException r) || !"23503".equals(r.getSqlState())) return null;
        return String.valueOf(root.getMessage()).contains("image_links: no ") ? "ENTITY_NOT_FOUND" : "IMAGE_NOT_FOUND";
    }

    public DataFetcher<?> unlinkImage() {
        return env -> requirePrincipal(env).flatMap(principal -> {
            ImageEntityType type = ImageEntityType.valueOf(env.getArgument("entityType"));
            Long entityId = idArgument(env, "entityId");
            return requireEntity(principal, evaluatorOf(env, principal), type, entityId)
                .then(Mono.defer(() -> repository.unlink(idArgument(env, "imageId"), type, entityId,
                    ImageRole.valueOf(env.getArgument("role")))))
                .map(rows -> result(rows > 0 ? null : "LINK_NOT_FOUND", null));
        }).toFuture();
    }

    public DataFetcher<?> deleteImage() {
        return env -> requirePrincipal(env).flatMap(principal -> {
            Long id = idArgument(env, "id");
            return require(evaluatorOf(env, principal).allows(Image.class, id, AccessLevel.FULL),
                    "Deleting this Image requires FULL access; EDIT does not include deletion.")
                .then(Mono.defer(() -> images.delete(id)))
                .map(outcome -> result(switch (outcome) {
                    case DELETED -> null;
                    case NOT_FOUND -> "IMAGE_NOT_FOUND";
                    case IN_USE -> "IN_USE";
                }, null));
        }).toFuture();
    }

    public DataFetcher<?> deleteUnusedImages() {
        return env -> requirePrincipal(env).flatMap(principal -> requireAdmin(env, principal).flatMap(ok -> {
            Integer olderThanMinutes = env.getArgument("olderThanMinutes");
            if (olderThanMinutes != null && olderThanMinutes < 0) {
                return Mono.just(result("INVALID_VALUE", null));
            }
            return images.deleteUnused(olderThanMinutes).map(done -> {
                Map<String, Object> response = result(null, null);
                response.put("deletedImages", done.images());
                response.put("deletedFiles", done.files());
                // A Float, because a clean-up can free more than the two gigabytes an Int counts to.
                response.put("freedBytes", (double) done.freedBytes());
                return response;
            });
        })).toFuture();
    }

    // --- authorization ---

    private Mono<Void> requireEntity(Principal principal, PermissionEvaluator evaluator, ImageEntityType type, Long id) {
        // An account is not an entity of the framework and nothing cascades to it: it is its owner's.
        Mono<Boolean> allowed = type == ImageEntityType.USER
            ? (principal.userId().equals(id) ? Mono.just(true) : evaluator.isAdmin())
            : evaluator.levelForResource(type.name(), id).map(level -> level.allows(AccessLevel.EDIT)).defaultIfEmpty(false);
        return require(allowed, "Changing the images of this " + type.graphQlType() + " requires EDIT access to it.");
    }

    private static Mono<Void> require(Mono<Boolean> allowed, String message) {
        return allowed.flatMap(ok -> ok ? Mono.empty() : Mono.error(new GraphQlAuthException(message)));
    }

    private Mono<Boolean> requireAdmin(DataFetchingEnvironment env, Principal principal) {
        return evaluatorOf(env, principal).isAdmin()
            .flatMap(admin -> admin ? Mono.just(true) : Mono.error(new GraphQlAuthException("Administrator access required.")));
    }

    private static Mono<Principal> requirePrincipal(DataFetchingEnvironment env) {
        Principal principal = env.getGraphQlContext().get(Principal.class);
        return principal == null ? Mono.error(new GraphQlAuthException("You must be signed in to do this.")) : Mono.just(principal);
    }

    private PermissionEvaluator evaluatorOf(DataFetchingEnvironment env, Principal principal) {
        PermissionEvaluator evaluator = env.getGraphQlContext().get(PermissionEvaluator.class);
        return evaluator != null ? evaluator : permissionService.newEvaluator(principal.userId());
    }

    // --- shapes ---

    private Map<String, Object> imageToMap(ImageRow image) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", image.id());
        m.put("originalName", image.originalName());
        m.put("contentType", image.contentType());
        m.put("width", image.width());
        m.put("height", image.height());
        m.put("sizeBytes", image.sizeBytes());
        m.put("createdAt", image.createdAt().toString());
        m.put("ownerId", image.ownerId());
        m.put("ownerName", image.ownerName());
        m.put("isUsed", image.isUsed());
        m.put("_row", image);
        return m;
    }

    private Map<String, Object> linkToMap(LinkRow link) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("id", link.id());
        m.put("imageId", link.imageId());
        m.put("entityType", link.entityType());
        m.put("entityId", link.entityId());
        m.put("entityName", link.entityName());
        m.put("role", link.role());
        m.put("position", link.position());
        return m;
    }

    private static Map<String, Object> result(String errorStatus, Map<String, Object> data) {
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("isSuccess", errorStatus == null);
        if (errorStatus != null) m.put("errorStatus", errorStatus);
        if (data != null) m.put("data", data);
        return m;
    }

    private static Long idArgument(DataFetchingEnvironment env, String name) {
        return asLong(env.getArgument(name));
    }

    private static Long asLong(Object raw) {
        return raw instanceof Number n ? n.longValue() : Long.valueOf(raw.toString());
    }
}
