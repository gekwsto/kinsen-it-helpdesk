-- Ticket Merge — direct-SQL integrity hardening (follow-up to
-- 20261222090000_ticket_merge; both are new in this release).
--
-- 1. ticket_merge_integrity reads the parent row FOR SHARE. The application
--    already locks every selected row (SELECT … FOR UPDATE) before
--    validating, so this only matters for concurrent writers that bypass
--    the service (direct SQL): without the lock, two transactions merging
--    A→B and B→A could each see the other row unmerged and both commit.
-- 2. ticket_status_system_guard also runs on INSERT: a system-managed status
--    can only ever be created closed, active and non-default (the merge
--    migration's backfill and ensureMergedStatusForDepartment already do).
--
-- Deletion of the system-managed Merged status is deliberately NOT blocked
-- by a trigger: every merged child references it through
-- Ticket_statusId_fkey (ON DELETE RESTRICT), so a status in use can never be
-- deleted by any path; an unused one is re-provisioned atomically inside the
-- next merge transaction (ensureMergedStatusForDepartment) and on department
-- provisioning. A delete trigger would add no integrity for merge
-- relationships while making the RESTRICT-ordered status→department cleanup
-- impossible.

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
      -- FOR SHARE: serializes against any concurrent writer of the parent row
      -- (another merge making it a child, a department move), so two
      -- direct-SQL transactions can never both pass these checks and commit
      -- a cycle, a chain or a cross-department pair (the loser re-reads the
      -- committed parent and is rejected, or deadlock detection aborts it).
      SELECT "id", "mergedIntoId", "departmentId" INTO parent_row FROM "Ticket" WHERE "id" = NEW."mergedIntoId" FOR SHARE;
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

CREATE OR REPLACE FUNCTION "ticket_status_system_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."systemKey" IS NOT NULL AND (NEW."isClosed" = false OR NEW."isActive" = false OR NEW."isDefault" = true) THEN
      RAISE EXCEPTION 'ticket_status_system_guard: a system-managed status must be created closed, active and non-default' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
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

DROP TRIGGER IF EXISTS "TicketStatus_system_guard" ON "TicketStatus";
CREATE TRIGGER "TicketStatus_system_guard"
BEFORE INSERT OR UPDATE ON "TicketStatus"
FOR EACH ROW EXECUTE FUNCTION "ticket_status_system_guard"();
