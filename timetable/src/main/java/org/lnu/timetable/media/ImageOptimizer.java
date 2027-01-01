package org.lnu.timetable.media;

import org.lnu.timetable.media.ImageRejectedException.Reason;

import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageReadParam;
import javax.imageio.ImageReader;
import javax.imageio.ImageWriteParam;
import javax.imageio.ImageWriter;
import javax.imageio.ImageTypeSpecifier;
import javax.imageio.metadata.IIOMetadata;
import javax.imageio.metadata.IIOMetadataNode;
import javax.imageio.stream.FileImageInputStream;
import javax.imageio.stream.FileImageOutputStream;
import java.awt.AlphaComposite;
import java.awt.Graphics2D;
import java.awt.Rectangle;
import java.awt.color.ColorSpace;
import java.awt.color.ICC_ColorSpace;
import java.awt.color.ICC_Profile;
import java.awt.image.BufferedImage;
import java.awt.image.ColorConvertOp;
import java.awt.image.ColorModel;
import java.awt.image.ComponentColorModel;
import java.awt.image.IndexColorModel;
import java.awt.image.Raster;
import java.awt.image.WritableRaster;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Turns whatever was uploaded into what is worth keeping: one file at the best resolution allowed,
 * and the smaller copies the pages actually show.
 *
 * <p>No Spring, no database and no idea what the picture is for, so the whole of it can be run on a
 * file. Everything is the JDK's own {@code ImageIO}: no native library to install on a server whose
 * only other requirement is a JRE, at the price of writing JPEG and PNG rather than WebP or AVIF.
 *
 * <h2>What «optimised» means here</h2>
 * <ul>
 *   <li><b>Upright and in sRGB.</b> EXIF rotation is applied and a wide-gamut profile converted,
 *       since both live in metadata that is about to be dropped.</li>
 *   <li><b>No metadata.</b> A phone photo carries where it was taken.</li>
 *   <li><b>At most {@code maxPixels}</b>, scaled down keeping its proportions; never scaled up.</li>
 *   <li><b>The smaller of what is equally good.</b> A photograph becomes a progressive JPEG. A
 *       picture with transparency stays a PNG, and so does flat artwork whenever PNG is no larger —
 *       it is then lossless as well. Few enough colours and the PNG gets a palette.</li>
 *   <li><b>Never worse than it arrived.</b> Re-compressing a JPEG that is already compact loses
 *       quality and gains nothing, so unless that saves a tenth the original's own compressed data
 *       is kept and only the metadata removed.</li>
 * </ul>
 *
 * That last rule is also what makes storing by hash work: a file downloaded from here and uploaded
 * again comes out byte for byte the same.
 */
public final class ImageOptimizer {

    /** What is read at once from a source too large to decode whole. About 150 MB as RGB. */
    private static final long STRIP_PIXELS = 50_000_000;
    /** A JPEG cannot be wider or taller than 65 535, and no screen or printer wants it to be. */
    private static final int MAX_SIDE = 65_500;
    /** How much smaller a re-encoded JPEG has to be to be worth the quality it costs. */
    private static final double WORTH_REENCODING = 0.9;

    /** By content, never by file name. SVG is absent on purpose: it is a document that runs scripts. */
    private static final Set<String> READABLE = Set.of("jpeg", "png", "gif", "webp");

    /**
     * @param maxPixels       above this an image is scaled down to it
     * @param maxSourcePixels above this an image is refused before a single pixel is decoded
     * @param jpegQuality     1…100
     * @param renditionSizes  longest sides of the smaller copies, in any order
     */
    public record Settings(long maxPixels, long maxSourcePixels, int jpegQuality, List<Integer> renditionSizes) {}

    /** {@code renditions} is keyed by longest side and holds only sizes smaller than the image. */
    public record Result(Path file, Map<Integer, Path> renditions, String contentType, String extension,
                         int width, int height) {}

    private final Settings settings;

    public ImageOptimizer(Settings settings) {
        this.settings = settings;
    }

    /** @param workDir an empty directory of this call's own; the result's files are in it */
    public Result optimize(Path source, Path workDir) {
        try {
            return doOptimize(source, workDir);
        } catch (ImageRejectedException e) {
            throw e;
        } catch (OutOfMemoryError e) {
            throw new ImageRejectedException(Reason.TOO_MANY_PIXELS,
                "Not enough memory to decode this image; raise -Xmx or lower app.media.max-source-megapixels", e);
        } catch (IOException | RuntimeException e) {
            // A decoder fed a damaged or hostile file throws whatever it happens to trip over.
            throw new ImageRejectedException(Reason.CORRUPTED_IMAGE, "The image could not be decoded", e);
        }
    }

    /** One more smaller copy of an image this class has already written. */
    public Path rendition(Path full, int longestSide, Path workDir) throws IOException {
        boolean png = full.getFileName().toString().endsWith(".png");
        BufferedImage image = ImageIO.read(full.toFile());
        if (image == null) throw new IOException("Not an image: " + full);
        BufferedImage small = downscale(toSrgb(image, null), longestSide);
        return png ? writePng(small, workDir.resolve(longestSide + ".png"))
            : writeJpeg(small, workDir.resolve(longestSide + ".jpg"));
    }

    private Result doOptimize(Path source, Path workDir) throws IOException {
        Decoded decoded;
        String format;
        byte[] jpeg = null;
        byte[] pngSource = null;
        ICC_Profile profile = null;
        int orientation = 1;
        try (FileImageInputStream in = new FileImageInputStream(source.toFile())) {
            ImageReader reader = readerFor(in);
            try {
                format = reader.getFormatName().toLowerCase(Locale.ROOT);
                if (!READABLE.contains(format)) throw unsupported(format);
                reader.setInput(in, false, true);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                long pixels = (long) width * height;
                if (pixels > settings.maxSourcePixels() || Math.max(width, height) > MAX_SIDE) {
                    throw new ImageRejectedException(Reason.TOO_MANY_PIXELS,
                        width + "×" + height + " is more than this service will decode");
                }
                if (format.equals("jpeg")) {
                    jpeg = Files.readAllBytes(source);
                    // Older JDKs refuse these and newer ones decode them with the wrong colours. The
                    // client is told apart from «broken» so that it can convert the file and retry.
                    if (JpegSegments.isCmyk(jpeg)) throw unsupported("CMYK JPEG");
                    orientation = JpegSegments.orientation(jpeg);
                } else if (format.equals("png")) {
                    pngSource = Files.readAllBytes(source);
                    profile = PngChunks.profile(pngSource);
                }
                decoded = decode(reader, width, height, pixels, profile);
            } finally {
                reader.dispose();
            }
        }

        BufferedImage image = upright(decoded.image(), orientation);
        boolean untouched = orientation == 1 && !decoded.downscaled();
        // Already compressed by somebody better at it than the JDK: same pixels, fewer bytes.
        byte[] strippedPng = pngSource != null && untouched ? PngChunks.withoutMetadata(pngSource) : null;
        boolean png = false;
        Path file;
        if (image.getColorModel().hasAlpha()) {
            png = true;
            file = writeLossless(image, strippedPng, workDir);
        } else {
            file = writeJpeg(image, workDir.resolve("full.jpg"));
            if (jpeg != null) {
                if (untouched && Files.size(file) > jpeg.length * WORTH_REENCODING && !JpegSegments.hasForeignProfile(jpeg)) {
                    byte[] stripped = JpegSegments.withoutMetadata(jpeg);
                    if (stripped != null) Files.write(file, stripped);
                }
            } else if (Files.size(source) <= 2 * Files.size(file)) {
                // Lossless artwork. Compressing it a second way is only worth trying when the source
                // itself was in reach of the JPEG: a photograph saved as PNG never will be.
                Path lossless = writeLossless(image, strippedPng, workDir);
                if (Files.size(lossless) <= Files.size(file)) {
                    Files.delete(file);
                    file = lossless;
                    png = true;
                } else {
                    Files.delete(lossless);
                }
            }
        }

        String extension = png ? "png" : "jpg";
        return new Result(file, writeRenditions(image, png, workDir), png ? "image/png" : "image/jpeg", extension,
            image.getWidth(), image.getHeight());
    }

    private static ImageReader readerFor(FileImageInputStream in) {
        Iterator<ImageReader> readers = ImageIO.getImageReaders(in);
        if (!readers.hasNext()) throw unsupported("unknown");
        return readers.next();
    }

    private static ImageRejectedException unsupported(String format) {
        return new ImageRejectedException(Reason.UNSUPPORTED_FORMAT, "Cannot read this image (" + format + ")");
    }

    // --- decoding ---

    private record Decoded(BufferedImage image, boolean downscaled) {}

    /** @param profile what the file says its colours mean, where the reader is known not to say so itself */
    private Decoded decode(ImageReader reader, int width, int height, long pixels, ICC_Profile profile) throws IOException {
        if (pixels <= settings.maxPixels()) {
            return new Decoded(dropOpaqueAlpha(toSrgb(read(reader, null), profile)), false);
        }

        double scale = Math.sqrt((double) settings.maxPixels() / pixels);
        int targetWidth = Math.max(1, (int) Math.floor(width * scale));
        int targetHeight = Math.max(1, (int) Math.floor(height * scale));

        // Read in strips and fed to the resampler row by row: what is in memory at once is one strip
        // and the result, never the whole source. Each strip costs the decoder a run from the top of
        // the file to where it ends, which is the trade — time for memory — worth making on a server.
        int stripRows = (int) Math.max(1, Math.min(height, STRIP_PIXELS / width));
        BufferedImage target = null;
        RowResampler resampler = null;
        byte[] row = null;
        for (int y = 0; y < height; y += stripRows) {
            BufferedImage strip = toSrgb(read(reader, new Rectangle(0, y, width, Math.min(stripRows, height - y))), profile);
            if (resampler == null) {
                boolean alpha = strip.getColorModel().hasAlpha();
                target = blank(targetWidth, targetHeight, alpha);
                row = new byte[width * (alpha ? 4 : 3)];
                resampler = resamplerInto(target, width, height);
            }
            Raster raster = strip.getRaster();
            for (int r = 0; r < strip.getHeight(); r++) {
                raster.getDataElements(0, r, width, 1, row);
                resampler.accept(row);
            }
        }
        return new Decoded(dropOpaqueAlpha(target), true);
    }

    private static BufferedImage read(ImageReader reader, Rectangle region) throws IOException {
        ImageReadParam param = reader.getDefaultReadParam();
        if (region != null) param.setSourceRegion(region);
        boolean[] cutShort = {false};
        // libjpeg fills whatever is missing with grey and calls it a warning. An upload interrupted
        // halfway is not a picture anybody meant to keep.
        reader.addIIOReadWarningListener((r, warning) -> cutShort[0] |= warning.contains("remature"));
        try {
            BufferedImage image = reader.read(0, param);
            if (cutShort[0]) throw new ImageRejectedException(Reason.CORRUPTED_IMAGE, "The file ends in the middle of the image");
            return image;
        } finally {
            reader.removeAllIIOReadWarningListeners();
        }
    }

    private static BufferedImage blank(int width, int height, boolean alpha) {
        return new BufferedImage(width, height, alpha ? BufferedImage.TYPE_4BYTE_ABGR : BufferedImage.TYPE_3BYTE_BGR);
    }

    /** Eight bits a channel, sRGB, interleaved — the one layout everything after this point assumes. */
    private static BufferedImage toSrgb(BufferedImage source, ICC_Profile profile) {
        ColorModel model = source.getColorModel();
        int plain = model.hasAlpha() ? BufferedImage.TYPE_4BYTE_ABGR : BufferedImage.TYPE_3BYTE_BGR;
        boolean rgbProfile = profile != null && profile.getColorSpaceType() == ColorSpace.TYPE_RGB;
        // A reader that did apply the profile hands back an image that is no longer claiming sRGB,
        // and the last branch below converts it. This is for the one that left it out.
        if (rgbProfile && model.getColorSpace().isCS_sRGB()) {
            BufferedImage plainRgb = toSrgb(source, null);
            return convertFrom(new ICC_ColorSpace(profile), plainRgb);
        }
        if (source.getType() == plain) return source;

        int width = source.getWidth();
        int height = source.getHeight();
        BufferedImage result = blank(width, height, model.hasAlpha());
        ColorSpace space = model.getColorSpace();
        if (space.getType() == ColorSpace.TYPE_GRAY && model instanceof ComponentColorModel) {
            // Java's own grey is linear light, and converting from it brightens every mid-tone. The
            // numbers in the file are already display values, so they are copied instead.
            copyGray(source, result, model.getComponentSize(0), model.hasAlpha());
        } else if (space.isCS_sRGB()) {
            Graphics2D g = result.createGraphics();
            g.setComposite(AlphaComposite.Src);
            g.drawImage(source, 0, 0, null);
            g.dispose();
        } else {
            new ColorConvertOp(null).filter(source, result);
        }
        return result;
    }

    /** Re-reads the same numbers as colours of {@code space} and converts those to sRGB. */
    private static BufferedImage convertFrom(ColorSpace space, BufferedImage image) {
        ColorModel srgb = image.getColorModel();
        ColorModel actual = new ComponentColorModel(space, srgb.hasAlpha(), false, srgb.getTransparency(),
            java.awt.image.DataBuffer.TYPE_BYTE);
        BufferedImage tagged = new BufferedImage(actual, image.getRaster(), false, null);
        BufferedImage result = blank(image.getWidth(), image.getHeight(), srgb.hasAlpha());
        new ColorConvertOp(null).filter(tagged, result);
        return result;
    }

    private static void copyGray(BufferedImage source, BufferedImage target, int bits, boolean alpha) {
        Raster in = source.getRaster();
        WritableRaster out = target.getRaster();
        int inBands = in.getNumBands();
        int outBands = alpha ? 4 : 3;
        int width = source.getWidth();
        int max = (1 << bits) - 1;
        int[] inRow = new int[width * inBands];
        byte[] outRow = new byte[width * outBands];
        for (int y = 0; y < source.getHeight(); y++) {
            in.getPixels(0, y, width, 1, inRow);
            for (int x = 0; x < width; x++) {
                byte v = (byte) ((inRow[x * inBands] * 255 + max / 2) / max);
                outRow[x * outBands] = v;
                outRow[x * outBands + 1] = v;
                outRow[x * outBands + 2] = v;
                if (alpha) outRow[x * outBands + 3] = (byte) ((inRow[x * inBands + 1] * 255 + max / 2) / max);
            }
            out.setDataElements(0, y, width, 1, outRow);
        }
    }

    /** An alpha channel that hides nothing would make a PNG of every screenshot. */
    private static BufferedImage dropOpaqueAlpha(BufferedImage image) {
        if (!image.getColorModel().hasAlpha()) return image;
        int width = image.getWidth();
        byte[] in = new byte[width * 4];
        for (int y = 0; y < image.getHeight(); y++) {
            image.getRaster().getDataElements(0, y, width, 1, in);
            for (int i = 3; i < in.length; i += 4) if (in[i] != (byte) 255) return image;
        }
        BufferedImage opaque = blank(width, image.getHeight(), false);
        byte[] out = new byte[width * 3];
        for (int y = 0; y < image.getHeight(); y++) {
            image.getRaster().getDataElements(0, y, width, 1, in);
            for (int i = 0, o = 0; i < in.length; i += 4) {
                out[o++] = in[i];
                out[o++] = in[i + 1];
                out[o++] = in[i + 2];
            }
            opaque.getRaster().setDataElements(0, y, width, 1, out);
        }
        return opaque;
    }

    /** Applies an EXIF orientation: 2…4 flip or turn in place, 5…8 also swap the sides. */
    private static BufferedImage upright(BufferedImage image, int orientation) {
        if (orientation == 1) return image;
        int w = image.getWidth();
        int h = image.getHeight();
        boolean swap = orientation >= 5;
        BufferedImage result = blank(swap ? h : w, swap ? w : h, image.getColorModel().hasAlpha());
        int bands = image.getRaster().getNumBands();
        byte[] line = new byte[w * bands];
        byte[] turned = new byte[w * bands];
        boolean backwards = orientation == 2 || orientation == 3 || orientation == 7 || orientation == 8;
        for (int y = 0; y < h; y++) {
            image.getRaster().getDataElements(0, y, w, 1, line);
            byte[] out = line;
            if (backwards) {
                for (int x = 0; x < w; x++) System.arraycopy(line, x * bands, turned, (w - 1 - x) * bands, bands);
                out = turned;
            }
            int at = switch (orientation) {
                case 3, 4, 6, 7 -> h - 1 - y;
                default -> y;
            };
            if (swap) result.getRaster().setDataElements(at, 0, 1, w, out);
            else result.getRaster().setDataElements(0, at, w, 1, out);
        }
        return result;
    }

    // --- scaling ---

    private static RowResampler resamplerInto(BufferedImage target, int srcWidth, int srcHeight) {
        WritableRaster out = target.getRaster();
        return new RowResampler(srcWidth, srcHeight, target.getWidth(), target.getHeight(), out.getNumBands(),
            (y, samples) -> out.setDataElements(0, y, target.getWidth(), 1, samples));
    }

    private static BufferedImage downscale(BufferedImage image, int longestSide) {
        int w = image.getWidth();
        int h = image.getHeight();
        double scale = (double) longestSide / Math.max(w, h);
        BufferedImage target = blank(Math.max(1, (int) Math.round(w * scale)), Math.max(1, (int) Math.round(h * scale)),
            image.getColorModel().hasAlpha());
        RowResampler resampler = resamplerInto(target, w, h);
        byte[] row = new byte[w * image.getRaster().getNumBands()];
        for (int y = 0; y < h; y++) {
            image.getRaster().getDataElements(0, y, w, 1, row);
            resampler.accept(row);
        }
        return target;
    }

    /** Largest first, each made from the one before it: the full image is walked once, not once per size. */
    private Map<Integer, Path> writeRenditions(BufferedImage image, boolean png, Path workDir) throws IOException {
        Map<Integer, Path> files = new LinkedHashMap<>();
        List<Integer> sizes = settings.renditionSizes().stream().distinct()
            .sorted(java.util.Comparator.reverseOrder()).toList();
        BufferedImage current = image;
        for (int size : sizes) {
            if (size >= Math.max(image.getWidth(), image.getHeight())) continue;
            current = downscale(current, size);
            files.put(size, png ? writePng(current, workDir.resolve(size + ".png"))
                : writeJpeg(current, workDir.resolve(size + ".jpg")));
        }
        return files;
    }

    // --- encoding ---

    private static Path writeLossless(BufferedImage image, byte[] original, Path workDir) throws IOException {
        Path file = writePng(image, workDir.resolve("full.png"));
        if (original != null && original.length <= Files.size(file)) Files.write(file, original);
        return file;
    }

    /**
     * Below this size colour is stored at full resolution. JPEG normally halves it, which nobody sees
     * in a photograph shown large and everybody sees in a 40-pixel portrait: at that size a pair of
     * lips is one pixel. It costs a couple of kilobytes.
     */
    private static final int FULL_CHROMA_BELOW = 400;

    private Path writeJpeg(BufferedImage image, Path file) throws IOException {
        ImageWriter writer = ImageIO.getImageWritersByFormatName("jpeg").next();
        ImageWriteParam param = writer.getDefaultWriteParam();
        param.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
        param.setCompressionQuality(settings.jpegQuality() / 100f);
        // Progressive is a few per cent smaller, because it brings optimised Huffman tables with it,
        // and shows something while the rest of a large image is still arriving.
        param.setProgressiveMode(ImageWriteParam.MODE_DEFAULT);
        IIOMetadata metadata = null;
        if (Math.max(image.getWidth(), image.getHeight()) < FULL_CHROMA_BELOW) {
            metadata = writer.getDefaultImageMetadata(ImageTypeSpecifier.createFromRenderedImage(image), param);
            String format = metadata.getNativeMetadataFormatName();
            IIOMetadataNode root = (IIOMetadataNode) metadata.getAsTree(format);
            IIOMetadataNode luma = (IIOMetadataNode) root.getElementsByTagName("componentSpec").item(0);
            luma.setAttribute("HsamplingFactor", "1");
            luma.setAttribute("VsamplingFactor", "1");
            metadata.setFromTree(format, root);
        }
        return write(writer, param, image, metadata, file);
    }

    private static Path writePng(BufferedImage image, Path file) throws IOException {
        ImageWriter writer = ImageIO.getImageWritersByFormatName("png").next();
        ImageWriteParam param = writer.getDefaultWriteParam();
        param.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
        param.setCompressionQuality(0f);   // for PNG this is effort, not loss: 0 is deflate level 9
        BufferedImage indexed = withPalette(image);
        return write(writer, param, indexed != null ? indexed : image, null, file);
    }

    private static Path write(ImageWriter writer, ImageWriteParam param, BufferedImage image, IIOMetadata metadata,
                              Path file) throws IOException {
        Files.deleteIfExists(file);
        try (FileImageOutputStream out = new FileImageOutputStream(file.toFile())) {
            writer.setOutput(out);
            writer.write(null, new IIOImage(image, null, metadata), param);
        } finally {
            writer.dispose();
        }
        return file;
    }

    /** The same picture with one byte a pixel, or null when it has more than 256 distinct colours. */
    private static BufferedImage withPalette(BufferedImage image) {
        int width = image.getWidth();
        int bands = image.getRaster().getNumBands();
        byte[] row = new byte[width * bands];
        Map<Integer, Integer> palette = new HashMap<>();
        byte[] indices = new byte[width * image.getHeight()];
        int previous = 0;
        int previousIndex = -1;
        for (int y = 0, at = 0; y < image.getHeight(); y++) {
            image.getRaster().getDataElements(0, y, width, 1, row);
            for (int i = 0; i < row.length; i += bands) {
                int argb = (bands == 4 ? row[i + 3] & 0xFF : 0xFF) << 24
                    | (row[i] & 0xFF) << 16 | (row[i + 1] & 0xFF) << 8 | row[i + 2] & 0xFF;
                if (previousIndex < 0 || argb != previous) {
                    Integer known = palette.get(argb);
                    if (known == null) {
                        if (palette.size() == 256) return null;
                        known = palette.size();
                        palette.put(argb, known);
                    }
                    previous = argb;
                    previousIndex = known;
                }
                indices[at++] = (byte) previousIndex;
            }
        }
        int[] colours = new int[palette.size()];
        palette.forEach((argb, index) -> colours[index] = argb);
        IndexColorModel model = new IndexColorModel(8, colours.length, colours, 0, bands == 4, -1,
            java.awt.image.DataBuffer.TYPE_BYTE);
        BufferedImage indexed = new BufferedImage(width, image.getHeight(), BufferedImage.TYPE_BYTE_INDEXED, model);
        indexed.getRaster().setDataElements(0, 0, width, image.getHeight(), indices);
        return indexed;
    }
}
