/**
 * Working Days Calendar — fails CLOSED, never weekends-only.
 *
 * The calendar query (lib/working-calendar-query.ts) is mocked to report the
 * calendar as unavailable (no default calendar) — no real calendar data is
 * touched. Verifies:
 *   1. queryActiveHolidayDates itself throws on a client without a default
 *      calendar and returns [] (valid) for a calendar without holidays.
 *   2. GET /api/working-calendar -> 503 working_calendar_unavailable (the
 *      browser shows no preview — see useWorkingCalendar).
 *   3. Creating an Activity with Expected dates fails and persists NOTHING
 *      (no weekends-only Expected Days is ever stored).
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-working-calendar-fail-closed.ts
 */
import { mock } from "node:test";
import * as React from "react";
import { queryActiveHolidayDates, WorkingCalendarUnavailableError } from "../lib/working-calendar-query";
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
// Calendar unavailable everywhere the app loads it.
mock.module("@/lib/working-calendar-query", {
  namedExports: { WorkingCalendarUnavailableError, queryActiveHolidayDates: async () => { throw new WorkingCalendarUnavailableError(); } },
});
const RUN_ID = Date.now();

async function main() {
  console.log("\n=== 1. The shared query ===\n");
  const noDefault = { workingCalendar: { findFirst: async () => null } } as any;
  const emptyDefault = { workingCalendar: { findFirst: async () => ({ holidays: [] }) } } as any;
  let threw: unknown = null;
  try { await queryActiveHolidayDates(noDefault); } catch (e) { threw = e; }
  check("No default calendar → throws WorkingCalendarUnavailableError (no [] fallback)", threw instanceof WorkingCalendarUnavailableError);
  check("A configured calendar with no active holidays is valid → []", JSON.stringify(await queryActiveHolidayDates(emptyDefault)) === "[]");

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const readRoute = await import("@/app/api/working-calendar/route");
  const activitiesRoute = await import("@/app/api/activities/route");
  const T = `WCFC${RUN_ID}`;
  const ids = { users: [] as string[], depts: [] as string[] };
  try {
    const admin = await prisma.user.create({ data: { email: `wcfc-${RUN_ID}@kinsen.gr`, name: `${T} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(admin.id);
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };

    console.log("\n=== 2. Read route ===\n");
    const r = await readRoute.GET();
    const body = (await r.json()) as any;
    check("GET /api/working-calendar → 503 working_calendar_unavailable (no holidays list)", r.status === 503 && body.code === "working_calendar_unavailable" && !("holidays" in body), `${r.status} ${JSON.stringify(body)}`);

    console.log("\n=== 3. Server calculation ===\n");
    const dept = await createDepartment({ name: `${T} Dept`, slug: `wcfc-${RUN_ID}` });
    ids.depts.push(dept.id);
    const taskType = await prisma.taskType.findFirstOrThrow({ where: { isActive: true }, select: { id: true } });
    let status = 0;
    try {
      const res = await activitiesRoute.POST(new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `${T} A`, taskTypeId: taskType.id, implementationWorkspaces: [{ departmentId: dept.id }], expectedStartDate: "2026-10-05", expectedFinishDate: "2026-10-09" }) }));
      status = res.status;
    } catch {
      status = -1; // thrown = Next.js returns 500
    }
    check("Activity create with Expected dates fails (no weekends-only fallback)", status === -1 || status >= 500, String(status));
    check("...and nothing was persisted", (await prisma.projectActivity.count({ where: { title: { startsWith: T } } })) === 0);
  } finally {
    await prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } }).catch(() => {});
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment", "departmentMembership"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
