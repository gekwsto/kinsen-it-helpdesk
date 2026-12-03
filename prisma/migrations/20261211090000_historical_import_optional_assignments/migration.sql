-- Historical import (2026-12 batch): optional organisational assignments for
-- HISTORICAL_IMPORT records ONLY. Every STANDARD record keeps its existing
-- rules, now also enforced by the database.
--
--   1. ProjectRequest.departmentId becomes nullable, guarded by a CHECK:
--      only source = 'HISTORICAL_IMPORT' may have no target department.
--   2. The multi-workspace integrity trigger allows a Project to have ZERO
--      implementation Workspaces only when it is linked to a HISTORICAL_IMPORT
--      ProjectRequest. Every other Project still needs >= 1, and the
--      Activity ⊆ Project rule is unchanged (so no Activity can exist on a
--      Workspace-less Project).
--
-- No data is changed. Additive and backward compatible: the running
-- application never writes NULL / empty sets on STANDARD records, and the
-- CHECK is satisfied by every existing row (all have a department today).
-- Idempotent.

-- ── 1. ProjectRequest.departmentId ──
ALTER TABLE "ProjectRequest" ALTER COLUMN "departmentId" DROP NOT NULL;

DO $hi$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProjectRequest_departmentId_required_unless_historical') THEN
    ALTER TABLE "ProjectRequest"
      ADD CONSTRAINT "ProjectRequest_departmentId_required_unless_historical"
      CHECK ("source" = 'HISTORICAL_IMPORT' OR "departmentId" IS NOT NULL);
  END IF;
END
$hi$;

-- ── 2. Workspace-less Projects: historical imports only ──
CREATE OR REPLACE FUNCTION "mw_assert_project_workspaces"(p_project_id text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF p_project_id IS NULL THEN RETURN; END IF;
  PERFORM 1 FROM "Project" WHERE id = p_project_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF; -- deleted in this transaction
  IF NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" WHERE "projectId" = p_project_id)
     AND NOT EXISTS (
       SELECT 1 FROM "Project" p JOIN "ProjectRequest" r ON r.id = p."projectRequestId"
       WHERE p.id = p_project_id AND r."source" = 'HISTORICAL_IMPORT'
     ) THEN
    RAISE EXCEPTION 'Project % must have at least one implementation Workspace', p_project_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'project_implementation_workspace_required';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId"
    WHERE a."projectId" = p_project_id
      AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = p_project_id AND pw."departmentId" = w."departmentId")
  ) THEN
    RAISE EXCEPTION 'An Activity of Project % is implemented by a Workspace that is not one of the Project''s Workspaces', p_project_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'activity_workspaces_subset_of_project';
  END IF;
END
$fn$;
