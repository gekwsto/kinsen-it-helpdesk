-- Review of historical "Share with my department" tickets — READ ONLY.
--
-- Historical share = shareWithDepartment = true AND sharedWithDepartmentId IS NULL
-- (shared before the requester-Department rule). Owner decision (2026-12-21):
-- these are preserved as they are, with their original destination-Department
-- visibility; no automatic reinterpretation or data migration. These queries
-- are for review only.
--
-- Run with psql against production. The whole script runs inside a READ ONLY
-- transaction that is rolled back, so it cannot modify anything.
-- Requires the 20261226090000_ticket_shared_with_department migration
-- (column "sharedWithDepartmentId"); before it is deployed, every share is historical —
-- replace `t."sharedWithDepartmentId" IS NULL` with `TRUE`.

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

-- 1. Totals: historical vs requester-Department shares, and how many historical
--    shares are addressed to a Department the requester is currently an active member of.
SELECT
  COUNT(*) FILTER (WHERE t."sharedWithDepartmentId" IS NULL)                                   AS historical_shares,
  COUNT(*) FILTER (WHERE t."sharedWithDepartmentId" IS NOT NULL)                               AS requester_department_shares,
  COUNT(*) FILTER (WHERE t."sharedWithDepartmentId" IS NULL AND own."userId" IS NOT NULL)      AS historical_requester_in_destination,
  COUNT(*) FILTER (WHERE t."sharedWithDepartmentId" IS NULL AND own."userId" IS NULL)          AS historical_requester_not_in_destination
FROM "Ticket" t
LEFT JOIN "DepartmentMembership" own
  ON own."userId" = t."requesterId" AND own."departmentId" = t."departmentId" AND own."isActive" = true
WHERE t."shareWithDepartment" = true;

-- 2. Historical shares per destination Department and the requester's current
--    active primary Department (NULL = no primary).
SELECT d.name AS destination_department, pd.name AS requester_primary_department, COUNT(*) AS tickets
FROM "Ticket" t
LEFT JOIN "Department" d ON d.id = t."departmentId"
LEFT JOIN "DepartmentMembership" pm
  ON pm."userId" = t."requesterId" AND pm."isPrimary" = true AND pm."isActive" = true
LEFT JOIN "Department" pd ON pd.id = pm."departmentId"
WHERE t."shareWithDepartment" = true AND t."sharedWithDepartmentId" IS NULL
GROUP BY d.name, pd.name
ORDER BY tickets DESC, destination_department;

-- 3. Ticket-level list (most recent first). Contains requester e-mail addresses:
--    keep the output internal.
SELECT
  t."ticketNumber",
  t.title,
  d.name                       AS destination_department,
  u.email                      AS requester,
  s.name                       AS status,
  s."isClosed"                 AS closed,
  t."createdAt",
  (SELECT string_agg(md.name, ', ' ORDER BY md.name)
     FROM "DepartmentMembership" m
     JOIN "Department" md ON md.id = m."departmentId"
    WHERE m."userId" = t."requesterId" AND m."isActive" = true AND md."isActive" = true) AS requester_active_departments
FROM "Ticket" t
JOIN "User" u ON u.id = t."requesterId"
LEFT JOIN "Department" d ON d.id = t."departmentId"
LEFT JOIN "TicketStatus" s ON s.id = t."statusId"
WHERE t."shareWithDepartment" = true AND t."sharedWithDepartmentId" IS NULL
ORDER BY t."createdAt" DESC
LIMIT 500;

-- 4. Size of the audience under the historical rule, per destination Department:
--    active memberships in the destination Department (membership count only —
--    the effective role/permission check is not evaluated here, so this is an
--    upper bound of who can see these tickets through the share).
SELECT d.name AS destination_department,
       COUNT(DISTINCT t.id)        AS historical_shared_tickets,
       COUNT(DISTINCT m."userId")  AS active_members_upper_bound
FROM "Ticket" t
JOIN "Department" d ON d.id = t."departmentId"
LEFT JOIN "DepartmentMembership" m ON m."departmentId" = d.id AND m."isActive" = true
WHERE t."shareWithDepartment" = true AND t."sharedWithDepartmentId" IS NULL
GROUP BY d.name
ORDER BY historical_shared_tickets DESC;

ROLLBACK;
