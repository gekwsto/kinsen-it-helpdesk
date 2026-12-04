-- Director authorization impact — READ-ONLY verification queries.
--
-- Context: global Department visibility (Role ADMIN/DIRECTOR) is READ scope,
-- not action permission (viewAllRoleCovers, lib/services/department-scope-
-- service.ts). Directors keep reading everything — including every Project
-- Request (canReadAllProjectRequests) — and may still SUBMIT Tickets (the
-- documented requester-side exception), but every mutation now requires
-- the configured permission: project.edit/delete, activity.edit/delete,
-- ticket.changeStatus/assign/department.change/resolutionTime.edit/
-- linkProjectActivity, projectRequest.approve (final decision and Project
-- creation from an approved request).
--
-- Use these BEFORE deploying to find Directors who relied on the old
-- behavior (Q4/Q5) and decide which explicit grants they need (Q1–Q3).
-- Note: a global CustomRole REPLACES the DIRECTOR role's own keys.
--
-- SELECT statements only, inside a READ ONLY transaction that is rolled
-- back. Run manually with an authorized read-only connection, e.g.
--   psql "<connection>" -f scripts/director-authorization-impact-readonly.sql
-- Never paste or log the connection string.
--
BEGIN TRANSACTION READ ONLY;

-- Q1. Permissions configured on the built-in DIRECTOR role.
SELECT p.key, p.module
FROM "RolePermission" rp JOIN "Permission" p ON p.id = rp."permissionId"
WHERE rp."roleKey" = 'DIRECTOR'
ORDER BY p.module, p.key;

-- Q2. Active Directors, and any global CustomRole assigned (a custom role REPLACES the base role's keys).
SELECT u.id, u.name, cr.key AS custom_role, cr."isActive" AS custom_role_active
FROM "User" u LEFT JOIN "CustomRole" cr ON cr.id = u."customRoleId"
WHERE u.role = 'DIRECTOR' AND u."isActive"
ORDER BY u.name;

-- Q3. Directors' department memberships (department-scoped grants keep working in that department).
SELECT u.name AS director, d.name AS department, m.role AS department_role, cr.key AS department_custom_role
FROM "DepartmentMembership" m
JOIN "User" u ON u.id = m."userId"
JOIN "Department" d ON d.id = m."departmentId"
LEFT JOIN "CustomRole" cr ON cr.id = m."customRoleId"
WHERE u.role = 'DIRECTOR' AND u."isActive" AND m."isActive"
ORDER BY u.name, d.name;

-- Q4. Final Project Request decisions recorded by Directors (approverId) — reliance on the old bypass.
SELECT u.name AS director, pr.status, count(*) AS decisions, max(coalesce(pr."approvedAt", pr."rejectedAt")) AS latest
FROM "ProjectRequest" pr JOIN "User" u ON u.id = pr."approverId"
WHERE u.role = 'DIRECTOR'
GROUP BY u.name, pr.status
ORDER BY u.name;

-- Q5. Ticket changes made by Directors on tickets they did NOT request (status/assign/department moves).
SELECT u.name AS director, th.type, count(*) AS changes, max(th."createdAt") AS latest
FROM "TicketHistory" th
JOIN "User" u ON u.id = th."changedById"
JOIN "Ticket" t ON t.id = th."ticketId"
WHERE u.role = 'DIRECTOR' AND t."requesterId" <> u.id
GROUP BY u.name, th.type
ORDER BY u.name, changes DESC;

ROLLBACK;
