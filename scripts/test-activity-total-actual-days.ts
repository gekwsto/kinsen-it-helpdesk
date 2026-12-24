/**
 * Total Actual Days for every Activity (owner-approved 2026-12-23).
 * Integration coverage through the REAL API routes (every fixture is created
 * and removed by this script; no existing record is touched).
 *
 *  M. Schema: actualDaysOverridden NOT NULL DEFAULT false; migration applied.
 *  D. Duration contract (standalone + manual-Project Activities): automatic
 *     inclusive working days of the Activity's own Start → Due Date (Mon–Fri
 *     minus active holidays); same working day 1, weekend/holiday 0; missing
 *     date → null; Start > Due rejected; automatic recalculation on a date
 *     change; manual override (incl. 0) kept across date changes; reset;
 *     negative / fractional / non-numeric overrides rejected; Expected date
 *     edits and unrelated edits never recalculate; forged actualDays ignored.
 *  F. Lifecycle + financials (request-origin, Task Sub Type cost 100):
 *     Actual Days exists before completion; non-completed → Actual Cost 0;
 *     completing / reopening / re-completing never change the duration;
 *     editing the duration of a Completed Activity updates its Actual Cost,
 *     the Project rollup and the Excel export; snapshot unchanged; Expected
 *     Days / Estimated Cost unaffected; historical Completed NULL → explicit
 *     "calculate" creates the cost only when asked.
 *  A. Authorization: read-only users see but cannot edit; unrelated users are
 *     rejected; a Belongs-to-only editor (no activity.edit in an implementing
 *     Department) may change dates (automatic recalculation, like Expected
 *     Days) but not set / reset / calculate the duration; re-sending the
 *     unchanged state is allowed; implementers may.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-total-actual-days.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateActivity } from "./workspace-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
    failed++;
  }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: () => undefined }),
    headers: async () => new Headers(),
  },
});

const RUN_ID = Date.now();
const T = `TAD ${RUN_ID}`;

async function main() {
  const { prisma } = await import("@/lib/prisma");
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.", String(err));
    process.exit(0);
  }

  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ActivityStatus } = await import("@prisma/client");
  const ExcelJS = (await import("exceljs")).default;
  const { createDepartment } = await import("@/lib/services/department-service");
  const { calculateWorkingDays } = await import("@/lib/date-only");
  const { loadWorkingCalendar } = await import("@/lib/services/working-calendar-service");
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const projectsPOST = (await import("@/app/api/projects/route")).POST;
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const exportRoute = await import("@/app/api/projects/[id]/export/route");

  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], taskTypes: [] as string[], subTypes: [] as string[], requests: [] as string[] };
  const req = (body?: unknown, method = "POST", url = "http://localhost/x") =>
    new NextRequest(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const as = (u: { id: string }, role: any = Role.USER) => {
    currentSession = { user: { id: u.id, role, customRoleId: null } };
  };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const json = async (res: Response) => res.clone().json().catch(() => ({}));
  const post = async (body: Record<string, unknown>) => {
    const res = await activitiesPOST(req(body));
    const b = await json(res);
    if (b?.id) ids.activities.push(b.id);
    return { status: res.status, body: b };
  };
  const patch = async (id: string, body: Record<string, unknown>) => {
    const res = await activityRoute.PATCH(req(body, "PATCH"), ctx(id));
    return { status: res.status, body: await json(res) };
  };
  const get = async (id: string) => {
    const res = await activityRoute.GET(req(undefined, "GET"), ctx(id));
    return { status: res.status, body: await json(res) };
  };
  const row = (id: string) =>
    prisma.projectActivity.findUniqueOrThrow({
      where: { id },
      select: { title: true, actualDays: true, actualDaysOverridden: true, startDate: true, dueDate: true, expectedDays: true, expectedDaysOverridden: true, taskSubTypeCost: true, status: true, completedAt: true },
    });
  const projectActual = async (projectId: string) => {
    const res = await projectRoute.GET(req(undefined, "GET"), ctx(projectId));
    const b = await json(res);
    return { status: res.status, actual: b.actualCost as string | null, estimated: b.estimatedCost as string | null };
  };
  const exportFinancialsRow = async (projectId: string, title: string) => {
    const r = await exportRoute.GET(req(undefined, "GET"), ctx(projectId));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await r.arrayBuffer()) as any);
    const ws = wb.getWorksheet("Financials")!;
    const header = (ws.getRow(1).values as any[]).map((v) => String(v ?? ""));
    const col = (h: string) => header.indexOf(h);
    let found: { actualDays: number | null; actualCost: number | null } | null = null;
    ws.eachRow((r, i) => {
      if (i === 1) return;
      if (String(r.getCell(col("Activity")).value) === title) {
        const n = (v: any) => (v === null || v === undefined || v === "" ? null : Number(typeof v === "object" && "result" in v ? v.result : v));
        found = { actualDays: n(r.getCell(col("Actual Days")).value), actualCost: n(r.getCell(col("Actual Cost (EUR)")).value) };
      }
    });
    return { status: r.status, row: found as { actualDays: number | null; actualCost: number | null } | null };
  };
  async function makeUser(tag: string, role: any = Role.USER) {
    const u = await prisma.user.create({ data: { email: `tad-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return u;
  }
  const grant = (userId: string, departmentId: string, role: any) =>
    membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

  try {
    const CAL = await loadWorkingCalendar();
    const wd = (s: string, f: string) => calculateWorkingDays(s, f, CAL);
    // A weekday that is an ACTIVE holiday of the default calendar (no hardcoded date).
    const holiday = (await prisma.workingCalendarHoliday.findMany({ where: { isActive: true, calendar: { isDefault: true } }, orderBy: { date: "asc" }, select: { date: true } }))
      .map((h) => h.date.toISOString().slice(0, 10))
      .find((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay()));

    const A = await createDepartment({ name: `${T} Dept A`, slug: `tad-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `tad-b-${RUN_ID}` });
    const C = await createDepartment({ name: `${T} Dept C`, slug: `tad-c-${RUN_ID}` });
    ids.depts.push(A.id, B.id, C.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const subType = await prisma.taskSubType.create({ data: { name: `${T} subtype`, cost: 100 } });
    ids.subTypes.push(subType.id);

    const admin = await makeUser("admin", Role.ADMIN);
    const pmA = await makeUser("pm-a");
    await grant(pmA.id, A.id, DepartmentRole.PROJECT_MANAGER);
    const viewerA = await makeUser("viewer-a");
    await grant(viewerA.id, A.id, DepartmentRole.VIEWER);
    const pmB = await makeUser("pm-b");
    await grant(pmB.id, B.id, DepartmentRole.PROJECT_MANAGER);
    const pmC = await makeUser("pm-c");
    await grant(pmC.id, C.id, DepartmentRole.PROJECT_MANAGER);

    const base = (title: string) => ({ title: `${T} ${title}`, taskTypeId: taskType.id, implementationWorkspaces: [{ departmentId: A.id }] });

    // ═══ M. Schema ═══
    console.log("\n=== M. Schema ===\n");
    const col = await prisma.$queryRawUnsafe<{ is_nullable: string; column_default: string }[]>(`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'ProjectActivity' AND column_name = 'actualDaysOverridden'`);
    check("actualDaysOverridden exists as NOT NULL DEFAULT false", col.length === 1 && col[0].is_nullable === "NO" && col[0].column_default === "false", col);
    const applied = await prisma.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int n FROM "_prisma_migrations" WHERE migration_name = '20261227090000_activity_actual_days_override' AND finished_at IS NOT NULL AND rolled_back_at IS NULL`);
    check("Migration 20261227090000_activity_actual_days_override applied once", applied[0]?.n === 1);

    // ═══ D. Duration contract ═══
    console.log("\n=== D1. Automatic calculation on create (standalone) ===\n");
    as(pmA);
    let r = await post({ ...base("same working day"), departmentId: A.id, startDate: "2026-06-22", dueDate: "2026-06-22" });
    check("Same working day (Mon 22 Jun) → 1, automatic", r.status === 201 && r.body.actualDays === 1 && r.body.actualDaysOverridden === false, r.body);
    r = await post({ ...base("weekend"), departmentId: A.id, startDate: "2026-06-27", dueDate: "2026-06-27" });
    check("Same weekend day (Sat 27 Jun) → 0", r.status === 201 && r.body.actualDays === 0, r.body.actualDays);
    if (holiday) {
      r = await post({ ...base("holiday"), departmentId: A.id, startDate: holiday, dueDate: holiday });
      check(`Same holiday weekday (${holiday}) → 0`, r.status === 201 && r.body.actualDays === 0, r.body.actualDays);
    } else check("(calendar has an active weekday holiday to test with)", false);
    r = await post({ ...base("span"), departmentId: A.id, startDate: "2026-06-22", dueDate: "2026-07-03" });
    const sAuto = r.body;
    check("Inclusive multi-day: Mon 22 Jun → Fri 3 Jul = 10 (weekends excluded)", r.status === 201 && sAuto.actualDays === 10 && sAuto.actualDays === wd("2026-06-22", "2026-07-03"), sAuto.actualDays);
    r = await post({ ...base("xmas"), departmentId: A.id, startDate: "2026-12-21", dueDate: "2027-01-08" });
    check(`Across configured holidays (21 Dec → 8 Jan) = calendar value ${wd("2026-12-21", "2027-01-08")}`, r.status === 201 && r.body.actualDays === wd("2026-12-21", "2027-01-08") && r.body.actualDays! < 15, r.body.actualDays);
    r = await post({ ...base("no due"), departmentId: A.id, startDate: "2026-06-22" });
    check("Missing Due Date → null", r.status === 201 && r.body.actualDays === null && r.body.actualDaysOverridden === false, r.body.actualDays);
    r = await post({ ...base("no dates"), departmentId: A.id });
    check("No dates → null", r.status === 201 && r.body.actualDays === null);
    r = await post({ ...base("reversed"), departmentId: A.id, startDate: "2026-06-26", dueDate: "2026-06-22" });
    check("Start after Due → rejected (400 invalid_date_range)", r.status === 400 && r.body.code === "invalid_date_range", r);
    r = await post({ ...base("forged"), departmentId: A.id, startDate: "2026-06-22", dueDate: "2026-06-26", actualDays: 999 });
    check("A forged client actualDays is ignored (server value 5)", r.status === 201 && r.body.actualDays === 5 && r.body.actualDaysOverridden === false, r.body);
    r = await post({ ...base("create manual"), departmentId: A.id, startDate: "2026-06-22", dueDate: "2026-06-26", actualDaysOverride: 3 });
    const sManual = r.body;
    check("Create with actualDaysOverride 3 (calculated 5) → 3, manual", r.status === 201 && sManual.actualDays === 3 && sManual.actualDaysOverridden === true, r.body);
    r = await post({ ...base("manual no dates"), departmentId: A.id, actualDaysOverride: 4 });
    check("Manual value without dates → 4, manual", r.status === 201 && r.body.actualDays === 4 && r.body.actualDaysOverridden === true, r.body);
    for (const bad of [-1, 2.5, "abc"]) {
      r = await post({ ...base(`bad ${bad}`), departmentId: A.id, actualDaysOverride: bad });
      check(`Override ${JSON.stringify(bad)} rejected by validation (422)`, r.status === 422, r.status);
    }

    console.log("\n=== D2. Edits ===\n");
    r = await patch(sAuto.id, { dueDate: "2026-07-10" });
    check("Automatic value recalculates when Due Date changes (22 Jun → 10 Jul = 15)", r.status === 200 && r.body.actualDays === 15 && r.body.actualDaysOverridden === false, r.body.actualDays);
    r = await patch(sAuto.id, { startDate: "2026-06-29" });
    check("…and when Start Date changes (29 Jun → 10 Jul = 10)", r.status === 200 && r.body.actualDays === 10, r.body.actualDays);
    r = await patch(sAuto.id, { dueDate: "2026-06-26" });
    check("PATCH making Start after Due → 400, nothing changed", r.status === 400 && (await row(sAuto.id)).actualDays === 10, r);
    r = await patch(sAuto.id, { expectedStartDate: "2026-06-01", expectedFinishDate: "2026-08-31" });
    check("Changing Expected dates leaves Actual Days unchanged (10)", r.status === 200 && r.body.actualDays === 10 && r.body.expectedDays === wd("2026-06-01", "2026-08-31"), { a: r.body.actualDays, e: r.body.expectedDays });
    r = await patch(sAuto.id, { actualDaysOverride: 0 });
    check("Manual override 0 accepted → 0, manual", r.status === 200 && r.body.actualDays === 0 && r.body.actualDaysOverridden === true, r.body);
    r = await patch(sAuto.id, { startDate: "2026-06-01", dueDate: "2026-07-31" });
    check("Manual value survives a change of both actual dates (still 0), dates updated", r.status === 200 && r.body.actualDays === 0 && r.body.startDate?.startsWith("2026-06-01"), r.body);
    r = await patch(sAuto.id, { actualDaysOverride: 12 });
    check("Edit manual 0 → 12", r.status === 200 && r.body.actualDays === 12 && r.body.actualDaysOverridden === true);
    r = await patch(sAuto.id, { title: `${T} span renamed`, startDate: "2026-06-01", dueDate: "2026-07-31" });
    check("Edit-form save resending unchanged dates keeps the manual value", r.status === 200 && r.body.actualDays === 12 && r.body.actualDaysOverridden === true);
    for (const bad of [-3, 1.5]) {
      r = await patch(sAuto.id, { actualDaysOverride: bad });
      check(`PATCH override ${bad} rejected (422), value unchanged`, r.status === 422 && (await row(sAuto.id)).actualDays === 12, r.status);
    }
    r = await patch(sAuto.id, { actualDaysOverride: null });
    check("Reset (null) → automatic, recalculated from current dates (1 Jun → 31 Jul)", r.status === 200 && r.body.actualDays === wd("2026-06-01", "2026-07-31") && r.body.actualDaysOverridden === false, r.body);
    r = await patch(sAuto.id, { dueDate: null });
    check("Clearing Due Date on an automatic value → null", r.status === 200 && r.body.actualDays === null, r.body.actualDays);

    // Historical automatic value that differs from the current calculation: unrelated edits never recalculate it.
    const hist = await fixtureCreateActivity(prisma, { data: { title: `${T} historical auto`, departmentId: A.id, startDate: new Date("2026-06-22"), dueDate: new Date("2026-06-26"), actualDays: 99, actualDaysOverridden: false } }, { workspaces: [{ departmentId: A.id }] });
    ids.activities.push(hist.id);
    r = await patch(hist.id, { title: `${T} historical renamed`, description: "unrelated", startDate: "2026-06-22", dueDate: "2026-06-26" });
    check("Unrelated edit (title/description, same dates re-sent) never recalculates a stored value (99 kept)", r.status === 200 && r.body.actualDays === 99, r.body.actualDays);

    console.log("\n=== D3. Manual Project Activity ===\n");
    as(admin, Role.ADMIN);
    const projRes = await projectsPOST(req({ title: `${T} Manual Project`, departmentId: A.id, ownerIds: [admin.id], implementationWorkspaces: [{ departmentId: A.id }] }));
    const manualProject = await json(projRes);
    if (manualProject?.id) ids.projects.push(manualProject.id);
    check("(fixture) manual Project created", projRes.status === 201, manualProject);
    as(pmA);
    r = await post({ ...base("mp auto"), projectId: manualProject.id, startDate: "2026-06-22", dueDate: "2026-06-26" });
    const mpAct = r.body;
    check("Manual-Project Activity: automatic 5", r.status === 201 && mpAct.actualDays === 5 && mpAct.actualDaysOverridden === false, r.body);
    r = await patch(mpAct.id, { actualDaysOverride: 2 });
    check("Manual-Project Activity: override 2", r.status === 200 && r.body.actualDays === 2 && r.body.actualDaysOverridden === true, r.body);
    r = await patch(mpAct.id, { dueDate: "2026-07-03" });
    check("…kept across a Due Date change", r.status === 200 && r.body.actualDays === 2);

    console.log("\n=== D4. Actual-mode Resource Planning / Gantt moves (same PATCH body the boards send) ===\n");
    r = await post({ ...base("rp auto"), departmentId: A.id, startDate: "2026-06-22", dueDate: "2026-06-26" });
    const rpAuto = r.body;
    r = await patch(rpAuto.id, { startDate: "2026-06-29", dueDate: "2026-07-10", resourcePlanningMode: "actual" });
    check("Actual-mode Resource Planning move recalculates an automatic Total Actual Days (29 Jun → 10 Jul = 10)", r.status === 200 && r.body.actualDays === 10 && r.body.actualDaysOverridden === false, r.body.actualDays);
    r = await patch(rpAuto.id, { startDate: "2026-07-06", dueDate: "2026-07-07" });
    check("Actual-mode Gantt drag (Start/Due only) recalculates too (2)", r.status === 200 && r.body.actualDays === 2, r.body.actualDays);
    r = await patch(mpAct.id, { startDate: "2026-08-03", dueDate: "2026-08-28", resourcePlanningMode: "actual" });
    check("…a manual value (2) is kept by an actual-mode move", r.status === 200 && r.body.actualDays === 2 && r.body.actualDaysOverridden === true, r.body.actualDays);
    r = await patch(rpAuto.id, { expectedStartDate: "2026-09-01", expectedFinishDate: "2026-09-30", resourcePlanningMode: "expected" });
    check("Expected-mode move never touches Total Actual Days (still 2)", r.status === 200 && r.body.actualDays === 2, r.body.actualDays);

    // ═══ F. Lifecycle and financials (request-origin) ═══
    console.log("\n=== F. Lifecycle and financials (request-origin, cost 100/day) ===\n");
    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: A.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const roProject = await prisma.project.create({ data: { title: `${T} RO Project`, departmentId: A.id, ownerId: admin.id, projectRequestId: request.id, implementationWorkspaces: { create: [{ departmentId: A.id }] } } as any });
    ids.projects.push(roProject.id);
    const roBody = (title: string, extra: Record<string, unknown> = {}) => ({ ...base(title), projectId: roProject.id, taskSubTypeId: subType.id, ownerId: pmA.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-07-03", startDate: "2026-06-22", dueDate: "2026-06-26", ...extra });
    r = await post(roBody("ro life"));
    const ro = r.body;
    check("Request-origin create: Actual Days 5 exists before completion (automatic)", r.status === 201 && ro.actualDays === 5 && ro.actualDaysOverridden === false, r.body);
    check("Non-completed with 5 Actual Days → Activity Actual Cost 0; Estimated Cost 100 × 10 = 1000", Number(ro.actualCost) === 0 && Number(ro.estimatedCost) === 1000, { ac: ro.actualCost, ec: ro.estimatedCost });
    as(admin, Role.ADMIN);
    let pt = await projectActual(roProject.id);
    check("Project rollup Actual Cost 0 while not completed (Estimated 1000)", pt.status === 200 && Number(pt.actual) === 0 && Number(pt.estimated) === 1000, pt);
    let ex = await exportFinancialsRow(roProject.id, `${T} ro life`);
    check("Excel Financials: Actual Days 5, Actual Cost 0 (not completed)", ex.status === 200 && ex.row?.actualDays === 5 && ex.row?.actualCost === 0, ex);
    as(pmA);
    r = await patch(ro.id, { status: ActivityStatus.COMPLETED, isCompleted: true });
    check("Completing: duration unchanged (5), completedAt set, Actual Cost recognized 500", r.status === 200 && r.body.actualDays === 5 && !!r.body.completedAt && Number(r.body.actualCost) === 500, { d: r.body.actualDays, c: r.body.actualCost });
    as(admin, Role.ADMIN);
    pt = await projectActual(roProject.id);
    check("Project rollup Actual Cost 500", Number(pt.actual) === 500, pt);
    as(pmA);
    r = await patch(ro.id, { actualDaysOverride: 7 });
    check("Manual override on the Completed Activity: 7 → Actual Cost 700 immediately", r.status === 200 && r.body.actualDays === 7 && r.body.actualDaysOverridden === true && Number(r.body.actualCost) === 700, { d: r.body.actualDays, c: r.body.actualCost });
    as(admin, Role.ADMIN);
    pt = await projectActual(roProject.id);
    ex = await exportFinancialsRow(roProject.id, `${T} ro life`);
    check("Project rollup 700 and Excel Financials row 7 days / 700", Number(pt.actual) === 700 && ex.row?.actualDays === 7 && ex.row?.actualCost === 700, { pt, ex });
    as(pmA);
    r = await patch(ro.id, { status: ActivityStatus.IN_PROGRESS, isCompleted: false });
    check("Reopen keeps Actual Days 7 and the manual flag; Actual Cost 0", r.status === 200 && r.body.actualDays === 7 && r.body.actualDaysOverridden === true && Number(r.body.actualCost) === 0, { d: r.body.actualDays, o: r.body.actualDaysOverridden, c: r.body.actualCost });
    as(admin, Role.ADMIN);
    pt = await projectActual(roProject.id);
    check("Project rollup drops back to 0 after reopen (no double counting)", Number(pt.actual) === 0, pt);
    as(pmA);
    r = await patch(ro.id, { status: ActivityStatus.COMPLETED, isCompleted: true });
    check("Re-completing uses the retained duration (7 → 700)", r.status === 200 && r.body.actualDays === 7 && Number(r.body.actualCost) === 700);
    as(admin, Role.ADMIN);
    pt = await projectActual(roProject.id);
    check("Project rollup 700 again (counted once)", Number(pt.actual) === 700, pt);
    const roRow = await row(ro.id);
    check("Task Sub Type cost snapshot unchanged (100); Expected Days unchanged (10, automatic)", Number(roRow.taskSubTypeCost) === 100 && roRow.expectedDays === 10 && roRow.expectedDaysOverridden === false, roRow);
    as(pmA);
    r = await patch(ro.id, { dueDate: "2026-07-03" });
    check("Changing Due Date of the Completed manual Activity keeps 7 / 700", r.status === 200 && r.body.actualDays === 7 && Number(r.body.actualCost) === 700);
    r = await patch(ro.id, { actualDaysOverride: null });
    check("Reset on the Completed Activity → automatic from Start/Due (22 Jun → 3 Jul = 10) → Actual Cost 1000", r.status === 200 && r.body.actualDays === 10 && r.body.actualDaysOverridden === false && Number(r.body.actualCost) === 1000, { d: r.body.actualDays, c: r.body.actualCost });

    // Historical Completed Activity without Actual Days: no fabricated cost; explicit calculate only.
    const histDone = await fixtureCreateActivity(prisma, { data: { title: `${T} historical completed`, projectId: roProject.id, departmentId: A.id, taskTypeId: taskType.id, taskSubTypeId: subType.id, taskSubTypeCost: 100, status: ActivityStatus.COMPLETED, isCompleted: true, completedAt: new Date("2026-07-01T10:00:00Z"), startDate: new Date("2026-06-22"), dueDate: new Date("2026-06-26"), actualDays: null } }, { workspaces: [{ departmentId: A.id }] });
    ids.activities.push(histDone.id);
    let g = await get(histDone.id);
    check("Historical Completed with no Actual Days: null, Actual Cost 0 (nothing fabricated)", g.status === 200 && g.body.actualDays === null && Number(g.body.actualCost ?? 0) === 0, g.body);
    r = await patch(histDone.id, { title: `${T} historical completed renamed` });
    check("…an unrelated edit does not fill it", r.status === 200 && r.body.actualDays === null);

    // ═══ A. Authorization ═══
    console.log("\n=== A. Authorization ===\n");
    // Belongs to B, implemented by A.
    as(admin, Role.ADMIN);
    r = await post({ title: `${T} cross`, taskTypeId: taskType.id, departmentId: B.id, implementationWorkspaces: [{ departmentId: A.id }], startDate: "2026-06-22", dueDate: "2026-06-26" });
    const cross = r.body;
    check("(fixture) Activity belonging to B, implemented by A (5 days)", r.status === 201 && cross.actualDays === 5, r);
    as(pmB);
    r = await patch(histDone.id, { actualDaysOverride: null });
    check("A user with no edit right on the historical Activity cannot calculate it (403)", r.status === 403 && (await row(histDone.id)).actualDays === null, r.status);
    r = await patch(cross.id, { title: `${T} cross renamed` });
    check("Belongs-to editor (B) can make an ordinary edit", r.status === 200, r);
    r = await patch(cross.id, { actualDaysOverride: 3 });
    check("…but cannot set a manual Total Actual Days without implementing-Department activity.edit (403)", r.status === 403 && (await row(cross.id)).actualDays === 5, r.status);
    r = await patch(cross.id, { actualDaysOverride: null });
    check("…re-sending the unchanged automatic state (reset while already automatic and equal) is allowed", r.status === 200 && r.body.actualDays === 5, r);
    r = await patch(cross.id, { dueDate: "2026-07-03" });
    check("…changing actual dates is an operational edit: automatic value recalculates (10), like Expected Days", r.status === 200 && r.body.actualDays === 10, r.body.actualDays);
    as(pmA);
    r = await patch(cross.id, { actualDaysOverride: 4 });
    check("Implementing-Department editor (A) can set the manual value (4)", r.status === 200 && r.body.actualDays === 4 && r.body.actualDaysOverridden === true, r.body);
    as(pmB);
    r = await patch(cross.id, { actualDaysOverride: 4 });
    check("Belongs-to editor re-sending the unchanged manual value 4 is allowed", r.status === 200 && r.body.actualDays === 4, r.status);
    r = await patch(cross.id, { actualDaysOverride: null });
    check("Belongs-to editor cannot reset a manual value (403)", r.status === 403 && (await row(cross.id)).actualDaysOverridden === true, r.status);

    // Mode switches with an IDENTICAL number are still cost-driver changes.
    // cross: due 2026-07-03 → automatic would be 10. Make it manual 10 (A).
    as(pmA);
    r = await patch(cross.id, { actualDaysOverride: 10 });
    check("(fixture) implementer sets manual 10 — equal to the automatic value", r.status === 200 && r.body.actualDays === 10 && r.body.actualDaysOverridden === true, r.body);
    as(pmB);
    r = await patch(cross.id, { actualDaysOverride: null });
    let rowNow = await row(cross.id);
    check("Mode switch manual → automatic with the SAME value (10) is refused without cost-driver rights (403), still manual", r.status === 403 && rowNow.actualDaysOverridden === true && rowNow.actualDays === 10, { s: r.status, o: rowNow.actualDaysOverridden });
    as(pmA);
    r = await patch(cross.id, { actualDaysOverride: null });
    check("(fixture) implementer resets to automatic (10)", r.status === 200 && r.body.actualDays === 10 && r.body.actualDaysOverridden === false, r.body);
    as(pmB);
    r = await patch(cross.id, { actualDaysOverride: 10 });
    rowNow = await row(cross.id);
    check("Mode switch automatic → manual with the SAME value (10) is refused without cost-driver rights (403), still automatic", r.status === 403 && rowNow.actualDaysOverridden === false && rowNow.actualDays === 10, { s: r.status, o: rowNow.actualDaysOverridden });
    as(viewerA);
    r = await patch(cross.id, { actualDaysOverride: 10 });
    rowNow = await row(cross.id);
    check("Read-only VIEWER automatic → manual with the same value is refused, still automatic", (r.status === 403 || r.status === 404) && rowNow.actualDaysOverridden === false, r.status);
    as(pmB);

    as(pmA);
    r = await patch(histDone.id, { actualDaysOverride: null });
    check("Implementer explicitly calculates the historical Completed value (22–26 Jun = 5) → Actual Cost 500", r.status === 200 && r.body.actualDays === 5 && r.body.actualDaysOverridden === false && Number(r.body.actualCost) === 500, { d: r.body.actualDays, c: r.body.actualCost });

    as(viewerA);
    g = await get(sManual.id);
    check("Read-only VIEWER can see Total Actual Days (3, manual)", g.status === 200 && g.body.actualDays === 3 && g.body.actualDaysOverridden === true, g.body);
    r = await patch(sManual.id, { actualDaysOverride: 9 });
    check("Read-only VIEWER cannot edit it (403), value unchanged", r.status === 403 && (await row(sManual.id)).actualDays === 3, r.status);
    r = await patch(sManual.id, { actualDaysOverride: null });
    check("Read-only VIEWER cannot reset it (403)", r.status === 403 && (await row(sManual.id)).actualDaysOverridden === true, r.status);
    r = await patch(sManual.id, { startDate: "2026-06-01" });
    check("Read-only VIEWER cannot change actual dates (403)", r.status === 403, r.status);
    as(pmC);
    r = await patch(sManual.id, { actualDaysOverride: 9 });
    check("Unrelated Department editor: direct API request rejected (403/404), value unchanged", (r.status === 403 || r.status === 404) && (await row(sManual.id)).actualDays === 3, r.status);
    currentSession = null;
    r = await patch(sManual.id, { actualDaysOverride: 9 });
    check("Unauthenticated PATCH returns 401 (not 500), value unchanged", r.status === 401 && r.body?.code === "unauthorized" && (await row(sManual.id)).actualDays === 3, { s: r.status, b: r.body });
    r = await patch(sManual.id, { title: `${T} unauth rename` });
    check("Unauthenticated ordinary PATCH also returns 401, nothing written", r.status === 401 && !(await row(sManual.id)).title.includes("unauth rename"), r.status);
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: T } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["task sub types", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err);
      }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
