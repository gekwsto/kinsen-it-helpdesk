-- Dedicated permission for Administration -> Project Statuses (create / edit
-- / activate / deactivate / delete the configured Project Statuses).
-- Replaces the previous hardcoded Role.ADMIN check. GLOBAL-only: Project
-- Statuses are ONE global set shared by every Workspace (unlike Activity
-- Statuses, which are per-department), so a department-scoped grant would
-- let one department change every Workspace's statuses.
--
-- Behavior-preserving: granted to ADMIN only (cosmetic — ADMIN bypasses
-- hasPermission — but keeps the /admin/roles matrix checked); existing
-- Administrators keep access automatically. No other role or custom role is
-- touched. Idempotent (ON CONFLICT DO NOTHING).

INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'projectStatus.manage', 'Manage Project Statuses', 'projects', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" = 'projectStatus.manage'
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;
