-- Ticket Merge + Create Tickets to Own Department (additive, production-safe).
--
-- * Ticket.mergedIntoId / mergedAt / mergedById: single-level parent-child
--   merge (lib/services/ticket-merge-service.ts). Every existing ticket keeps
--   NULLs — no backfill, no existing row is modified.
-- * TicketStatus.systemKey: stable identifier for system-managed statuses.
--   One "MERGED" status is provisioned for EVERY existing department (active
--   or not). An existing custom status that happens to be named "Merged" is
--   NEVER repurposed (its tickets/history keep their meaning) — the system
--   status is then named "Merged (System)" instead.
-- * New TicketHistoryType / notification-log enum values (additive).
-- * Permissions ticket.createOwnDepartment and ticket.merge: granted to the
--   ADMIN role row only (cosmetic — Role.ADMIN bypasses hasPermission). No
--   other built-in or custom role is touched. Idempotent.
-- * Integrity backstops (CHECKs + triggers) for the merge invariants and the
--   system status, on top of the server-side validation.
--
-- Note: enum values added here are not USED by any statement in this file
-- (PostgreSQL forbids using a value added in the same transaction).

-- AlterEnum
ALTER TYPE "EmailNotificationType" ADD VALUE IF NOT EXISTS 'MERGE_UPDATE';
ALTER TYPE "PushNotificationType" ADD VALUE IF NOT EXISTS 'MERGE_UPDATE';
ALTER TYPE "TicketHistoryType" ADD VALUE IF NOT EXISTS 'TICKET_MERGED';
ALTER TYPE "TicketHistoryType" ADD VALUE IF NOT EXISTS 'TICKETS_MERGED_IN';
ALTER TYPE "TicketHistoryType" ADD VALUE IF NOT EXISTS 'PARENT_LIFECYCLE_UPDATE';

-- AlterTable
ALTER TABLE "Ticket" ADD COLUMN "mergedAt" TIMESTAMP(3),
ADD COLUMN "mergedById" TEXT,
ADD COLUMN "mergedIntoId" TEXT;

ALTER TABLE "TicketStatus" ADD COLUMN "systemKey" TEXT;

-- CreateIndex
CREATE INDEX "Ticket_mergedIntoId_idx" ON "Ticket"("mergedIntoId");
CREATE INDEX "Ticket_mergedById_idx" ON "Ticket"("mergedById");
CREATE UNIQUE INDEX "TicketStatus_departmentId_systemKey_key" ON "TicketStatus"("departmentId", "systemKey");

-- AddForeignKey
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_mergedIntoId_fkey" FOREIGN KEY ("mergedIntoId") REFERENCES "Ticket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_mergedById_fkey" FOREIGN KEY ("mergedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Row-local merge invariants.
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_merge_not_self"
  CHECK ("mergedIntoId" IS NULL OR "mergedIntoId" <> "id");
ALTER TABLE "Ticket" ADD CONSTRAINT "Ticket_merge_fields_consistent"
  CHECK (("mergedIntoId" IS NULL) = ("mergedAt" IS NULL));

-- Provision the system-managed Merged status for every existing department.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "Department" d
    WHERE NOT EXISTS (SELECT 1 FROM "TicketStatus" s WHERE s."departmentId" = d."id" AND s."systemKey" = 'MERGED')
      AND EXISTS (SELECT 1 FROM "TicketStatus" s WHERE s."departmentId" = d."id" AND s."name" = 'Merged')
      AND EXISTS (SELECT 1 FROM "TicketStatus" s WHERE s."departmentId" = d."id" AND s."name" = 'Merged (System)')
  ) THEN
    RAISE EXCEPTION 'ticket_merge migration: a department already has custom statuses named both "Merged" and "Merged (System)" — rename one before deploying.';
  END IF;
END $$;

INSERT INTO "TicketStatus" ("id", "name", "color", "isDefault", "isClosed", "isActive", "order", "systemKey", "departmentId", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  CASE WHEN EXISTS (SELECT 1 FROM "TicketStatus" s WHERE s."departmentId" = d."id" AND s."name" = 'Merged')
       THEN 'Merged (System)' ELSE 'Merged' END,
  '#8B5CF6', false, true, true, 1000, 'MERGED', d."id", now(), now()
FROM "Department" d
WHERE NOT EXISTS (SELECT 1 FROM "TicketStatus" s WHERE s."departmentId" = d."id" AND s."systemKey" = 'MERGED');

-- Permissions (catalogue + cosmetic ADMIN grant only).
INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'ticket.createOwnDepartment', 'Create Tickets to Own Department', 'tickets', now(), now()),
(gen_random_uuid()::text, 'ticket.merge', 'Merge Tickets', 'tickets', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" IN ('ticket.createOwnDepartment', 'ticket.merge')
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;

-- Cross-row merge invariants (backstop for lib/services/ticket-merge-service.ts,
-- which validates the same rules with row locks held inside its transaction).
CREATE OR REPLACE FUNCTION "ticket_merge_integrity"() RETURNS trigger AS $$
DECLARE
  parent_row RECORD;
  merged_status_key TEXT;
BEGIN
  -- No unmerge and no re-parenting: once set, mergedIntoId is immutable.
  IF TG_OP = 'UPDATE' AND OLD."mergedIntoId" IS NOT NULL AND NEW."mergedIntoId" IS DISTINCT FROM OLD."mergedIntoId" THEN
    RAISE EXCEPTION 'ticket_merge_integrity: a merged ticket cannot be unmerged or re-parented' USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'INSERT'
     OR NEW."mergedIntoId" IS DISTINCT FROM OLD."mergedIntoId"
     OR NEW."departmentId" IS DISTINCT FROM OLD."departmentId"
     OR NEW."statusId" IS DISTINCT FROM OLD."statusId" THEN

    SELECT "systemKey" INTO merged_status_key FROM "TicketStatus" WHERE "id" = NEW."statusId";

    IF NEW."mergedIntoId" IS NOT NULL THEN
      SELECT "id", "mergedIntoId", "departmentId" INTO parent_row FROM "Ticket" WHERE "id" = NEW."mergedIntoId";
      IF parent_row."mergedIntoId" IS NOT NULL THEN
        RAISE EXCEPTION 'ticket_merge_integrity: the parent ticket is itself merged (nested merges are not allowed)' USING ERRCODE = 'check_violation';
      END IF;
      IF EXISTS (SELECT 1 FROM "Ticket" WHERE "mergedIntoId" = NEW."id") THEN
        RAISE EXCEPTION 'ticket_merge_integrity: a ticket with merged children cannot become a child' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."departmentId" IS NULL OR parent_row."departmentId" IS DISTINCT FROM NEW."departmentId" THEN
        RAISE EXCEPTION 'ticket_merge_integrity: parent and child must belong to the same department' USING ERRCODE = 'check_violation';
      END IF;
      IF merged_status_key IS DISTINCT FROM 'MERGED' THEN
        RAISE EXCEPTION 'ticket_merge_integrity: a merged child must keep the Merged status' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      IF merged_status_key = 'MERGED' THEN
        RAISE EXCEPTION 'ticket_merge_integrity: the Merged status can only be applied by the merge operation' USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    -- A parent's department cannot move away from its merged children.
    IF TG_OP = 'UPDATE' AND NEW."departmentId" IS DISTINCT FROM OLD."departmentId"
       AND EXISTS (SELECT 1 FROM "Ticket" WHERE "mergedIntoId" = NEW."id") THEN
      RAISE EXCEPTION 'ticket_merge_integrity: a parent ticket with merged children cannot change department' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "Ticket_merge_integrity"
BEFORE INSERT OR UPDATE ON "Ticket"
FOR EACH ROW EXECUTE FUNCTION "ticket_merge_integrity"();

-- The system-managed status keeps its semantics: it can never lose its key,
-- stop being closed, be deactivated, become the default or move department,
-- and an ordinary custom status can never be turned into a system one.
-- (Deletion is refused by DELETE /api/admin/statuses; tickets using it also
-- block deletion through the existing foreign key.)
CREATE OR REPLACE FUNCTION "ticket_status_system_guard"() RETURNS trigger AS $$
BEGIN
  IF OLD."systemKey" IS NULL AND NEW."systemKey" IS NOT NULL THEN
    RAISE EXCEPTION 'ticket_status_system_guard: an existing status cannot become system-managed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."systemKey" IS NOT NULL AND (
       NEW."systemKey" IS DISTINCT FROM OLD."systemKey"
       OR NEW."isClosed" = false
       OR NEW."isActive" = false
       OR NEW."isDefault" = true
       OR NEW."departmentId" IS DISTINCT FROM OLD."departmentId") THEN
    RAISE EXCEPTION 'ticket_status_system_guard: a system-managed status must stay closed, active, non-default and keep its key' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "TicketStatus_system_guard"
BEFORE UPDATE ON "TicketStatus"
FOR EACH ROW EXECUTE FUNCTION "ticket_status_system_guard"();
