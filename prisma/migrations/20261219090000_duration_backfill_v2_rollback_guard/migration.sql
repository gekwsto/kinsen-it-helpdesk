-- Working-days v2 backfill rollback guard (scripts/working-days-v2-backfill/).
--
-- Additive and backward compatible: one nullable column, no default, no data
-- change. The v2 apply stores, per converted field, the record's guarded
-- columns at the moment of the write (dates, completion, manual override
-- flags, cost snapshot, updatedAt — never the converted durations). The v2
-- rollback restores a value only when every one of them is still identical,
-- so it can never overwrite a later legitimate change, whether or not that
-- change also moved updatedAt. v1 ledger rows keep NULL; the v1 tool never
-- reads or writes this column.

-- AlterTable
ALTER TABLE "DurationBackfillChange" ADD COLUMN "recordGuard" JSONB;
