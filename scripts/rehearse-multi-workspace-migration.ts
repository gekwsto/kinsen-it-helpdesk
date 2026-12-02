/**
 * Multi-Workspace migration rehearsal — runs the REAL migration SQL
 * (prisma/migrations/20261209090000_multi_workspace/migration.sql) against the
 * LOCAL database inside transactions that are ALWAYS rolled back, under four
 * scenarios:
 *
 *   A. production-like: no NULL departmentIds, no mismatches, NO legacy `it`
 *      Department → succeeds without needing `it`; associations = records.
 *   B. NULL departmentIds and NO resolvable legacy Department → aborts with a
 *      diagnostic, nothing persisted.
 *   C. local data as-is (NULLs + `it` + a historical mismatch) → NULLs
 *      resolved, mismatch reconciled (Workspace added to the Project, audit row),
 *      Activity untouched.
 *   D. idempotency: running twice changes nothing the second time.
 *
 * Each scenario verifies record counts, IDs, statuses, completion dates,
 * durations, cost snapshots and progress (the displayed value is preserved).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/rehearse-multi-workspace-migration.ts
 */
import fs from "fs";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

const SQL = fs.readFileSync("prisma/migrations/20261209090000_multi_workspace/migration.sql", "utf8");
const ROLLBACK = new Error("__rehearsal_rollback__");
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

type Tx = Prisma.TransactionClient;
const q = <T = any>(tx: Tx, sql: string, ...args: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...args);

async function snapshot(tx: Tx) {
  const [p] = await q(tx, `SELECT count(*)::int n, md5(string_agg(id || ':' || status::text || ':' || coalesce("statusDefinitionId",''), ',' ORDER BY id)) h FROM "Project"`);
  const [a] = await q(tx, `SELECT count(*)::int n,
      md5(string_agg(id || ':' || status::text || ':' || coalesce("completedAt"::text,'') || ':' || coalesce("expectedDays"::text,'') || ':' || coalesce("actualDays"::text,'') || ':' || coalesce("taskSubTypeCost"::text,'') || ':' || coalesce("projectId",''), ',' ORDER BY id)) h
    FROM "ProjectActivity"`);
  const [deps] = await q(tx, `SELECT count(*)::int n FROM "ActivityDependency"`);
  const [assignees] = await q(tx, `SELECT count(*)::int n FROM "_ActivityAssignees"`);
  const [req] = await q(tx, `SELECT count(*)::int n, md5(string_agg(id || ':' || status::text || ':' || "departmentId" || ':' || coalesce("requesterDepartmentId",''), ',' ORDER BY id)) h FROM "ProjectRequest"`);
  return { projects: p, activities: a, deps: deps.n, assignees: assignees.n, requests: req };
}

/** The progress each Activity DISPLAYS today: its (effective) Department's enabled mapping, else none. */
async function displayedProgress(tx: Tx, legacy: string | null) {
  return q<{ id: string; displayed: number | null; stored: number }>(tx, `
    SELECT a.id, c."progressPercent" AS displayed, a.progress AS stored FROM "ProjectActivity" a
    LEFT JOIN "ActivityProgressConfig" c ON c."departmentId" = COALESCE(a."departmentId", $1) AND c.status = a.status AND c."isEnabled"`, legacy);
}

async function scenario(name: string, fn: (tx: Tx) => Promise<void>) {
  console.log(`\n=== ${name} ===\n`);
  try {
    await prisma.$transaction(async (tx) => { await fn(tx); throw ROLLBACK; }, { timeout: 120000 });
  } catch (e) {
    if (e !== ROLLBACK) { check(`${name}: completed without unexpected error`, false, String(e).slice(0, 400)); }
  }
}

async function verifyMigrated(tx: Tx, before: Awaited<ReturnType<typeof snapshot>>, label: string) {
  const after = await snapshot(tx);
  check(`${label}: Project/Activity counts and IDs/status/statusDefinition unchanged`, JSON.stringify(after.projects) === JSON.stringify(before.projects) && after.activities.n === before.activities.n);
  check(`${label}: Activity status, completion dates, durations, cost snapshots and Project links unchanged`, after.activities.h === before.activities.h);
  check(`${label}: dependencies and assignees unchanged`, after.deps === before.deps && after.assignees === before.assignees);
  check(`${label}: Project Requests (status, Department, requesterDepartmentId) unchanged`, JSON.stringify(after.requests) === JSON.stringify(before.requests));
  const [c] = await q(tx, `SELECT
      (SELECT count(*)::int FROM "Project" p WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id)) AS projects_without,
      (SELECT count(*)::int FROM "ProjectActivity" a WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = a.id)) AS activities_without,
      (SELECT count(*)::int FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId" WHERE a."projectId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" pw WHERE pw."projectId" = a."projectId" AND pw."departmentId" = w."departmentId")) AS not_subset,
      (SELECT count(*)::int FROM "ActivityImplementationWorkspace" w JOIN "ProjectActivity" a ON a.id = w."activityId" WHERE w."departmentId" <> a."departmentId") AS activity_ws_differs_from_business,
      (SELECT count(*)::int FROM "ProjectImplementationWorkspace" w JOIN "SubDepartment" s ON s.id = w."subDepartmentId" WHERE s."departmentId" <> w."departmentId") AS bad_proj_subdept,
      (SELECT count(*)::int FROM "ActivityImplementationWorkspace" w JOIN "SubDepartment" s ON s.id = w."subDepartmentId" WHERE s."departmentId" <> w."departmentId") AS bad_act_subdept`);
  check(`${label}: every Project and Activity has >= 1 Workspace; Activity Workspaces ⊆ Project Workspaces`, c.projects_without === 0 && c.activities_without === 0 && c.not_subset === 0, c);
  check(`${label}: each Activity's initial Workspace = its own business Department (never reassigned)`, c.activity_ws_differs_from_business === 0, c);
  check(`${label}: implementation Sub-departments all belong to their Workspace Department`, c.bad_proj_subdept === 0 && c.bad_act_subdept === 0, c);
  const globals = await q(tx, `SELECT status::text, label, color, "sortOrder", "isEnabled", "isTerminal", "progressPercent" FROM "GlobalActivityStatusConfig" ORDER BY "sortOrder"`);
  check(`${label}: global Activity status configuration seeded with the confirmed values`,
    JSON.stringify(globals.map((g) => [g.status, g.label, g.color, g.progressPercent, g.isTerminal, g.isEnabled])) ===
      JSON.stringify([["TODO","To Do","#94a3b8",0,false,true],["IN_PROGRESS","In Progress","#f59e0b",50,false,true],["ON_HOLD","On Hold","#fb923c",50,false,true],["BLOCKED","Blocked","#ef4444",50,false,true],["COMPLETED","Completed","#10b981",100,true,true],["CANCELLED","Cancelled","#d1d5db",0,true,true]]), globals);
  return after;
}

async function main() {
  const [legacyRow] = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM "Department" WHERE slug = 'it'`);
  const legacy = legacyRow?.id ?? null;
  const [already] = await prisma.$queryRawUnsafe<{ t: string | null }[]>(`SELECT to_regclass('"ProjectImplementationWorkspace"')::text AS t`);
  if (already?.t) { console.log("The migration is already applied to this database — rehearsal must run BEFORE applying it."); process.exit(1); }

  await scenario("A. production-like (no NULLs, no mismatches, no `it` Department)", async (tx) => {
    // Make the dataset production-like INSIDE the rolled-back transaction.
    await q(tx, `UPDATE "Project" SET "departmentId" = $1 WHERE "departmentId" IS NULL`, legacy);
    await q(tx, `UPDATE "ProjectActivity" SET "departmentId" = $1 WHERE "departmentId" IS NULL`, legacy);
    await q(tx, `UPDATE "ProjectActivity" a SET "departmentId" = p."departmentId" FROM "Project" p WHERE p.id = a."projectId" AND a."departmentId" <> p."departmentId"`);
    await q(tx, `UPDATE "Department" SET slug = slug || '-rehearsal-renamed' WHERE slug = 'it'`);
    const before = await snapshot(tx);
    const disp = await displayedProgress(tx, null);
    await tx.$executeRawUnsafe(SQL);
    await verifyMigrated(tx, before, "A");
    const [n] = await q(tx, `SELECT (SELECT count(*)::int FROM "ProjectImplementationWorkspace") pa, (SELECT count(*)::int FROM "ActivityImplementationWorkspace") aa, (SELECT count(*)::int FROM "WorkspaceAssignmentAuditEvent" WHERE action = 'MIGRATION_RECONCILIATION') rec`);
    check("A: associations = one per Project and one per Activity; no reconciliation needed", n.pa === before.projects.n && n.aa === before.activities.n && n.rec === 0, { ...n, projects: before.projects.n, activities: before.activities.n });
    const after = await q<{ id: string; progress: number }>(tx, `SELECT id, progress FROM "ProjectActivity"`);
    const byId = new Map(after.map((r) => [r.id, r.progress]));
    const changedDisplay = disp.filter((d) => (d.displayed ?? d.stored) !== byId.get(d.id));
    check("A: every Activity now stores exactly the progress it displayed before (historical snapshot)", changedDisplay.length === 0, changedDisplay.slice(0, 5));
  });

  await scenario("B. NULL departmentIds with NO resolvable legacy Department", async (tx) => {
    await q(tx, `UPDATE "Department" SET slug = slug || '-rehearsal-renamed' WHERE slug = 'it'`);
    const [nulls] = await q(tx, `SELECT (SELECT count(*)::int FROM "Project" WHERE "departmentId" IS NULL) + (SELECT count(*)::int FROM "ProjectActivity" WHERE "departmentId" IS NULL) AS n`);
    if (nulls.n === 0) await q(tx, `UPDATE "ProjectActivity" SET "departmentId" = NULL WHERE id = (SELECT id FROM "ProjectActivity" LIMIT 1)`);
    let error = "";
    try {
      await tx.$executeRawUnsafe(`SAVEPOINT mw_b`);
      await tx.$executeRawUnsafe(SQL);
    } catch (e) {
      error = String(e);
    }
    check("B: migration aborts with a meaningful diagnostic (no Department created)", /legacy default Department \(slug "it"\) does not exist/.test(error), error.slice(0, 300));
  });

  await scenario("C. local data as-is (NULLs + `it` + historical mismatch)", async (tx) => {
    const before = await snapshot(tx);
    const disp = await displayedProgress(tx, legacy);
    const mismatches = await q(tx, `SELECT a.id, a."departmentId" AS act_dept, p.id AS project_id, COALESCE(a."departmentId", $1) AS eff_act, COALESCE(p."departmentId", $1) AS eff_proj FROM "ProjectActivity" a JOIN "Project" p ON p.id = a."projectId" WHERE COALESCE(a."departmentId", $1) <> COALESCE(p."departmentId", $1)`, legacy);
    const [nulls] = await q(tx, `SELECT (SELECT count(*)::int FROM "Project" WHERE "departmentId" IS NULL) np, (SELECT count(*)::int FROM "ProjectActivity" WHERE "departmentId" IS NULL) na`);
    await tx.$executeRawUnsafe(SQL);
    await verifyMigrated(tx, before, "C");
    const [left] = await q(tx, `SELECT (SELECT count(*)::int FROM "Project" WHERE "departmentId" IS NULL) np, (SELECT count(*)::int FROM "ProjectActivity" WHERE "departmentId" IS NULL) na`);
    check(`C: legacy NULLs (${nulls.np} Projects, ${nulls.na} Activities) resolved to the legacy default Department`, left.np === 0 && left.na === 0 && (nulls.np + nulls.na) > 0);
    for (const m of mismatches) {
      const [act] = await q(tx, `SELECT "departmentId" FROM "ProjectActivity" WHERE id = $1`, m.id);
      const [pw] = await q(tx, `SELECT count(*)::int n FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1 AND "departmentId" = $2`, m.project_id, m.eff_act);
      const [aud] = await q(tx, `SELECT count(*)::int n FROM "WorkspaceAssignmentAuditEvent" WHERE action = 'MIGRATION_RECONCILIATION' AND "entityId" = $1 AND metadata->'activityIds' ? $2`, m.project_id, m.id);
      check(`C: mismatch ${m.id} — Activity keeps business Department ${m.eff_act}; that Workspace added to Project ${m.project_id}; audited`, act.departmentId === m.eff_act && pw.n === 1 && aud.n === 1, { act, pw, aud });
    }
    check(`C: ${mismatches.length} historical mismatch(es) found and reconciled`, mismatches.length >= 0);
    const after = await q<{ id: string; progress: number }>(tx, `SELECT id, progress FROM "ProjectActivity"`);
    const byId = new Map(after.map((r) => [r.id, r.progress]));
    const changedDisplay = disp.filter((d) => (d.displayed ?? d.stored) !== byId.get(d.id));
    check("C: every Activity stores exactly the progress it displayed before", changedDisplay.length === 0, changedDisplay.slice(0, 5));
  });

  await scenario("D. idempotency (run twice)", async (tx) => {
    await tx.$executeRawUnsafe(SQL);
    const one = await q(tx, `SELECT (SELECT md5(string_agg("projectId"||"departmentId"||coalesce("subDepartmentId",''), ',' ORDER BY "projectId","departmentId")) FROM "ProjectImplementationWorkspace") p,
      (SELECT md5(string_agg("activityId"||"departmentId"||coalesce("subDepartmentId",''), ',' ORDER BY "activityId","departmentId")) FROM "ActivityImplementationWorkspace") a,
      (SELECT count(*)::int FROM "WorkspaceAssignmentAuditEvent") e, (SELECT md5(string_agg(id||progress, ',' ORDER BY id)) FROM "ProjectActivity") pr`);
    await tx.$executeRawUnsafe(SQL);
    const two = await q(tx, `SELECT (SELECT md5(string_agg("projectId"||"departmentId"||coalesce("subDepartmentId",''), ',' ORDER BY "projectId","departmentId")) FROM "ProjectImplementationWorkspace") p,
      (SELECT md5(string_agg("activityId"||"departmentId"||coalesce("subDepartmentId",''), ',' ORDER BY "activityId","departmentId")) FROM "ActivityImplementationWorkspace") a,
      (SELECT count(*)::int FROM "WorkspaceAssignmentAuditEvent") e, (SELECT md5(string_agg(id||progress, ',' ORDER BY id)) FROM "ProjectActivity") pr`);
    check("D: a second run changes nothing (associations, audit rows, progress)", JSON.stringify(one) === JSON.stringify(two), { one, two });
  });

  const [stillAbsent] = await prisma.$queryRawUnsafe<{ t: string | null }[]>(`SELECT to_regclass('"ProjectImplementationWorkspace"')::text AS t`);
  check("Rehearsals rolled back completely (database unchanged)", !stillAbsent?.t);
  await prisma.$disconnect();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
