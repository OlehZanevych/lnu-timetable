package org.lnu.timetable.media;

/**
 * Downscales an image one source row at a time, so that the source never has to be in memory whole.
 *
 * <p>A separable Catmull–Rom filter with its support stretched by the scale factor, which is what
 * makes it average over every source pixel instead of sampling a few of them: the same filter family
 * libvips and Pillow use to shrink. Chosen over Lanczos because its overshoot is smaller, and an
 * emblem is flat colour against a hard edge — exactly where ringing shows.
 *
 * <p>Each source row is filtered horizontally once and then added, weighted, to the few destination
 * rows whose window it falls in. Those are all that is buffered, so memory is a handful of
 * destination rows whatever the source height. Colour is premultiplied by alpha on the way in, or
 * transparent pixels would bleed their invisible colour into the edge.
 */
final class RowResampler {

    /** Receives finished rows, top to bottom, interleaved RGB or RGBA. The array is reused. */
    interface RowSink {
        void row(int y, byte[] samples);
    }

    private static final double SUPPORT = 2.0;

    private final int srcWidth;
    private final int dstWidth;
    private final int dstHeight;
    private final int channels;
    private final boolean alpha;
    private final RowSink sink;

    private final Weights horizontal;
    private final Weights vertical;

    /** Ring of partially accumulated destination rows, indexed by {@code y % length}. */
    private final float[][] pending;
    private final float[] filtered;
    private final float[] premultiplied;
    private final byte[] out;

    private int srcY;
    /** The next destination row to hand out, and the next one whose window has not been reached. */
    private int nextOut;

    RowResampler(int srcWidth, int srcHeight, int dstWidth, int dstHeight, int channels, RowSink sink) {
        this.srcWidth = srcWidth;
        this.dstWidth = dstWidth;
        this.dstHeight = dstHeight;
        this.channels = channels;
        this.alpha = channels == 4;
        this.sink = sink;
        this.horizontal = new Weights(srcWidth, dstWidth);
        this.vertical = new Weights(srcHeight, dstHeight);
        int overlapping = 1;
        for (int y = 0, last = 0; y < dstHeight; y++) {
            while (last < dstHeight && vertical.start[last] <= vertical.end(y)) last++;
            overlapping = Math.max(overlapping, last - y);
        }
        this.pending = new float[overlapping + 1][dstWidth * channels];
        this.filtered = new float[dstWidth * channels];
        this.premultiplied = new float[srcWidth * channels];
        this.out = new byte[dstWidth * channels];
    }

    /** Feeds the next source row, {@code srcWidth * channels} interleaved samples. */
    void accept(byte[] row) {
        filterHorizontally(row);
        for (int y = nextOut; y < dstHeight && vertical.start[y] <= srcY; y++) {
            if (srcY > vertical.end(y)) continue;
            float weight = vertical.weights[y][srcY - vertical.start[y]];
            float[] target = pending[y % pending.length];
            for (int i = 0; i < target.length; i++) target[i] += weight * filtered[i];
        }
        while (nextOut < dstHeight && vertical.end(nextOut) <= srcY) emit(nextOut++);
        srcY++;
    }

    private void filterHorizontally(byte[] row) {
        float[] in = premultiplied;
        if (alpha) {
            for (int i = 0; i < in.length; i += 4) {
                float a = (row[i + 3] & 0xFF) / 255f;
                in[i] = (row[i] & 0xFF) * a;
                in[i + 1] = (row[i + 1] & 0xFF) * a;
                in[i + 2] = (row[i + 2] & 0xFF) * a;
                in[i + 3] = row[i + 3] & 0xFF;
            }
        } else {
            for (int i = 0; i < in.length; i++) in[i] = row[i] & 0xFF;
        }
        for (int x = 0; x < dstWidth; x++) {
            float[] weights = horizontal.weights[x];
            int from = horizontal.start[x] * channels;
            for (int c = 0; c < channels; c++) {
                float sum = 0;
                for (int k = 0, i = from + c; k < weights.length; k++, i += channels) sum += weights[k] * in[i];
                filtered[x * channels + c] = sum;
            }
        }
    }

    private void emit(int y) {
        float[] row = pending[y % pending.length];
        if (alpha) {
            for (int i = 0; i < row.length; i += 4) {
                float a = Math.min(255f, Math.max(0f, row[i + 3]));
                float scale = a == 0 ? 0 : 255f / a;
                out[i] = clamp(row[i] * scale);
                out[i + 1] = clamp(row[i + 1] * scale);
                out[i + 2] = clamp(row[i + 2] * scale);
                out[i + 3] = clamp(a);
            }
        } else {
            for (int i = 0; i < row.length; i++) out[i] = clamp(row[i]);
        }
        java.util.Arrays.fill(row, 0f);
        sink.row(y, out);
    }

    private static byte clamp(float v) {
        return (byte) (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
    }

    /** For each destination position: the first source position it reads, and the weight of each. */
    private static final class Weights {
        final int[] start;
        final float[][] weights;

        Weights(int src, int dst) {
            start = new int[dst];
            weights = new float[dst][];
            double scale = Math.max(1.0, (double) src / dst);
            double step = (double) src / dst;
            for (int i = 0; i < dst; i++) {
                double centre = (i + 0.5) * step;
                int from = Math.max(0, (int) Math.floor(centre - SUPPORT * scale));
                int to = Math.min(src, (int) Math.ceil(centre + SUPPORT * scale));
                float[] w = new float[to - from];
                double sum = 0;
                for (int s = from; s < to; s++) {
                    double v = catmullRom((s + 0.5 - centre) / scale);
                    w[s - from] = (float) v;
                    sum += v;
                }
                // Normalised per position, so that a window cut off by the edge still sums to one.
                for (int k = 0; k < w.length; k++) w[k] /= (float) sum;
                start[i] = from;
                weights[i] = w;
            }
        }

        int end(int i) {
            return start[i] + weights[i].length - 1;
        }

        private static double catmullRom(double x) {
            x = Math.abs(x);
            if (x < 1) return 1 + x * x * (1.5 * x - 2.5);
            if (x < 2) return 2 + x * (-4 + x * (2.5 - 0.5 * x));
            return 0;
        }
    }
}
