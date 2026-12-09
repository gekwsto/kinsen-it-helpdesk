-- Out of Office auditability: who created / last updated each entry.
-- Additive and non-destructive: two NULLABLE columns on "OutOfOfficeEntry"
-- only. Existing rows keep every value; their actors stay NULL (unknown —
-- not guessed). ON DELETE SET NULL: deleting an actor never deletes another
-- user's absence (the owner relation, "userId", still cascades).

-- AlterTable
ALTER TABLE "OutOfOfficeEntry" ADD COLUMN "createdById" TEXT,
ADD COLUMN "updatedById" TEXT;

-- CreateIndex
CREATE INDEX "OutOfOfficeEntry_createdById_idx" ON "OutOfOfficeEntry"("createdById");

-- CreateIndex
CREATE INDEX "OutOfOfficeEntry_updatedById_idx" ON "OutOfOfficeEntry"("updatedById");

-- AddForeignKey
ALTER TABLE "OutOfOfficeEntry" ADD CONSTRAINT "OutOfOfficeEntry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OutOfOfficeEntry" ADD CONSTRAINT "OutOfOfficeEntry_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
