package org.lnu.timetable.media;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.io.FileSystemResource;
import org.springframework.core.io.Resource;
import org.springframework.util.FileSystemUtils;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.stream.Stream;

/**
 * {@link MediaStorage} on a directory:
 *
 * <pre>
 * images/08/13/081371cb…/full.jpg      the optimised image
 * images/08/13/081371cb…/192.jpg       its smaller copies, by longest side
 * tmp/…                                uploads being processed
 * </pre>
 *
 * Two levels of two hex digits keep any one directory to a few hundred entries, the layout Moodle
 * uses for the same reason. One directory per image is what makes deleting it, copies and all, a
 * single act. Files arrive by an atomic move from {@code tmp}, which has to be on the same volume,
 * so nobody is ever served half a file.
 */
public class FileSystemMediaStorage implements MediaStorage {

    private static final Logger log = LoggerFactory.getLogger(FileSystemMediaStorage.class);

    /** Longer than any upload takes, so what is older was left by a process that did not finish. */
    private static final Duration ABANDONED_AFTER = Duration.ofHours(24);

    private final Path images;
    private final Path tmp;

    public FileSystemMediaStorage(Path root) throws IOException {
        Path absolute = root.toAbsolutePath().normalize();
        this.images = absolute.resolve("images");
        this.tmp = absolute.resolve("tmp");
        // At startup rather than at the first upload: a directory the service may not write to is a
        // deployment mistake, and whoever is deploying is the one who can fix it.
        Files.createDirectories(images);
        Files.createDirectories(tmp);
        Files.delete(Files.createTempFile(tmp, "writable", null));
        sweepAbandoned();
        log.info("Uploaded images are stored in {}", absolute);
    }

    @Override
    public void store(String sha256, Map<String, Path> files) throws IOException {
        Path directory = directoryOf(sha256);
        Files.createDirectories(directory);
        // The full image last: it is what says that the rest is there.
        Map<String, Path> ordered = new LinkedHashMap<>();
        files.forEach((name, file) -> { if (!name.startsWith("full.")) ordered.put(name, file); });
        files.forEach(ordered::putIfAbsent);
        for (Map.Entry<String, Path> entry : ordered.entrySet()) {
            Path target = directory.resolve(entry.getKey());
            if (!Files.exists(target)) Files.move(entry.getValue(), target, StandardCopyOption.ATOMIC_MOVE);
        }
    }

    @Override
    public Optional<Resource> find(String sha256, String name) {
        Path file = directoryOf(sha256).resolve(name);
        return Files.isRegularFile(file) ? Optional.of(new FileSystemResource(file)) : Optional.empty();
    }

    @Override
    public void delete(String sha256) throws IOException {
        FileSystemUtils.deleteRecursively(directoryOf(sha256));
    }

    @Override
    public Path newWorkDirectory() throws IOException {
        return Files.createTempDirectory(tmp, "upload");
    }

    @Override
    public void discard(Path workDirectory) {
        try {
            FileSystemUtils.deleteRecursively(workDirectory);
        } catch (IOException e) {
            log.warn("Could not remove {}: {}", workDirectory, e.toString());
        }
    }

    /** The hash is checked, not trusted: it is the one thing a path is ever built from. */
    private Path directoryOf(String sha256) {
        if (!sha256.matches("[0-9a-f]{64}")) throw new IllegalArgumentException("Not a SHA-256: " + sha256);
        return images.resolve(sha256.substring(0, 2)).resolve(sha256.substring(2, 4)).resolve(sha256);
    }

    private void sweepAbandoned() throws IOException {
        Instant limit = Instant.now().minus(ABANDONED_AFTER);
        try (Stream<Path> entries = Files.list(tmp)) {
            entries.filter(path -> {
                try {
                    return Files.getLastModifiedTime(path).toInstant().isBefore(limit);
                } catch (IOException e) {
                    throw new UncheckedIOException(e);
                }
            }).forEach(this::discard);
        }
    }
}
