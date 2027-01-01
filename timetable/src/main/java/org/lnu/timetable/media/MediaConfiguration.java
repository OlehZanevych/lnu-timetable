package org.lnu.timetable.media;

import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.io.IOException;

/**
 * The image area's beans that are not components of their own. {@link MediaStorage} is the one meant
 * to be replaced: an object store is another implementation of it, returned from here, and nothing
 * else in the package knows where a file is.
 */
@Configuration
@EnableConfigurationProperties(MediaProperties.class)
public class MediaConfiguration {

    @Bean
    public ImageOptimizer imageOptimizer(MediaProperties properties) {
        return new ImageOptimizer(properties.optimizerSettings());
    }

    @Bean
    public MediaStorage mediaStorage(MediaProperties properties) throws IOException {
        return new FileSystemMediaStorage(properties.storagePath());
    }
}
