package org.lnu.timetable.media;

import java.awt.color.ICC_Profile;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.zip.InflaterInputStream;

/**
 * The PNG counterpart of {@link JpegSegments}: the same pixels without anything else in the file.
 * Compression here is lossless, so the only question is whose is smaller — and a PNG exported by a
 * careful tool can beat what the JDK's encoder makes of the same picture.
 */
final class PngChunks {

    private static final int SIGNATURE = 8;

    /** No real profile comes near this; a deflated one that does is a decompression bomb. */
    private static final int MAX_PROFILE = 8 * 1024 * 1024;

    private PngChunks() {
    }

    /**
     * The embedded colour profile, or null. Needed because the JDK's PNG reader has traditionally
     * ignored it, and a screenshot taken on a Mac is in Display P3: read as sRGB it comes out dull.
     */
    static ICC_Profile profile(byte[] png) {
        ByteBuffer in = ByteBuffer.wrap(png);
        for (int at = SIGNATURE; at + 12 <= png.length; ) {
            int length = in.getInt(at);
            if (length < 0 || length > png.length - at - 12) return null;
            String type = new String(png, at + 4, 4, StandardCharsets.ISO_8859_1);
            if (type.equals("IDAT")) return null;       // a profile has to come before the pixels
            if (type.equals("iCCP")) {
                int name = at + 8;
                while (name < at + 8 + length && png[name] != 0) name++;
                int from = name + 2;                    // the terminator, and the compression method
                try (InflaterInputStream inflater = new InflaterInputStream(
                        new ByteArrayInputStream(png, from, at + 8 + length - from))) {
                    return ICC_Profile.getInstance(inflater.readNBytes(MAX_PROFILE));
                } catch (IOException | RuntimeException unreadable) {
                    return null;
                }
            }
            at += length + 12;
        }
        return null;
    }

    /**
     * @return the file reduced to the chunks that hold the picture, or null when its pixels cannot be
     *         taken at face value because a colour profile or a gamma says what they mean
     */
    static byte[] withoutMetadata(byte[] png) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(png.length);
        out.write(png, 0, SIGNATURE);
        ByteBuffer in = ByteBuffer.wrap(png);
        boolean declaredSrgb = false;
        int at = SIGNATURE;
        while (at + 12 <= png.length) {
            int length = in.getInt(at);
            if (length < 0 || length > png.length - at - 12) return null;
            String type = new String(png, at + 4, 4, StandardCharsets.ISO_8859_1);
            switch (type) {
                case "IHDR", "PLTE", "tRNS", "IDAT", "IEND" -> out.write(png, at, length + 12);
                case "sRGB" -> declaredSrgb = true;
                case "iCCP", "cICP" -> { return null; }
                // Written beside sRGB for old readers, in which case it says the same thing.
                case "gAMA" -> { if (!declaredSrgb) return null; }
                default -> { }
            }
            if (type.equals("IEND")) return out.toByteArray();
            at += length + 12;
        }
        return null;
    }
}
