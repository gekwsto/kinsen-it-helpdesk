/**
 * Task Sub Type cost propagation with historical cost protection
 * (lib/services/task-sub-type-cost-service.ts, PATCH
 * /api/admin/task-sub-types/[id], PATCH /api/activities/[id]).
 *
 * Integration test against the local database with its OWN tagged fixtures
 * (Department, users, Task Sub Types, Projects, Activities) — existing Task
 * Sub Types and owner data are never touched. One global terminal flag is
 * flipped temporarily for section 4 and restored in `finally`.
 *
 *   1. €100 → €150, 10 days: open 1000 → 1500; completed / cancelled stay
 *      1000; open Activity under a terminal Project stays 1000.
 *   2. Mixed open/closed Project totals; Project GET agrees.
 *   3. Custom terminal configuration respected (Activity ON_HOLD terminal;
 *      Project ON_HOLD terminal).
 *   4. Standalone; reopen (adopts current cost / not under a terminal
 *      Project); null and zero; unchanged / rename / deactivate never re-price.
 *   5. Completed Project financials + Excel export unchanged by a master update.
 *   6. Unauthorized update forbidden, nothing changed.
 *   7. Transaction failure: nothing partially updated (master included).
 *   8. Concurrent completion: an in-flight completion holding the Activity
 *      lock commits first → the Activity is preserved, never re-priced.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-task-sub-type-cost-propagation.ts
 */
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
const RUN = Date.now();
const T = `TSCP${RUN}`;

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, Prisma } = await import("@prisma/client");
  const ExcelJS = (await import("exceljs")).default;
  const { createDepartment } = await import("@/lib/services/department-service");
  const { fixtureCreateProject, fixtureCreateActivity } = await import("./workspace-test-fixture");
  const { computeProjectFinancials } = await import("@/lib/services/project-financials-service");
  const subTypeRoute = await import("@/app/api/admin/task-sub-types/[id]/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const exportRoute = await import("@/app/api/projects/[id]/export/route");

  const req = (body: unknown, method = "PATCH") => new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const patchType = async (id: string, body: unknown) => { const r = await subTypeRoute.PATCH(req(body), { params: Promise.resolve({ id }) }); return { status: r.status, body: (await r.json().catch(() => null)) as any }; };
  const patchActivity = async (id: string, body: unknown) => { const r = await activityRoute.PATCH(req(body), { params: Promise.resolve({ id }) }); return { status: r.status, body: (await r.json().catch(() => null)) as any }; };
  const cost = async (id: string) => { const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id }, select: { taskSubTypeCost: true } }); return a.taskSubTypeCost === null ? null : a.taskSubTypeCost.toFixed(2); };
  const est = async (id: string) => { const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id }, select: { taskSubTypeCost: true, expectedDays: true, actualDays: true, status: true } }); const f = computeProjectFinancials([a]); return { estimated: f.estimatedCost.toFixed(2), actual: f.actualCost.toFixed(2) }; };
  const projectTotals = async (projectId: string) => { const f = computeProjectFinancials(await prisma.projectActivity.findMany({ where: { projectId }, select: { taskSubTypeCost: true, expectedDays: true, actualDays: true, status: true } })); return { estimated: f.estimatedCost.toFixed(2), actual: f.actualCost.toFixed(2) }; };
  const exportCells = async (projectId: string) => {
    const r = await exportRoute.GET(req(undefined, "GET"), { params: Promise.resolve({ id: projectId }) });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await r.arrayBuffer()) as any);
    const cells: string[] = [];
    wb.eachSheet((ws) => ws.eachRow((row) => cells.push(`${ws.name}|${JSON.stringify(row.values)}`)));
    return { status: r.status, cells: cells.filter((c) => !/Exported|Generated|\d{4}-\d{2}-\d{2}T/.test(c)).join("\n") };
  };

  const ids = { users: [] as string[], depts: [] as string[], types: [] as string[], projects: [] as string[], activities: [] as string[] };
  const savedTerminal = { activity: await prisma.globalActivityStatusConfig.findUnique({ where: { status: "ON_HOLD" } }), project: await prisma.globalProjectStatusConfig.findUnique({ where: { status: "ON_HOLD" } }) };
  try {
    const admin = await prisma.user.create({ data: { email: `tscp-admin-${RUN}@kinsen.gr`, name: `${T} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    const plain = await prisma.user.create({ data: { email: `tscp-user-${RUN}@kinsen.gr`, name: `${T} user`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(admin.id, plain.id);
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    const dept = await createDepartment({ name: `${T} Dept`, slug: `tscp-${RUN}` });
    ids.depts.push(dept.id);
    const type = await prisma.taskSubType.create({ data: { name: `${T} Dev`, cost: 100 } });
    const other = await prisma.taskSubType.create({ data: { name: `${T} Other`, cost: 70 } });
    ids.types.push(type.id, other.id);

    const P = async (title: string, status: "IN_PROGRESS" | "COMPLETED" | "CANCELLED" | "ON_HOLD") => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, ownerId: admin.id, departmentId: dept.id, status } });
      ids.projects.push(p.id);
      return p.id;
    };
    const A = async (title: string, f: { projectId?: string | null; status: "TODO" | "IN_PROGRESS" | "ON_HOLD" | "COMPLETED" | "CANCELLED"; typeId?: string; snapshot?: string | null }) => {
      const done = f.status === "COMPLETED";
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${title}`, departmentId: dept.id, projectId: f.projectId ?? null, status: f.status, isCompleted: done, completedAt: done ? new Date("2026-11-20T10:00:00Z") : null, taskSubTypeId: f.typeId ?? type.id, taskSubTypeCost: f.snapshot === undefined ? "100.00" : f.snapshot, expectedDays: 10, actualDays: done ? 10 : null, createdById: admin.id, ownerId: admin.id } });
      ids.activities.push(a.id);
      return a.id;
    };
    const pOpen = await P("Open project", "IN_PROGRESS");
    const pDone = await P("Completed project", "COMPLETED");
    const pCancelled = await P("Cancelled project", "CANCELLED");
    const pHold = await P("On-hold project", "ON_HOLD");
    const aOpen = await A("open", { projectId: pOpen, status: "IN_PROGRESS" });
    const aDone = await A("completed", { projectId: pOpen, status: "COMPLETED" });
    const aCancelled = await A("cancelled", { projectId: pOpen, status: "CANCELLED" });
    const aUnderDone = await A("open under completed project", { projectId: pDone, status: "IN_PROGRESS" });
    const aDoneUnderDone = await A("completed under completed project", { projectId: pDone, status: "COMPLETED" });
    const aUnderCancelled = await A("open under cancelled project", { projectId: pCancelled, status: "TODO" });
    const aStandalone = await A("standalone", { status: "TODO" });
    const aOnHold = await A("on hold", { projectId: pOpen, status: "ON_HOLD" });
    const aUnderHold = await A("open under on-hold project", { projectId: pHold, status: "IN_PROGRESS" });
    const aOtherType = await A("other type", { projectId: pOpen, status: "IN_PROGRESS", typeId: other.id, snapshot: "70.00" });

    const doneSnapshotsBefore = JSON.stringify([await cost(aUnderDone), await cost(aDoneUnderDone)]);

    console.log("\n=== 1. €100 → €150 (10 Expected Days) ===\n");
    const r1 = await patchType(type.id, { cost: 150 });
    check("PATCH 200; master is 150; propagation summary returned", r1.status === 200 && r1.body.cost === 150 && !!r1.body.costPropagation, JSON.stringify(r1.body?.costPropagation));
    check("Open Activity: snapshot 150, Estimated €1,000 → €1,500", (await cost(aOpen)) === "150.00" && (await est(aOpen)).estimated === "1500.00");
    check("Completed Activity: stays €100/day, Estimated and Actual €1,000", (await cost(aDone)) === "100.00" && (await est(aDone)).estimated === "1000.00" && (await est(aDone)).actual === "1000.00");
    check("Cancelled Activity: stays €1,000", (await cost(aCancelled)) === "100.00" && (await est(aCancelled)).estimated === "1000.00");
    check("Open Activity under a COMPLETED Project: stays €1,000", (await cost(aUnderDone)) === "100.00" && (await est(aUnderDone)).estimated === "1000.00");
    check("Open Activity under a CANCELLED Project: stays €1,000", (await cost(aUnderCancelled)) === "100.00");
    check("Standalone open Activity: re-priced to 150", (await cost(aStandalone)) === "150.00");
    check("Open ON_HOLD Activity (non-terminal by config) and open Activity of an ON_HOLD Project: re-priced", (await cost(aOnHold)) === "150.00" && (await cost(aUnderHold)) === "150.00");
    check("Another Task Sub Type's Activity untouched (70)", (await cost(aOtherType)) === "70.00");
    const s1 = r1.body.costPropagation;
    check(`Summary: 4 updated, 2 terminal Activities, 3 under terminal Projects; re-priced Estimated 4000.00 → 6000.00`, s1.updated === 4 && s1.preservedTerminalActivity === 2 && s1.preservedTerminalProject === 3 && s1.estimatedCostBefore === "4000.00" && s1.estimatedCostAfter === "6000.00", JSON.stringify(s1));

    console.log("\n=== 2. Mixed open/closed totals ===\n");
    const tOpen = await projectTotals(pOpen);
    // aOpen 1500 + aDone 1000 + aCancelled 1000 + aOnHold 1500 + aOtherType 700; actual: aDone 1000
    check("Open Project totals: Estimated 5700.00, Actual 1000.00", tOpen.estimated === "5700.00" && tOpen.actual === "1000.00", JSON.stringify(tOpen));
    const pg = (await (await projectRoute.GET(req(undefined, "GET"), { params: Promise.resolve({ id: pOpen }) })).json()) as any;
    check("Project GET reports the same totals (shared calculation)", pg.estimatedCost === "5700" && pg.actualCost === "1000", `${pg.estimatedCost}/${pg.actualCost}`);

    console.log("\n=== 3. Custom terminal configuration ===\n");
    await prisma.globalActivityStatusConfig.update({ where: { status: "ON_HOLD" }, data: { isTerminal: true } });
    await prisma.globalProjectStatusConfig.update({ where: { status: "ON_HOLD" }, data: { isTerminal: true } });
    const r3 = await patchType(type.id, { cost: 160 });
    check("Activity ON_HOLD configured terminal → preserved (150); Project ON_HOLD configured terminal → its open Activity preserved (150)", r3.status === 200 && (await cost(aOnHold)) === "150.00" && (await cost(aUnderHold)) === "150.00");
    check("...other open Activities follow (160)", (await cost(aOpen)) === "160.00" && (await cost(aStandalone)) === "160.00");
    await prisma.globalActivityStatusConfig.update({ where: { status: "ON_HOLD" }, data: { isTerminal: savedTerminal.activity!.isTerminal } });
    await prisma.globalProjectStatusConfig.update({ where: { status: "ON_HOLD" }, data: { isTerminal: savedTerminal.project!.isTerminal } });

    console.log("\n=== 4. Unchanged / rename / deactivate / null / zero / reopen ===\n");
    const stamp = async () => (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aOpen }, select: { updatedAt: true } })).updatedAt.toISOString();
    const st0 = await stamp();
    const same = await patchType(type.id, { cost: 160 });
    const sameStr = await patchType(type.id, { cost: 160.0 });
    check("Re-saving the same cost (160 / 160.0): no propagation, Activity row untouched", same.body.costPropagation === null && sameStr.body.costPropagation === null && (await stamp()) === st0);
    const ren = await patchType(type.id, { name: `${T} Dev renamed` });
    check("Rename: no propagation", ren.status === 200 && ren.body.costPropagation === null && (await stamp()) === st0);
    const deact = await patchType(type.id, { isActive: false });
    const react = await patchType(type.id, { isActive: true });
    check("Deactivate / reactivate: no propagation", deact.body.costPropagation === null && react.body.costPropagation === null && (await stamp()) === st0);
    const cleared = await patchType(type.id, { cost: null });
    check("Clearing the master cost (null): no propagation — open Activities keep 160 as their own estimate", cleared.status === 200 && cleared.body.cost === null && cleared.body.costPropagation === null && (await cost(aOpen)) === "160.00");
    const zero = await patchType(type.id, { cost: 0 });
    check("null → 0 is a real change: open Activities re-priced to 0.00 (Estimated €0), closed ones untouched", zero.body.costPropagation?.updated >= 1 && (await cost(aOpen)) === "0.00" && (await est(aOpen)).estimated === "0.00" && (await cost(aDone)) === "100.00");
    const zeroAgain = await patchType(type.id, { cost: 0 });
    check("0 → 0: unchanged, no propagation (0 is never confused with null)", zeroAgain.body.costPropagation === null);
    await patchType(type.id, { cost: 150 });

    // Reopen
    const reopen = await patchActivity(aDone, { status: "IN_PROGRESS" });
    check("Reopening a completed Activity of an open Project adopts the CURRENT master cost (100 → 150)", reopen.status === 200 && (await cost(aDone)) === "150.00", `${reopen.status} ${JSON.stringify(reopen.body).slice(0, 200)}`);
    const reopenCancelled = await patchActivity(aCancelled, { status: "TODO" });
    check("Reopening a cancelled Activity adopts the current cost too (terminal → non-terminal)", reopenCancelled.status === 200 && (await cost(aCancelled)) === "150.00");
    const reopenUnderDone = await patchActivity(aDoneUnderDone, { status: "IN_PROGRESS" });
    check("Reopening an Activity under a COMPLETED Project keeps its historical cost (100)", reopenUnderDone.status === 200 && (await cost(aDoneUnderDone)) === "100.00");
    const nonReopen = await patchActivity(aOpen, { status: "ON_HOLD" });
    await patchType(type.id, { cost: 155 });
    await patchType(type.id, { cost: 150 });
    const backFromHold = await patchActivity(aOpen, { status: "IN_PROGRESS" });
    check("A non-terminal → non-terminal status change is not a reopen (snapshot follows only master updates)", nonReopen.status === 200 && backFromHold.status === 200 && (await cost(aOpen)) === "150.00");
    const complete = await patchActivity(aDone, { status: "COMPLETED" });
    check("Completing again keeps the snapshot (150) and freezes it", complete.status === 200 && (await cost(aDone)) === "150.00");

    console.log("\n=== 5. Completed Project financials and Excel export unchanged ===\n");
    check("Completed Project's Activity snapshots never changed by any master update so far (100 / 100)", JSON.stringify([await cost(aUnderDone), await cost(aDoneUnderDone)]) === doneSnapshotsBefore && doneSnapshotsBefore === JSON.stringify(["100.00", "100.00"]));
    const totalsDoneBefore = await projectTotals(pDone);
    const exportDoneBefore = await exportCells(pDone);
    const exportOpenBefore = await exportCells(pOpen);
    await patchType(type.id, { cost: 175 });
    check("Completed Project totals identical after master updates", JSON.stringify(await projectTotals(pDone)) === JSON.stringify(totalsDoneBefore), JSON.stringify([totalsDoneBefore, await projectTotals(pDone)]));
    const exportDoneAfter = await exportCells(pDone);
    check("Completed Project Excel export: every cell identical (no dynamic re-pricing from the master)", exportDoneBefore.status === 200 && exportDoneAfter.status === 200 && exportDoneAfter.cells === exportDoneBefore.cells && exportDoneBefore.cells.length > 0);
    const exportOpenAfter = await exportCells(pOpen);
    check("Open Project Excel export changes (its open Activities were re-priced) — the export reads the stored snapshots", exportOpenAfter.status === 200 && exportOpenAfter.cells !== exportOpenBefore.cells && exportOpenAfter.cells.includes("175"));

    console.log("\n=== 6. Unauthorized ===\n");
    currentSession = { user: { id: plain.id, role: Role.USER, customRoleId: null } };
    const forbidden = await patchType(type.id, { cost: 999 });
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    check("USER without taskType.manage → 403; master and snapshots unchanged", forbidden.status === 403 && Number((await prisma.taskSubType.findUniqueOrThrow({ where: { id: type.id } })).cost) === 175 && (await cost(aOpen)) === "175.00");

    console.log("\n=== 7. Transaction failure ===\n");
    const snapAll = async () => JSON.stringify(await prisma.projectActivity.findMany({ where: { id: { in: ids.activities } }, orderBy: { id: "asc" }, select: { id: true, taskSubTypeCost: true, updatedAt: true } }));
    const before7 = await snapAll();
    await prisma.$executeRawUnsafe(`CREATE FUNCTION tscp_fail() RETURNS trigger AS $$ BEGIN IF NEW.id = '${aStandalone}' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER tscp_fail BEFORE UPDATE ON "ProjectActivity" FOR EACH ROW EXECUTE FUNCTION tscp_fail()`);
    let failStatus = 0;
    try { failStatus = (await patchType(type.id, { cost: 200 })).status; } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER tscp_fail ON "ProjectActivity"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION tscp_fail()`);
    }
    check("Injected failure while re-pricing → 500; master cost still 175 and NO Activity changed", failStatus === 500 && Number((await prisma.taskSubType.findUniqueOrThrow({ where: { id: type.id } })).cost) === 175 && (await snapAll()) === before7, String(failStatus));

    console.log("\n=== 8. Concurrent completion ===\n");
    const aRace = await A("race", { projectId: pOpen, status: "IN_PROGRESS", snapshot: "175.00" });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let lockedFlag!: () => void;
    const locked = new Promise<void>((r) => (lockedFlag = r));
    const completion = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ProjectActivity" WHERE id = ${aRace} FOR UPDATE`;
      await tx.projectActivity.update({ where: { id: aRace }, data: { status: "COMPLETED", isCompleted: true, completedAt: new Date(), actualDays: 10 } });
      lockedFlag();
      await gate;
    }, { timeout: 30_000 });
    await locked;
    const propagation = patchType(type.id, { cost: 210 });
    await new Promise((r) => setTimeout(r, 800));
    const stillPending = await Promise.race([propagation.then(() => "done"), new Promise((r) => setTimeout(() => r("pending"), 50))]);
    release();
    await completion;
    const r8 = await propagation;
    check("Master update waits for the in-flight completion (Activity row lock)", stillPending === "pending");
    check("...then sees it COMPLETED and preserves its cost (175); other open Activities re-priced (210)", r8.status === 200 && (await cost(aRace)) === "175.00" && (await cost(aOpen)) === "210.00", JSON.stringify(r8.body?.costPropagation));

    const patchProject = async (id: string, body: unknown) => { const r = await projectRoute.PATCH(req(body), { params: Promise.resolve({ id }) }); return { status: r.status, body: (await r.json().catch(() => null)) as any }; };
    const getActivity = async (id: string) => (await (await activityRoute.GET(req(undefined, "GET"), { params: Promise.resolve({ id }) })).json()) as any;
    const newType = async (name: string, c: number | null) => { const t = await prisma.taskSubType.create({ data: { name: `${T} ${name}`, cost: c } }); ids.types.push(t.id); return t.id; };

    console.log("\n=== 9. Project reopen refreshes only its non-terminal Activities ===\n");
    const rType = await newType("Reopen", 100);
    const pR = await P("Reopen project", "COMPLETED");
    const rOpen = await A("reopen: open", { projectId: pR, status: "IN_PROGRESS", typeId: rType });
    const rDone = await A("reopen: completed", { projectId: pR, status: "COMPLETED", typeId: rType });
    const rCancelled = await A("reopen: cancelled", { projectId: pR, status: "CANCELLED", typeId: rType });
    const rOther = await A("reopen: other type", { projectId: pR, status: "TODO", typeId: other.id, snapshot: "70.00" });
    await patchType(rType, { cost: 150 });
    check("9a. Master 100 → 150 while the Project is COMPLETED: every Activity of it keeps 100", (await cost(rOpen)) === "100.00" && (await cost(rDone)) === "100.00" && (await cost(rCancelled)) === "100.00");
    const otherMaster = (await prisma.taskSubType.findUniqueOrThrow({ where: { id: other.id } })).cost!.toFixed(2);
    const reopen1 = await patchProject(pR, { status: "IN_PROGRESS" });
    check("9b. Reopen (COMPLETED → IN_PROGRESS) → 200; the open Activity adopts the current master (150)", reopen1.status === 200 && (await cost(rOpen)) === "150.00", JSON.stringify(reopen1.body?.error ?? reopen1.status));
    check("9c. ...terminal Activities keep their historical snapshot (Completed 100, Cancelled 100)", (await cost(rDone)) === "100.00" && (await cost(rCancelled)) === "100.00");
    check(`9d. ...an open Activity of another Sub Type follows ITS master (${otherMaster})`, (await cost(rOther)) === otherMaster);
    const respAct = (reopen1.body?.activities ?? []).find((a: any) => a.id === rOpen);
    check("9e. The PATCH response already reports the re-priced Activity (no stale cost)", !respAct || Number(respAct.taskSubTypeCost) === 150, JSON.stringify(respAct?.taskSubTypeCost));
    const reclose = await patchProject(pR, { status: "COMPLETED" });
    await patchType(rType, { cost: null });
    const reopenNull = await patchProject(pR, { status: "IN_PROGRESS" });
    check("9f. Master cleared (null) → reopen keeps the existing snapshot (150)", reclose.status === 200 && reopenNull.status === 200 && (await cost(rOpen)) === "150.00");
    await patchProject(pR, { status: "COMPLETED" });
    await patchType(rType, { cost: 0 });
    check("9g. Master 0 while COMPLETED → still preserved (150)", (await cost(rOpen)) === "150.00");
    await patchProject(pR, { status: "IN_PROGRESS" });
    check("9h. Reopen → zero is a valid cost: open Activity 0.00; Completed still 100", (await cost(rOpen)) === "0.00" && (await cost(rDone)) === "100.00");
    const touched = await prisma.projectActivity.findUniqueOrThrow({ where: { id: rOpen }, select: { updatedAt: true } });
    await patchProject(pR, { title: `${T} Reopen project (renamed)` });
    check("9i. A non-status Project save re-prices nothing", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: rOpen }, select: { updatedAt: true } })).updatedAt.getTime() === touched.updatedAt.getTime());

    console.log("\n=== 10. Saves on closed work never refresh the snapshot ===\n");
    const fType = await newType("Frozen", 100);
    const fDone = await A("frozen: completed", { projectId: pOpen, status: "COMPLETED", typeId: fType });
    const fUnderDone = await A("frozen: open under completed project", { projectId: pDone, status: "IN_PROGRESS", typeId: fType });
    const fOpen = await A("frozen: open control", { projectId: pOpen, status: "IN_PROGRESS", typeId: fType });
    await patchType(fType, { cost: 150 });
    check("10a. (setup) master 150: open control re-priced, closed work kept 100", (await cost(fOpen)) === "150.00" && (await cost(fDone)) === "100.00" && (await cost(fUnderDone)) === "100.00");
    const fs1 = await patchActivity(fDone, { title: `${T} frozen: completed (renamed)`, taskSubTypeId: fType });
    check("10b. Completed Activity: title + unchanged Sub Type saved → 200, snapshot stays 100", fs1.status === 200 && (await cost(fDone)) === "100.00", JSON.stringify(fs1.body?.error));
    const fs2 = await patchActivity(fUnderDone, { title: `${T} frozen: open under completed project (renamed)`, taskSubTypeId: fType });
    check("10c. Open Activity under a COMPLETED Project: same save → snapshot stays 100", fs2.status === 200 && (await cost(fUnderDone)) === "100.00", JSON.stringify(fs2.body?.error));
    // Stale form: loaded while the master had no cost (manual estimate shown and resent), master set meanwhile.
    const mType = await newType("Manual then fixed", null);
    const mDone = await A("frozen: manual estimate completed", { projectId: pOpen, status: "COMPLETED", typeId: mType });
    await patchType(mType, { cost: 150 });
    const fs3 = await patchActivity(mDone, { title: `${T} frozen: manual (renamed)`, taskSubTypeId: mType, manualEstimatedCost: 100 });
    check("10d. Stale form resends manualEstimatedCost after the master got a cost → closed Activity keeps 100 (never the new 150)", fs3.status === 200 && (await cost(mDone)) === "100.00", JSON.stringify(fs3.body?.error));
    const nType = await newType("No fixed cost", null);
    const nDone = await A("frozen: explicit manual", { projectId: pOpen, status: "COMPLETED", typeId: nType, snapshot: "80.00" });
    const fs4 = await patchActivity(nDone, { taskSubTypeId: nType, manualEstimatedCost: 90 });
    check("10e. Explicit manual estimate edit (Sub Type without configured cost) on a closed Activity is applied (80 → 90)", fs4.status === 200 && (await cost(nDone)) === "90.00", JSON.stringify(fs4.body?.error));
    const fs5 = await patchActivity(fDone, { taskSubTypeId: other.id });
    check(`10f. Explicit Sub Type change on a closed Activity re-snapshots to the chosen Sub Type's cost (${otherMaster})`, fs5.status === 200 && (await cost(fDone)) === otherMaster, JSON.stringify(fs5.body?.error));
    // Existing behavior (documented, no new rule): an explicit Sub Type change
    // is the user's own re-pricing choice. Switching a closed Activity back to
    // its original Sub Type in a LATER save takes that Sub Type's CURRENT
    // master (150) — the original 100 is not restored. The edit form shows
    // that same master figure before saving, so it is never silent.
    const fBack = await patchActivity(fDone, { taskSubTypeId: fType });
    check("10f2. (existing behavior) Explicit change back to the original Sub Type → its current master 150, not the historical 100", fBack.status === 200 && (await cost(fDone)) === "150.00", JSON.stringify(fBack.body?.error));
    const fs6 = await patchActivity(fOpen, { status: "COMPLETED", isCompleted: true, taskSubTypeId: fType });
    check("10g. Completing an open Activity (Sub Type resent) keeps its current snapshot (150)", fs6.status === 200 && (await cost(fOpen)) === "150.00", JSON.stringify(fs6.body?.error));

    console.log("\n=== 11. Edit form receives the historical flag ===\n");
    const gDone = await getActivity(mDone), gUnder = await getActivity(fUnderDone), gOpen = await getActivity(aOpen);
    check("11a. GET: completed Activity → costSnapshotFrozen true, stored taskSubTypeCost 100 (master is 150)", gDone.costSnapshotFrozen === true && Number(gDone.taskSubTypeCost) === 100);
    check("11b. GET: open Activity under a completed Project → frozen", gUnder.costSnapshotFrozen === true);
    check("11c. GET: open Activity of an open Project → not frozen", gOpen.costSnapshotFrozen === false);

    console.log("\n=== 12. Reopen racing a master update ===\n");
    const cType = await newType("Concurrent", 100);
    const pC = await P("Concurrent project", "COMPLETED");
    const cOpen = await A("concurrent: open", { projectId: pC, status: "IN_PROGRESS", typeId: cType });
    const cDone = await A("concurrent: completed", { projectId: pC, status: "COMPLETED", typeId: cType });
    const [rm, rp] = await Promise.all([patchType(cType, { cost: 175 }), patchProject(pC, { status: "IN_PROGRESS" })]);
    check("12a. Both succeed (no deadlock: TaskSubType → Project → Activity in both paths)", rm.status === 200 && rp.status === 200, `${rm.status}/${rp.status}`);
    check("12b. Whichever commits first, the reopened Project's open Activity ends at 175; the completed one keeps 100", (await cost(cOpen)) === "175.00" && (await cost(cDone)) === "100.00", `${await cost(cOpen)}/${await cost(cDone)}`);

    console.log("\n=== 13. Reopen is atomic ===\n");
    const aType = await newType("Atomic", 100);
    const pAtomic = await P("Atomic project", "COMPLETED");
    const atomicOpen = await A("atomic: open", { projectId: pAtomic, status: "IN_PROGRESS", typeId: aType });
    await patchType(aType, { cost: 150 });
    await prisma.$executeRawUnsafe(`CREATE FUNCTION tscp_fail() RETURNS trigger AS $$ BEGIN IF NEW.id = '${atomicOpen}' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER tscp_fail BEFORE UPDATE ON "ProjectActivity" FOR EACH ROW EXECUTE FUNCTION tscp_fail()`);
    let atomicStatus = 0;
    try { atomicStatus = (await patchProject(pAtomic, { status: "IN_PROGRESS" })).status; } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER tscp_fail ON "ProjectActivity"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION tscp_fail()`);
    }
    const pAtomicAfter = await prisma.project.findUniqueOrThrow({ where: { id: pAtomic }, select: { status: true } });
    check("13a. Failure while re-pricing → error response; Project still COMPLETED and the Activity still 100", atomicStatus >= 500 && pAtomicAfter.status === "COMPLETED" && (await cost(atomicOpen)) === "100.00", `${atomicStatus} ${pAtomicAfter.status}`);
  } finally {
    if (savedTerminal.activity) await prisma.globalActivityStatusConfig.update({ where: { status: "ON_HOLD" }, data: { isTerminal: savedTerminal.activity.isTerminal } }).catch(() => {});
    if (savedTerminal.project) await prisma.globalProjectStatusConfig.update({ where: { status: "ON_HOLD" }, data: { isTerminal: savedTerminal.project.isTerminal } }).catch(() => {});
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS tscp_fail ON "ProjectActivity"`).catch(() => {});
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS tscp_fail()`).catch(() => {});
    await prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } }).catch((e) => console.error("cleanup activities", e.message));
    await prisma.project.deleteMany({ where: { title: { startsWith: T } } }).catch((e) => console.error("cleanup projects", e.message));
    await prisma.taskSubType.deleteMany({ where: { id: { in: ids.types } } }).catch((e) => console.error("cleanup types", e.message));
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment", "departmentMembership"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup dept", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("crashed", e); process.exit(1); });
