/**
 * Working Days Calendar — seed, admin API, read API and the effect of a
 * calendar change on duration calculations. Exercises the REAL routes with
 * a mocked session against the local database.
 *
 *  S. Seed (migration 20261217090000_working_days_calendar): one default
 *     calendar (Greece, GR); exactly the listed 2026/2027 holidays; NO
 *     transferred 2027 Labour Day; re-running the seed statements inserts
 *     nothing (idempotent — executed in a transaction that is rolled back).
 *  A. Authorization: admin routes ADMIN-only (401 / 403 otherwise); the
 *     read route needs any authenticated user.
 *  C. Create / unique date (409, active or inactive) / validation (422,
 *     the shared zodErrorResponse contract).
 *  Y. Year filtering.
 *  E. Edit name/date, date collision 409, deactivate/reactivate (never
 *     delete), read route reflects active holidays only.
 *  K. Calendar change: a new calculation excludes an active holiday, a
 *     deactivation affects NEW calculations only — stored Expected Days and
 *     the derived cost of an existing Activity are untouched.
 *
 * Test-owned holidays live in 2031 (no seeded entries) and are removed at
 * the end; seeded holidays are never modified.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-working-calendar-admin.ts
 */
import { mock } from "node:test";
import fs from "fs";
import path from "path";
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
const RUN_ID = Date.now();

const EXPECTED_SEED: [string, string][] = [
  ["2026-01-01", "New Year's Day"], ["2026-01-06", "Epiphany"], ["2026-02-23", "Clean Monday"], ["2026-03-25", "Independence Day"], ["2026-04-10", "Good Friday"], ["2026-04-12", "Easter Sunday"], ["2026-04-13", "Easter Monday"], ["2026-05-01", "Labour Day"], ["2026-06-01", "Holy Spirit Monday"], ["2026-08-15", "Assumption Day"], ["2026-10-28", "Ohi Day"], ["2026-12-25", "Christmas Day"], ["2026-12-26", "Second Day of Christmas"],
  ["2027-01-01", "New Year's Day"], ["2027-01-06", "Epiphany"], ["2027-03-15", "Clean Monday"], ["2027-03-25", "Independence Day"], ["2027-04-30", "Good Friday"], ["2027-05-01", "Labour Day"], ["2027-05-02", "Easter Sunday"], ["2027-05-03", "Easter Monday"], ["2027-06-21", "Holy Spirit Monday"], ["2027-08-15", "Assumption Day"], ["2027-10-28", "Ohi Day"], ["2027-12-25", "Christmas Day"], ["2027-12-26", "Second Day of Christmas"],
];

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { loadWorkingCalendar } = await import("@/lib/services/working-calendar-service");
  const { calculateWorkingDays, NO_HOLIDAYS } = await import("@/lib/date-only");
  const holidaysRoute = await import("@/app/api/admin/working-calendar/holidays/route");
  const holidayRoute = await import("@/app/api/admin/working-calendar/holidays/[id]/route");
  const readRoute = await import("@/app/api/working-calendar/route");
  const activitiesRoute = await import("@/app/api/activities/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");

  const T = `WCA${RUN_ID}`;
  const ids = { depts: [] as string[], users: [] as string[], subTypes: [] as string[] };
  const req = (b?: unknown, method = "POST", url = "http://localhost/x") => new NextRequest(url, { method, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string } | null, role: any = Role.USER) => { currentSession = u ? { user: { id: u.id, role, customRoleId: null } } : null; };
  const call = async (p: Promise<Response>) => { const r = await p; return { status: r.status, body: (await r.json().catch(() => ({}))) as any }; };
  const user = async (tag: string, role: any) => { const u = await prisma.user.create({ data: { email: `wca-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
  const seededSnapshot = async () => JSON.stringify(await prisma.workingCalendarHoliday.findMany({ where: { date: { lt: new Date("2030-01-01") } }, orderBy: { date: "asc" }, select: { id: true, date: true, name: true, isActive: true, updatedAt: true } }));
  const seededBefore = await seededSnapshot();
  // Every stored duration / cost snapshot / updatedAt of every record that is
  // NOT created by this test — holiday edits must never rewrite any of them.
  const storedSnapshot = async () => JSON.stringify([
    await prisma.project.findMany({ where: { NOT: { title: { startsWith: T } } }, orderBy: { id: "asc" }, select: { id: true, expectedTotalInitialDays: true, expectedTotalInitialDaysOverridden: true, actualTotalDays: true, actualTotalDaysOverridden: true, updatedAt: true } }),
    await prisma.projectActivity.findMany({ where: { NOT: { title: { startsWith: T } } }, orderBy: { id: "asc" }, select: { id: true, expectedDays: true, expectedDaysOverridden: true, actualDays: true, taskSubTypeCost: true, updatedAt: true } }),
  ]);
  const storedBefore = await storedSnapshot();

  try {
    // ═══ S ═══
    console.log("\n=== S. Seed ===\n");
    const calendars = await prisma.workingCalendar.findMany({ select: { id: true, code: true, name: true, isDefault: true } });
    const defaults = calendars.filter((c) => c.isDefault);
    check("Exactly one default calendar: Greece (GR)", defaults.length === 1 && defaults[0].code === "GR" && defaults[0].name === "Greece", JSON.stringify(calendars));
    const seeded = await prisma.workingCalendarHoliday.findMany({ where: { calendarId: defaults[0].id, date: { gte: new Date("2026-01-01"), lt: new Date("2028-01-01") } }, orderBy: { date: "asc" }, select: { date: true, name: true, isActive: true } });
    const seededPairs = seeded.map((h) => [h.date.toISOString().slice(0, 10), h.name]);
    check("2026/2027 holidays are EXACTLY the listed 26 (dates and names), all active", JSON.stringify(seededPairs) === JSON.stringify(EXPECTED_SEED) && seeded.every((h) => h.isActive), JSON.stringify(seededPairs));
    const may2027 = seeded.filter((h) => h.date >= new Date("2027-05-04") && h.date < new Date("2027-06-01"));
    check("No transferred 2027 Labour Day was guessed (no May 2027 entry after Easter Monday)", may2027.length === 0);
    check("Weekend holidays stored as-is, not moved (2026-08-15 Sat, 2026-12-26 Sat, 2027-05-01 Sat, 2027-08-15 Sun present on their own dates)", ["2026-08-15", "2026-12-26", "2027-05-01", "2027-08-15"].every((d) => seededPairs.some(([x]) => x === d)));
    const partial = await prisma.$queryRawUnsafe<{ indexdef: string }[]>(`SELECT indexdef FROM pg_indexes WHERE indexname = 'WorkingCalendar_single_default_key'`);
    check("At most one default calendar is enforced by a partial unique index", partial.length === 1 && /WHERE "isDefault"/.test(partial[0].indexdef), JSON.stringify(partial));

    const sql = fs.readFileSync(path.join(process.cwd(), "prisma/migrations/20261217090000_working_days_calendar/migration.sql"), "utf8");
    const seedStatements = sql.split(/;\s*\n/).map((s) => s.replace(/^\s*--.*$/gm, "").trim()).filter((s) => /^INSERT INTO/i.test(s));
    check("Seed statements found in the migration (calendar + holidays)", seedStatements.length >= 2, String(seedStatements.length));
    const ROLLBACK = new Error("rollback");
    let inserted = -1;
    let countInside = -1;
    try {
      await prisma.$transaction(async (tx) => {
        inserted = 0;
        for (const s of seedStatements) inserted += await tx.$executeRawUnsafe(s);
        countInside = await tx.workingCalendarHoliday.count();
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    check("Re-running the seed inserts 0 rows (idempotent ON CONFLICT DO NOTHING; rolled back regardless)", inserted === 0 && countInside === (await prisma.workingCalendarHoliday.count()), `inserted=${inserted}`);

    // ── fixtures ──
    const admin = await user("admin", Role.ADMIN);
    const agent = await user("agent", Role.IT_AGENT);
    const plain = await user("user", Role.USER);

    // ═══ A ═══
    console.log("\n=== A. Authorization ===\n");
    as(null);
    check("Unauthenticated: admin GET 401, POST 401, PATCH 401, read route 401", (await call(holidaysRoute.GET(req(undefined, "GET")))).status === 401 && (await call(holidaysRoute.POST(req({ date: "2031-03-03", name: "x" })))).status === 401 && (await call(holidayRoute.PATCH(req({ name: "x" }, "PATCH"), ctx("nope")))).status === 401 && (await call(readRoute.GET())).status === 401);
    for (const [u, role, label] of [[plain, Role.USER, "USER"], [agent, Role.IT_AGENT, "IT_AGENT"]] as const) {
      as(u, role);
      const g = await call(holidaysRoute.GET(req(undefined, "GET")));
      const p = await call(holidaysRoute.POST(req({ date: "2031-03-03", name: `${T} denied` })));
      const anySeeded = await prisma.workingCalendarHoliday.findFirstOrThrow({ select: { id: true } });
      const e = await call(holidayRoute.PATCH(req({ isActive: false }, "PATCH"), ctx(anySeeded.id)));
      check(`${label}: admin GET/POST/PATCH all 403`, g.status === 403 && p.status === 403 && e.status === 403, `${g.status} ${p.status} ${e.status}`);
      const rd = await call(readRoute.GET());
      check(`${label}: read route 200 with the active holiday dates (for duration previews)`, rd.status === 200 && Array.isArray(rd.body.holidays) && rd.body.holidays.includes("2026-12-25"));
    }
    check("Denied writes created nothing", (await prisma.workingCalendarHoliday.count({ where: { name: `${T} denied` } })) === 0);

    // ═══ C ═══
    console.log("\n=== C. Create ===\n");
    as(admin, Role.ADMIN);
    let r = await call(holidaysRoute.POST(req({ date: "2031-03-04", name: `${T} Tue holiday` })));
    const h1 = r.body;
    check("ADMIN creates a holiday → 201 with date/name/active/weekday", r.status === 201 && h1.date === "2031-03-04" && h1.isActive === true && h1.weekday === 2, JSON.stringify(r.body));
    const stored = await prisma.workingCalendarHoliday.findUniqueOrThrow({ where: { id: h1.id } });
    check("...stored as a date-only UTC value in the default calendar", stored.date.toISOString() === "2031-03-04T00:00:00.000Z" && stored.calendarId === defaults[0].id);
    r = await call(holidaysRoute.POST(req({ date: "2031-03-04", name: `${T} duplicate` })));
    check("Same date again → 409 duplicate_holiday_date (field date)", r.status === 409 && r.body.code === "duplicate_holiday_date" && r.body.field === "date", JSON.stringify(r.body));
    r = await call(holidaysRoute.POST(req({ date: "2026-12-25", name: `${T} duplicate seeded` })));
    check("A seeded date → 409", r.status === 409);
    for (const [body, label] of [[{ date: "2031-02-30", name: "x" }, "impossible date"], [{ date: "04/03/2031", name: "x" }, "non-ISO date"], [{ date: "2031-03-05", name: "  " }, "blank name"], [{ date: "2031-03-05", name: "x".repeat(101) }, "name > 100"], [{ name: "x" }, "missing date"]] as const) {
      r = await call(holidaysRoute.POST(req(body)));
      check(`Validation: ${label} → 422 validation_failed`, r.status === 422 && r.body.code === "validation_failed", `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    }
    r = await call(holidaysRoute.POST(req({ date: "2031-03-08", name: `${T} Sat holiday` })));
    const hSat = r.body;
    check("A weekend holiday can be added (weekday 6) — it never changes a duration", r.status === 201 && hSat.weekday === 6);

    // ═══ Y ═══
    console.log("\n=== Y. Year filter ===\n");
    r = await call(holidaysRoute.GET(req(undefined, "GET", "http://localhost/x?year=2031")));
    check("?year=2031 → only 2031 entries (the two test holidays)", r.status === 200 && r.body.holidays.length === 2 && r.body.holidays.every((h: any) => h.date.startsWith("2031-")));
    check("...years list includes 2026, 2027 and 2031", [2026, 2027, 2031].every((y) => r.body.years.includes(y)));
    r = await call(holidaysRoute.GET(req(undefined, "GET", "http://localhost/x?year=2027")));
    check("?year=2027 → the 13 seeded 2027 holidays", r.body.holidays.length === 13 && r.body.holidays.every((h: any) => h.date.startsWith("2027-")));
    r = await call(holidaysRoute.GET(req(undefined, "GET")));
    check("No year → every holiday", r.body.holidays.length === (await prisma.workingCalendarHoliday.count({ where: { calendarId: defaults[0].id } })));

    // ═══ E ═══
    console.log("\n=== E. Edit / deactivate / reactivate ===\n");
    r = await call(holidayRoute.PATCH(req({ name: `${T} Renamed` }, "PATCH"), ctx(h1.id)));
    check("Rename → 200", r.status === 200 && r.body.name === `${T} Renamed` && r.body.date === "2031-03-04");
    r = await call(holidayRoute.PATCH(req({ date: "2031-03-08" }, "PATCH"), ctx(h1.id)));
    check("Move onto another holiday's date → 409, unchanged", r.status === 409 && (await prisma.workingCalendarHoliday.findUniqueOrThrow({ where: { id: h1.id } })).date.toISOString().startsWith("2031-03-04"));
    r = await call(holidayRoute.PATCH(req({}, "PATCH"), ctx(h1.id)));
    check("Empty edit → 422", r.status === 422);
    r = await call(holidayRoute.PATCH(req({ name: "x" }, "PATCH"), ctx(`missing-${RUN_ID}`)));
    check("Unknown id → 404", r.status === 404);
    r = await call(holidayRoute.PATCH(req({ isActive: false }, "PATCH"), ctx(hSat.id)));
    check("Deactivate → 200 isActive false (row kept, never deleted)", r.status === 200 && r.body.isActive === false && !!(await prisma.workingCalendarHoliday.findUnique({ where: { id: hSat.id } })));
    r = await call(holidaysRoute.POST(req({ date: "2031-03-08", name: `${T} re-add` })));
    check("Re-adding an INACTIVE date → 409 (reactivate instead)", r.status === 409);
    as(plain, Role.USER);
    let rd = await call(readRoute.GET());
    check("Read route lists active holidays only (2031-03-04 yes, deactivated 2031-03-08 no)", rd.body.holidays.includes("2031-03-04") && !rd.body.holidays.includes("2031-03-08"));
    as(admin, Role.ADMIN);
    r = await call(holidayRoute.PATCH(req({ isActive: true }, "PATCH"), ctx(hSat.id)));
    check("Reactivate → 200 isActive true", r.status === 200 && r.body.isActive === true);
    check("Seeded holidays untouched by all of the above", (await seededSnapshot()) === seededBefore);

    // ═══ K ═══
    console.log("\n=== K. Calendar changes affect new calculations only ===\n");
    const dept = await createDepartment({ name: `${T} Dept`, slug: `wca-${RUN_ID}` });
    ids.depts.push(dept.id);
    const taskType = await prisma.taskType.findFirstOrThrow({ where: { isActive: true }, select: { id: true } });
    const subType = await prisma.taskSubType.create({ data: { name: `${T} SubType`, cost: 100, isActive: true } });
    ids.subTypes.push(subType.id);
    const base = { implementationWorkspaces: [{ departmentId: dept.id }], taskTypeId: taskType.id, taskSubTypeId: subType.id };
    // Mon 2031-03-03 → Fri 2031-03-07 contains the test holiday Tue 2031-03-04.
    check("Fixture sanity: Mon 03-03 → Fri 03-07 is 5 weekdays", calculateWorkingDays("2031-03-03", "2031-03-07", NO_HOLIDAYS) === 5);
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} K1`, expectedStartDate: "2031-03-03", expectedFinishDate: "2031-03-07" })));
    const k1 = r.body;
    let k1Row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: k1.id } });
    check("Activity created with the active holiday in range → Expected Days 4 (Mon–Fri minus Tue holiday)", r.status === 201 && k1Row.expectedDays === 4 && !k1Row.expectedDaysOverridden, `${r.status} ${k1Row.expectedDays}`);
    const k1CostBefore = (await call(activityRoute.GET(req(undefined, "GET"), ctx(k1.id)))).body.estimatedCost;
    check("...Estimated Cost = 100 × 4", Number(k1CostBefore) === 400, String(k1CostBefore));
    r = await call(holidayRoute.PATCH(req({ isActive: false }, "PATCH"), ctx(h1.id)));
    check("Holiday deactivated", r.status === 200 && r.body.isActive === false);
    k1Row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: k1.id } });
    const k1CostAfter = (await call(activityRoute.GET(req(undefined, "GET"), ctx(k1.id)))).body.estimatedCost;
    check("Existing Activity NOT recalculated by the calendar change (Expected Days 4, cost 400)", k1Row.expectedDays === 4 && Number(k1CostAfter) === 400);
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} K2`, expectedStartDate: "2031-03-03", expectedFinishDate: "2031-03-07" })));
    const k2Row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: r.body.id } });
    check("A NEW calculation uses the changed calendar → Expected Days 5", k2Row.expectedDays === 5, String(k2Row.expectedDays));
    r = await call(activityRoute.PATCH(req({ expectedFinishDate: "2031-03-06" }, "PATCH"), ctx(k1.id)));
    k1Row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: k1.id } });
    check("Editing the existing Activity's dates recalculates with the CURRENT calendar (Mon–Thu = 4)", r.status === 200 && k1Row.expectedDays === 4, `${r.status} ${k1Row.expectedDays}`);
    r = await call(activitiesRoute.POST(req({ ...base, title: `${T} K3 manual`, expectedStartDate: "2031-03-03", expectedFinishDate: "2031-03-07", expectedDaysOverride: 9 })));
    const k3 = await prisma.projectActivity.findUnique({ where: { id: r.body.id ?? "" } });
    if (k3) {
      await call(holidayRoute.PATCH(req({ isActive: true }, "PATCH"), ctx(h1.id)));
      await call(activityRoute.PATCH(req({ expectedFinishDate: "2031-03-10" }, "PATCH"), ctx(k3.id)));
      const k3After = await prisma.projectActivity.findUniqueOrThrow({ where: { id: k3.id } });
      check("A MANUAL Expected Days survives date edits and calendar changes (stays 9)", k3.expectedDaysOverridden && k3After.expectedDays === 9 && k3After.expectedDaysOverridden, `${k3.expectedDays}/${k3After.expectedDays}`);
    } else {
      check("Manual Expected Days create accepted", false, JSON.stringify(r.body).slice(0, 200));
    }
    check("No stored Project/Activity duration, cost snapshot or updatedAt anywhere was rewritten by any of the holiday edits above", (await storedSnapshot()) === storedBefore);
    const cal = await loadWorkingCalendar();
    check("loadWorkingCalendar reflects the current active set (2031-03-04 active again, weekend 2031-03-08 dropped)", calculateWorkingDays("2031-03-03", "2031-03-08", cal) === 4);
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["holidays (test-owned, 2031)", () => prisma.workingCalendarHoliday.deleteMany({ where: { date: { gte: new Date("2031-01-01"), lt: new Date("2032-01-01") }, name: { startsWith: T } } })],
      ["subtypes", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    const leftover = await prisma.workingCalendarHoliday.count({ where: { date: { gte: new Date("2031-01-01"), lt: new Date("2032-01-01") } } });
    check("Cleanup: no test holidays left; seeded holidays unchanged", leftover === 0 && (await seededSnapshot()) === seededBefore);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
