/**
 * READ-ONLY post-deployment integrity check for the Multi-Workspace model.
 * Writes nothing. Exit code 1 when any invariant is violated.
 *
 * Detects, among others, records written by an OLD application instance
 * after the migration (Projects/Activities created without implementation
 * Workspaces).
 *
 * Usage: DATABASE_URL=… npx tsx scripts/check-multi-workspace-integrity.ts
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const checks: { label: string; sql: string }[] = [
  { label: "Projects without an implementation Workspace", sql: `SELECT p.id FROM "Project" p WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id)` },
  { label: "Activities without an implementation Workspace", sql: `SELECT a.id FROM "ProjectActivity" a WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = a.id)` },
  { label: "Activity Workspaces outside their Project's Workspaces", sql: `SELECT w."activityId" AS id FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId" WHERE a."projectId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = a."projectId" AND pw."departmentId" = w."departmentId")` },
  { label: "Projects without Department Belongs to", sql: `SELECT id FROM "Project" WHERE "departmentId" IS NULL` },
  { label: "Activities without Department Belongs to", sql: `SELECT id FROM "ProjectActivity" WHERE "departmentId" IS NULL` },
  { label: "Implementation sub-departments of another Department (Projects)", sql: `SELECT w."projectId" AS id FROM "ProjectImplementationWorkspace" w JOIN "SubDepartment" s ON s.id = w."subDepartmentId" WHERE s."departmentId" <> w."departmentId"` },
  { label: "Implementation sub-departments of another Department (Activities)", sql: `SELECT w."activityId" AS id FROM "ActivityImplementationWorkspace" w JOIN "SubDepartment" s ON s.id = w."subDepartmentId" WHERE s."departmentId" <> w."departmentId"` },
  { label: "Global Activity status rows ≠ one per status", sql: `SELECT 'x' AS id WHERE (SELECT count(*) FROM "GlobalActivityStatusConfig") <> (SELECT count(*) FROM unnest(enum_range(NULL::"ActivityStatus")))` },
  { label: "Global Activity priority rows ≠ one per priority", sql: `SELECT 'x' AS id WHERE (SELECT count(*) FROM "GlobalActivityPriorityConfig") <> (SELECT count(*) FROM unnest(enum_range(NULL::"ActivityPriority")))` },
  { label: "Global Project status rows ≠ one per status", sql: `SELECT 'x' AS id WHERE (SELECT count(*) FROM "GlobalProjectStatusConfig") <> (SELECT count(*) FROM unnest(enum_range(NULL::"ProjectStatus")))` },
];

async function main() {
  let violations = 0;
  for (const c of checks) {
    const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(c.sql);
    if (rows.length > 0) violations += rows.length;
    console.log(`${rows.length === 0 ? "OK  " : "FAIL"}  ${c.label}: ${rows.length}${rows.length ? ` (e.g. ${rows.slice(0, 5).map((r) => r.id).join(", ")})` : ""}`);
  }
  const [p, a, pw, aw, ev] = await Promise.all([
    prisma.project.count(), prisma.projectActivity.count(), prisma.projectImplementationWorkspace.count(), prisma.activityImplementationWorkspace.count(), prisma.workspaceAssignmentAuditEvent.count({ where: { action: "MIGRATION_RECONCILIATION" } }),
  ]);
  console.log(`\nInfo: ${p} Projects / ${pw} Project associations; ${a} Activities / ${aw} Activity associations; ${ev} migration reconciliations.`);
  console.log(violations === 0 ? "\nIntegrity: PASS" : `\nIntegrity: FAIL (${violations} violation(s))`);
  await prisma.$disconnect();
  process.exit(violations === 0 ? 0 : 1);
}

main();
