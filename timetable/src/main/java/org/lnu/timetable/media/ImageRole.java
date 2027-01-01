package org.lnu.timetable.media;

/** What an image is to the entity it is linked to — the {@code image_role} enum of {@code schema.sql}. */
public enum ImageRole {
    /** The picture: an emblem, a portrait. At most one. */
    PROFILE,
    /** One of any number of others, in order. */
    GALLERY
}
