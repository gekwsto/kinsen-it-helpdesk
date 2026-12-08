-- Working-days v2 backfill audit (scripts/working-days-v2-backfill/).
--
-- Additive and backward compatible: nullable columns only, no defaults, no
-- data change. Existing v1 ledger rows (kind "working-days-v1") keep NULL in
-- every new column, and the frozen v1 tool never reads or writes them.

-- AlterTable
ALTER TABLE "DurationBackfillRun"
  ADD COLUMN "planFingerprint" TEXT,
  ADD COLUMN "calendarFingerprint" TEXT;

-- AlterTable
ALTER TABLE "DurationBackfillChange"
  ADD COLUMN "recordUpdatedAt" TIMESTAMP(3),
  ADD COLUMN "evidence" TEXT,
  ADD COLUMN "unitCost" DECIMAL(10,2),
  ADD COLUMN "oldCost" DECIMAL(14,2),
  ADD COLUMN "newCost" DECIMAL(14,2);
