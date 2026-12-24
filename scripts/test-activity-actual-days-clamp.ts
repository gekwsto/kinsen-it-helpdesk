/**
 * Regression coverage for the negative Activity Actual Days / Actual Cost
 * bug: completing a request-origin Activity BEFORE its own Expected Start
 * produced a negative actualDays (raw wholeCalendarDaysBetween going
 * negative), which multiplied through taskSubTypeCost into a negative
 * Activity Actual Cost and, summed, a negative Project Actual Cost (a real
 * row in this dev DB showed actualDays: -2, Project Actual Cost: -€300.00
 * before this fix).
 *
 * Fix: lib/date-only.ts's new actualDaysFromCompletion() — the SAME
 * wholeCalendarDaysBetween formula, floored at 0 — now used by BOTH
 * app/api/activities/route.ts (create-as-COMPLETED) and
 * app/api/activities/[id]/route.ts (the completion-transition boundary
 * every completion UI path funnels through: the checkbox, the quick-
 * status dropdown). Expected Days is completely untouched (still
 * unclamped — creation validation already guarantees finish >= start).
 *
 * Determinism note: completedAt is always the REAL server clock
 * (never client-controllable) — "completed before Expected Start" is
 * reproduced here by setting Expected Start to a date AFTER "today" (the
 * real environment date), exactly like this repo's other financial tests'
 * established convention (see test-project-activity-financials.ts).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-actual-days-clamp.ts
 */
import { fixtureCreateActivity } from "./workspace-test-fixture";
import { withImplementedBy } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { prisma } from "@/lib/prisma";
import { assertDisposableDatabase } from "./test-support-disposable-db";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { actualDaysFromCompletion, workingDaysBetween, NO_HOLIDAYS } from "@/lib/date-only";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}
function printSummaryAndExit() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

/** Independent reference: Mon–Fri UTC days in [start, finish), never negative. */
/** Active Working Days Calendar holidays (loaded from the table in main()). */
let HOLIDAYS = new Set<string>();
/** Independent reference: Mon–Fri in [start, finish], both included, minus calendar holidays (UTC dates). */
function naiveWorkingDays(startIso: string, finishIso: string): number {
  const s = new Date(startIso.slice(0, 10) + "T00:00:00Z");
  const f = new Date(finishIso.slice(0, 10) + "T00:00:00Z");
  let n = 0;
  for (const d = new Date(s); d <= f; d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !HOLIDAYS.has(d.toISOString().slice(0, 10))) n++;
  return n;
}

/** YYYY-MM-DD, `offsetDays` days from real "now" (negative = past, positive = future). */
function dateOffset(offsetDays: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().split("T")[0];
}

const RUN_ID = Date.now();
const TAG = `aadc-${RUN_ID}`;

async function main() {
  // DESTRUCTIVE to authorization/configuration records — isolated disposable
  // database only (scripts/run-in-disposable-db.ts). Never the shared DB.
  await assertDisposableDatabase(prisma);
  // ══════════════════════ SECTION A — pure helper (no DB) ══════════════════════
  console.log("\n=== SECTION A — actualDaysFromCompletion: the clamp itself ===\n");
  const future = new Date("2026-10-10T00:00:00.000Z");
  const earlierCompletion = new Date("2026-10-08T00:00:00.000Z");
  // Pure helper section: no holidays in these October 2026 ranges, so NO_HOLIDAYS is exact.
  check("1. Expected Start 10 Oct, Completed 08 Oct -> no valid range, actualDays = 0", actualDaysFromCompletion(future, earlierCompletion, NO_HOLIDAYS) === 0);
  check("...confirms the RAW helper has no duration for a reversed range (null), so 0 is a genuine floor, not a no-op", workingDaysBetween(future, earlierCompletion, NO_HOLIDAYS) === null);

  const sameDay = new Date("2026-10-10T00:00:00.000Z");
  check("4. Expected Start === Completed date on a weekend day (Sat 10 Oct) -> actualDays = 0", actualDaysFromCompletion(future, sameDay, NO_HOLIDAYS) === 0);
  const monday = new Date("2026-10-12T00:00:00.000Z");
  check("4b. Expected Start === Completed date on a working day (Mon 12 Oct) -> actualDays = 1 (both days included)", actualDaysFromCompletion(monday, new Date("2026-10-12T15:45:00.000Z"), NO_HOLIDAYS) === 1);

  const later = new Date("2026-10-13T00:00:00.000Z");
  check("5. Completed AFTER Expected Start -> normal positive value, unaffected by the clamp (Sat 10-10 -> Tue 10-13 = 2 working days: Mon, Tue)", actualDaysFromCompletion(future, later, NO_HOLIDAYS) === 2);

  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping the real-DB portion.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }
  HOLIDAYS = new Set((await prisma.workingCalendarHoliday.findMany({ where: { isActive: true, calendar: { isDefault: true } }, select: { date: true } })).map((h) => h.date.toISOString().slice(0, 10)));

  // Intermediate approvers must be the requester's VERIFIED SQLGeneral
  // direct manager (see resolveIntermediateApproverCandidates). Mocked the
  // same way the sibling Project Request tests do, so the fixture request
  // can actually be submitted.
  const realSqlGeneralClient = await import("@/lib/sqlgeneral-api-client");
  const sqlGeneralRowsByUsername = new Map<string, any[]>();
  mock.module("@/lib/sqlgeneral-api-client", {
    namedExports: {
      ...realSqlGeneralClient,
      findSqlGeneralUserByUsername: async (username: string) => {
        const rows = sqlGeneralRowsByUsername.get(username) ?? [];
        if (rows.length === 0) return { outcome: "not_found" as const };
        if (rows.length > 1) return { outcome: "ambiguous" as const, count: rows.length };
        return { outcome: "unique" as const, user: rows[0] };
      },
    },
  });
  function registerSqlGeneralUser(username: string, managerAMAccountName: string | null) {
    sqlGeneralRowsByUsername.set(username, [{ username, mail: null, hrDepartmentId: null, department: null, companyId: null, company: null, active: true, managerAMAccountName, manager2AMAccountName: null, manager3AMAccountName: null }]);
  }

  const { NextRequest } = await import("next/server");
  const jsonReq = (body?: unknown, method = "POST") =>
    new NextRequest("http://localhost/x", { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });

  const activitiesPOST = withImplementedBy("activity", (await import("@/app/api/activities/route")).POST);
  const activitiesPATCH = (await import("@/app/api/activities/[id]/route")).PATCH;
  const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
  const intermediateApprovalPOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
  const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
  const setupPOST = withImplementedBy("setup", (await import("@/app/api/project-requests/[id]/project/route")).POST);
  const taskTypesAdminPOST = (await import("@/app/api/admin/task-sub-types/route")).POST;
  const { computeProjectFinancials } = await import("@/lib/services/project-financials-service");

  const deptIds: string[] = [];
  const typeIds: string[] = [];
  const requestIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const userIds: string[] = [];
  const taskTypeIds: string[] = [];

  try {
    const dept = await createDepartment({ name: `${TAG}-dept`, slug: `${TAG}-dept` });
    deptIds.push(dept.id);
    const reqType = await prisma.taskType.create({ data: { name: `${TAG}-reqtype` } });
    typeIds.push(reqType.id);
    const expenseType = await prisma.projectExpenseType.create({ data: { name: `${TAG}-expensetype` } });

    async function makeUser(email: string) {
      const u = await prisma.user.create({ data: { email, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      userIds.push(u.id);
      return u;
    }
    async function addMembership(userId: string, departmentId: string) {
      await membershipFixture.create({
        data: { userId, departmentId, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isPrimary: true, isActive: true },
      });
    }

    const adminUser = await prisma.user.findFirstOrThrow({ where: { email: "admin@kinsen.gr" }, select: { id: true } });
    const worker1 = await makeUser(`${TAG}-worker1@kinsen.gr`);
    const fixtureManager = await makeUser(`${TAG}-manager@kinsen.gr`);
    registerSqlGeneralUser(`${TAG}-mgr`, null);
    registerSqlGeneralUser(`${TAG}-worker1`, `${TAG}-mgr`);
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: fixtureManager.id, sqlGeneralUsername: `${TAG}-mgr`, status: "SUCCEEDED" } });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: worker1.id, sqlGeneralUsername: `${TAG}-worker1`, status: "SUCCEEDED" } });
    await addMembership(worker1.id, dept.id);
    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };

    async function makeRequestOriginProject(tag: string): Promise<string> {
      currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };
      const submitRes = await requestsPOST(
        jsonReq({
          title: `${TAG} ${tag} request`,
          description: "Actual Days clamp fixture — description long enough for validation.",
          importance: 2,
          departmentId: dept.id,
          projectTypeId: reqType.id,
          teamConcerned: "Engineering",
          expectedBenefits: "Benefits text long enough for validation.",
          replacesExisting: false,
          intermediateApproverIds: [fixtureManager.id],
        })
      );
      const submitted = await submitRes.json();
      requestIds.push(submitted.id);
      currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
      {
        const sessionBeforeIntermediate = currentSession;
        currentSession = { user: { id: fixtureManager.id, role: Role.USER, customRoleId: null } };
        await intermediateApprovalPOST(jsonReq({ decision: "approve" }), { params: Promise.resolve({ id: submitted.id }) });
        currentSession = sessionBeforeIntermediate;
      }
      await approvalPOST(jsonReq({ decision: "approve", businessAssessment: "fixture" }), { params: Promise.resolve({ id: submitted.id }) });
      const setupRes = await setupPOST(
        jsonReq({ title: `${TAG} ${tag} request`, description: "fixture", ownerIds: [adminUser.id], expectedStartDate: "2026-01-01", expectedFinishDate: "2026-01-05", expenseTypeId: expenseType.id }),
        { params: Promise.resolve({ id: submitted.id }) }
      );
      if (setupRes.status !== 201) throw new Error(`Fixture setup failed: ${setupRes.status}: ${JSON.stringify(await setupRes.json())}`);
      const project = await setupRes.json();
      projectIds.push(project.id);
      return project.id;
    }

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const taskTypeRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG}-tasktype`, cost: 150 }));
    const taskType = await taskTypeRes.json();
    taskTypeIds.push(taskType.id);

    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };
    const project = await makeRequestOriginProject("main");

    async function createActivity(title: string, expectedStartDate: string, expectedFinishDate: string, actual: { startDate?: string; dueDate?: string } = {}) {
      const res = await activitiesPOST(
        jsonReq({ title, projectId: project, departmentId: dept.id, expectedStartDate, expectedFinishDate, ...actual, taskTypeId: reqType.id, taskSubTypeId: taskType.id, ownerId: worker1.id, assignedUserIds: [worker1.id] })
      );
      if (res.status !== 201) throw new Error(`Fixture activity create failed: ${res.status}: ${JSON.stringify(await res.json())}`);
      const activity = await res.json();
      activityIds.push(activity.id);
      return activity;
    }
    const complete = async (id: string) => (await activitiesPATCH(jsonReq({ isCompleted: true, status: "COMPLETED" }, "PATCH"), { params: Promise.resolve({ id }) })).json();

    // Since migration 20261227090000 Total Actual Days is date-based (the
    // Activity's own Start → Due Date, automatic/manual) and the completion
    // transition never computes it — so "completed before Expected Start" can
    // no longer produce any duration, let alone a negative one.
    // ══════════════════════ 1-3. Completing before Expected Start ══════════════════════
    console.log("\n=== 1-3. Completing before Expected Start never creates (or negates) a duration ===\n");
    const earlyAct = await createActivity(`${TAG} Early`, dateOffset(5), dateOffset(7));
    const completedEarly = await complete(earlyAct.id);
    check("(fixture) Completing -> completedAt set", !!completedEarly.completedAt);
    check("1. actualDays stays null (no Start/Due; never derived from Expected Start or the completion date)", completedEarly.actualDays === null);
    check("2. Activity Actual Cost = '0' (never negative)", completedEarly.actualCost === "0");

    const projAfterEarly = await prisma.projectActivity.findMany({ where: { projectId: project }, select: { taskSubTypeCost: true, expectedDays: true, actualDays: true, status: true } });
    const totalsAfterEarly = computeProjectFinancials(projAfterEarly);
    check("3. Project Actual Cost does not become negative", Number(totalsAfterEarly.actualCost) >= 0 && totalsAfterEarly.actualCost.toString() === "0");

    // ══════════════════════ 4. Same-day Start and Due ══════════════════════
    console.log("\n=== 4. Start Date equal to Due Date ===\n");
    const sameDayAct = await createActivity(`${TAG} SameDay`, dateOffset(0), dateOffset(2), { startDate: dateOffset(0), dueDate: dateOffset(0) });
    const completedSameDay = await complete(sameDayAct.id);
    const sameDayExpected = naiveWorkingDays(dateOffset(0), dateOffset(0));
    check(`4. actualDays = ${sameDayExpected} (same day, both days included — 1 on a working day, 0 on a weekend/holiday), unchanged by completion`, sameDayAct.actualDays === sameDayExpected && completedSameDay.actualDays === sameDayExpected);

    // ══════════════════════ 5. Normal range ══════════════════════
    console.log("\n=== 5. A normal Start → Due range ===\n");
    const normalAct = await createActivity(`${TAG} Normal`, dateOffset(-9), dateOffset(3), { startDate: dateOffset(-9), dueDate: dateOffset(3) });
    const normalExpected = naiveWorkingDays(dateOffset(-9), dateOffset(3));
    check(`5. actualDays = ${normalExpected} working days before completion (Actual Cost 0 while open)`, normalAct.actualDays === normalExpected && normalExpected > 0 && normalAct.actualCost === "0");
    const completedNormal = await complete(normalAct.id);
    check(`...completed: same ${normalExpected} days, Activity Actual Cost = 150 × ${normalExpected}`, completedNormal.actualDays === normalExpected && completedNormal.actualCost === String(150 * normalExpected));

    // ══════════════════════ 6-7. Client cannot forge actualDays/actualCost ══════════════════════
    console.log("\n=== 6-7. Client-forged actualDays/actualCost are ignored; negative overrides rejected ===\n");
    const forgedAct = await createActivity(`${TAG} Forged`, dateOffset(5), dateOffset(7));
    const forged = await (await activitiesPATCH(jsonReq({ isCompleted: true, status: "COMPLETED", actualDays: -999, actualCost: -999999 } as any, "PATCH"), { params: Promise.resolve({ id: forgedAct.id }) })).json();
    check("6. A forged actualDays: -999 in the body is ignored — nothing persisted (null)", forged.actualDays === null && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: forgedAct.id } })).actualDays === null);
    check("7. A forged actualCost: -999999 is ignored — the server's own derived value ('0') persists", forged.actualCost === "0");
    const negOverride = await activitiesPATCH(jsonReq({ actualDaysOverride: -5 }, "PATCH"), { params: Promise.resolve({ id: forgedAct.id }) });
    check("7b. A negative manual Total Actual Days is rejected (422)", negOverride.status === 422);

    // ══════════════════════ 8-10. Reopen / re-complete lifecycle ══════════════════════
    console.log("\n=== 8-10. Reopen keeps the duration; re-completing reuses it ===\n");
    const reopened = await (await activitiesPATCH(jsonReq({ isCompleted: false, status: "IN_PROGRESS" }, "PATCH"), { params: Promise.resolve({ id: normalAct.id }) })).json();
    check("8. Reopen keeps actualDays and drops Actual Cost to '0'", reopened.actualDays === normalExpected && reopened.actualCost === "0");
    await activitiesPATCH(jsonReq({ expectedStartDate: dateOffset(5), expectedFinishDate: dateOffset(7) }, "PATCH"), { params: Promise.resolve({ id: normalAct.id }) });
    const recompletedEarly = await complete(normalAct.id);
    check("9. Re-completing after moving Expected Start into the future keeps the date-based value (never 0 / negative)", recompletedEarly.actualDays === normalExpected);
    const reversed = await activitiesPATCH(jsonReq({ startDate: dateOffset(10) }, "PATCH"), { params: Promise.resolve({ id: normalAct.id }) });
    check("10. A Start Date after the Due Date is rejected (400) — a negative range can never be stored", reversed.status === 400 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: normalAct.id } })).actualDays === normalExpected);

    // ══════════════════════ 11. Legacy negative-row reconciliation mechanism ══════════════════════
    console.log("\n=== 11. The reconciliation mechanism (migration SQL) correctly fixes a negative row ===\n");
    const legacyNegative = await fixtureCreateActivity(prisma, {
      data: { title: `${TAG} LegacyNegative`, projectId: project, departmentId: dept.id, createdById: worker1.id, taskSubTypeId: taskType.id, taskSubTypeCost: 150, actualDays: -5, completedAt: new Date() },
    });
    activityIds.push(legacyNegative.id);
    check("(fixture) A simulated pre-fix negative row exists", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: legacyNegative.id } })).actualDays === -5);
    // The EXACT reconciliation query from prisma/migrations/20261005114249_fix_negative_activity_actual_days/migration.sql.
    await prisma.$executeRaw`UPDATE "ProjectActivity" SET "actualDays" = 0 WHERE "actualDays" < 0`;
    const reconciled = await prisma.projectActivity.findUniqueOrThrow({ where: { id: legacyNegative.id } });
    check("11. The reconciliation query corrects the negative row to 0", reconciled.actualDays === 0);
    check("...and never touches completedAt (no fabricated/removed timestamp)", reconciled.completedAt !== null);

    // ══════════════════════ 12. No negative contribution to Project aggregation ══════════════════════
    console.log("\n=== 12. Project financial aggregation contains no negative contribution, across a mixed set ===\n");
    const allActivities = await prisma.projectActivity.findMany({ where: { projectId: project }, select: { taskSubTypeCost: true, expectedDays: true, actualDays: true, status: true } });
    check("(sanity) This Project now has a mix of zero, positive, and a reconciled-legacy actualDays", allActivities.some((a) => a.actualDays === 0) && allActivities.some((a) => (a.actualDays ?? 0) > 0));
    const finalTotals = computeProjectFinancials(allActivities);
    check("12. Project Actual Cost is non-negative", Number(finalTotals.actualCost) >= 0);
    check("...and Estimated Cost is non-negative too (sanity — Task Type costs are already non-negative-constrained)", Number(finalTotals.estimatedCost) >= 0);
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): activities", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.taskSubType.deleteMany({ where: { id: { in: taskTypeIds } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): task types", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): projects", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.notification.deleteMany({ where: { link: { in: requestIds.map((id) => `/project-requests/${id}`) } } });
      await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } });
      await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } });
      await prisma.taskType.deleteMany({ where: { id: { in: typeIds } } });
      await prisma.projectExpenseType.deleteMany({ where: { name: `${TAG}-expensetype` } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): project requests", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): users", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.department.deleteMany({ where: { id: { in: deptIds } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): departments", err instanceof Error ? err.message : err);
    }
    await prisma.$disconnect();
  }
  printSummaryAndExit();
}

main().catch((err) => {
  console.error("Test crashed:", err);
  process.exit(1);
});
