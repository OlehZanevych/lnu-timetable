package org.lnu.timetable.media;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

/**
 * The little of the JPEG container this service needs to read for itself.
 *
 * <p>{@code ImageIO} decodes the pixels but ignores EXIF orientation, so a phone photo comes out on
 * its side; and it can only ever write a file by compressing it again, which makes one that was
 * already small both larger and worse. Both need the segments, not the pixels.
 */
final class JpegSegments {

    private static final int SOI = 0xD8, EOI = 0xD9, SOS = 0xDA, DQT = 0xDB, DRI = 0xDD, DHT = 0xC4;
    private static final int APP0 = 0xE0, APP1 = 0xE1, APP2 = 0xE2, APP14 = 0xEE;

    private JpegSegments() {
    }

    /** EXIF orientation, 1…8. Anything missing or malformed is 1, «as it is». */
    static int orientation(byte[] jpeg) {
        int[] found = {1};
        walk(jpeg, (marker, from, to) -> {
            if (marker != APP1 || to - from < 14 || !startsWith(jpeg, from, "Exif\0\0")) return;
            ByteBuffer tiff = ByteBuffer.wrap(jpeg, from + 6, to - from - 6).slice();
            tiff.order(tiff.get(0) == 'I' ? ByteOrder.LITTLE_ENDIAN : ByteOrder.BIG_ENDIAN);
            int ifd = tiff.getInt(4);
            int entries = tiff.getShort(ifd) & 0xFFFF;
            for (int i = 0; i < entries; i++) {
                int entry = ifd + 2 + i * 12;
                if ((tiff.getShort(entry) & 0xFFFF) == 0x0112) {
                    int value = tiff.getShort(entry + 8) & 0xFFFF;
                    if (value >= 1 && value <= 8) found[0] = value;
                }
            }
        });
        return found[0];
    }

    /** Four channels: a file prepared for print. */
    static boolean isCmyk(byte[] jpeg) {
        boolean[] four = {false};
        walk(jpeg, (marker, from, to) -> {
            if (marker >= 0xC0 && marker <= 0xC2 && to - from > 5 && jpeg[from + 5] == 4) four[0] = true;
        });
        return four[0];
    }

    /** Whether the file carries a colour profile that is not sRGB, so its numbers cannot be reused as they are. */
    static boolean hasForeignProfile(byte[] jpeg) {
        boolean[] foreign = {false};
        walk(jpeg, (marker, from, to) -> {
            if (marker != APP2 || !startsWith(jpeg, from, "ICC_PROFILE\0")) return;
            String text = new String(jpeg, from, to - from, StandardCharsets.ISO_8859_1).replace("\0", "");
            // Only the first chunk holds the description; a later one says nothing either way.
            if (jpeg[from + 12] == 1 && !text.contains("sRGB")) foreign[0] = true;
        });
        return foreign[0];
    }

    /**
     * The same picture, bit for bit, in a file holding nothing else: the tables and the compressed
     * data are copied, every other segment is left behind — EXIF with its GPS position, comments,
     * embedded thumbnails, and whatever a phone appended after the end of the image.
     *
     * @return null when the file holds something not recognised, which is a reason to re-encode
     *         rather than to guess
     */
    static byte[] withoutMetadata(byte[] jpeg) {
        ByteArrayOutputStream out = new ByteArrayOutputStream(jpeg.length);
        out.write(0xFF);
        out.write(SOI);
        boolean[] understood = {true};
        boolean complete = walk(jpeg, (marker, from, to) -> {
            boolean frame = marker >= 0xC0 && marker <= 0xC2;
            // APP14 says whether the channels are YCbCr or RGB; without it the colours are wrong.
            boolean colour = marker == APP14 && startsWith(jpeg, from, "Adobe");
            boolean plainJfif = marker == APP0 && to - from == 14 && startsWith(jpeg, from, "JFIF\0");
            if (frame || colour || plainJfif || marker == DQT || marker == DHT || marker == DRI || marker == SOS) {
                out.write(jpeg, from - 4, to - from + 4);
            } else if (marker < APP0) {
                understood[0] = false;
            }
        });
        if (!complete || !understood[0]) return null;
        out.write(0xFF);
        out.write(EOI);
        return out.toByteArray();
    }

    private interface Visitor {
        /** {@code from} is just past the length field; for SOS, {@code to} is the end of its scan data. */
        void segment(int marker, int from, int to);
    }

    /** @return whether the walk reached the end-of-image marker without meeting anything malformed */
    private static boolean walk(byte[] b, Visitor visitor) {
        try {
            int i = 2;
            while (i + 4 <= b.length || (i + 2 <= b.length && (b[i + 1] & 0xFF) == EOI)) {
                if ((b[i] & 0xFF) != 0xFF) return false;
                int marker = b[i + 1] & 0xFF;
                if (marker == 0xFF) { i++; continue; }          // fill byte
                if (marker == EOI) return true;
                int length = (b[i + 2] & 0xFF) << 8 | b[i + 3] & 0xFF;
                int end = i + 2 + length;
                if (length < 2 || end > b.length) return false;
                if (marker == SOS) end = endOfScan(b, end);
                visitor.segment(marker, i + 4, end);
                i = end;
            }
        } catch (IndexOutOfBoundsException malformed) {
            return false;
        }
        return false;
    }

    /** Scan data runs until a marker that is neither a stuffed zero nor a restart. */
    private static int endOfScan(byte[] b, int i) {
        for (; i + 1 < b.length; i++) {
            if ((b[i] & 0xFF) != 0xFF) continue;
            int next = b[i + 1] & 0xFF;
            if (next != 0 && !(next >= 0xD0 && next <= 0xD7) && next != 0xFF) return i;
        }
        return b.length;
    }

    private static boolean startsWith(byte[] b, int at, String text) {
        byte[] expected = text.getBytes(StandardCharsets.ISO_8859_1);
        if (at + expected.length > b.length) return false;
        for (int i = 0; i < expected.length; i++) if (b[at + i] != expected[i]) return false;
        return true;
    }
}
