package org.lnu.timetable.media;

import graphql.schema.FieldCoordinates;
import graphql.schema.GraphQLCodeRegistry;
import graphql.schema.GraphQLFieldDefinition;
import graphql.schema.GraphQLList;
import graphql.schema.GraphQLNonNull;
import graphql.schema.GraphQLObjectType;
import graphql.schema.GraphQLOutputType;
import graphql.schema.GraphQLTypeReference;
import org.lnu.timetable.framework.schema.HandWrittenApi;
import org.lnu.timetable.framework.schema.SchemaTypeRegistry;
import org.springframework.stereotype.Component;

import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static graphql.Scalars.GraphQLBoolean;
import static graphql.Scalars.GraphQLFloat;
import static graphql.Scalars.GraphQLID;
import static graphql.Scalars.GraphQLInt;
import static graphql.Scalars.GraphQLString;
import static graphql.schema.GraphQLArgument.newArgument;
import static graphql.schema.GraphQLEnumType.newEnum;
import static graphql.schema.GraphQLFieldDefinition.newFieldDefinition;
import static graphql.schema.GraphQLObjectType.newObject;

/**
 * The GraphQL surface of uploaded images — everything about them except the bytes, which go through
 * {@link MediaController}. A {@link HandWrittenApi}: creating an image is not an insert, who may see
 * one depends on what it is linked to, and {@code profileImage} is a field on four types this area
 * does not build, one of which is not an entity at all.
 */
@Component
public class ImageSchema implements HandWrittenApi {

    /** {@code CurrentUser} is the same row as {@code User}, and the one the page header shows. */
    private static final Map<String, ImageEntityType> OWNERS = new LinkedHashMap<>();

    static {
        for (ImageEntityType type : ImageEntityType.values()) OWNERS.put(type.graphQlType(), type);
        OWNERS.put("CurrentUser", ImageEntityType.USER);
    }

    private final ImageDataFetchers fetchers;

    public ImageSchema(ImageDataFetchers fetchers) {
        this.fetchers = fetchers;
    }

    @Override
    public void buildTypes(SchemaTypeRegistry types) {
        var entityType = newEnum().name("ImageEntityType").description("What an image can be linked to");
        Arrays.stream(ImageEntityType.values()).forEach(t -> entityType.value(t.name(), t.name()));
        types.enumeration(entityType.build());

        types.enumeration(newEnum().name("ImageRole")
            .value("PROFILE", "PROFILE", "The picture of the entity — an emblem, a portrait. At most one; linking another replaces it")
            .value("GALLERY", "GALLERY", "One of any number of others, in order")
            .build());
        types.enumeration(newEnum().name("ImageScope")
            .value("MINE", "MINE", "Images the caller owns or has been given access to")
            .value("ALL", "ALL", "Every image in the system. Administrator-only")
            .build());

        types.object(newObject().name("Image")
            .description("One upload. Two uploads of the same picture are two images over one stored file")
            .field(field("id", nonNull(GraphQLID)))
            .field(field("url", nonNull(GraphQLString))
                .description("Where to fetch it, relative to this service. Signed and temporary — ask again rather than storing it")
                .argument(newArgument().name("size").type(GraphQLInt)
                    .description("The longest side it will be shown at, in device pixels; the smallest stored copy that "
                        + "covers it is chosen. Omitted, the full image")))
            .field(field("originalName", GraphQLString).description("What the uploaded file was called"))
            .field(field("contentType", nonNull(GraphQLString)))
            .field(field("width", nonNull(GraphQLInt)))
            .field(field("height", nonNull(GraphQLInt)))
            .field(field("sizeBytes", nonNull(GraphQLInt)))
            .field(field("createdAt", nonNull(GraphQLString)).description("ISO-8601, no zone"))
            .field(field("ownerId", GraphQLID).description("The account that uploaded it, holding MANAGE over it; null once deleted"))
            .field(field("ownerName", GraphQLString))
            .field(field("isUsed", nonNull(GraphQLBoolean)).description("Whether anything links to it"))
            .field(field("links", listOf("ImageLink")))
            .build());

        types.object(newObject().name("ImageLink")
            .field(field("id", nonNull(GraphQLID)))
            .field(field("image", ref("Image")))
            .field(field("entityType", nonNull(ref("ImageEntityType"))))
            .field(field("entityId", nonNull(GraphQLID)))
            .field(field("entityName", GraphQLString))
            .field(field("role", nonNull(ref("ImageRole"))))
            .field(field("position", nonNull(GraphQLInt)).description("Order within the gallery; 0 for a profile image"))
            .build());

        types.object(newObject().name("ImagePage")
            .field(field("nodes", listOf("Image")))
            .field(field("pageInfo", nonNull(ref("ConnectionPageInfo"))))
            .build());

        types.enumeration(newEnum().name("ImageErrorStatus")
            .value("IMAGE_NOT_FOUND", "IMAGE_NOT_FOUND", "No such image")
            .value("ENTITY_NOT_FOUND", "ENTITY_NOT_FOUND", "Nothing of that type has that id")
            .value("LINK_NOT_FOUND", "LINK_NOT_FOUND", "The image is not linked to that entity in that role")
            .value("IN_USE", "IN_USE", "The image is linked to something; unlink it first")
            .value("INVALID_VALUE", "INVALID_VALUE", "A negative age")
            .build());

        types.object(response("LinkImageResponse").field(field("data", ref("ImageLink"))).build());
        types.object(response("ImageMutationResponse").build());
        types.object(response("DeleteUnusedImagesResponse")
            .field(field("deletedImages", GraphQLInt))
            .field(field("deletedFiles", GraphQLInt)
                .description("Fewer than deletedImages when several of them shared a file, or when somebody else's image still does"))
            .field(field("freedBytes", GraphQLFloat).description("Of the full images; their smaller copies are not counted"))
            .build());
    }

    /** {@code profileImage} on everything that can have one. */
    @Override
    public List<GraphQLFieldDefinition> fieldsOf(String typeName) {
        return Optional.ofNullable(OWNERS.get(typeName))
            .map(type -> List.of(field("profileImage", ref("Image"))
                .description("The image linked in the PROFILE role, if any").build()))
            .orElse(List.of());
    }

    @Override
    public void addQueryFields(GraphQLObjectType.Builder query) {
        query.field(field("image", ref("Image"))
            .description("One image. Null when there is none, and when it is linked to nothing and the caller has no access to it")
            .argument(newArgument().name("id").type(nonNull(GraphQLID))));
        query.field(field("images", nonNull(ref("ImagePage")))
            .description("Images, newest first. The two filters are deleteUnusedImages' own, so asking first says what it would delete")
            .argument(newArgument().name("scope").type(nonNull(ref("ImageScope"))).defaultValueProgrammatic("MINE"))
            .argument(newArgument().name("unused").type(GraphQLBoolean)
                .description("true: only those linked to nothing; false: only those linked to something"))
            .argument(newArgument().name("olderThanMinutes").type(GraphQLInt))
            .argument(newArgument().name("limit").type(nonNull(GraphQLInt)).defaultValueProgrammatic(50)
                .description("At most 200"))
            .argument(newArgument().name("offset").type(nonNull(GraphQLInt)).defaultValueProgrammatic(0)));
        query.field(field("entityImages", listOf("ImageLink"))
            .description("Everything linked to one entity, in order")
            .argument(newArgument().name("entityType").type(nonNull(ref("ImageEntityType"))))
            .argument(newArgument().name("entityId").type(nonNull(GraphQLID)))
            .argument(newArgument().name("role").type(ref("ImageRole"))));
    }

    @Override
    public void addMutationFields(GraphQLObjectType.Builder mutation) {
        mutation.field(onEntity(field("linkImage", nonNull(ref("LinkImageResponse")))
            .description("Shows an uploaded image on an entity. Needs EDIT on both; an account's picture is set by its owner or "
                + "an administrator. In the PROFILE role it replaces the current one, which stays uploaded")));
        mutation.field(onEntity(field("unlinkImage", nonNull(ref("ImageMutationResponse")))
            .description("Takes an image off an entity, leaving it uploaded. Needs EDIT on the entity only")));
        mutation.field(field("deleteImage", nonNull(ref("ImageMutationResponse")))
            .description("Deletes an image nothing links to, and its file unless another image shares it. Needs FULL on the image")
            .argument(newArgument().name("id").type(nonNull(GraphQLID))));
        mutation.field(field("deleteUnusedImages", nonNull(ref("DeleteUnusedImagesResponse")))
            .description("Administrator-only: deletes every image nothing links to")
            .argument(newArgument().name("olderThanMinutes").type(GraphQLInt)
                .description("Only those uploaded at least this long ago — 180 spares the last three hours, and with them an "
                    + "image somebody has uploaded and is about to link. Omitted, age does not matter")));
    }

    private static GraphQLFieldDefinition.Builder onEntity(GraphQLFieldDefinition.Builder field) {
        return field
            .argument(newArgument().name("imageId").type(nonNull(GraphQLID)))
            .argument(newArgument().name("entityType").type(nonNull(ref("ImageEntityType"))))
            .argument(newArgument().name("entityId").type(nonNull(GraphQLID)))
            .argument(newArgument().name("role").type(nonNull(ref("ImageRole"))).defaultValueProgrammatic("PROFILE"));
    }

    @Override
    public void registerFetchers(GraphQLCodeRegistry.Builder registry) {
        OWNERS.forEach((typeName, type) -> registry.dataFetcher(at(typeName, "profileImage"), fetchers.profileImage(type)));
        registry.dataFetcher(at("Image", "url"), fetchers.url());
        registry.dataFetcher(at("Image", "links"), fetchers.links());
        registry.dataFetcher(at("ImageLink", "image"), fetchers.linkImageField());
        registry.dataFetcher(at("Query", "image"), fetchers.image());
        registry.dataFetcher(at("Query", "images"), fetchers.images());
        registry.dataFetcher(at("Query", "entityImages"), fetchers.entityImages());
        registry.dataFetcher(at("Mutation", "linkImage"), fetchers.linkImage());
        registry.dataFetcher(at("Mutation", "unlinkImage"), fetchers.unlinkImage());
        registry.dataFetcher(at("Mutation", "deleteImage"), fetchers.deleteImage());
        registry.dataFetcher(at("Mutation", "deleteUnusedImages"), fetchers.deleteUnusedImages());
    }

    // --- shorthand ---

    private static GraphQLObjectType.Builder response(String name) {
        return newObject().name(name)
            .field(field("isSuccess", nonNull(GraphQLBoolean)))
            .field(field("errorStatus", ref("ImageErrorStatus")));
    }

    private static GraphQLFieldDefinition.Builder field(String name, GraphQLOutputType type) {
        return newFieldDefinition().name(name).type(type);
    }

    private static GraphQLTypeReference ref(String name) {
        return GraphQLTypeReference.typeRef(name);
    }

    private static GraphQLNonNull nonNull(graphql.schema.GraphQLType type) {
        return GraphQLNonNull.nonNull(type);
    }

    private static GraphQLNonNull listOf(String typeName) {
        return nonNull(GraphQLList.list(nonNull(ref(typeName))));
    }

    private static FieldCoordinates at(String type, String field) {
        return FieldCoordinates.coordinates(type, field);
    }
}
