package org.lnu.timetable.media;

import org.lnu.timetable.media.ImageRejectedException.Reason;
import org.lnu.timetable.media.ImageRepository.DeletedFile;
import org.lnu.timetable.media.ImageRepository.ImageRow;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.io.Resource;
import org.springframework.http.codec.multipart.FilePart;
import org.springframework.stereotype.Service;
import org.springframework.transaction.reactive.TransactionalOperator;
import reactor.core.publisher.Flux;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Scheduler;
import reactor.core.scheduler.Schedulers;

import jakarta.annotation.PreDestroy;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.RejectedExecutionException;

/**
 * Receiving, serving and deleting images: the order things happen in so that the database and the
 * directory of files never disagree in a way anybody can see.
 *
 * <h2>Files and rows</h2>
 * A file is written, and deleted, <em>inside</em> the transaction that holds the lock on its
 * {@code media_files} row. That lock is the whole protocol: an upload reusing a file and a clean-up
 * removing it both need it, so whichever comes second sees what the first one did — the upload
 * either finds the row and keeps the file, or finds neither and writes both. What a crash between
 * the file system and the commit can leave behind is a file no row knows of, which costs disk space
 * and is picked up by the next upload of the same picture; never a row without its file, since every
 * upload checks and writes what is missing.
 */
@Service
public class ImageService {

    private static final Logger log = LoggerFactory.getLogger(ImageService.class);

    /** Uploads that may wait for a processing slot before the next one is told to come back later. */
    private static final int QUEUE = 50;
    /** Images one clean-up transaction deletes: small enough not to hold up an upload for long. */
    private static final int CLEANUP_BATCH = 200;
    private static final int MAX_NAME = 255;

    private final ImageRepository repository;
    private final MediaStorage storage;
    private final ImageOptimizer optimizer;
    private final MediaProperties properties;
    private final TransactionalOperator transaction;

    /**
     * Decoding has threads of its own, and few. One large photograph takes a few hundred megabytes
     * while it is being worked on, so how many run at once is what bounds the memory — and a burst of
     * uploads must not take the threads everything else blocking in this service shares.
     */
    private final Scheduler processing;

    public ImageService(ImageRepository repository, MediaStorage storage, ImageOptimizer optimizer,
                        MediaProperties properties, TransactionalOperator transaction) {
        this.repository = repository;
        this.storage = storage;
        this.optimizer = optimizer;
        this.properties = properties;
        this.transaction = transaction;
        this.processing = Schedulers.newBoundedElastic(properties.maxConcurrentJobs(), QUEUE, "image");
    }

    @PreDestroy
    void stop() {
        processing.dispose();
    }

    // --- upload ---

    public Mono<ImageRow> upload(Long ownerId, FilePart part) {
        return requireRoomForOneMore(ownerId)
            .then(Mono.usingWhen(blocking(storage::newWorkDirectory),
                directory -> {
                    Path source = directory.resolve("source");
                    return part.transferTo(source)
                        .then(blocking(() -> accepted(source)))
                        .flatMap(sourceHash -> reuse(sourceHash, ownerId, part.filename())
                            .switchIfEmpty(Mono.defer(() -> process(source, sourceHash, directory, ownerId, part.filename()))));
                },
                directory -> blocking(() -> { storage.discard(directory); return true; })));
    }

    /**
     * Anybody signed in may upload, because anybody may have a photo; what stops that from being free
     * file hosting is that images nobody has put to use are counted. A linked one is not: whoever
     * could link it was allowed to edit what it is linked to.
     */
    private Mono<Void> requireRoomForOneMore(Long ownerId) {
        int limit = properties.maxUnusedImagesPerUser();
        if (limit <= 0) return Mono.empty();
        return repository.countUnusedOf(ownerId).flatMap(count -> count < limit ? Mono.empty()
            : Mono.error(new ImageRejectedException(Reason.TOO_MANY_UNUSED_IMAGES,
                "You already have " + count + " images that are not used anywhere")));
    }

    private String accepted(Path source) throws IOException {
        long size = Files.size(source);
        if (size == 0) throw new ImageRejectedException(Reason.NO_FILE, "The file is empty");
        if (size > properties.maxUploadSize().toBytes()) throw tooLarge(null);
        return sha256(source);
    }

    static ImageRejectedException tooLarge(Throwable cause) {
        return new ImageRejectedException(Reason.FILE_TOO_LARGE, "The file is larger than app.media.max-upload-size", cause);
    }

    /** The same original has been here before: nothing to decode, only a row to add. */
    private Mono<ImageRow> reuse(String sourceHash, Long ownerId, String fileName) {
        return repository.findStored(sourceHash)
            .filterWhen(file -> blocking(() -> storage.find(file.sha256(), fullName(extensionOf(file.contentType()))).isPresent()))
            .flatMap(file -> repository.lockFile(file.id())
                .flatMap(id -> insertImage(id, ownerId, fileName))
                .as(transaction::transactional));
    }

    /** Read back before the commit: after it, a clean-up that spares nothing may already have been by. */
    private Mono<ImageRow> insertImage(Long fileId, Long ownerId, String fileName) {
        return repository.insertImage(fileId, ownerId, displayName(fileName)).flatMap(repository::findImage);
    }

    private Mono<ImageRow> process(Path source, String sourceHash, Path directory, Long ownerId, String fileName) {
        return Mono.fromCallable(() -> optimizer.optimize(source, directory))
            .subscribeOn(processing)
            .onErrorMap(RejectedExecutionException.class,
                e -> new ImageRejectedException(Reason.BUSY, "Too many images are being processed right now", e))
            .flatMap(result -> blocking(() -> sha256(result.file())).flatMap(hash -> {
                Map<String, Path> files = new LinkedHashMap<>();
                result.renditions().forEach((size, file) -> files.put(MediaUrls.fileNameOf(size, result.extension()), file));
                files.put(fullName(result.extension()), result.file());
                return blocking(() -> Files.size(result.file()))
                    .flatMap(size -> repository.upsertFile(hash, sourceHash, result.contentType(), size, result.width(), result.height()))
                    .flatMap(fileId -> blocking(() -> { storage.store(hash, files); return fileId; }))
                    .flatMap(fileId -> insertImage(fileId, ownerId, fileName))
                    .as(transaction::transactional);
            }));
    }

    // --- serving ---

    /**
     * The bytes behind a verified address. A smaller copy that is not there — a size added to the
     * configuration after this image was uploaded — is made now and kept.
     */
    public Mono<Resource> open(MediaUrls.Target target) {
        return blocking(() -> storage.find(target.sha256(), target.fileName()).orElse(null))
            .switchIfEmpty(Mono.defer(() -> target.size() == null ? Mono.empty() : makeRendition(target)));
    }

    private Mono<Resource> makeRendition(MediaUrls.Target target) {
        return blocking(() -> storage.find(target.sha256(), fullName(target.extension())).orElse(null))
            .flatMap(full -> Mono.usingWhen(blocking(storage::newWorkDirectory),
                directory -> Mono.fromCallable(() -> {
                    Path made = optimizer.rendition(full.getFile().toPath(), target.size(), directory);
                    storage.store(target.sha256(), Map.of(target.fileName(), made));
                    return storage.find(target.sha256(), target.fileName()).orElse(null);
                }).subscribeOn(processing),
                directory -> blocking(() -> { storage.discard(directory); return true; })));
    }

    // --- deleting ---

    public enum DeleteOutcome { DELETED, NOT_FOUND, IN_USE }

    public Mono<DeleteOutcome> delete(Long imageId) {
        return repository.lockImage(imageId)
            .flatMap(id -> repository.deleteUnused(List.of(id)).collectList()
                .flatMap(fileIds -> fileIds.isEmpty() ? Mono.just(DeleteOutcome.IN_USE)
                    : deleteOrphaned(fileIds).thenReturn(DeleteOutcome.DELETED)))
            .defaultIfEmpty(DeleteOutcome.NOT_FOUND)
            .as(transaction::transactional);
    }

    /** {@code files} can be fewer than {@code images}: a file goes only with the last image over it. */
    public record CleanupResult(int images, int files, long freedBytes) {
        static final CleanupResult NOTHING = new CleanupResult(0, 0, 0);

        CleanupResult plus(CleanupResult other) {
            return new CleanupResult(images + other.images, files + other.files, freedBytes + other.freedBytes);
        }
    }

    private record Batch(boolean last, CleanupResult result) {}

    /** @param olderThanMinutes null deletes every unused image, including one uploaded a second ago */
    public Mono<CleanupResult> deleteUnused(Integer olderThanMinutes) {
        return cleanupBatch(olderThanMinutes)
            .expand(batch -> batch.last() ? Mono.empty() : cleanupBatch(olderThanMinutes))
            .map(Batch::result)
            .reduce(CleanupResult.NOTHING, CleanupResult::plus)
            .doOnNext(result -> log.info("Deleted {} unused images and {} files, {} bytes",
                result.images(), result.files(), result.freedBytes()));
    }

    private Mono<Batch> cleanupBatch(Integer olderThanMinutes) {
        return repository.lockUnusedImages(olderThanMinutes, CLEANUP_BATCH).collectList()
            .flatMap(ids -> ids.isEmpty() ? Mono.just(new Batch(true, CleanupResult.NOTHING))
                : repository.deleteUnused(ids).collectList().flatMap(fileIds -> deleteOrphaned(fileIds)
                    .map(files -> new Batch(false, new CleanupResult(fileIds.size(), files.size(),
                        files.stream().mapToLong(DeletedFile::sizeBytes).sum())))))
            .as(transaction::transactional);
    }

    private Mono<List<DeletedFile>> deleteOrphaned(List<Long> fileIds) {
        List<Long> distinct = fileIds.stream().distinct().toList();
        if (distinct.isEmpty()) return Mono.just(List.of());
        return repository.lockFiles(distinct).collectList()
            .flatMapMany(locked -> repository.deleteFilesWithoutImages(locked))
            .collectList()
            .flatMap(files -> Flux.fromIterable(files)
                .concatMap(file -> blocking(() -> { storage.delete(file.sha256()); return true; }))
                .then(Mono.just(files)));
    }

    // --- helpers ---

    private static <T> Mono<T> blocking(Callable<T> work) {
        return Mono.fromCallable(work).subscribeOn(Schedulers.boundedElastic());
    }

    private static String fullName(String extension) {
        return MediaUrls.fileNameOf(null, extension);
    }

    private static String extensionOf(String contentType) {
        return contentType.equals("image/png") ? "png" : "jpg";
    }

    /** What the file was called, without any path a browser may have sent, cut to what the column holds. */
    static String displayName(String fileName) {
        if (fileName == null) return null;
        String name = fileName.substring(Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1)
            .replaceAll("\\p{Cntrl}", "").strip();
        if (name.isEmpty()) return null;
        return name.codePointCount(0, name.length()) <= MAX_NAME ? name : name.substring(0, name.offsetByCodePoints(0, MAX_NAME));
    }

    private static String sha256(Path file) throws IOException {
        try (InputStream in = Files.newInputStream(file);
             DigestInputStream digest = new DigestInputStream(in, MessageDigest.getInstance("SHA-256"))) {
            digest.transferTo(java.io.OutputStream.nullOutputStream());
            return HexFormat.of().formatHex(digest.getMessageDigest().digest());
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is required of every Java platform", e);
        }
    }
}
