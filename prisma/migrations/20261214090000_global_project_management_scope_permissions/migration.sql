-- Global Project Management through dynamic RBAC: organization-wide ACCESS
-- SCOPE permissions (see lib/global-scope-permissions.ts).
--
--   project.scope.all         Projects in every Department/Company, for the
--                             project.* action keys the SAME global role holds
--   activity.scope.all        Activities (and Resource Planning) likewise
--   projectRequest.scope.all  read every Project Request (approval still
--                             requires projectRequest.approve)
--
-- Scope never grants an action on its own. GLOBAL-role-only (enforced by the
-- permission-grant route); a DepartmentMembership can never carry them.
--
-- Catalogue rows only. Granted to ADMIN alone (cosmetic: ADMIN bypasses
-- hasPermission, and already sees every Department; keeps the /admin/roles
-- matrix consistent). No other built-in role or custom role is granted
-- anything, so no existing user gains access. Idempotent.

INSERT INTO "Permission" ("id", "key", "description", "module", "createdAt", "updatedAt")
VALUES
(gen_random_uuid()::text, 'project.scope.all', 'All Departments & Companies (Projects scope) — lets this global role use its own Project permissions (view, create, edit, delete) in every Department without membership. Grants no action by itself.', 'projects', now(), now()),
(gen_random_uuid()::text, 'activity.scope.all', 'All Departments & Companies (Activities scope) — lets this global role use its own Activity permissions (view, create, edit, delete, assign, dependencies, Resource Planning) in every Department without membership. Grants no action by itself.', 'activities', now(), now()),
(gen_random_uuid()::text, 'projectRequest.scope.all', 'All Departments & Companies (Project Requests scope) — read every Project Request (list, history, details) across all Departments. Approval, rejection and Project creation still require Final Approval.', 'projectRequests', now(), now())
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleKey", "permissionId", "createdAt")
SELECT 'ADMIN', p."id", now()
FROM "Permission" p
WHERE p."key" IN ('project.scope.all', 'activity.scope.all', 'projectRequest.scope.all')
ON CONFLICT ("roleKey", "permissionId") DO NOTHING;
