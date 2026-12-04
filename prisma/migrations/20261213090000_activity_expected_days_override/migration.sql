-- Activity Expected Days manual override indicator.
--
-- Additive and backward compatible: one NOT NULL boolean with a constant
-- DEFAULT false (catalog-only on PostgreSQL 11+, no table rewrite). No
-- expectedDays value, date, cost or association is changed.
ALTER TABLE "ProjectActivity" ADD COLUMN IF NOT EXISTS "expectedDaysOverridden" BOOLEAN NOT NULL DEFAULT false;

-- Preserve current behaviour: an Activity under a request-origin Project
-- already kept its stored Expected Days as a MANUAL value across Expected
-- date changes (the former resolveActivityExpectedDays rule), so it is
-- marked overridden. Every other Activity stays automatic (false), exactly
-- as it already behaved.
UPDATE "ProjectActivity" a
SET "expectedDaysOverridden" = true
FROM "Project" p
WHERE a."projectId" = p."id"
  AND p."projectRequestId" IS NOT NULL
  AND a."expectedDaysOverridden" = false;
