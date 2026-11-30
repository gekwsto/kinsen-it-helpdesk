-- Dedicated permission for Administration -> Project Parent (create / edit /
-- delete Project Parents and link / unlink Projects there). Replaces the
-- previous hardcoded Role.ADMIN check. GLOBAL-only (Project Parents are
-- global, never department-scoped) — same tier as projectExpenseType.manage.
--
-- Behavior-preserving: granted to ADMIN only (cosmetic — ADMIN bypasses
-- hasPermission — but keeps the /admin/roles matrix checked). No other role
-- or custom role is touched; administrators grant it via /admin/roles.
-- Idempotent (ON CONFLICT DO NOTHING).

INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'projectParent.manage', 'Create, edit, and delete Project Parents and link Projects to them', 'admin', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" = 'projectParent.manage'
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;
