-- Out of Office: a user's full-day absences (inclusive UTC date-only range),
-- shown only on Resource Planning. Additive only: one new table; no existing
-- table, column or row is changed.

-- CreateTable
CREATE TABLE "OutOfOfficeEntry" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutOfOfficeEntry_pkey" PRIMARY KEY ("id"),
    -- Inclusive range; a single day has startDate = endDate.
    CONSTRAINT "OutOfOfficeEntry_date_range_check" CHECK ("endDate" >= "startDate")
);

-- CreateIndex
CREATE INDEX "OutOfOfficeEntry_userId_startDate_endDate_idx" ON "OutOfOfficeEntry"("userId", "startDate", "endDate");

-- CreateIndex
CREATE INDEX "OutOfOfficeEntry_startDate_endDate_idx" ON "OutOfOfficeEntry"("startDate", "endDate");

-- AddForeignKey
ALTER TABLE "OutOfOfficeEntry" ADD CONSTRAINT "OutOfOfficeEntry_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
