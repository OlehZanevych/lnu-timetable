package org.lnu.timetable.media;

import org.junit.jupiter.api.Test;
import org.springframework.util.unit.DataSize;

import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** An image's address is the whole of its access control, so what it refuses is the point. */
class MediaUrlsTest {

    private static final String HASH = "0123456789abcdef".repeat(4);
    private static final Instant NOW = Instant.parse("2027-01-01T10:00:00Z");

    @Test
    void anAddressWorksUntilItExpires() {
        String url = at(NOW).urlOf(HASH, "jpg", 4000, 3000, null);
        assertTrue(opens(NOW, url));
        assertTrue(opens(NOW.plus(Duration.ofHours(12)), url));
        assertFalse(opens(NOW.plus(Duration.ofHours(24)), url));
    }

    @Test
    void theSameAddressIsGivenOutForHoursSoThatItCanBeCached() {
        assertEquals(at(NOW).urlOf(HASH, "jpg", 4000, 3000, 80), at(NOW.plusSeconds(3600)).urlOf(HASH, "jpg", 4000, 3000, 80));
    }

    @Test
    void nothingInAnAddressCanBeChanged() {
        String url = at(NOW).urlOf(HASH, "jpg", 4000, 3000, 80);
        assertTrue(opens(NOW, url));
        assertFalse(opens(NOW, url.replace("-96.", "-full.")));
        assertFalse(opens(NOW, url.replaceFirst("0", "1")));
        assertFalse(opens(NOW, url.replaceFirst("e=1", "e=2")));
        assertFalse(at(NOW).verify(HASH + "-full.jpg", null, null).isPresent());
        assertFalse(at(NOW).verify("../../etc/passwd", "1", "x").isPresent());
    }

    @Test
    void anotherDeploymentsAddressIsNotHonoured() {
        String url = new MediaUrls("another secret", settings(), Clock.fixed(NOW, ZoneOffset.UTC)).urlOf(HASH, "png", 10, 10, null);
        assertFalse(opens(NOW, url));
    }

    @Test
    void theSmallestCopyThatCoversTheRequestIsChosen() {
        assertTrue(at(NOW).urlOf(HASH, "jpg", 4000, 3000, 96).contains("-96.jpg"));
        assertTrue(at(NOW).urlOf(HASH, "jpg", 4000, 3000, 97).contains("-384.jpg"));
        assertTrue(at(NOW).urlOf(HASH, "jpg", 4000, 3000, 385).contains("-full.jpg"));
        assertTrue(at(NOW).urlOf(HASH, "jpg", 300, 200, 200).contains("-full.jpg"));   // no 384 copy of a 300-pixel image
    }

    private static boolean opens(Instant when, String url) {
        String[] parts = url.substring(MediaUrls.PATH.length()).split("\\?e=|&s=");
        return at(when).verify(parts[0], parts[1], parts[2]).isPresent();
    }

    private static MediaUrls at(Instant when) {
        return new MediaUrls("secret", settings(), Clock.fixed(when, ZoneOffset.UTC));
    }

    private static MediaProperties settings() {
        return new MediaProperties(Path.of("unused"), DataSize.ofMegabytes(1), 50, 250, 85, List.of(384, 96), 1, 0, Duration.ofHours(24));
    }
}
