-- Realigns the GLOBAL `projectFeedback.view` permission's description to
-- what it now gates: read-only review of ALL Project Feedback (every
-- Company, Department and Workspace) in Administration -> Project
-- Feedback — the list, the per-Project review, each individual evaluation
-- and their read-only APIs. Same key, same module, same grants: no new
-- permission is introduced.
--
-- Data only (no schema change). Idempotent: a plain UPDATE keyed by the
-- unique `key` column — matches that one row or nothing (a database that
-- never had the row is a no-op; prisma/seed.ts creates it with the same
-- description). Touches ONLY the `description` of that row — no other
-- Permission field and no RolePermission grant is read or written.

UPDATE "Permission"
SET "description" = 'View All Project Feedback', "updatedAt" = now()
WHERE "key" = 'projectFeedback.view';
