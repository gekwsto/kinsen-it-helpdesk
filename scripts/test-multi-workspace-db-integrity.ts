/**
 * Database-level Multi-Workspace integrity (migration
 * 20261209100000_multi_workspace_integrity — deferred constraint triggers;
 * the Activity ⊆ Project subset rule was removed by
 * 20261216090000_activity_workspaces_independent_of_project).
 * Exercised with RAW SQL connections (an "old application writer" that knows
 * nothing about Workspaces and takes no application locks), plus
 * deterministic interleavings of two concurrent transactions.
 *
 * Usage: npx tsx scripts/test-multi-workspace-db-integrity.ts
 */
import { Client } from "pg";
import { prisma } from "@/lib/prisma";
import { randomUUID } from "node:crypto";
const createId = () => `dbi${randomUUID().replace(/-/g, "").slice(0, 22)}`;
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const RUN = Date.now();
const conn = async () => { const c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect(); return c; };
/** Runs fn inside BEGIN … COMMIT on its own connection; returns the error (constraint name / code) or null. */
async function tx(c: Client, fn: (c: Client) => Promise<unknown>): Promise<{ code?: string; constraint?: string; message?: string } | null> {
  await c.query("BEGIN");
  try { await fn(c); await c.query("COMMIT"); return null; } catch (e: any) { await c.query("ROLLBACK").catch(() => {}); return { code: e.code, constraint: e.constraint, message: e.message }; }
}
const isViolation = (e: any, constraint: string) => !!e && e.code === "23514" && e.constraint === constraint;

async function main() {
  const triggers = await prisma.$queryRawUnsafe<{ tgname: string }[]>(`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'mw_%' AND tgdeferrable AND tginitdeferred ORDER BY tgname`);
  check("Four DEFERRABLE INITIALLY DEFERRED constraint triggers installed", triggers.length === 4, triggers.map((t) => t.tgname));
  const fnSrc = await prisma.$queryRawUnsafe<{ proname: string; src: string }[]>(`SELECT proname, prosrc AS src FROM pg_proc WHERE proname IN ('mw_assert_project_workspaces', 'mw_assert_activity_workspaces')`);
  check("Neither integrity function enforces the removed subset rule any more", fnSrc.length === 2 && fnSrc.every((f) => !f.src.includes("activity_workspaces_subset_of_project")), fnSrc.map((f) => f.proname));

  const mkDept = async (tag: string, isActive = true) => prisma.department.create({ data: { name: `DBI ${tag} ${RUN}`, slug: `dbi-${tag}-${RUN}`, isActive } });
  const X = await mkDept("x"); const Y = await mkDept("y"); const Z = await mkDept("z");
  const owner = await prisma.user.create({ data: { email: `dbi-${RUN}@example.com`, name: "DBI" } });
  const projectIds: string[] = []; const activityIds: string[] = [];
  const a = await conn(); const b = await conn();
  try {
    console.log("\n=== Old writer: rows without Workspaces cannot commit ===\n");
    const rawId = createId();
    let e = await tx(a, (c) => c.query(`INSERT INTO "Project" (id, title, "departmentId", "ownerId", "updatedAt") VALUES ($1, 'DBI raw', $2, $3, now())`, [rawId, X.id, owner.id]));
    check("Raw INSERT of a Project without a Workspace is rejected at COMMIT (23514 project_implementation_workspace_required)", isViolation(e, "project_implementation_workspace_required"), e);
    check("...and nothing persisted", (await prisma.project.count({ where: { id: rawId } })) === 0);
    let threw: any = null;
    try { await prisma.project.create({ data: { title: `DBI prisma ${RUN}`, departmentId: X.id, ownerId: owner.id } }); } catch (err: any) { threw = err; }
    check("An ORM create without associations (old application code path) is rejected", !!threw && /implementation Workspace/.test(String(threw.message)));
    const rawAct = createId();
    e = await tx(a, (c) => c.query(`INSERT INTO "ProjectActivity" (id, title, "departmentId", "updatedAt") VALUES ($1, 'DBI raw act', $2, now())`, [rawAct, X.id]));
    check("Raw INSERT of an Activity without a Workspace is rejected (activity_implementation_workspace_required)", isViolation(e, "activity_implementation_workspace_required"), e);

    console.log("\n=== Valid transactional creation ===\n");
    const pid = createId();
    e = await tx(a, async (c) => {
      await c.query(`INSERT INTO "Project" (id, title, "departmentId", "ownerId", "updatedAt") VALUES ($1, 'DBI valid', $2, $3, now())`, [pid, X.id, owner.id]);
      await c.query(`INSERT INTO "ProjectImplementationWorkspace" ("projectId", "departmentId") VALUES ($1, $2), ($1, $3)`, [pid, X.id, Y.id]);
    });
    projectIds.push(pid);
    check("Project + Workspaces in ONE transaction commits (entity row precedes its associations)", e === null, e);
    const aid = createId();
    e = await tx(a, async (c) => {
      await c.query(`INSERT INTO "ProjectActivity" (id, title, "departmentId", "projectId", "updatedAt") VALUES ($1, 'DBI act', $2, $3, now())`, [aid, X.id, pid]);
      await c.query(`INSERT INTO "ActivityImplementationWorkspace" ("activityId", "departmentId") VALUES ($1, $2)`, [aid, X.id]);
    });
    activityIds.push(aid);
    check("Activity + Workspace (⊆ Project's) in one transaction commits", e === null, e);
    const badAct = createId();
    e = await tx(a, async (c) => {
      await c.query(`INSERT INTO "ProjectActivity" (id, title, "departmentId", "projectId", "updatedAt") VALUES ($1, 'DBI bad act', $2, $3, now())`, [badAct, X.id, pid]);
      await c.query(`INSERT INTO "ActivityImplementationWorkspace" ("activityId", "departmentId") VALUES ($1, $2)`, [badAct, Z.id]);
    });
    activityIds.push(badAct);
    check("Activity implemented by a Workspace NOT on its Project commits (independent Workspaces)", e === null, e);
    const viaFixture = await fixtureCreateProject(prisma, { data: { title: `DBI fixture ${RUN}`, departmentId: Z.id, ownerId: owner.id } }, { workspaces: [Z.id] });
    projectIds.push(viaFixture.id);
    check("Transactional helper creation commits", !!viaFixture.id);

    console.log("\n=== Removal / replacement ===\n");
    e = await tx(a, (c) => c.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1`, [viaFixture.id]));
    check("Removing the FINAL Project Workspace cannot commit", isViolation(e, "project_implementation_workspace_required"), e);
    e = await tx(a, async (c) => {
      await c.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1`, [viaFixture.id]);
      await c.query(`INSERT INTO "ProjectImplementationWorkspace" ("projectId", "departmentId") VALUES ($1, $2)`, [viaFixture.id, Y.id]);
    });
    check("Replacing the Workspace set within one transaction commits", e === null, e);
    e = await tx(a, (c) => c.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1 AND "departmentId" = $2`, [pid, X.id]));
    check("Removing a Project Workspace an Activity still uses commits (independent)", e === null, e);
    check("...and the Activity keeps that Workspace", (await prisma.activityImplementationWorkspace.count({ where: { activityId: aid, departmentId: X.id } })) === 1);
    e = await tx(a, (c) => c.query(`DELETE FROM "ActivityImplementationWorkspace" WHERE "activityId" = $1`, [aid]));
    check("Removing an Activity's FINAL Workspace cannot commit", isViolation(e, "activity_implementation_workspace_required"), e);
    e = await tx(a, (c) => c.query(`UPDATE "ProjectActivity" SET "projectId" = $2 WHERE id = $1`, [aid, viaFixture.id]));
    check("Moving an Activity into a Project that lacks its Workspace commits (independent)", e === null, e);
    e = await tx(a, async (c) => {
      await c.query(`INSERT INTO "ActivityImplementationWorkspace" ("activityId", "departmentId") VALUES ($1, $2)`, [aid, Y.id]);
      await c.query(`DELETE FROM "ActivityImplementationWorkspace" WHERE "activityId" = $1 AND "departmentId" = $2`, [aid, X.id]);
    });
    check("Activity Workspace replacement (X → Y) commits", e === null, e);

    console.log("\n=== Concurrency (deterministic interleavings, no application locks) ===\n");
    // Project P2 {X,Y}; Activity A2 {X}.
    const p2 = await fixtureCreateProject(prisma, { data: { title: `DBI conc ${RUN}`, departmentId: X.id, ownerId: owner.id } }, { workspaces: [X.id, Y.id] });
    const a2 = await fixtureCreateActivity(prisma, { data: { title: `DBI conc act ${RUN}`, departmentId: X.id, projectId: p2.id } }, { workspaces: [X.id] });
    projectIds.push(p2.id); activityIds.push(a2.id);
    // T1 removes Y from the Project; T2 adds Y to the Activity — both open, T1 commits first.
    await a.query("BEGIN"); await b.query("BEGIN");
    await a.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1 AND "departmentId" = $2`, [p2.id, Y.id]);
    await b.query(`INSERT INTO "ActivityImplementationWorkspace" ("activityId", "departmentId") VALUES ($1, $2)`, [a2.id, Y.id]);
    const c1 = await a.query("COMMIT").then(() => null, (err) => err);
    const c2 = await b.query("COMMIT").then(() => null, (err) => err);
    check("Removal commits first → the concurrent Activity addition of that Workspace also commits (independent)", c1 === null && c2 === null, { c1: c1?.message, c2: c2?.message });
    await prisma.projectImplementationWorkspace.create({ data: { projectId: p2.id, departmentId: Y.id } });
    await prisma.activityImplementationWorkspace.delete({ where: { activityId_departmentId: { activityId: a2.id, departmentId: Y.id } } });
    // Reverse order: T2 (activity adds Y) commits first, then T1 (project removes Y).
    await a.query("BEGIN"); await b.query("BEGIN");
    await a.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1 AND "departmentId" = $2`, [p2.id, Y.id]);
    await b.query(`INSERT INTO "ActivityImplementationWorkspace" ("activityId", "departmentId") VALUES ($1, $2)`, [a2.id, Y.id]);
    const d2 = await b.query("COMMIT").then(() => null, (err) => err);
    const d1 = await a.query("COMMIT").then(() => null, (err) => err);
    check("Addition commits first → the concurrent Project removal also commits (independent)", d2 === null && d1 === null, { d1: d1?.message, d2: d2?.message });
    // Concurrent removal of the two remaining Workspaces of a Project with no Activities.
    const p3 = await fixtureCreateProject(prisma, { data: { title: `DBI final ${RUN}`, departmentId: X.id, ownerId: owner.id } }, { workspaces: [X.id, Y.id] });
    projectIds.push(p3.id);
    await a.query("BEGIN"); await b.query("BEGIN");
    await a.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1 AND "departmentId" = $2`, [p3.id, X.id]);
    await b.query(`DELETE FROM "ProjectImplementationWorkspace" WHERE "projectId" = $1 AND "departmentId" = $2`, [p3.id, Y.id]);
    const f1 = await a.query("COMMIT").then(() => null, (err) => err);
    const f2 = await b.query("COMMIT").then(() => null, (err) => err);
    check("Concurrent removal of the last two Workspaces: exactly one commits, the Project keeps one", (f1 === null) !== (f2 === null) && (await prisma.projectImplementationWorkspace.count({ where: { projectId: p3.id } })) === 1, { f1: f1?.message, f2: f2?.message });
    const orphans = await prisma.$queryRawUnsafe<any[]>(`SELECT 1 FROM "Project" p WHERE NOT EXISTS (SELECT 1 FROM "ProjectImplementationWorkspace" w WHERE w."projectId" = p.id) UNION ALL SELECT 1 FROM "ProjectActivity" x WHERE NOT EXISTS (SELECT 1 FROM "ActivityImplementationWorkspace" w WHERE w."activityId" = x.id)`);
    check("After all interleavings every remaining invariant (>= 1 Workspace per Project / Activity) holds database-wide", orphans.length === 0, orphans.length);

    console.log("\n=== Historical inactive Workspaces ===\n");
    await prisma.department.update({ where: { id: Y.id }, data: { isActive: false } });
    e = await tx(a, (c) => c.query(`UPDATE "Project" SET title = 'DBI conc renamed' WHERE id = $1`, [p2.id]));
    check("A Project whose Workspace Department is now INACTIVE stays valid and editable", e === null, e);
    e = await tx(a, (c) => c.query(`UPDATE "ProjectImplementationWorkspace" SET "subDepartmentId" = NULL WHERE "projectId" = $1 AND "departmentId" = $2`, [p2.id, Y.id]));
    check("...and its inactive association can still be updated", e === null, e);
    await prisma.department.update({ where: { id: Y.id }, data: { isActive: true } });

    console.log("\n=== Legitimate deletion keeps audit history ===\n");
    await prisma.workspaceAssignmentAuditEvent.create({ data: { entityType: "PROJECT", entityId: p2.id, entityLabel: `DBI ${RUN}`, action: "WORKSPACE_ADDED", previousState: {}, resultingState: {} } });
    e = await tx(a, (c) => c.query(`DELETE FROM "Project" WHERE id = $1`, [p2.id]));
    check("Deleting a Project (cascading its associations; its Activities detach) commits", e === null, e);
    check("...the detached Activity keeps its own Workspace and stays valid", (await prisma.activityImplementationWorkspace.count({ where: { activityId: a2.id } })) >= 1 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: a2.id } })).projectId === null);
    e = await tx(a, (c) => c.query(`DELETE FROM "ProjectActivity" WHERE id = $1`, [a2.id]));
    check("Deleting an Activity (cascading its associations) commits", e === null, e);
    check("...and the audit history survives (no FK / cascade)", (await prisma.workspaceAssignmentAuditEvent.count({ where: { entityId: p2.id } })) === 1);
  } finally {
    await a.end().catch(() => {}); await b.end().catch(() => {});
    await prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } }).catch((e) => console.warn("cleanup activities", e.message));
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch((e) => console.warn("cleanup projects", e.message));
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: `DBI ${RUN}` } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: owner.id } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: [X.id, Y.id, Z.id] } } }).catch((e) => console.warn("cleanup departments", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
