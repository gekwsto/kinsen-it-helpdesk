-- Activity classification flags (Extra Requirement / Day-to-Day Task).
--
-- Additive and backward compatible: two NOT NULL booleans with a constant
-- DEFAULT false. On PostgreSQL 11+ this is a catalog-only change (no table
-- rewrite); every existing ProjectActivity reads false for both. No other
-- column, row, date, duration, cost or association is touched.
ALTER TABLE "ProjectActivity" ADD COLUMN IF NOT EXISTS "isExtraRequirement" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "ProjectActivity" ADD COLUMN IF NOT EXISTS "isDayToDayTask" BOOLEAN NOT NULL DEFAULT false;
