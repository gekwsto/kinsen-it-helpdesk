/**
 * Activities — Expected Dates for every Activity + classification flags
 * (Extra Requirement / Day-to-Day Task). Exercises the REAL routes with a
 * mocked session, for request-origin AND non-request-origin Activities.
 *
 *  M. Migration: columns NOT NULL DEFAULT false; a test-owned row written without
 *     the columns (pre-migration shape) defaults to false/false.
 *  C. Create: optional Expected dates outside request-origin (working-day
 *     Expected Days), validation, request-origin requirements unchanged,
 *     flags persisted (default false, both together allowed).
 *  E. Edit: non-request-origin recalculates Expected Days on date change;
 *     request-origin keeps its manual Expected Days; flags toggle; an
 *     unrelated edit changes nothing else; permissions enforced.
 *  F. Filters (GET /api/activities): independent yes/no filters.
 *  X. Export: Activities sheet has Expected Start/Finish/Days once and the
 *     two flags as Yes/No.
 *  R. Expected-mode Resource Planning places a non-request-origin Activity
 *     by its Expected dates.
 *  D. Total Actual Days (date-based contract): every origin = Start → Due
 *     Date working days (Expected dates and completion date never used;
 *     missing date → null), same-day, weekends, reopen keeps it,
 *     create-as-completed; Actual Cost only while COMPLETED; no historical
 *     row touched.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-expected-dates-and-classification.ts
 */
import { mock } from "node:test";
import * as React from "react";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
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
const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus } = await import("@prisma/client");
  const ExcelJS = (await import("exceljs")).default;
  const { createDepartment } = await import("@/lib/services/department-service");
  const { getResourcePlanningEvents } = await import("@/lib/services/resource-planning-service");
  const activitiesRoute = await import("@/app/api/activities/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const exportRoute = await import("@/app/api/projects/[id]/export/route");

  const T = `AEC${RUN_ID}`;
  const ids = { depts: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[], requests: [] as string[], subTypes: [] as string[] };
  const req = (b?: unknown, method = "POST", url = "http://localhost/x") => new NextRequest(url, { method, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const call = async (p: Promise<Response>) => { const r = await p; return { status: r.status, body: await r.json().catch(() => ({})) as any }; };
  const user = async (tag: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `aec-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
  const role = async (tag: string, keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `AEC_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const startedAt = new Date();
  // Historical durations/costs of every pre-existing Activity — must be byte-identical at the end.
  const historicalSnapshot = async () => JSON.stringify(await prisma.projectActivity.findMany({ where: { createdAt: { lt: startedAt } }, orderBy: { id: "asc" }, select: { id: true, actualDays: true, expectedDays: true, taskSubTypeCost: true, completedAt: true, startDate: true, expectedStartDate: true } }));
  const historicalBefore = await historicalSnapshot();

  const admin = await user("admin", Role.ADMIN);
  try {
    // ═══ M ═══
    console.log("\n=== M. Migration ===\n");
    const cols = await prisma.$queryRawUnsafe<{ column_name: string; is_nullable: string; column_default: string }[]>(`SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'ProjectActivity' AND column_name IN ('isExtraRequirement','isDayToDayTask') ORDER BY column_name`);
    check("Both columns exist as NOT NULL DEFAULT false", cols.length === 2 && cols.every((c) => c.is_nullable === "NO" && c.column_default === "false"), JSON.stringify(cols));

    // ── fixtures ──
    const dept = await createDepartment({ name: `${T} Dept`, slug: `aec-${RUN_ID}` });
    ids.depts.push(dept.id);
    // Default for rows that never set the flags — asserted on TEST-OWNED
    // fixtures only (other Activities in the database may legitimately carry
    // flags set by real users). A raw INSERT that omits both columns — the
    // shape of every row written before the migration — must land false/false.
    const legacyId = `aec-legacy-${RUN_ID}`;
    // (One transaction: the DB requires ≥1 implementation Workspace at commit.)
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`INSERT INTO "ProjectActivity" ("id", "title", "updatedAt") VALUES ($1, $2, NOW())`, legacyId, `${T} Legacy row without flags`);
      await tx.activityImplementationWorkspace.create({ data: { activityId: legacyId, departmentId: dept.id } });
    });
    const legacy = await prisma.projectActivity.findUniqueOrThrow({ where: { id: legacyId }, select: { isExtraRequirement: true, isDayToDayTask: true } });
    check("A test-owned row inserted WITHOUT the flag columns (pre-migration shape) defaults to both flags false", legacy.isExtraRequirement === false && legacy.isDayToDayTask === false, JSON.stringify(legacy));
    await prisma.projectActivity.delete({ where: { id: legacyId } }); // keep it out of the list/filter assertions below
    const taskType = await prisma.taskType.findFirstOrThrow({ where: { isActive: true }, select: { id: true } });
    const subType = await prisma.taskSubType.create({ data: { name: `${T} SubType`, cost: 100, isActive: true } });
    ids.subTypes.push(subType.id);
    const manualProject = await fixtureCreateProject(prisma, { data: { title: `${T} Manual Project`, departmentId: dept.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [dept.id] });
    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: dept.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const roProject = await fixtureCreateProject(prisma, { data: { title: `${T} RO Project`, departmentId: dept.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, projectRequestId: request.id } }, { workspaces: [dept.id] });
    ids.projects.push(manualProject.id, roProject.id);
    const base = { implementationWorkspaces: [{ departmentId: dept.id }], taskTypeId: taskType.id };

    // ═══ C ═══
    console.log("\n=== C. Create ===\n");
    as(admin, Role.ADMIN);
    let r = await call(activitiesRoute.POST(req({ ...base, title: `${T} Manual with expected`, projectId: manualProject.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26", isExtraRequirement: true, isDayToDayTask: true })));
    const aManual = r.body;
    check("Manual-Project Activity with Expected dates + BOTH flags → 201", r.status === 201, JSON.stringify(r.body).slice(0, 200));
    let row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aManual.id } });
    check("…Expected dates persisted (UTC calendar dates) and Expected Days = 5 working days (Mon 22 → Fri 26, both days included)", row.expectedStartDate?.toISOString() === "2026-06-22T00:00:00.000Z" && row.expectedFinishDate?.toISOString() === "2026-06-26T00:00:00.000Z" && row.expectedDays === 5, `${row.expectedStartDate?.toISOString()} ${row.expectedDays}`);
    check("…both flags true (both may be set together)", row.isExtraRequirement && row.isDayToDayTask);
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} Standalone plain` })));
    const aPlain = r.body;
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aPlain.id } });
    check("Standalone Activity without Expected dates → 201; dates/days null; flags default false", r.status === 201 && row.expectedStartDate === null && row.expectedFinishDate === null && row.expectedDays === null && !row.isExtraRequirement && !row.isDayToDayTask);
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} Standalone one date`, expectedStartDate: "2026-07-01", isDayToDayTask: true })));
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: r.body.id } });
    check("Only Expected Start → 201; Expected Days stays null (never fabricated); single flag", r.status === 201 && row.expectedStartDate !== null && row.expectedFinishDate === null && row.expectedDays === null && !row.isExtraRequirement && row.isDayToDayTask);
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} Bad order`, expectedStartDate: "2026-07-10", expectedFinishDate: "2026-07-01" })));
    check("Expected Finish before Start (non-request-origin) → 400 invalid_expected_dates", r.status === 400 && r.body.code === "invalid_expected_dates", JSON.stringify(r.body));
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} RO missing`, projectId: roProject.id })));
    check("Request-origin Activity without Expected dates / Sub Type / Owner → 400 (requirements unchanged)", r.status === 400 && r.body.code === "request_origin_fields_required" && ["expectedStartDate", "expectedFinishDate"].every((f) => r.body.missingFields?.includes(f)), JSON.stringify(r.body));
    // Expected Days entered manually (9 = the calculated value) — a MANUAL
    // value, so later Expected date changes keep it (checked below).
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} RO full`, projectId: roProject.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-07-03", expectedDaysOverride: 9, taskSubTypeId: subType.id, ownerId: admin.id, isExtraRequirement: true })));
    const aRo = r.body;
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aRo?.id ?? "x" } }).catch(() => null as any);
    check("Request-origin Activity with all required fields + flag → 201; Expected Days 9; Estimated Cost 100 × 9 = 900", r.status === 201 && row?.expectedDays === 9 && Number(aRo.estimatedCost) === 900 && row.isExtraRequirement && !row.isDayToDayTask, JSON.stringify(r.body).slice(0, 300));

    // ═══ E ═══
    console.log("\n=== E. Edit ===\n");
    r = await call(activityRoute.PATCH(req({ expectedFinishDate: "2026-07-03" }, "PATCH"), ctx(aManual.id)));
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aManual.id } });
    check("Non-request-origin: changing Expected Finish recalculates Expected Days (Mon 22 Jun → Fri 3 Jul = 10, both days included)", r.status === 200 && row.expectedDays === 10, `${r.status} ${row.expectedDays}`);
    r = await call(activityRoute.PATCH(req({ isExtraRequirement: false }, "PATCH"), ctx(aManual.id)));
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aManual.id } });
    check("Toggling one flag leaves the other untouched", r.status === 200 && !row.isExtraRequirement && row.isDayToDayTask);
    r = await call(activityRoute.PATCH(req({ expectedStartDate: null, expectedFinishDate: null }, "PATCH"), ctx(aManual.id)));
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aManual.id } });
    check("Clearing both Expected dates (optional) → null dates, Expected Days null", r.status === 200 && row.expectedStartDate === null && row.expectedFinishDate === null && row.expectedDays === null);
    const roBefore = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aRo.id } });
    r = await call(activityRoute.PATCH(req({ expectedFinishDate: "2026-07-10", isDayToDayTask: true }, "PATCH"), ctx(aRo.id)));
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aRo.id } });
    check("Request-origin: Expected date change keeps the manual Expected Days (9) and cost; flag set", r.status === 200 && row.expectedDays === 9 && row.expectedFinishDate?.toISOString() === "2026-07-10T00:00:00.000Z" && Number(row.taskSubTypeCost) === Number(roBefore.taskSubTypeCost) && row.isDayToDayTask, `${r.status} ${row.expectedDays}`);
    const snap = (x: any) => JSON.stringify([x.expectedStartDate, x.expectedFinishDate, x.expectedDays, x.startDate, x.dueDate, x.taskSubTypeCost, x.actualDays, x.projectId, x.isExtraRequirement, x.isDayToDayTask]);
    const before = snap(await prisma.projectActivity.findUniqueOrThrow({ where: { id: aRo.id } }));
    r = await call(activityRoute.PATCH(req({ title: `${T} RO full renamed` }, "PATCH"), ctx(aRo.id)));
    check("Unrelated edit (title) changes no date, duration, cost, project or flag", r.status === 200 && snap(await prisma.projectActivity.findUniqueOrThrow({ where: { id: aRo.id } })) === before);
    // Edit-form shaped payload (always sends both Expected dates + both flags): unchanged values change nothing.
    const plainBefore = snap(await prisma.projectActivity.findUniqueOrThrow({ where: { id: aPlain.id } }));
    r = await call(activityRoute.PATCH(req({ title: `${T} Standalone plain`, expectedStartDate: null, expectedFinishDate: null, isExtraRequirement: false, isDayToDayTask: false }, "PATCH"), ctx(aPlain.id)));
    check("Edit-form save with unchanged Expected dates/flags changes nothing", r.status === 200 && snap(await prisma.projectActivity.findUniqueOrThrow({ where: { id: aPlain.id } })) === plainBefore);
    // Permissions.
    const viewer = await user("viewer"); const editor = await user("editor");
    const viewRole = await role("VIEW", ["activity.view"]); const editRole = await role("EDIT", ["activity.view", "activity.edit"]);
    await membershipFixture.create({ data: { userId: viewer.id, departmentId: dept.id, role: DepartmentRole.VIEWER, customRoleId: viewRole.id, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    await membershipFixture.create({ data: { userId: editor.id, departmentId: dept.id, role: DepartmentRole.VIEWER, customRoleId: editRole.id, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    as(viewer);
    r = await call(activityRoute.PATCH(req({ isExtraRequirement: true }, "PATCH"), ctx(aPlain.id)));
    check("View-only user cannot change a flag (403) — existing Activity permission", r.status === 403 && !(await prisma.projectActivity.findUniqueOrThrow({ where: { id: aPlain.id } })).isExtraRequirement, String(r.status));
    r = await call(activityRoute.PATCH(req({ expectedStartDate: "2026-08-03" }, "PATCH"), ctx(aPlain.id)));
    check("View-only user cannot change Expected dates (403)", r.status === 403);
    as(editor);
    r = await call(activityRoute.PATCH(req({ isExtraRequirement: true, expectedStartDate: "2026-08-03", expectedFinishDate: "2026-08-07" }, "PATCH"), ctx(aPlain.id)));
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aPlain.id } });
    check("User with activity.edit can set flags and Expected dates (Mon 3 → Fri 7 Aug: Expected Days 5)", r.status === 200 && row.isExtraRequirement && row.expectedDays === 5, `${r.status} ${JSON.stringify(r.body).slice(0, 150)}`);
    as(admin, Role.ADMIN);
    r = await call(activityRoute.GET(req(undefined, "GET"), ctx(aPlain.id)));
    check("GET /api/activities/[id] returns both flags and Expected dates", r.status === 200 && r.body.isExtraRequirement === true && r.body.isDayToDayTask === false && !!r.body.expectedStartDate);

    // ═══ D. Actual Days ═══
    console.log("\n=== D. Actual Days ===\n");
    const { actualDaysFromCompletion, isWorkingDay } = await import("@/lib/date-only");
    const { loadWorkingCalendar, listActiveHolidayDates } = await import("@/lib/services/working-calendar-service");
    const CAL = await loadWorkingCalendar();
    const HOLIDAYS = new Set(await listActiveHolidayDates());
    const DAY = 86400000;
    const utcMidnight = (x: Date) => new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()));
    const today = utcMidnight(new Date());
    const ymd = (x: Date) => x.toISOString().slice(0, 10);
    const daysAgo = (n: number) => new Date(today.getTime() - n * DAY);
    // Independent reference (a per-day loop, unlike lib/date-only.ts): working
    // days in [start, finish], both included, by UTC calendar date, minus the
    // Working Days Calendar's active holidays.
    const weekdays = (start: Date, finish: Date) => { let n = 0; for (let t = utcMidnight(start).getTime(); t <= utcMidnight(finish).getTime(); t += DAY) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6 && !HOLIDAYS.has(new Date(t).toISOString().slice(0, 10))) n++; } return n; };
    const complete = (id: string) => call(activityRoute.PATCH(req({ status: "COMPLETED" }, "PATCH"), ctx(id)));
    const reopen = (id: string) => call(activityRoute.PATCH(req({ status: "IN_PROGRESS" }, "PATCH"), ctx(id)));
    const mk = async (title: string, extra: Record<string, unknown>) => (await call(activitiesRoute.POST(req({ ...base, title: `${T} ${title}`, ...extra })))).body;
    as(admin, Role.ADMIN);
    // Total Actual Days contract (migration 20261227090000): every origin =
    // working days of the Activity's OWN Start → Due Date, both included;
    // never Expected dates, never the completion date; completing / reopening
    // never change it; Actual Cost only while COMPLETED.
    // 1. Expected dates never influence it (manual Project).
    const d1 = await mk("D1 manual both starts", { projectId: manualProject.id, startDate: ymd(daysAgo(14)), dueDate: ymd(daysAgo(2)), expectedStartDate: ymd(daysAgo(60)), expectedFinishDate: ymd(daysAgo(30)) });
    let x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d1.id } });
    check("Manual: Actual Days = Start → Due working days (from 14 to 2 days ago), never Expected Start (60 days ago), before completion", x.actualDays === weekdays(daysAgo(14), daysAgo(2)) && x.actualDaysOverridden === false, `actualDays=${x.actualDays} ref=${weekdays(daysAgo(14), daysAgo(2))}`);
    r = await complete(d1.id);
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d1.id } });
    check("…completing does not change it (not recomputed from the completion date)", r.status === 200 && x.completedAt !== null && x.actualDays === weekdays(daysAgo(14), daysAgo(2)), String(x.actualDays));
    // 2. Missing Start or Due → null (Expected dates never substitute).
    const d2 = await mk("D2 manual no actual dates", { projectId: manualProject.id, expectedStartDate: ymd(daysAgo(20)), expectedFinishDate: ymd(daysAgo(5)) });
    r = await complete(d2.id);
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d2.id } });
    check("Manual without Start/Due (Expected dates present) → Actual Days null, also after completion", r.status === 200 && x.completedAt !== null && x.actualDays === null, String(x.actualDays));
    const d2s = await mk("D2s standalone start only", { startDate: ymd(daysAgo(20)), expectedStartDate: ymd(daysAgo(20)) });
    await complete(d2s.id);
    check("Standalone with Start but no Due → Actual Days null", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: d2s.id } })).actualDays === null);
    // 3. Same day.
    const d3 = await mk("D3 same day", { startDate: ymd(today), dueDate: ymd(today), expectedStartDate: ymd(daysAgo(10)) });
    const d3Days = (await prisma.projectActivity.findUniqueOrThrow({ where: { id: d3.id } })).actualDays;
    check(`Same Start and Due → ${weekdays(today, today)} (1 on a working day, 0 on a weekend/holiday)`, d3Days === weekdays(today, today) && d3Days === (isWorkingDay(today, CAL) ? 1 : 0), String(d3Days));
    // 4. Weekends: start on the most recent Saturday at least 7 days ago, due today.
    let sat = daysAgo(7); while (sat.getUTCDay() !== 6) sat = new Date(sat.getTime() - DAY);
    const d4 = await mk("D4 weekend start", { startDate: ymd(sat), dueDate: ymd(today) });
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d4.id } });
    const calendarDays = Math.round((today.getTime() - sat.getTime()) / DAY) + 1; // both days included
    check(`Weekend days excluded (start Saturday ${ymd(sat)}: ${calendarDays} calendar days → ${x.actualDays} working days)`, x.actualDays === weekdays(sat, today) && x.actualDays === actualDaysFromCompletion(sat, today, CAL) && x.actualDays! < calendarDays);
    // 5. Reopen keeps it; a Start change recalculates (automatic); recompletion keeps the value.
    r = await reopen(d1.id);
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d1.id } });
    check("Reopen keeps Actual Days (clears only the completion date)", r.status === 200 && x.actualDays === weekdays(daysAgo(14), daysAgo(2)) && x.completedAt === null);
    await call(activityRoute.PATCH(req({ startDate: ymd(daysAgo(3)) }, "PATCH"), ctx(d1.id)));
    await complete(d1.id);
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d1.id } });
    check("A new Start Date recalculates the automatic value (3 → 2 days ago); recompletion keeps it, Expected Start still ignored", x.actualDays === weekdays(daysAgo(3), daysAgo(2)) && x.completedAt !== null, String(x.actualDays));
    // 6. Created directly as COMPLETED.
    const d6 = await mk("D6 created completed", { projectId: manualProject.id, status: "COMPLETED", startDate: ymd(daysAgo(9)), dueDate: ymd(daysAgo(1)), expectedStartDate: ymd(daysAgo(40)) });
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d6.id } });
    check("Created as COMPLETED: Actual Days from Start → Due, not Expected Start nor completion date", x.actualDays === weekdays(daysAgo(9), daysAgo(1)), String(x.actualDays));
    const d6b = await mk("D6b created completed no dates", { projectId: manualProject.id, status: "COMPLETED", expectedStartDate: ymd(daysAgo(40)) });
    check("Created as COMPLETED without Start/Due → null", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: d6b.id } })).actualDays === null);
    // 7–9. Request-origin: the same date-based rule; costs only while COMPLETED.
    const roFields = { projectId: roProject.id, taskSubTypeId: subType.id, ownerId: admin.id };
    const d7 = await mk("D7 RO expected only", { ...roFields, expectedStartDate: ymd(daysAgo(30)), expectedFinishDate: ymd(daysAgo(1)) });
    await complete(d7.id);
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d7.id } });
    let fin = (await call(activityRoute.GET(req(undefined, "GET"), ctx(d7.id)))).body;
    check("Request-origin with Expected dates only: Actual Days null (Expected Start no longer used)", x.actualDays === null, String(x.actualDays));
    check("…Actual Cost 0 without Actual Days; Estimated Cost = 100 × Expected Days (unchanged)", Number(fin.actualCost) === 0 && Number(fin.estimatedCost) === 100 * x.expectedDays!, `${fin.actualCost} ${fin.estimatedCost}`);
    const d8 = await mk("D8 RO both starts", { ...roFields, startDate: ymd(daysAgo(5)), dueDate: ymd(daysAgo(1)), expectedStartDate: ymd(daysAgo(25)), expectedFinishDate: ymd(daysAgo(2)) });
    fin = (await call(activityRoute.GET(req(undefined, "GET"), ctx(d8.id)))).body;
    check("Request-origin with both: Start → Due wins (5 → 1 days ago); not completed → Actual Cost 0", fin.actualDays === weekdays(daysAgo(5), daysAgo(1)) && Number(fin.actualCost) === 0, `${fin.actualDays} ${fin.actualCost}`);
    await complete(d8.id);
    fin = (await call(activityRoute.GET(req(undefined, "GET"), ctx(d8.id)))).body;
    check("…completed → Actual Cost = 100 × Actual Days", Number(fin.actualCost) === 100 * weekdays(daysAgo(5), daysAgo(1)), String(fin.actualCost));
    await reopen(d8.id); await complete(d8.id);
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d8.id } });
    check("Request-origin reopen + recompletion: duration retained", x.actualDays === weekdays(daysAgo(5), daysAgo(1)));
    const d9 = await mk("D9 RO created completed", { ...roFields, status: "COMPLETED", startDate: ymd(daysAgo(4)), dueDate: ymd(today), expectedStartDate: ymd(daysAgo(12)), expectedFinishDate: ymd(daysAgo(1)) });
    x = await prisma.projectActivity.findUniqueOrThrow({ where: { id: d9.id } });
    check("Request-origin created as COMPLETED: from Start → Due (not Expected Start)", x.actualDays === weekdays(daysAgo(4), today), String(x.actualDays));
    // Remove the D-section Activities so the filter counts below stay as designed.
    await prisma.projectActivity.deleteMany({ where: { title: { startsWith: `${T} D` } } });

    // ═══ F ═══
    console.log("\n=== F. Filters ===\n");
    const list = async (q: string) => (await call(activitiesRoute.GET(req(undefined, "GET", `http://localhost/api/activities?departmentId=${dept.id}${q}`)))).body.map((a: any) => a.title as string).filter((t: string) => t.startsWith(T)).sort();
    const all = await list("");
    // Current state: Manual with expected (ER no, DtD yes) · Standalone plain (ER yes, DtD no) · Standalone one date (ER no, DtD yes) · RO full renamed (ER yes, DtD yes)
    check("No classification filter → all 4 test Activities", all.length === 4, JSON.stringify(all));
    check("extraRequirement=yes → exactly the 2 Extra Requirement Activities", JSON.stringify(await list("&extraRequirement=yes")) === JSON.stringify([`${T} RO full renamed`, `${T} Standalone plain`]));
    check("dayToDayTask=yes → exactly the 3 Day-to-Day Activities", JSON.stringify(await list("&dayToDayTask=yes")) === JSON.stringify([`${T} Manual with expected`, `${T} RO full renamed`, `${T} Standalone one date`]));
    check("Both filters combine independently (yes + yes → 1; yes + no → 1)", JSON.stringify(await list("&extraRequirement=yes&dayToDayTask=yes")) === JSON.stringify([`${T} RO full renamed`]) && JSON.stringify(await list("&extraRequirement=yes&dayToDayTask=no")) === JSON.stringify([`${T} Standalone plain`]));
    check("An invalid filter value is ignored (no narrowing)", (await list("&extraRequirement=maybe")).length === 4);

    // ═══ X ═══
    console.log("\n=== X. Export ===\n");
    await call(activityRoute.PATCH(req({ expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26" }, "PATCH"), ctx(aManual.id)));
    for (const p of [manualProject, roProject]) {
      const res = await exportRoute.GET(req(undefined, "GET"), ctx(p.id));
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as any);
      const sheet = wb.getWorksheet("Activities")!;
      const headers = (sheet.getRow(1).values as any[]).slice(1).map(String);
      const col = (h: string) => headers.indexOf(h) + 1;
      const once = ["Expected Start", "Expected Finish", "Expected Days", "Extra Requirement", "Day-to-Day Task"].every((h) => headers.filter((x) => x === h).length === 1);
      const rows: Record<string, any>[] = [];
      sheet.eachRow((rw, n) => { if (n > 1 && rw.getCell(1).value !== "TOTAL") rows.push(Object.fromEntries(headers.map((h, i) => [h, rw.getCell(i + 1).value]))); });
      if (p.id === manualProject.id) {
        const m = rows.find((x) => x.Title === `${T} Manual with expected`);
        check("Manual-Project export: each column exactly once; Expected dates/days and flags (No / Yes) for a non-request-origin Activity", res.status === 200 && once && col("Extra Requirement") > 0 && m?.["Extra Requirement"] === "No" && m?.["Day-to-Day Task"] === "Yes" && m?.["Expected Days"] === 5 && m?.["Expected Start"] instanceof Date, JSON.stringify({ headers, m }));
      } else {
        const m = rows.find((x) => x.Title === `${T} RO full renamed`);
        check("Request-origin export: flags Yes / Yes and Expected Days 9", res.status === 200 && once && m?.["Extra Requirement"] === "Yes" && m?.["Day-to-Day Task"] === "Yes" && m?.["Expected Days"] === 9, JSON.stringify(m));
      }
    }

    // ═══ R ═══
    console.log("\n=== R. Expected-mode Resource Planning ===\n");
    // Owner-based Resource Planning: the Owner places the Activity on the board.
    await prisma.projectActivity.update({ where: { id: aManual.id }, data: { ownerId: admin.id } });
    const rp = await getResourcePlanningEvents({ departmentId: dept.id, rangeStart: new Date("2026-06-01"), rangeEnd: new Date("2026-07-31"), timelineMode: "expected" });
    const ev = rp.events.find((e) => e.id === aManual.id);
    check("Non-request-origin Activity is placed by its Expected dates in Expected mode", !!ev && ev.start?.slice(0, 10) === "2026-06-22" && ev.end?.slice(0, 10) === "2026-06-26", JSON.stringify(ev ?? rp.unscheduled.find((e) => e.id === aManual.id)));
    const rpActual = await getResourcePlanningEvents({ departmentId: dept.id, rangeStart: new Date("2026-06-01"), rangeEnd: new Date("2026-07-31"), timelineMode: "actual" });
    check("…and is NOT placed by them in Actual mode (no Actual dates → unscheduled)", !rpActual.events.some((e) => e.id === aManual.id));
    check("No historical Activity's durations, costs or dates changed", (await historicalSnapshot()) === historicalBefore);
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["subtypes", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
