package org.lnu.timetable.media;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;
import org.springframework.util.unit.DataSize;

import java.nio.file.Path;
import java.time.Duration;
import java.util.List;

/** {@code app.media.*} — what each of these is for is written beside it in {@code application.properties}. */
@ConfigurationProperties("app.media")
public record MediaProperties(
    @DefaultValue("media") Path storagePath,
    @DefaultValue("64MB") DataSize maxUploadSize,
    @DefaultValue("50") double maxMegapixels,
    @DefaultValue("250") double maxSourceMegapixels,
    @DefaultValue("85") int jpegQuality,
    @DefaultValue({"96", "192", "384", "768", "1600"}) List<Integer> renditionSizes,
    @DefaultValue("2") int maxConcurrentJobs,
    @DefaultValue("200") int maxUnusedImagesPerUser,
    @DefaultValue("24h") Duration urlTtl
) {
    public MediaProperties {
        if (maxMegapixels <= 0 || maxSourceMegapixels < maxMegapixels) {
            throw new IllegalArgumentException("app.media.max-source-megapixels must be at least app.media.max-megapixels, "
                + "and both positive: an image above the second is scaled down, one above the first is refused");
        }
        if (jpegQuality < 1 || jpegQuality > 100) {
            throw new IllegalArgumentException("app.media.jpeg-quality must be 1…100");
        }
        if (maxConcurrentJobs < 1) {
            throw new IllegalArgumentException("app.media.max-concurrent-jobs must be at least 1");
        }
        if (urlTtl.compareTo(Duration.ofMinutes(2)) < 0) {
            throw new IllegalArgumentException("app.media.url-ttl must be at least two minutes");
        }
        renditionSizes = renditionSizes.stream().filter(size -> size > 0).distinct().sorted().toList();
    }

    ImageOptimizer.Settings optimizerSettings() {
        return new ImageOptimizer.Settings(Math.round(maxMegapixels * 1_000_000),
            Math.round(maxSourceMegapixels * 1_000_000), jpegQuality, renditionSizes);
    }
}
