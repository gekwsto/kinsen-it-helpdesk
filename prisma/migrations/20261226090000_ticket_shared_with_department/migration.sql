-- "Share with my department" now targets the requester's own Department.
-- Additive only: a nullable column, its foreign key and an index. No backfill:
-- existing shared tickets (shareWithDepartment = true) keep sharedWithDepartmentId
-- NULL and therefore keep their original destination-department visibility.

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN "sharedWithDepartmentId" TEXT;

-- CreateIndex
CREATE INDEX "Ticket_sharedWithDepartmentId_shareWithDepartment_idx" ON "Ticket"("sharedWithDepartmentId", "shareWithDepartment");

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_sharedWithDepartmentId_fkey" FOREIGN KEY ("sharedWithDepartmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
