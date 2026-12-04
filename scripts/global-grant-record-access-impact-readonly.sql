-- Read-only impact report for the APPROVED change (Option B): a plain global
-- action grant no longer authorizes Project / Activity records, Activity
-- dependencies or Project Request approval in every Department
-- (hasEffectiveEntityPermission / hasEffectiveProjectPermission). Cross-
-- Department access now needs the matching organization-wide scope key
-- (project.scope.all / activity.scope.all / projectRequest.scope.all)
-- together with the action key. ADMIN and DIRECTOR are unaffected.
--
-- The users below lose direct-URL / API access outside their Department
-- Memberships. Access through membership, Audience, request ownership,
-- responsible people and Activity assignment (read) is unaffected. To
-- restore organization-wide access for a role, an administrator grants it
-- the scope key(s) — nothing is granted automatically.
--
-- SELECT-only, inside a READ ONLY transaction that is rolled back. Changes
-- nothing. Run deliberately, e.g.:
--   psql "<connection>" -f scripts/global-grant-record-access-impact-readonly.sql

BEGIN TRANSACTION READ ONLY;

-- Q1. Built-in global roles: the Project/Activity action keys each holds
--     globally, and how many active users use the built-in role directly
--     (no active custom role replacing it).
SELECT u."role"::text AS built_in_role,
       COUNT(*) AS active_users,
       (SELECT string_agg(p."key", ', ' ORDER BY p."key")
          FROM "RolePermission" rp JOIN "Permission" p ON p."id" = rp."permissionId"
         WHERE rp."roleKey" = u."role"::text
           AND p."key" IN ('project.view','project.create','project.edit','project.delete',
                           'activity.view','activity.create','activity.edit','activity.delete',
                           'activity.assign','activity.dependency.manage','resourcePlanning.view')) AS global_project_activity_keys
  FROM "User" u
  LEFT JOIN "CustomRole" cr ON cr."id" = u."customRoleId" AND cr."isActive" = true
 WHERE u."isActive" = true AND cr."id" IS NULL AND u."role"::text NOT IN ('ADMIN','DIRECTOR')
 GROUP BY u."role"
 ORDER BY u."role";

-- Q2. Active custom roles assigned as a user's GLOBAL role: their
--     Project/Activity action keys, whether they already hold a scope key,
--     and how many active users have them.
SELECT cr."name" AS custom_role, cr."scope"::text AS scope, cr."isBuiltIn" AS built_in,
       COUNT(u."id") AS active_users,
       (SELECT string_agg(p."key", ', ' ORDER BY p."key")
          FROM "RolePermission" rp JOIN "Permission" p ON p."id" = rp."permissionId"
         WHERE rp."roleKey" = cr."key"
           AND p."key" IN ('project.view','project.create','project.edit','project.delete',
                           'activity.view','activity.create','activity.edit','activity.delete',
                           'activity.assign','activity.dependency.manage','resourcePlanning.view')) AS global_project_activity_keys,
       (SELECT string_agg(p."key", ', ' ORDER BY p."key")
          FROM "RolePermission" rp JOIN "Permission" p ON p."id" = rp."permissionId"
         WHERE rp."roleKey" = cr."key" AND p."key" IN ('project.scope.all','activity.scope.all')) AS scope_keys
  FROM "CustomRole" cr
  JOIN "User" u ON u."customRoleId" = cr."id" AND u."isActive" = true
 WHERE cr."isActive" = true
 GROUP BY cr."id", cr."name", cr."scope", cr."isBuiltIn", cr."key"
 ORDER BY active_users DESC, cr."name";

-- Q3. Of the users in Q1/Q2 holding a global project.view or activity.view,
--     how many have NO active Department Membership at all — for them the
--     legacy rule is the only way they open any Project/Activity outside
--     ownership/Audience.
WITH effective AS (
  SELECT u."id",
         COALESCE(cr."key", u."role"::text) AS role_key
    FROM "User" u
    LEFT JOIN "CustomRole" cr ON cr."id" = u."customRoleId" AND cr."isActive" = true
   WHERE u."isActive" = true AND u."role"::text NOT IN ('ADMIN','DIRECTOR')
)
SELECT p."key" AS global_key,
       COUNT(DISTINCT e."id") AS users_holding_it,
       COUNT(DISTINCT e."id") FILTER (WHERE NOT EXISTS (
         SELECT 1 FROM "DepartmentMembership" m WHERE m."userId" = e."id" AND m."isActive" = true)) AS of_which_without_membership
  FROM effective e
  JOIN "RolePermission" rp ON rp."roleKey" = e.role_key
  JOIN "Permission" p ON p."id" = rp."permissionId"
 WHERE p."key" IN ('project.view','activity.view')
 GROUP BY p."key"
 ORDER BY p."key";

-- Q4. Plain global holders of projectRequest.approve / activity.dependency.manage
--     (other than ADMIN): after the change they approve / manage dependencies
--     only where a Department Membership grants it, unless their global role
--     also holds the scope key.
WITH effective AS (
  SELECT u."id", COALESCE(cr."key", u."role"::text) AS role_key
    FROM "User" u
    LEFT JOIN "CustomRole" cr ON cr."id" = u."customRoleId" AND cr."isActive" = true
   WHERE u."isActive" = true AND u."role"::text <> 'ADMIN'
)
SELECT e.role_key, p."key" AS global_key, COUNT(DISTINCT e."id") AS active_users,
       bool_or(EXISTS (SELECT 1 FROM "RolePermission" rp2 JOIN "Permission" p2 ON p2."id" = rp2."permissionId"
                        WHERE rp2."roleKey" = e.role_key
                          AND p2."key" = CASE p."key" WHEN 'projectRequest.approve' THEN 'projectRequest.scope.all' ELSE 'activity.scope.all' END)) AS already_has_scope
  FROM effective e
  JOIN "RolePermission" rp ON rp."roleKey" = e.role_key
  JOIN "Permission" p ON p."id" = rp."permissionId"
 WHERE p."key" IN ('projectRequest.approve', 'activity.dependency.manage')
 GROUP BY e.role_key, p."key"
 ORDER BY e.role_key, p."key";

ROLLBACK;
