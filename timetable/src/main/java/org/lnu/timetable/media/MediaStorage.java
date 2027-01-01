package org.lnu.timetable.media;

import org.springframework.core.io.Resource;

import java.io.IOException;
import java.nio.file.Path;
import java.util.Map;
import java.util.Optional;

/**
 * Where the bytes are. Everything is addressed by the hash of a stored file plus a name within it —
 * {@code full.jpg}, {@code 192.jpg} — so a stored file never changes, only appears and disappears.
 * All methods block; callers run them off the event loop.
 */
public interface MediaStorage {

    /** Adds whatever of {@code files} is not already there. The sources are consumed. */
    void store(String sha256, Map<String, Path> files) throws IOException;

    Optional<Resource> find(String sha256, String name);

    /** Removes the file and everything derived from it. Absent is not an error. */
    void delete(String sha256) throws IOException;

    /** An empty directory to work in, on the same volume, so that {@link #store} can move out of it. */
    Path newWorkDirectory() throws IOException;

    void discard(Path workDirectory);
}
