-- Department management permissions for Projects and Activities.
--
--   project.department.manage  (module projects)
--   activity.department.manage (module activities)
--
-- Each lets a user who is ALREADY authorized to edit the record (the
-- existing canEditProject / canEditActivity rules) change its "Department
-- Belongs to" and "Implemented by" assignments, to any active Department of
-- any Company, without destination membership / create rights. Neither key
-- grants read, edit, delete or any other access by itself. Grantable
-- globally or Department-scoped (evaluated at the record's own persisted
-- Departments).
--
-- Additive and behavior-preserving: granted to ADMIN only (cosmetic — ADMIN
-- bypasses hasPermission — but keeps the /admin/roles matrix checked). No
-- other built-in role or custom role is touched; the owner enables the keys
-- per role manually. Idempotent (ON CONFLICT DO NOTHING).

INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'project.department.manage', 'Manage Department Belongs to and Implemented by assignments for Projects the user is authorized to edit.', 'projects', now(), now()),
(gen_random_uuid()::text, 'activity.department.manage', 'Manage Department Belongs to and Implemented by assignments for Activities the user is authorized to edit.', 'activities', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" IN ('project.department.manage', 'activity.department.manage')
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;
