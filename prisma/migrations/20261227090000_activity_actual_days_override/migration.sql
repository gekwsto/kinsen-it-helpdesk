-- Total Actual Days for every Activity (owner-approved 2026-12-23).
--
-- ProjectActivity.actualDays follows the same automatic/manual contract as
-- expectedDays: automatic = working days of the Activity's own startDate ->
-- dueDate (both inclusive, Mon-Fri, minus the default Working Days
-- Calendar's ACTIVE holidays); manual = an override kept across date changes.
--
-- Additive and conservative:
--  1. New indicator column (default automatic).
--  2. Every EXISTING non-null actualDays (computed at completion under the
--     old rule) becomes a MANUAL override with its value unchanged — so no
--     historical duration or Completed Activity Actual Cost changes.
--  3. Non-completed Activities with no stored value and a valid date range
--     get their automatic value (no Actual Cost: only COMPLETED counts).
--     Completed Activities with no stored value are left NULL on purpose —
--     filling them would CREATE historical Actual Cost; an authorized editor
--     can calculate ("Reset to calculated value") or override them later.
-- Never touches dates, status, completedAt, expectedDays, taskSubTypeCost or
-- updatedAt.

ALTER TABLE "ProjectActivity" ADD COLUMN "actualDaysOverridden" BOOLEAN NOT NULL DEFAULT false;

UPDATE "ProjectActivity"
SET "actualDaysOverridden" = true
WHERE "actualDays" IS NOT NULL;

UPDATE "ProjectActivity" AS a
SET "actualDays" = (
  SELECT COUNT(*)::int
  FROM generate_series(a."startDate"::date, a."dueDate"::date, INTERVAL '1 day') AS d(day)
  WHERE EXTRACT(ISODOW FROM d.day) < 6
    AND NOT EXISTS (
      SELECT 1
      FROM "WorkingCalendarHoliday" h
      JOIN "WorkingCalendar" c ON c."id" = h."calendarId"
      WHERE c."isDefault" = true AND h."isActive" = true AND h."date" = d.day::date
    )
)
WHERE a."actualDays" IS NULL
  AND a."actualDaysOverridden" = false
  AND a."status" <> 'COMPLETED'
  AND a."startDate" IS NOT NULL
  AND a."dueDate" IS NOT NULL
  AND a."startDate"::date <= a."dueDate"::date
  -- Fail closed like the application: no default calendar -> no calculation.
  AND EXISTS (SELECT 1 FROM "WorkingCalendar" WHERE "isDefault" = true);
