package org.lnu.timetable.framework.runtime;

import io.r2dbc.spi.R2dbcDataIntegrityViolationException;
import org.junit.jupiter.api.Test;
import org.lnu.timetable.framework.config.MutationDefinition;
import org.springframework.dao.DataIntegrityViolationException;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

/** One Spring exception, several different problems: each must reach the caller as its own status. */
class IntegrityStatusTest {

    private final MutationDefinition update = new MutationDefinition("updateRoom").update()
        .errorStatus("RELATED_NOT_FOUND", "").errorStatus("ROOM_NOT_FOUND", "");
    private final MutationDefinition delete = new MutationDefinition("deleteRoom").delete()
        .errorStatus("ROOM_NOT_FOUND", "");

    private static String status(MutationDefinition def, String sqlState) {
        return DynamicDataFetchers.integrityStatus(def, new DataIntegrityViolationException("wrapped",
            new R2dbcDataIntegrityViolationException("reason", sqlState)));
    }

    @Test
    void aBadValueIsNotAMissingRow() {
        assertEquals("INVALID_VALUE", status(update, "23514"));
        assertEquals("INVALID_VALUE", status(update, "23502"));
        assertEquals("INVALID_VALUE", status(update, "22001"));
    }

    @Test
    void aForeignKeyMeansMissingOnSaveAndInUseOnDelete() {
        assertEquals("RELATED_NOT_FOUND", status(update, "23503"));
        assertEquals("IN_USE", status(delete, "23503"));
        assertEquals("IN_USE", status(delete, "23001")); // PostgreSQL 18's code for ON DELETE RESTRICT
    }

    @Test
    void anythingElseFallsThroughToTheGenericStatus() {
        assertNull(status(update, "23P01"));
    }
}
