-- Multi-Workspace: DATABASE-LEVEL integrity protection (deferred constraint
-- triggers). Enforced at TRANSACTION COMMIT, independently of the
-- application version that writes:
--
--   1. Every existing Project has >= 1 ProjectImplementationWorkspace.
--   2. Every existing Activity has >= 1 ActivityImplementationWorkspace.
--   3. An Activity's Workspaces are a subset of its parent Project's.
--
-- Why DEFERRED constraint triggers: a Project/Activity row and its
-- association rows are written by separate statements of ONE transaction;
-- an immediate check would reject the entity before its associations exist.
-- Checks run at commit against the transaction's final state, so valid
-- transactional creation / Workspace replacement passes, while a writer that
-- never creates associations (e.g. an old application instance) cannot
-- commit.
--
-- Deletion: when the Project/Activity no longer exists at commit, its checks
-- are skipped — cascade-deleted associations never block a legitimate delete.
-- Inactive Departments are NOT consulted: historical associations to
-- inactive Departments remain valid (activeness is an application rule for
-- NEW associations only).
--
-- Concurrency (READ COMMITTED, the application's isolation level): every
-- check first locks the parent Project row (FOR NO KEY UPDATE — conflicts
-- with the application's FOR UPDATE and with other checks, but not with
-- foreign-key KEY SHARE locks), then the Activity row, in that fixed order,
-- and only then reads the associations. Each statement in the function takes
-- a fresh snapshot after the lock is granted, so a concurrent transaction
-- that committed a conflicting change first is always seen. Under
-- REPEATABLE READ / SERIALIZABLE the same lock raises a serialization
-- failure instead of validating against a stale snapshot (fails safe).
--
-- No default Workspace is ever created; a violation simply aborts the
-- transaction with SQLSTATE 23514 (check_violation) and a named constraint.
-- Idempotent; refuses to install while existing data violates an invariant.

DO $mwi$
DECLARE v_bad int;
BEGIN
  SELECT count(*) INTO v_bad FROM "Project" p WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id);
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace integrity: % Project(s) without an implementation Workspace — fix the data before installing the constraints', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM "ProjectActivity" a WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = a.id);
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace integrity: % Activity(ies) without an implementation Workspace — fix the data before installing the constraints', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId"
    WHERE a."projectId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = a."projectId" AND pw."departmentId" = w."departmentId");
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace integrity: % Activity Workspace(s) outside their Project''s Workspaces — fix the data before installing the constraints', v_bad; END IF;
END
$mwi$;

CREATE OR REPLACE FUNCTION "mw_assert_project_workspaces"(p_project_id text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF p_project_id IS NULL THEN RETURN; END IF;
  PERFORM 1 FROM "Project" WHERE id = p_project_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF; -- deleted in this transaction
  IF NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" WHERE "projectId" = p_project_id) THEN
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
  IF v_project IS NOT NULL AND EXISTS (
    SELECT 1 FROM "ActivityImplementationWorkspace" w
    WHERE w."activityId" = p_activity_id
      AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = v_project AND pw."departmentId" = w."departmentId")
  ) THEN
    RAISE EXCEPTION 'Activity % is implemented by a Workspace that is not one of its Project''s Workspaces', p_activity_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'activity_workspaces_subset_of_project';
  END IF;
END
$fn$;

CREATE OR REPLACE FUNCTION "mw_trg_project"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM "mw_assert_project_workspaces"(NEW.id);
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION "mw_trg_project_workspace"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM "mw_assert_project_workspaces"(OLD."projectId");
  IF TG_OP = 'UPDATE' AND NEW."projectId" IS DISTINCT FROM OLD."projectId" THEN
    PERFORM "mw_assert_project_workspaces"(NEW."projectId");
  END IF;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION "mw_trg_activity"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  PERFORM "mw_assert_activity_workspaces"(NEW.id);
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION "mw_trg_activity_workspace"() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN PERFORM "mw_assert_activity_workspaces"(OLD."activityId"); END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND (TG_OP = 'INSERT' OR NEW."activityId" IS DISTINCT FROM OLD."activityId") THEN
    PERFORM "mw_assert_activity_workspaces"(NEW."activityId");
  END IF;
  RETURN NULL;
END
$fn$;

DROP TRIGGER IF EXISTS "mw_project_requires_workspace" ON "Project";
CREATE CONSTRAINT TRIGGER "mw_project_requires_workspace"
  AFTER INSERT ON "Project" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "mw_trg_project"();

DROP TRIGGER IF EXISTS "mw_project_workspace_change" ON "ProjectImplementationWorkspace";
CREATE CONSTRAINT TRIGGER "mw_project_workspace_change"
  AFTER UPDATE OR DELETE ON "ProjectImplementationWorkspace" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "mw_trg_project_workspace"();

DROP TRIGGER IF EXISTS "mw_activity_requires_workspace" ON "ProjectActivity";
CREATE CONSTRAINT TRIGGER "mw_activity_requires_workspace"
  AFTER INSERT OR UPDATE OF "projectId" ON "ProjectActivity" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "mw_trg_activity"();

DROP TRIGGER IF EXISTS "mw_activity_workspace_change" ON "ActivityImplementationWorkspace";
CREATE CONSTRAINT TRIGGER "mw_activity_workspace_change"
  AFTER INSERT OR UPDATE OR DELETE ON "ActivityImplementationWorkspace" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "mw_trg_activity_workspace"();
