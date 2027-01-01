package org.lnu.timetable.media;

import io.r2dbc.spi.Parameters;
import io.r2dbc.spi.R2dbcType;
import io.r2dbc.spi.Readable;
import org.springframework.r2dbc.core.DatabaseClient;
import org.springframework.stereotype.Repository;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;

import java.time.LocalDateTime;
import java.util.Collection;
import java.util.List;

/**
 * The SQL behind {@code media_files}, {@code images} and {@code image_links}.
 *
 * <p>Deleting here is always two statements: lock, then delete what is still unused. One statement
 * with a {@code NOT EXISTS} would decide before it waited — a link committed while it was blocked on
 * the row would not be seen — whereas the second statement takes a fresh look at rows that can no
 * longer gain a reference, since a foreign key needs a lock on them too.
 */
@Repository
public class ImageRepository {

    /** {@code isUsed} is whether anything links to it. {@code ownerName} is null with the owner. */
    public record ImageRow(Long id, String originalName, LocalDateTime createdAt, Long ownerId, String ownerName,
                           Long fileId, String sha256, String contentType, int width, int height, long sizeBytes,
                           boolean isUsed) {
        String extension() {
            return contentType.equals("image/png") ? "png" : "jpg";
        }
    }

    public record LinkRow(Long id, Long imageId, String entityType, Long entityId, String entityName, String role,
                          int position) {}

    public record StoredFile(Long id, String sha256, String contentType) {}

    public record DeletedFile(String sha256, long sizeBytes) {}

    /** What an image listing is narrowed by; null means not at all. */
    public record Filter(Long visibleTo, Boolean unused, Integer olderThanMinutes) {}

    private static final String SELECT_IMAGE = """
        SELECT i.id, i.original_name, i.created_at, i.owner_id, u.last_name || ' ' || u.first_name AS owner_name,
               f.id AS file_id, f.sha256, f.content_type, f.width, f.height, f.size_bytes,
               EXISTS (SELECT 1 FROM image_links l WHERE l.image_id = i.id) AS is_used
        """;
    private static final String FROM_IMAGE =
        " FROM images i JOIN media_files f ON f.id = i.file_id LEFT JOIN users u ON u.id = i.owner_id ";

    private static final String SELECT_LINK = """
        SELECT l.id, l.image_id, l.entity_type::text AS entity_type, l.entity_id, l.role::text AS role, l.position,
               CASE l.entity_type
                   WHEN 'FACULTY'  THEN (SELECT name FROM faculties WHERE id = l.entity_id)
                   WHEN 'LECTURER' THEN (SELECT concat_ws(' ', last_name, first_name, middle_name) FROM lecturers WHERE id = l.entity_id)
                   WHEN 'STUDENT'  THEN (SELECT concat_ws(' ', last_name, first_name, middle_name) FROM students WHERE id = l.entity_id)
                   WHEN 'USER'     THEN (SELECT concat_ws(' ', last_name, first_name) FROM users WHERE id = l.entity_id)
               END AS entity_name
        FROM image_links l
        """;

    private final DatabaseClient db;

    public ImageRepository(DatabaseClient db) {
        this.db = db;
    }

    // --- reading ---

    public Mono<ImageRow> findImage(Long id) {
        return db.sql(SELECT_IMAGE + FROM_IMAGE + "WHERE i.id = :id").bind("id", id).map(this::mapImage).one();
    }

    public Flux<ImageRow> listImages(Filter filter, int limit, long offset) {
        return bind(db.sql(SELECT_IMAGE + FROM_IMAGE + where(filter)
                + " ORDER BY i.created_at DESC, i.id DESC LIMIT :limit OFFSET :offset"), filter)
            .bind("limit", limit).bind("offset", offset)
            .map(this::mapImage).all();
    }

    public Mono<Long> countImages(Filter filter) {
        return bind(db.sql("SELECT count(*) AS total FROM images i" + where(filter)), filter)
            .map(row -> row.get("total", Long.class)).one();
    }

    /** Yours, and those somebody shared with you or with a group you are in. */
    private static String where(Filter filter) {
        StringBuilder sql = new StringBuilder(" WHERE TRUE");
        if (filter.visibleTo() != null) {
            sql.append(" ").append("""
                 AND (i.owner_id = :userId OR EXISTS (
                     SELECT 1 FROM permissions p WHERE p.resource_type = 'IMAGE' AND p.resource_id = i.id
                       AND (p.user_id = :userId
                            OR p.group_id IN (SELECT group_id FROM user_groups WHERE user_id = :userId))))""");
        }
        if (filter.unused() != null) {
            sql.append(filter.unused() ? " AND NOT" : " AND").append(" EXISTS (SELECT 1 FROM image_links l WHERE l.image_id = i.id)");
        }
        if (filter.olderThanMinutes() != null) {
            sql.append(" AND i.created_at <= now() - make_interval(mins => :minutes)");
        }
        return sql.toString();
    }

    private static DatabaseClient.GenericExecuteSpec bind(DatabaseClient.GenericExecuteSpec spec, Filter filter) {
        if (filter.visibleTo() != null) spec = spec.bind("userId", filter.visibleTo());
        if (filter.olderThanMinutes() != null) spec = spec.bind("minutes", filter.olderThanMinutes());
        return spec;
    }

    public Mono<Long> countUnusedOf(Long ownerId) {
        return db.sql("SELECT count(*) AS total FROM images i WHERE i.owner_id = :ownerId "
                + "AND NOT EXISTS (SELECT 1 FROM image_links l WHERE l.image_id = i.id)")
            .bind("ownerId", ownerId)
            .map(row -> row.get("total", Long.class)).one();
    }

    /** One picture per entity at most — see {@code image_links_one_profile}. */
    public record ProfileRow(Long entityId, ImageRow image) {}

    public Flux<ProfileRow> profileImages(ImageEntityType type, Collection<Long> entityIds) {
        return db.sql(SELECT_IMAGE + ", pl.entity_id" + FROM_IMAGE + "JOIN image_links pl ON pl.image_id = i.id "
                + "WHERE pl.entity_type = :type::image_entity_type AND pl.role = 'PROFILE' AND pl.entity_id = ANY(:ids)")
            .bind("type", type.name()).bind("ids", entityIds.toArray(new Long[0]))
            .map(row -> new ProfileRow(row.get("entity_id", Long.class), mapImage(row))).all();
    }

    public Flux<LinkRow> linksOfImages(Collection<Long> imageIds) {
        return db.sql(SELECT_LINK + "WHERE l.image_id = ANY(:ids) ORDER BY l.entity_type, l.entity_id, l.position, l.id")
            .bind("ids", imageIds.toArray(new Long[0])).map(this::mapLink).all();
    }

    public Flux<LinkRow> linksOfEntity(ImageEntityType type, Long entityId, ImageRole role) {
        return db.sql(SELECT_LINK + "WHERE l.entity_type = :type::image_entity_type AND l.entity_id = :id"
                + (role == null ? "" : " AND l.role = '" + role.name() + "'") + " ORDER BY l.role, l.position, l.id")
            .bind("type", type.name()).bind("id", entityId).map(this::mapLink).all();
    }

    // --- uploading ---

    /** A stored file this original is, or has already been turned into. */
    public Mono<StoredFile> findStored(String sourceSha256) {
        return db.sql("SELECT id, sha256, content_type FROM media_files WHERE sha256 = :hash OR source_sha256 = :hash "
                + "ORDER BY id LIMIT 1")
            .bind("hash", sourceSha256)
            .map(row -> new StoredFile(row.get("id", Long.class), row.get("sha256", String.class),
                row.get("content_type", String.class))).one();
    }

    /** Holds the file's row until the transaction ends; empty when a clean-up got to it first. */
    public Mono<Long> lockFile(Long fileId) {
        return db.sql("SELECT id FROM media_files WHERE id = :id FOR UPDATE").bind("id", fileId)
            .map(row -> row.get("id", Long.class)).one();
    }

    /**
     * The row for this content, existing or new, locked either way: on a conflict the no-op update
     * takes the lock, and waits for a clean-up that is deleting the same file to finish first.
     */
    public Mono<Long> upsertFile(String sha256, String sourceSha256, String contentType, long sizeBytes, int width, int height) {
        return db.sql("INSERT INTO media_files (sha256, source_sha256, content_type, size_bytes, width, height) "
                + "VALUES (:sha256, :source, :contentType, :size, :width, :height) "
                + "ON CONFLICT (sha256) DO UPDATE SET sha256 = EXCLUDED.sha256 RETURNING id")
            .bind("sha256", sha256).bind("source", sourceSha256).bind("contentType", contentType)
            .bind("size", sizeBytes).bind("width", width).bind("height", height)
            .map(row -> row.get("id", Long.class)).one();
    }

    public Mono<Long> insertImage(Long fileId, Long ownerId, String originalName) {
        return db.sql("INSERT INTO images (file_id, owner_id, original_name) VALUES (:fileId, :ownerId, :name) RETURNING id")
            .bind("fileId", fileId).bind("ownerId", ownerId)
            .bind("name", Parameters.in(R2dbcType.VARCHAR, originalName))
            .map(row -> row.get("id", Long.class)).one();
    }

    // --- linking ---

    /** Replaces the entity's one profile image in a single statement, so two people setting it cannot collide. */
    public Mono<Long> setProfile(Long imageId, ImageEntityType type, Long entityId, Long userId) {
        return db.sql("INSERT INTO image_links (image_id, entity_type, entity_id, role, created_by) "
                + "VALUES (:imageId, :type::image_entity_type, :entityId, 'PROFILE', :userId) "
                + "ON CONFLICT (entity_type, entity_id) WHERE role = 'PROFILE' DO UPDATE "
                + "SET image_id = EXCLUDED.image_id, created_by = EXCLUDED.created_by, created_at = now() RETURNING id")
            .bind("imageId", imageId).bind("type", type.name()).bind("entityId", entityId).bind("userId", userId)
            .map(row -> row.get("id", Long.class)).one();
    }

    /** Appends to the entity's gallery; already being there is success, at the place it has. */
    public Mono<Long> addToGallery(Long imageId, ImageEntityType type, Long entityId, Long userId) {
        return db.sql("INSERT INTO image_links (image_id, entity_type, entity_id, role, position, created_by) "
                + "VALUES (:imageId, :type::image_entity_type, :entityId, 'GALLERY', "
                + "(SELECT COALESCE(max(position) + 1, 0) FROM image_links WHERE entity_type = :type::image_entity_type "
                + "AND entity_id = :entityId AND role = 'GALLERY'), :userId) "
                + "ON CONFLICT (entity_type, entity_id, role, image_id) DO UPDATE SET position = image_links.position RETURNING id")
            .bind("imageId", imageId).bind("type", type.name()).bind("entityId", entityId).bind("userId", userId)
            .map(row -> row.get("id", Long.class)).one();
    }

    public Mono<LinkRow> findLink(Long id) {
        return db.sql(SELECT_LINK + "WHERE l.id = :id").bind("id", id).map(this::mapLink).one();
    }

    public Mono<Long> unlink(Long imageId, ImageEntityType type, Long entityId, ImageRole role) {
        return db.sql("DELETE FROM image_links WHERE image_id = :imageId AND entity_type = :type::image_entity_type "
                + "AND entity_id = :entityId AND role = :role::image_role")
            .bind("imageId", imageId).bind("type", type.name()).bind("entityId", entityId).bind("role", role.name())
            .fetch().rowsUpdated();
    }

    // --- deleting (see the class note; every method below is one step of a transaction) ---

    public Mono<Long> lockImage(Long id) {
        return db.sql("SELECT id FROM images WHERE id = :id FOR UPDATE").bind("id", id)
            .map(row -> row.get("id", Long.class)).one();
    }

    /** Skips rows somebody else holds: they are being linked or deleted at this moment. */
    public Flux<Long> lockUnusedImages(Integer olderThanMinutes, int limit) {
        Filter filter = new Filter(null, true, olderThanMinutes);
        return bind(db.sql("SELECT i.id FROM images i" + where(filter)
                + " ORDER BY i.id LIMIT :limit FOR UPDATE OF i SKIP LOCKED"), filter)
            .bind("limit", limit)
            .map(row -> row.get("id", Long.class)).all();
    }

    /** @return the file of each image deleted, once per image */
    public Flux<Long> deleteUnused(List<Long> imageIds) {
        return db.sql("DELETE FROM images i WHERE i.id = ANY(:ids) "
                + "AND NOT EXISTS (SELECT 1 FROM image_links l WHERE l.image_id = i.id) RETURNING i.file_id")
            .bind("ids", imageIds.toArray(new Long[0]))
            .map(row -> row.get("file_id", Long.class)).all();
    }

    public Flux<Long> lockFiles(Collection<Long> fileIds) {
        return db.sql("SELECT id FROM media_files WHERE id = ANY(:ids) ORDER BY id FOR UPDATE")
            .bind("ids", fileIds.toArray(new Long[0]))
            .map(row -> row.get("id", Long.class)).all();
    }

    public Flux<DeletedFile> deleteFilesWithoutImages(Collection<Long> fileIds) {
        return db.sql("DELETE FROM media_files f WHERE f.id = ANY(:ids) "
                + "AND NOT EXISTS (SELECT 1 FROM images i WHERE i.file_id = f.id) RETURNING f.sha256, f.size_bytes")
            .bind("ids", fileIds.toArray(new Long[0]))
            .map(row -> new DeletedFile(row.get("sha256", String.class), row.get("size_bytes", Long.class))).all();
    }

    // --- rows ---

    private ImageRow mapImage(Readable row) {
        return new ImageRow(row.get("id", Long.class), row.get("original_name", String.class),
            row.get("created_at", LocalDateTime.class), row.get("owner_id", Long.class), row.get("owner_name", String.class),
            row.get("file_id", Long.class), row.get("sha256", String.class), row.get("content_type", String.class),
            row.get("width", Integer.class), row.get("height", Integer.class), row.get("size_bytes", Long.class),
            Boolean.TRUE.equals(row.get("is_used", Boolean.class)));
    }

    private LinkRow mapLink(Readable row) {
        return new LinkRow(row.get("id", Long.class), row.get("image_id", Long.class), row.get("entity_type", String.class),
            row.get("entity_id", Long.class), row.get("entity_name", String.class), row.get("role", String.class),
            row.get("position", Integer.class));
    }
}
