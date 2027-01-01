package org.lnu.timetable.domain;

import lombok.Data;
import org.lnu.timetable.framework.annotation.GraphQLEntity;
import org.lnu.timetable.framework.annotation.Nullable;
import org.lnu.timetable.framework.annotation.PermissionOwner;

/**
 * One person's upload of a picture. Declared as an entity so that {@code IMAGE} is a resource type —
 * it can be owned, delegated and asked about through exactly the machinery every other resource uses
 * — but in none of the {@code *SchemaConfig} classes: who may see an image depends on what it is
 * linked to, and creating one means decoding a file, so its API is written by hand in
 * {@code org.lnu.timetable.media}.
 */
@Data
@PermissionOwner(column = "owner_id")
@GraphQLEntity(table = "images")
public class Image {

    private Long id;

    @Nullable
    private String originalName;
}
