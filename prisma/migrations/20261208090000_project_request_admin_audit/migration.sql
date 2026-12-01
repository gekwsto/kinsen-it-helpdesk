-- CreateEnum
CREATE TYPE "ProjectRequestAuditAction" AS ENUM ('DETAILS_EDITED', 'INTERMEDIATE_APPROVERS_REASSIGNED', 'INTERMEDIATE_OVERRIDE_APPROVED', 'INTERMEDIATE_OVERRIDE_REJECTED', 'INTERMEDIATE_SKIPPED', 'FINAL_SKIPPED');

-- AlterEnum
ALTER TYPE "IntermediateApprovalSkipReason" ADD VALUE 'ADMIN_OVERRIDE';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "IntermediateApprovalStatus" ADD VALUE 'REMOVED';
ALTER TYPE "IntermediateApprovalStatus" ADD VALUE 'OVERRIDDEN';

-- CreateTable
CREATE TABLE "ProjectRequestAuditEvent" (
    "id" TEXT NOT NULL,
    "projectRequestId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" "ProjectRequestAuditAction" NOT NULL,
    "reason" TEXT NOT NULL,
    "previousState" JSONB NOT NULL,
    "resultingState" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectRequestAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProjectRequestAuditEvent_projectRequestId_createdAt_idx" ON "ProjectRequestAuditEvent"("projectRequestId", "createdAt");

-- CreateIndex
CREATE INDEX "ProjectRequestAuditEvent_actorId_idx" ON "ProjectRequestAuditEvent"("actorId");

-- AddForeignKey
ALTER TABLE "ProjectRequestAuditEvent" ADD CONSTRAINT "ProjectRequestAuditEvent_projectRequestId_fkey" FOREIGN KEY ("projectRequestId") REFERENCES "ProjectRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectRequestAuditEvent" ADD CONSTRAINT "ProjectRequestAuditEvent_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

