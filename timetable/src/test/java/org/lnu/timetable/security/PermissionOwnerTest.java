package org.lnu.timetable.security;

import org.junit.jupiter.api.Test;
import org.lnu.timetable.domain.Image;
import org.lnu.timetable.framework.metadata.EntityMetadataRegistry;
import org.lnu.timetable.framework.metadata.PermissionTypeGraph;
import reactor.core.publisher.Flux;

import java.util.Collection;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** {@code @PermissionOwner}: MANAGE that comes from being named on the row, and nothing else coming with it. */
class PermissionOwnerTest {

    private static final long CALLER = 1L, MINE = 10L, SOMEBODY_ELSES = 11L;

    @Test
    void theOwnerHoldsManageWithoutAGrant() {
        assertEquals(AccessLevel.MANAGE, evaluator().levelFor(Image.class, MINE).block());
        assertNull(evaluator().levelFor(Image.class, SOMEBODY_ELSES).block());
    }

    /** Anybody a row is shared with at MANAGE may re-level any grant on it, including one naming the owner. */
    @Test
    void aGrantCannotDemoteTheOwner() {
        assertEquals(AccessLevel.MANAGE, evaluator(grant(MINE, AccessLevel.EDIT)).levelFor(Image.class, MINE).block());
    }

    @Test
    void sharingIsAnOrdinaryGrant() {
        assertEquals(AccessLevel.EDIT, evaluator(grant(SOMEBODY_ELSES, AccessLevel.EDIT)).levelFor(Image.class, SOMEBODY_ELSES).block());
    }

    /** Having uploaded a photo must not open the directory of accounts that delegation opens. */
    @Test
    void owningSomethingIsNotBeingADelegate() {
        PermissionEvaluator evaluator = evaluator();
        evaluator.levelFor(Image.class, MINE).block();
        assertFalse(Boolean.TRUE.equals(evaluator.canDelegateSomewhere().block()));
    }

    @Test
    void theOwnerStandsAboveEverybodyItWasSharedWith() {
        PermissionEvaluator evaluator = evaluator(grant(SOMEBODY_ELSES, AccessLevel.MANAGE));
        evaluator.levelFor(Image.class, MINE).block();   // resolved already: the answer must not depend on it
        assertTrue(Boolean.TRUE.equals(evaluator.holdsManageAbove("IMAGE", MINE).block()));
        assertFalse(Boolean.TRUE.equals(evaluator.holdsManageAbove("IMAGE", SOMEBODY_ELSES).block()));
    }

    private static PermissionRepository.PermissionRow grant(Long id, AccessLevel level) {
        return new PermissionRepository.PermissionRow(1L, "USER", CALLER, null, "IMAGE", id, level, null);
    }

    private static PermissionEvaluator evaluator(PermissionRepository.PermissionRow... grants) {
        EntityMetadataRegistry registry = new EntityMetadataRegistry();
        PermissionGraphRepository graph = new PermissionGraphRepository(null) {
            @Override
            public Flux<Long> fetchOwnedBy(String table, String keyColumn, String ownerColumn, Long userId, Collection<Long> ids) {
                return Flux.fromIterable(ids).filter(id -> userId == CALLER && id == MINE);
            }
        };
        PermissionRepository permissions = new PermissionRepository(null) {
            @Override public Flux<Long> groupIdsForUser(Long userId) { return Flux.empty(); }

            @Override public Flux<PermissionRow> effectiveGrants(Long userId, List<Long> groupIds) {
                return Flux.fromArray(grants);
            }
        };
        return new PermissionEvaluator(CALLER, registry, new PermissionTypeGraph(registry), graph, permissions);
    }
}
