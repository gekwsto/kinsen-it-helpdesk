-- Independent Activity "Implemented by": an Activity's implementation
-- Workspaces are no longer required to be a subset of its parent Project's.
--
-- Removes ONLY invariant 3 ("activity_workspaces_subset_of_project") from the
-- deferred multi-workspace integrity triggers. Everything else is unchanged:
--   1. Every Project has >= 1 implementation Workspace (historical-import
--      exception kept, as in 20261211090000).
--   2. Every Activity has >= 1 implementation Workspace.
-- Lock order (Project row, then Activity row) is preserved so the remaining
-- checks keep their concurrency guarantees.
--
-- Only function bodies change; the triggers keep pointing at them. No data is
-- changed. Relaxing a constraint: every existing row stays valid. Idempotent.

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
END
$fn$;

CREATE OR REPLACE FUNCTION "mw_assert_activity_workspaces"(p_activity_id text) RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE v_project text; v_locked text; v_try int := 0;
BEGIN
  IF p_activity_id IS NULL THEN RETURN; END IF;
  LOOP
    SELECT "projectId" INTO v_project FROM "ProjectActivity" WHERE id = p_activity_id;
    IF NOT FOUND THEN RETURN; END IF; -- deleted in this transaction
    IF v_project IS NOT NULL THEN PERFORM 1 FROM "Project" WHERE id = v_project FOR NO KEY UPDATE; END IF;
    SELECT "projectId" INTO v_locked FROM "ProjectActivity" WHERE id = p_activity_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    EXIT WHEN v_locked IS NOT DISTINCT FROM v_project; -- the Project we locked is still its parent
    v_try := v_try + 1;
    IF v_try > 5 THEN
      RAISE EXCEPTION 'Activity % changed Project concurrently; retry', p_activity_id USING ERRCODE = 'serialization_failure';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" WHERE "activityId" = p_activity_id) THEN
    RAISE EXCEPTION 'Activity % must have at least one implementation Workspace', p_activity_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'activity_implementation_workspace_required';
  END IF;
END
$fn$;
