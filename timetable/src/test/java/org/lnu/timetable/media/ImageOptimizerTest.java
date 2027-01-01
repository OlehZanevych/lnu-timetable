package org.lnu.timetable.media;

import org.junit.jupiter.api.Test;
import org.lnu.timetable.media.ImageOptimizer.Result;
import org.lnu.timetable.media.ImageOptimizer.Settings;
import org.lnu.timetable.media.ImageRejectedException.Reason;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Random;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Everything that can be asked of the optimiser without a fixture file: the pictures are drawn here. */
class ImageOptimizerTest {

    private final ImageOptimizer optimizer = new ImageOptimizer(new Settings(50_000_000, 250_000_000, 85, List.of(96, 384)));

    @Test
    void aLargerImageIsScaledDownToTheLimitAndKeepsItsProportions() throws IOException {
        Result result = new ImageOptimizer(new Settings(100_000, 250_000_000, 85, List.of()))
            .optimize(file(jpeg(photo(900, 600))), workDir());
        assertTrue(result.width() * result.height() <= 100_000);
        assertTrue(result.width() * result.height() > 99_000);
        assertEquals(1.5, (double) result.width() / result.height(), 0.01);
    }

    @Test
    void anImageWithinTheLimitKeepsItsSize() throws IOException {
        Result result = optimizer.optimize(file(jpeg(photo(900, 600))), workDir());
        assertEquals(900, result.width());
        assertEquals(600, result.height());
    }

    @Test
    void aPhotographBecomesJpegAndFlatArtworkStaysLossless() throws IOException {
        assertEquals("image/jpeg", optimizer.optimize(file(png(photo(600, 400))), workDir()).contentType());
        Result emblem = optimizer.optimize(file(png(emblem(BufferedImage.TYPE_INT_RGB))), workDir());
        assertEquals("image/png", emblem.contentType());
        assertEquals(Color.BLUE.getRGB(), ImageIO.read(emblem.file().toFile()).getRGB(250, 250));
    }

    @Test
    void transparencySurvivesInTheSmallerCopiesToo() throws IOException {
        Result result = optimizer.optimize(file(png(emblem(BufferedImage.TYPE_INT_ARGB))), workDir());
        assertEquals("image/png", result.contentType());
        assertEquals(0, ImageIO.read(result.renditions().get(96).toFile()).getRGB(1, 1) >>> 24);
    }

    @Test
    void renditionsAreOnlyEverSmaller() throws IOException {
        Result result = optimizer.optimize(file(jpeg(photo(300, 200))), workDir());
        assertEquals(java.util.Set.of(96), result.renditions().keySet());
        assertEquals(96, ImageIO.read(result.renditions().get(96).toFile()).getWidth());
    }

    /** What storing files by their hash rests on. */
    @Test
    void optimisingAnOptimisedImageChangesNothing() throws IOException {
        for (byte[] source : List.of(jpeg(photo(900, 600)), png(emblem(BufferedImage.TYPE_INT_ARGB)))) {
            byte[] once = Files.readAllBytes(optimizer.optimize(file(source), workDir()).file());
            byte[] twice = Files.readAllBytes(optimizer.optimize(file(once), workDir()).file());
            assertTrue(java.util.Arrays.equals(once, twice));
        }
    }

    /** A phone held upright writes a sideways picture and a note saying so. */
    @Test
    void exifRotationIsAppliedAndTheRestOfTheMetadataIsGone() throws IOException {
        BufferedImage sideways = new BufferedImage(600, 400, BufferedImage.TYPE_INT_RGB);
        Graphics2D g = sideways.createGraphics();
        g.setColor(Color.RED);
        g.fillRect(0, 0, 100, 400);       // the left edge, which turning clockwise makes the top
        g.dispose();
        Result result = optimizer.optimize(file(withExif(jpeg(sideways), 6, "49.8397N")), workDir());
        assertEquals(400, result.width());
        assertEquals(600, result.height());
        Color top = new Color(ImageIO.read(result.file().toFile()).getRGB(200, 20));
        assertTrue(top.getRed() > 200 && top.getBlue() < 60);
        assertFalse(new String(Files.readAllBytes(result.file()), StandardCharsets.ISO_8859_1).contains("49.8397N"));
    }

    @Test
    void metadataIsGoneEvenWhenTheCompressedDataIsKept() throws IOException {
        byte[] compact = Files.readAllBytes(optimizer.optimize(file(jpeg(photo(900, 600))), workDir()).file());
        Result result = optimizer.optimize(file(withExif(compact, 1, "49.8397N")), workDir());
        assertTrue(java.util.Arrays.equals(compact, Files.readAllBytes(result.file())));
    }

    @Test
    void whatIsNotAPictureIsRefusedByContentRatherThanByName() throws IOException {
        assertEquals(Reason.UNSUPPORTED_FORMAT, refusal("<svg xmlns='http://www.w3.org/2000/svg'/>".getBytes(StandardCharsets.UTF_8)));
    }

    @Test
    void anInterruptedUploadIsRefused() throws IOException {
        byte[] whole = jpeg(photo(900, 600));
        assertEquals(Reason.CORRUPTED_IMAGE, refusal(java.util.Arrays.copyOf(whole, whole.length / 2)));
    }

    /** A header promising 3.6 gigapixels, in under a hundred bytes. Must be refused before decoding. */
    @Test
    void aDecompressionBombIsRefusedByItsHeader() throws IOException {
        byte[] bomb = png(emblem(BufferedImage.TYPE_INT_RGB));
        ByteBuffer header = ByteBuffer.wrap(bomb);
        header.putInt(16, 60_000).putInt(20, 60_000);
        java.util.zip.CRC32 crc = new java.util.zip.CRC32();
        crc.update(bomb, 12, 17);
        header.putInt(29, (int) crc.getValue());
        assertEquals(Reason.TOO_MANY_PIXELS, refusal(bomb));
    }

    private Reason refusal(byte[] content) throws IOException {
        try {
            optimizer.optimize(file(content), workDir());
            return null;
        } catch (ImageRejectedException e) {
            return e.reason();
        }
    }

    // --- pictures ---

    private static BufferedImage photo(int width, int height) {
        BufferedImage image = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
        Random noise = new Random(1);
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) {
                int v = (int) (128 + 90 * Math.sin(x / 40.0) * Math.cos(y / 30.0)) + noise.nextInt(20);
                image.setRGB(x, y, new Color(v, Math.min(255, v + 10), Math.max(0, v - 30)).getRGB());
            }
        }
        return image;
    }

    private static BufferedImage emblem(int type) {
        BufferedImage image = new BufferedImage(500, 500, type);
        Graphics2D g = image.createGraphics();
        g.setColor(Color.BLUE);
        g.fillOval(20, 20, 460, 460);
        g.dispose();
        return image;
    }

    private static byte[] jpeg(BufferedImage image) throws IOException { return encoded(image, "jpeg"); }

    private static byte[] png(BufferedImage image) throws IOException { return encoded(image, "png"); }

    private static byte[] encoded(BufferedImage image, String format) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        assertTrue(ImageIO.write(image, format, out));
        return out.toByteArray();
    }

    /** An EXIF segment with two entries: an orientation, and a description standing in for a GPS position. */
    private static byte[] withExif(byte[] jpeg, int orientation, String secret) {
        byte[] text = (secret + "\0").getBytes(StandardCharsets.US_ASCII);
        ByteBuffer exif = ByteBuffer.allocate(4 + 6 + 8 + 2 + 24 + 4 + text.length);
        exif.putShort((short) 0xFFE1).putShort((short) (exif.capacity() - 2)).put("Exif\0\0".getBytes(StandardCharsets.US_ASCII));
        exif.put("MM".getBytes(StandardCharsets.US_ASCII)).putShort((short) 42).putInt(8).putShort((short) 2);
        exif.putShort((short) 0x010E).putShort((short) 2).putInt(text.length).putInt(38);
        exif.putShort((short) 0x0112).putShort((short) 3).putInt(1).putShort((short) orientation).putShort((short) 0);
        exif.putInt(0).put(text);
        return ByteBuffer.allocate(jpeg.length + exif.capacity())
            .put(jpeg, 0, 2).put(exif.array()).put(jpeg, 2, jpeg.length - 2).array();
    }

    private static Path file(byte[] content) throws IOException {
        Path file = Files.createTempFile("image-test", null);
        file.toFile().deleteOnExit();
        return Files.write(file, content);
    }

    private static Path workDir() throws IOException {
        return Files.createTempDirectory("image-test");
    }
}
