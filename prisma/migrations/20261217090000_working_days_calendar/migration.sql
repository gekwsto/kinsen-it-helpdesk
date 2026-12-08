-- Working Days Calendar: holidays excluded from every working-day duration
-- (lib/date-only.ts). One application-wide default calendar — Greece ("GR").
-- Additive only: no existing table or row is changed. Stored Project /
-- Activity durations are NOT recalculated (see the dry-run report tool,
-- scripts/working-days-inclusive-dry-run.ts).

-- CreateTable
CREATE TABLE "WorkingCalendar" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkingCalendar_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkingCalendarHoliday" (
    "id" TEXT NOT NULL,
    "calendarId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "name" TEXT NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkingCalendarHoliday_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkingCalendar_code_key" ON "WorkingCalendar"("code");

-- CreateIndex
CREATE INDEX "WorkingCalendarHoliday_calendarId_isActive_idx" ON "WorkingCalendarHoliday"("calendarId", "isActive");

-- CreateIndex
CREATE UNIQUE INDEX "WorkingCalendarHoliday_calendarId_date_key" ON "WorkingCalendarHoliday"("calendarId", "date");

-- AddForeignKey
ALTER TABLE "WorkingCalendarHoliday" ADD CONSTRAINT "WorkingCalendarHoliday_calendarId_fkey" FOREIGN KEY ("calendarId") REFERENCES "WorkingCalendar"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- At most one default calendar.
CREATE UNIQUE INDEX "WorkingCalendar_single_default_key" ON "WorkingCalendar"("isDefault") WHERE "isDefault";

-- Seed (idempotent): the default Greek calendar and its 2026–2027 holidays.
-- Weekend holidays are stored as listed but never count twice (they are
-- weekend days); no holiday is transferred automatically. The transferred
-- 2027 Labour Day is pending official confirmation and deliberately absent.
INSERT INTO "WorkingCalendar" ("id", "code", "name", "isDefault", "createdAt", "updatedAt")
VALUES ('working_calendar_gr', 'GR', 'Greece', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "WorkingCalendarHoliday" ("id", "calendarId", "date", "name", "isActive", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, c."id", h.d::date, h.n, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "WorkingCalendar" c
CROSS JOIN (VALUES
  ('2026-01-01', 'New Year''s Day'),
  ('2026-01-06', 'Epiphany'),
  ('2026-02-23', 'Clean Monday'),
  ('2026-03-25', 'Independence Day'),
  ('2026-04-10', 'Good Friday'),
  ('2026-04-12', 'Easter Sunday'),
  ('2026-04-13', 'Easter Monday'),
  ('2026-05-01', 'Labour Day'),
  ('2026-06-01', 'Holy Spirit Monday'),
  ('2026-08-15', 'Assumption Day'),
  ('2026-10-28', 'Ohi Day'),
  ('2026-12-25', 'Christmas Day'),
  ('2026-12-26', 'Second Day of Christmas'),
  ('2027-01-01', 'New Year''s Day'),
  ('2027-01-06', 'Epiphany'),
  ('2027-03-15', 'Clean Monday'),
  ('2027-03-25', 'Independence Day'),
  ('2027-04-30', 'Good Friday'),
  ('2027-05-01', 'Labour Day'),
  ('2027-05-02', 'Easter Sunday'),
  ('2027-05-03', 'Easter Monday'),
  ('2027-06-21', 'Holy Spirit Monday'),
  ('2027-08-15', 'Assumption Day'),
  ('2027-10-28', 'Ohi Day'),
  ('2027-12-25', 'Christmas Day'),
  ('2027-12-26', 'Second Day of Christmas')
) AS h(d, n)
WHERE c."code" = 'GR'
ON CONFLICT ("calendarId", "date") DO NOTHING;
