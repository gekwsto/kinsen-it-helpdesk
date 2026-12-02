-- Multi-Workspace architecture (Projects & Activities) + global lifecycle
-- configuration. ONE atomic DO block: either everything below commits or
-- nothing does, and every step is idempotent (safe to re-run after a fix).
--
--  1. Schema: ProjectImplementationWorkspace, ActivityImplementationWorkspace,
--     WorkspaceAssignmentAuditEvent, GlobalActivityStatusConfig,
--     GlobalActivityPriorityConfig, GlobalProjectStatusConfig.
--  2. Global configuration seeded with the confirmed production values
--     (existing rows are never overwritten).
--  3. Legacy NULL departmentId: resolved to the legacy default Department
--     (slug 'it') ONLY if NULL records exist; if they do and it doesn't exist,
--     the migration fails with a diagnostic (no Department is created).
--  4. Historical progress snapshot: each Activity's currently displayed
--     progress (its Department's enabled progress mapping for its status) is
--     written to ProjectActivity.progress — done once, when the global status
--     table is first created; later global edits never recalculate it.
--  5. Backfill: one implementation Workspace per Project/Activity = its own
--     departmentId (+ its business Sub-department when that Sub-department
--     belongs to the same Department). Business values are untouched.
--  6. Reconciliation: an Activity whose Department is not among its parent
--     Project's Workspaces gets that Workspace ADDED to the Project (Activity
--     untouched), with a WorkspaceAssignmentAuditEvent.
--  7. Integrity checks — any violation aborts (and rolls back) the block.
DO $mw$
DECLARE
  v_fresh_global boolean := to_regclass('"GlobalActivityStatusConfig"') IS NULL;
  v_legacy text;
  v_null_projects int; v_null_activities int;
  v_progress_snapshot int := 0; v_progress_gaps int := 0;
  v_invalid_project_subdept int; v_invalid_activity_subdept int;
  v_proj_assoc int; v_act_assoc int; v_reconciled int := 0;
  v_bad int; r record;
BEGIN
  -- ── 1. Schema ──
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WorkspaceAuditEntityType') THEN
    CREATE TYPE "WorkspaceAuditEntityType" AS ENUM ('PROJECT', 'ACTIVITY');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'WorkspaceAuditAction') THEN
    CREATE TYPE "WorkspaceAuditAction" AS ENUM ('WORKSPACES_INITIALIZED', 'WORKSPACE_ADDED', 'WORKSPACE_REMOVED', 'IMPLEMENTATION_SUBDEPARTMENT_CHANGED', 'BUSINESS_DEPARTMENT_CHANGED', 'BUSINESS_SUBDEPARTMENT_CHANGED', 'MIGRATION_RECONCILIATION');
  END IF;
  CREATE TABLE IF NOT EXISTS "ProjectImplementationWorkspace" (
    "projectId" TEXT NOT NULL, "departmentId" TEXT NOT NULL, "subDepartmentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdById" TEXT,
    CONSTRAINT "ProjectImplementationWorkspace_pkey" PRIMARY KEY ("projectId","departmentId"));
  CREATE TABLE IF NOT EXISTS "ActivityImplementationWorkspace" (
    "activityId" TEXT NOT NULL, "departmentId" TEXT NOT NULL, "subDepartmentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdById" TEXT,
    CONSTRAINT "ActivityImplementationWorkspace_pkey" PRIMARY KEY ("activityId","departmentId"));
  CREATE TABLE IF NOT EXISTS "WorkspaceAssignmentAuditEvent" (
    "id" TEXT NOT NULL, "entityType" "WorkspaceAuditEntityType" NOT NULL, "entityId" TEXT NOT NULL,
    "entityLabel" TEXT NOT NULL, "action" "WorkspaceAuditAction" NOT NULL, "actorId" TEXT, "actorLabel" TEXT,
    "reason" TEXT, "previousState" JSONB NOT NULL, "resultingState" JSONB NOT NULL, "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WorkspaceAssignmentAuditEvent_pkey" PRIMARY KEY ("id"));
  CREATE TABLE IF NOT EXISTS "GlobalActivityStatusConfig" (
    "id" TEXT NOT NULL, "status" "ActivityStatus" NOT NULL, "label" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT '#94a3b8', "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true, "isTerminal" BOOLEAN NOT NULL, "progressPercent" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GlobalActivityStatusConfig_pkey" PRIMARY KEY ("id"));
  CREATE TABLE IF NOT EXISTS "GlobalActivityPriorityConfig" (
    "id" TEXT NOT NULL, "priority" "ActivityPriority" NOT NULL, "sortOrder" INTEGER NOT NULL,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GlobalActivityPriorityConfig_pkey" PRIMARY KEY ("id"));
  CREATE TABLE IF NOT EXISTS "GlobalProjectStatusConfig" (
    "id" TEXT NOT NULL, "status" "ProjectStatus" NOT NULL, "isTerminal" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GlobalProjectStatusConfig_pkey" PRIMARY KEY ("id"));

  CREATE INDEX IF NOT EXISTS "ProjectImplementationWorkspace_departmentId_idx" ON "ProjectImplementationWorkspace"("departmentId");
  CREATE INDEX IF NOT EXISTS "ProjectImplementationWorkspace_subDepartmentId_idx" ON "ProjectImplementationWorkspace"("subDepartmentId");
  CREATE INDEX IF NOT EXISTS "ActivityImplementationWorkspace_departmentId_idx" ON "ActivityImplementationWorkspace"("departmentId");
  CREATE INDEX IF NOT EXISTS "ActivityImplementationWorkspace_subDepartmentId_idx" ON "ActivityImplementationWorkspace"("subDepartmentId");
  CREATE INDEX IF NOT EXISTS "WorkspaceAssignmentAuditEvent_entityType_entityId_createdAt_idx" ON "WorkspaceAssignmentAuditEvent"("entityType", "entityId", "createdAt");
  CREATE INDEX IF NOT EXISTS "WorkspaceAssignmentAuditEvent_actorId_idx" ON "WorkspaceAssignmentAuditEvent"("actorId");
  CREATE UNIQUE INDEX IF NOT EXISTS "GlobalActivityStatusConfig_status_key" ON "GlobalActivityStatusConfig"("status");
  CREATE UNIQUE INDEX IF NOT EXISTS "GlobalActivityPriorityConfig_priority_key" ON "GlobalActivityPriorityConfig"("priority");
  CREATE UNIQUE INDEX IF NOT EXISTS "GlobalProjectStatusConfig_status_key" ON "GlobalProjectStatusConfig"("status");

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ProjectImplementationWorkspace_projectId_fkey') THEN
    ALTER TABLE "ProjectImplementationWorkspace" ADD CONSTRAINT "ProjectImplementationWorkspace_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    ALTER TABLE "ProjectImplementationWorkspace" ADD CONSTRAINT "ProjectImplementationWorkspace_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "ProjectImplementationWorkspace" ADD CONSTRAINT "ProjectImplementationWorkspace_subDepartmentId_fkey" FOREIGN KEY ("subDepartmentId") REFERENCES "SubDepartment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    ALTER TABLE "ProjectImplementationWorkspace" ADD CONSTRAINT "ProjectImplementationWorkspace_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ActivityImplementationWorkspace_activityId_fkey') THEN
    ALTER TABLE "ActivityImplementationWorkspace" ADD CONSTRAINT "ActivityImplementationWorkspace_activityId_fkey" FOREIGN KEY ("activityId") REFERENCES "ProjectActivity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    ALTER TABLE "ActivityImplementationWorkspace" ADD CONSTRAINT "ActivityImplementationWorkspace_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    ALTER TABLE "ActivityImplementationWorkspace" ADD CONSTRAINT "ActivityImplementationWorkspace_subDepartmentId_fkey" FOREIGN KEY ("subDepartmentId") REFERENCES "SubDepartment"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    ALTER TABLE "ActivityImplementationWorkspace" ADD CONSTRAINT "ActivityImplementationWorkspace_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  -- ── 2. Global configuration (confirmed production values; never overwrites) ──
  INSERT INTO "GlobalActivityStatusConfig" ("id","status","label","color","sortOrder","isEnabled","isTerminal","progressPercent","updatedAt") VALUES
    ('gasc_TODO','TODO','To Do','#94a3b8',0,true,false,0,now()),
    ('gasc_IN_PROGRESS','IN_PROGRESS','In Progress','#f59e0b',1,true,false,50,now()),
    ('gasc_ON_HOLD','ON_HOLD','On Hold','#fb923c',2,true,false,50,now()),
    ('gasc_BLOCKED','BLOCKED','Blocked','#ef4444',3,true,false,50,now()),
    ('gasc_COMPLETED','COMPLETED','Completed','#10b981',4,true,true,100,now()),
    ('gasc_CANCELLED','CANCELLED','Cancelled','#d1d5db',5,true,true,0,now())
  ON CONFLICT ("status") DO NOTHING;
  INSERT INTO "GlobalActivityPriorityConfig" ("id","priority","sortOrder","isEnabled","updatedAt") VALUES
    ('gapc_URGENT','URGENT',0,true,now()), ('gapc_HIGH','HIGH',1,true,now()),
    ('gapc_MEDIUM','MEDIUM',2,true,now()), ('gapc_LOW','LOW',3,true,now())
  ON CONFLICT ("priority") DO NOTHING;
  INSERT INTO "GlobalProjectStatusConfig" ("id","status","isTerminal","updatedAt") VALUES
    ('gpsc_PLANNING','PLANNING',false,now()), ('gpsc_IN_PROGRESS','IN_PROGRESS',false,now()),
    ('gpsc_ON_HOLD','ON_HOLD',false,now()), ('gpsc_COMPLETED','COMPLETED',true,now()), ('gpsc_CANCELLED','CANCELLED',true,now())
  ON CONFLICT ("status") DO NOTHING;

  -- ── 3. Legacy NULL departmentId (only if any exist) ──
  SELECT count(*) INTO v_null_projects FROM "Project" WHERE "departmentId" IS NULL;
  SELECT count(*) INTO v_null_activities FROM "ProjectActivity" WHERE "departmentId" IS NULL;
  IF v_null_projects > 0 OR v_null_activities > 0 THEN
    SELECT id INTO v_legacy FROM "Department" WHERE slug = 'it';
    IF v_legacy IS NULL THEN
      RAISE EXCEPTION 'multi-workspace migration aborted: % Project(s) and % Activity(ies) have a NULL departmentId, but the legacy default Department (slug "it") does not exist, so they cannot be resolved unambiguously. Assign their Department first; no Department is created automatically.', v_null_projects, v_null_activities;
    END IF;
  END IF;

  -- ── 4. Historical progress snapshot (once, before the switch to global) ──
  IF v_fresh_global THEN
    UPDATE "ProjectActivity" a SET "progress" = c."progressPercent"
    FROM "ActivityProgressConfig" c
    WHERE c."departmentId" = COALESCE(a."departmentId", v_legacy) AND c."status" = a."status" AND c."isEnabled" AND a."progress" <> c."progressPercent";
    GET DIAGNOSTICS v_progress_snapshot = ROW_COUNT;
    SELECT count(*) INTO v_progress_gaps FROM "ProjectActivity" a
    WHERE NOT EXISTS (SELECT 1 FROM "ActivityProgressConfig" c WHERE c."departmentId" = COALESCE(a."departmentId", v_legacy) AND c."status" = a."status" AND c."isEnabled");
  END IF;

  IF v_legacy IS NOT NULL THEN
    UPDATE "Project" SET "departmentId" = v_legacy WHERE "departmentId" IS NULL;
    UPDATE "ProjectActivity" SET "departmentId" = v_legacy WHERE "departmentId" IS NULL;
  END IF;

  -- ── 5. Sub-department validation + backfill ──
  SELECT count(*) INTO v_invalid_project_subdept FROM "Project" p JOIN "SubDepartment" s ON s.id = p."subDepartmentId" WHERE s."departmentId" <> p."departmentId";
  SELECT count(*) INTO v_invalid_activity_subdept FROM "ProjectActivity" a JOIN "SubDepartment" s ON s.id = a."subDepartmentId" WHERE s."departmentId" <> a."departmentId";

  INSERT INTO "ProjectImplementationWorkspace" ("projectId","departmentId","subDepartmentId")
  SELECT p.id, p."departmentId", CASE WHEN s."departmentId" = p."departmentId" THEN p."subDepartmentId" END
  FROM "Project" p LEFT JOIN "SubDepartment" s ON s.id = p."subDepartmentId"
  WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id)
  ON CONFLICT DO NOTHING;
  INSERT INTO "ActivityImplementationWorkspace" ("activityId","departmentId","subDepartmentId")
  SELECT a.id, a."departmentId", CASE WHEN s."departmentId" = a."departmentId" THEN a."subDepartmentId" END
  FROM "ProjectActivity" a LEFT JOIN "SubDepartment" s ON s.id = a."subDepartmentId"
  WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = a.id)
  ON CONFLICT DO NOTHING;

  -- ── 6. Reconciliation: Activity Workspace not among its Project's ──
  FOR r IN
    SELECT DISTINCT a."projectId" AS project_id, w."departmentId" AS department_id, p.title AS project_title,
           array_agg(a.id) OVER (PARTITION BY a."projectId", w."departmentId") AS activity_ids
    FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId" JOIN "Project" p ON p.id = a."projectId"
    WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = a."projectId" AND pw."departmentId" = w."departmentId")
  LOOP
    INSERT INTO "WorkspaceAssignmentAuditEvent" ("id","entityType","entityId","entityLabel","action","actorId","actorLabel","reason","previousState","resultingState","metadata")
    VALUES (
      'wsa_mig_' || md5(r.project_id || ':' || r.department_id),
      'PROJECT', r.project_id, r.project_title, 'MIGRATION_RECONCILIATION', NULL, 'system (multi-workspace migration)',
      'Historical Activity Department not among its parent Project''s Workspaces: Workspace added to the Project; Activity unchanged.',
      jsonb_build_object('implementationWorkspaces', (SELECT coalesce(jsonb_agg(pw."departmentId"), '[]'::jsonb) FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = r.project_id)),
      jsonb_build_object('implementationWorkspaces', (SELECT coalesce(jsonb_agg(pw."departmentId"), '[]'::jsonb) FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = r.project_id) || to_jsonb(r.department_id)),
      jsonb_build_object('addedWorkspace', r.department_id, 'activityIds', to_jsonb(r.activity_ids)))
    ON CONFLICT ("id") DO NOTHING;
    INSERT INTO "ProjectImplementationWorkspace" ("projectId","departmentId") VALUES (r.project_id, r.department_id) ON CONFLICT DO NOTHING;
    v_reconciled := v_reconciled + 1;
  END LOOP;

  -- ── 7. Integrity checks ──
  SELECT count(*) INTO v_bad FROM "Project" p WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id);
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace migration aborted: % Project(s) without an implementation Workspace', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM "ProjectActivity" a WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = a.id);
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace migration aborted: % Activity(ies) without an implementation Workspace', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId"
    WHERE a."projectId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = a."projectId" AND pw."departmentId" = w."departmentId");
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace migration aborted: % Activity Workspace(s) outside their Project''s Workspaces', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM "Project" WHERE "departmentId" IS NULL;
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace migration aborted: % Project(s) still without Department Belongs to', v_bad; END IF;
  SELECT count(*) INTO v_bad FROM "ProjectActivity" WHERE "departmentId" IS NULL;
  IF v_bad > 0 THEN RAISE EXCEPTION 'multi-workspace migration aborted: % Activity(ies) still without Department Belongs to', v_bad; END IF;

  SELECT count(*) INTO v_proj_assoc FROM "ProjectImplementationWorkspace";
  SELECT count(*) INTO v_act_assoc FROM "ActivityImplementationWorkspace";
  RAISE NOTICE 'multi-workspace migration: legacy NULLs resolved (projects %, activities %); progress snapshot rows changed %, rows without an enabled mapping (stored value kept) %; invalid business sub-departments (kept, not copied) projects % activities %; associations projects % activities %; reconciled Project Workspaces %',
    v_null_projects, v_null_activities, v_progress_snapshot, v_progress_gaps, v_invalid_project_subdept, v_invalid_activity_subdept, v_proj_assoc, v_act_assoc, v_reconciled;
END
$mw$;
