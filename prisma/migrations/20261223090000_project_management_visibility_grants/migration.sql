-- Department-scoped Project Management Visibility (owner-approved).
--
-- Additive only:
-- * ProjectManagementDepartmentGrant — user-specific, READ-ONLY visibility of
--   one Department's Projects/Activities through four independent
--   relationships. Effective only together with the matching permission
--   (lib/services/pm-visibility-service.ts). Never creates or changes a
--   DepartmentMembership; no grant rows are created for existing users.
-- * ProjectManagementGrantAuditEvent (+ enum) — audit trail of grant changes.
-- * Permissions project.view.belongsTo, project.view.implementedBy,
--   activity.view.belongsTo, activity.view.implementedBy: granted to the
--   ADMIN role row only (cosmetic — Role.ADMIN bypasses hasPermission). No
--   other built-in or custom role is touched. Idempotent.
-- No existing table, row, permission assignment, membership, Project or
-- Activity is modified.

-- CreateEnum
CREATE TYPE "ProjectManagementGrantAuditAction" AS ENUM ('CREATED', 'UPDATED', 'REMOVED');

-- CreateTable
CREATE TABLE "ProjectManagementDepartmentGrant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "viewProjectsBelongsTo" BOOLEAN NOT NULL DEFAULT false,
    "viewProjectsImplementedBy" BOOLEAN NOT NULL DEFAULT false,
    "viewActivitiesBelongsTo" BOOLEAN NOT NULL DEFAULT false,
    "viewActivitiesImplementedBy" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProjectManagementDepartmentGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProjectManagementGrantAuditEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userEmail" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "departmentName" TEXT NOT NULL,
    "action" "ProjectManagementGrantAuditAction" NOT NULL,
    "actorUserId" TEXT,
    "before" JSONB,
    "after" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProjectManagementGrantAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProjectManagementDepartmentGrant_departmentId_idx" ON "ProjectManagementDepartmentGrant"("departmentId");

-- CreateIndex
CREATE UNIQUE INDEX "ProjectManagementDepartmentGrant_userId_departmentId_key" ON "ProjectManagementDepartmentGrant"("userId", "departmentId");

-- CreateIndex
CREATE INDEX "ProjectManagementGrantAuditEvent_userId_createdAt_idx" ON "ProjectManagementGrantAuditEvent"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ProjectManagementGrantAuditEvent_departmentId_createdAt_idx" ON "ProjectManagementGrantAuditEvent"("departmentId", "createdAt");

-- AddForeignKey
ALTER TABLE "ProjectManagementDepartmentGrant" ADD CONSTRAINT "ProjectManagementDepartmentGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProjectManagementDepartmentGrant" ADD CONSTRAINT "ProjectManagementDepartmentGrant_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A stored grant always enables at least one relationship (an all-false
-- grant is removed instead) — backstop for the service-level rule.
ALTER TABLE "ProjectManagementDepartmentGrant" ADD CONSTRAINT "ProjectManagementDepartmentGrant_any_flag_check"
  CHECK ("viewProjectsBelongsTo" OR "viewProjectsImplementedBy" OR "viewActivitiesBelongsTo" OR "viewActivitiesImplementedBy");

INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'project.view.belongsTo', 'View Projects by Owning Department', 'projects', now(), now()),
(gen_random_uuid()::text, 'project.view.implementedBy', 'View Projects by Implementing Department', 'projects', now(), now()),
(gen_random_uuid()::text, 'activity.view.belongsTo', 'View Activities by Owning Department', 'activities', now(), now()),
(gen_random_uuid()::text, 'activity.view.implementedBy', 'View Activities by Implementing Department', 'activities', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" IN ('project.view.belongsTo', 'project.view.implementedBy', 'activity.view.belongsTo', 'activity.view.implementedBy')
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;
