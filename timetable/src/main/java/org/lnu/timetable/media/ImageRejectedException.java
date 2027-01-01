package org.lnu.timetable.media;

/** An upload that will not be stored, and the one-word reason the client turns into a sentence. */
public class ImageRejectedException extends RuntimeException {

    public enum Reason {
        /** The request carries no file, or an empty one. */
        NO_FILE,
        /** More bytes than {@code app.media.max-upload-size}. */
        FILE_TOO_LARGE,
        /** Not a picture this service can read, whatever its name or declared type say. */
        UNSUPPORTED_FORMAT,
        /** The header promises more pixels than {@code app.media.max-source-megapixels}. */
        TOO_MANY_PIXELS,
        /** A picture by its header, unreadable past it. */
        CORRUPTED_IMAGE,
        /** The caller already has {@code app.media.max-unused-images-per-user} images linked to nothing. */
        TOO_MANY_UNUSED_IMAGES,
        /** Every processing slot is taken and the queue behind them is full. */
        BUSY
    }

    private final Reason reason;

    public ImageRejectedException(Reason reason, String message) {
        super(message);
        this.reason = reason;
    }

    public ImageRejectedException(Reason reason, String message, Throwable cause) {
        super(message, cause);
        this.reason = reason;
    }

    public Reason reason() {
        return reason;
    }
}
