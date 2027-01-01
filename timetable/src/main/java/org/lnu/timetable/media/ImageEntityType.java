package org.lnu.timetable.media;

/**
 * What an image can be linked to — the {@code image_entity_type} enum of {@code schema.sql}, whose
 * comment lists what adding a value takes there. Here it takes the constant, and the GraphQL type
 * that should show the picture.
 */
public enum ImageEntityType {
    FACULTY("Faculty"),
    LECTURER("Lecturer"),
    STUDENT("Student"),
    USER("User");

    private final String graphQlType;

    ImageEntityType(String graphQlType) {
        this.graphQlType = graphQlType;
    }

    /** The object type that carries {@code profileImage} for this entity. */
    String graphQlType() {
        return graphQlType;
    }
}
