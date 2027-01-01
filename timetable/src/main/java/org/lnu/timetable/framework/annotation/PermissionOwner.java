package org.lnu.timetable.framework.annotation;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Declares that a row belongs to a person: the account named in {@code column} holds
 * {@code MANAGE} over it, without a row in {@code permissions} saying so.
 * <p>
 * The third answer to «who owns this», beside {@link PermissionParent} (an ancestor does) and
 * {@link PermissionRoot} (nobody does). It exists for things people make for themselves — an
 * uploaded image is the first — and it is a column rather than an automatic grant for three reasons.
 * A grant per row would put one into {@code Query.me} for every picture anybody ever uploaded. It
 * would make every student who has uploaded a photo somebody who «can delegate access somewhere»,
 * which is what opens the directory of accounts. And a grant can be re-levelled or revoked by
 * somebody it was shared with, which would let a guest put the owner out.
 * <p>
 * Sharing such a row is ordinary delegation: the owner holds {@code MANAGE}, so
 * {@code grantPermission} works for them as it does for a деканат.
 */
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
public @interface PermissionOwner {

    /** The column on the entity's own table holding {@code users.id}; null there means nobody. */
    String column();
}
