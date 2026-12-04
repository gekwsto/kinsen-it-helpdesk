-- Read-only report: custom Global Roles that Microsoft sign-in sync may still
-- overwrite.
--
-- Before the fix in PATCH /api/admin/users/[id] (and POST /api/admin/users),
-- assigning a custom Global Role to a USER left globalRoleSource unchanged
-- (SYSTEM / MICROSOFT_DEPARTMENT), so the user's next Microsoft sign-in
-- replaced it with their Microsoft mapping's role. Rows listed below still
-- hold a custom Global Role that did NOT come from their current Microsoft
-- mapping and is not protected (globalRoleSource <> 'MANUAL'). Re-saving the
-- user's Global Role in Admin > Users after deploying the fix protects it.
--
-- Users whose assignment was already overwritten no longer show a custom
-- role at all and cannot be detected here: re-assign them in Admin > Users.
--
-- SELECT-only, inside a READ ONLY transaction that is rolled back.
--   psql "<connection>" -f scripts/custom-global-role-sync-exposure-readonly.sql

BEGIN TRANSACTION READ ONLY;

SELECT u."email",
       u."authProvider"::text           AS auth_provider,
       u."globalRoleSource"::text       AS global_role_source,
       cr."name"                        AS custom_global_role,
       m."globalCustomRoleId" IS NOT NULL AND m."globalCustomRoleId" = u."customRoleId" AS matches_microsoft_mapping
  FROM "User" u
  JOIN "CustomRole" cr ON cr."id" = u."customRoleId"
  LEFT JOIN "MicrosoftDepartmentMapping" m ON m."id" = u."globalRoleMicrosoftMappingId"
 WHERE u."isActive" = true
   AND u."role"::text <> 'ADMIN'
   AND u."globalRoleSource"::text <> 'MANUAL'
   AND NOT (m."globalCustomRoleId" IS NOT NULL AND m."globalCustomRoleId" = u."customRoleId")
 ORDER BY cr."name", u."email";

ROLLBACK;
