/**
 * Regression coverage for request-origin Activity metadata — ONLY
 * Activities whose parent Project itself originates from a Project Request
 * (Project.projectRequestId != null) get the extended setup requirement;
 * every other Activity (standalone, or under a manual Project) keeps its
 * exact current creation/edit behavior.
 *
 * Exercises the REAL route handlers directly (mocked @/lib/auth, same
 * convention as every other scripts/test-*.ts file in this repo).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-request-origin.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { withImplementedBy } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource, ActivityStatus } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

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

const RUN_ID = Date.now();
const TAG = `aro-${RUN_ID}`;

async function main() {
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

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
    new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: body !== undefined ? JSON.stringify(body) : undefined });

  const activitiesPOST = withImplementedBy("activity", (await import("@/app/api/activities/route")).POST);
  const activitiesPATCH = (await import("@/app/api/activities/[id]/route")).PATCH;
  const activitiesGET = (await import("@/app/api/activities/[id]/route")).GET;
  const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
  const intermediateApprovalPOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
  const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
  const setupPOST = withImplementedBy("setup", (await import("@/app/api/project-requests/[id]/project/route")).POST);
  const taskTypesAdminPOST = (await import("@/app/api/admin/task-sub-types/route")).POST;
  const taskTypesAdminPATCH = (await import("@/app/api/admin/task-sub-types/[id]/route")).PATCH;
  const taskTypesAdminDELETE = (await import("@/app/api/admin/task-sub-types/[id]/route")).DELETE;
  const taskTypesAdminGET = (await import("@/app/api/admin/task-sub-types/route")).GET;
  const taskTypesActiveGET = (await import("@/app/api/task-sub-types/route")).GET;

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

    async function makeUser(email: string, role: "USER" | "ADMIN" = "USER") {
      const u = await prisma.user.create({ data: { email, role: role as Role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      userIds.push(u.id);
      return u;
    }
    // PROJECT_MANAGER (not VIEWER) — grants BOTH activity.create (so
    // worker1 can actually POST /api/activities) and activity.assignable
    // (so worker1/worker2 are legitimate Owner/Related-User candidates).
    async function addMembership(userId: string, departmentId: string, role: DepartmentRole = DepartmentRole.PROJECT_MANAGER) {
      await membershipFixture.create({
        data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary: true, isActive: true },
      });
    }

    const adminUser = await prisma.user.findFirstOrThrow({ where: { email: "admin@kinsen.gr" }, select: { id: true } });
    const worker1 = await makeUser(`${TAG}-worker1@kinsen.gr`);
    const worker2 = await makeUser(`${TAG}-worker2@kinsen.gr`);
    await addMembership(worker1.id, dept.id);
    await addMembership(worker2.id, dept.id);
    const viewerNoManage = await makeUser(`${TAG}-viewer-nomanage@kinsen.gr`);
    await addMembership(viewerNoManage.id, dept.id);

    // ══════════════════════ Fixture: one real request-origin Project ══════════════════════
    const manager = await makeUser(`${TAG}-manager@kinsen.gr`);
    const MANAGER_USERNAME = `${TAG}-mgr`;
    const WORKER1_USERNAME = `${TAG}-worker1`;
    registerSqlGeneralUser(MANAGER_USERNAME, null);
    registerSqlGeneralUser(WORKER1_USERNAME, MANAGER_USERNAME);
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: manager.id, sqlGeneralUsername: MANAGER_USERNAME, status: "SUCCEEDED" } });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: worker1.id, sqlGeneralUsername: WORKER1_USERNAME, status: "SUCCEEDED" } });
    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };
    const submitRes = await requestsPOST(
      jsonReq({
        title: `${TAG} request`,
        description: "Activity request-origin fixture — description long enough.",
        importance: 2,
        departmentId: dept.id,
        projectTypeId: reqType.id,
        teamConcerned: "Engineering",
        expectedBenefits: "Benefits text long enough for validation.",
        replacesExisting: false,
        intermediateApproverIds: [manager.id],
      })
    );
    const submitted = await submitRes.json();
    if (submitRes.status !== 201) throw new Error(`Fixture setup failed (submit): ${submitRes.status}: ${JSON.stringify(submitted)}`);
    requestIds.push(submitted.id);
    currentSession = { user: { id: manager.id, role: Role.USER, customRoleId: null } };
    const intermediateRes = await intermediateApprovalPOST(jsonReq({ decision: "approve" }), { params: Promise.resolve({ id: submitted.id }) });
    if (intermediateRes.status !== 200) throw new Error(`Fixture setup failed (intermediate approval): ${intermediateRes.status}`);
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const approvalRes = await approvalPOST(jsonReq({ decision: "approve", businessAssessment: "fixture" }), { params: Promise.resolve({ id: submitted.id }) });
    if (approvalRes.status !== 200) throw new Error(`Fixture setup failed (final approval): ${approvalRes.status}`);
    const setupRes = await setupPOST(
      jsonReq({
        title: `${TAG} request`,
        description: "Activity request-origin fixture.",
        ownerIds: [adminUser.id],
        expectedStartDate: "2026-04-01",
        expectedFinishDate: "2026-04-10",
        expenseTypeId: expenseType.id,
      }),
      { params: Promise.resolve({ id: submitted.id }) }
    );
    if (setupRes.status !== 201) throw new Error(`Fixture setup failed: ${setupRes.status}: ${JSON.stringify(await setupRes.json())}`);
    const requestOriginProject = await setupRes.json();
    projectIds.push(requestOriginProject.id);

    // A plain manual Project, for every "manual stays unchanged" check.
    const manualProject = await fixtureCreateProject(prisma, { data: { title: `${TAG} manual project`, departmentId: dept.id, ownerId: adminUser.id } });
    await attachOwnDepartmentWorkspaces({ projectIds: [manualProject.id] });
    projectIds.push(manualProject.id);

    // ══════════════════════ Task Type fixtures ══════════════════════
    console.log("\n=== Task Type admin: permission-gated CRUD ===\n");
    currentSession = { user: { id: viewerNoManage.id, role: Role.USER, customRoleId: null } };
    const unauthorizedListRes = await taskTypesAdminGET();
    check("37. A user WITHOUT taskType.manage cannot GET the admin Task Type list", unauthorizedListRes.status === 403);
    const unauthorizedCreateRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG} Unauthorized`, cost: 10 }));
    check("38. ...and cannot POST a new Task Type either", unauthorizedCreateRes.status === 403);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    check("36. ADMIN (which holds taskType.manage via its blanket bootstrap) CAN access the admin Task Type list", (await taskTypesAdminGET()).status === 200);

    const { hasPermission } = await import("@/lib/permissions");
    check("39. taskType.manage flows through the real hasPermission()/custom-role system (ADMIN bypass), not a hardcoded role check", await hasPermission(Role.ADMIN, "taskType.manage", null));
    check("...and a plain USER role does not have it by default", !(await hasPermission(Role.USER, "taskType.manage", null)));

    // Task Sub Type cost is now OPTIONAL (was required before the Task
    // Type/Task Sub Type rename) — some Sub Types (e.g. "Others",
    // "External") have no fixed predefined cost. A missing cost is
    // ACCEPTED now, persisting as a genuine `null`, never coerced to 0.
    const noCostRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG} NoCost` }));
    check("22. Task Sub Type cost is now OPTIONAL on create — missing cost accepted", noCostRes.status === 201);
    const noCostType = await noCostRes.json();
    taskTypeIds.push(noCostType.id);
    check("...and persists as a genuine null, never coerced to 0", noCostType.cost === null);
    check("23. Invalid money (negative) still rejected even though cost is optional", (await taskTypesAdminPOST(jsonReq({ name: `${TAG} Negative`, cost: -5 }))).status >= 400);
    check("23. Invalid money (3 decimal places) still rejected even though cost is optional", (await taskTypesAdminPOST(jsonReq({ name: `${TAG} 3dp`, cost: 10.555 }))).status >= 400);

    const devTaskTypeRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG} Development`, cost: 100 }));
    check("(fixture) Task Type 'Development' created at cost 100", devTaskTypeRes.status === 201);
    const devTaskType = await devTaskTypeRes.json();
    taskTypeIds.push(devTaskType.id);
    check("...cost returned as a real number, not a Decimal string", devTaskType.cost === 100);

    const inactiveTaskTypeRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG} Inactive`, cost: 50, isActive: false }));
    const inactiveTaskType = await inactiveTaskTypeRes.json();
    taskTypeIds.push(inactiveTaskType.id);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const activeOnlyRes = await taskTypesActiveGET();
    const activeOnlyList = await activeOnlyRes.json();
    check("(fixture) The active-only dropdown list includes Development", activeOnlyList.some((t: any) => t.id === devTaskType.id));
    check("...and EXCLUDES the inactive one", !activeOnlyList.some((t: any) => t.id === inactiveTaskType.id));

    // ══════════════════════ 1/2/3/4/5. Provenance / scope ══════════════════════
    console.log("\n=== 1/2/3/4/5. Provenance: server-resolved from Project.projectRequestId, never a client flag ===\n");
    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };

    // Task Type (the NEW, universally-required classification — see
    // TaskType in prisma/schema.prisma) is required for EVERY Activity now,
    // manual or request-origin alike — `reqType` (created above for the
    // ProjectRequest fixture, back when Project Type still lived there) is
    // the SAME TaskType model, reused here as this suite's Task Type
    // fixture rather than creating a second, redundant one.
    const manualActivityRes = await activitiesPOST(jsonReq({ title: `${TAG} Manual Activity`, projectId: manualProject.id, departmentId: dept.id, taskTypeId: reqType.id }));
    check("1. Manual Project Activity creation still works with NONE of the REQUEST-ORIGIN-only fields", manualActivityRes.status === 201);
    const manualActivity = await manualActivityRes.json();
    activityIds.push(manualActivity.id);
    check("2. ...none of the request-origin-only fields are required (all null/default); Task Type itself is the one universally-required field, supplied above", manualActivity.expectedStartDate === null && manualActivity.ownerId === null && manualActivity.taskTypeId === reqType.id);

    const missingFieldsRes = await activitiesPOST(jsonReq({ title: `${TAG} RO Missing`, projectId: requestOriginProject.id, departmentId: dept.id, taskTypeId: reqType.id }));
    check("3. Request-origin Project Activity creation WITHOUT the request-origin-only fields -> rejected", missingFieldsRes.status === 400);
    const missingFieldsBody = await missingFieldsRes.json();
    check("...with code request_origin_fields_required and the real missing list", missingFieldsBody.code === "request_origin_fields_required" && JSON.stringify(missingFieldsBody.missingFields) === JSON.stringify(["expectedStartDate", "expectedFinishDate", "taskSubTypeId", "ownerId"]), JSON.stringify(missingFieldsBody.missingFields));

    // 4: a client-sent fake flag changes nothing — there's no such field on
    // createActivitySchema at all, so this is a no-op, not a bypass.
    const forgedFlagRes = await activitiesPOST(jsonReq({ title: `${TAG} Forged Flag`, projectId: requestOriginProject.id, departmentId: dept.id, taskTypeId: reqType.id, fromProjectRequest: false, isRequestOrigin: false } as any));
    check("4. A client-sent fake 'fromProjectRequest:false' flag changes nothing — still rejected the same way", forgedFlagRes.status === 400);

    // 5: confirmed by the fact that `manualActivityRes` (same route, same
    // schema, different Project) succeeded with zero extra requirements —
    // the ONLY difference was the resolved project.projectRequestId.
    check("5. Server resolves mode from Project.projectRequestId alone — proven by the manual/request-origin split above using the exact same endpoint", manualActivityRes.status === 201 && missingFieldsRes.status === 400);

    // ══════════════════════ 6-12. Expected dates / expectedDays ══════════════════════
    console.log("\n=== 6-12. Expected Start/Finish required at creation; expectedDays server-derived ===\n");
    const validRequestOriginPayload = () => ({
      title: `${TAG} RO Activity`,
      projectId: requestOriginProject.id,
      departmentId: dept.id,
      expectedStartDate: "2026-05-05",
      expectedFinishDate: "2026-05-17",
      // Task Type (NEW, universal) and Task Sub Type (RENAMED former "Task
      // Type", request-origin-only) are two independent fields now — see
      // prisma/schema.prisma's ProjectActivity.taskType/taskSubType.
      taskTypeId: reqType.id,
      taskSubTypeId: devTaskType.id,
      ownerId: worker1.id,
      assignedUserIds: [worker1.id, worker2.id],
    });

    check("6. Missing Expected Start -> rejected", (await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), expectedStartDate: undefined }))).status === 400);
    check("7. Missing Expected Finish -> rejected", (await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), expectedFinishDate: undefined }))).status === 400);
    const finishBeforeStartRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), expectedStartDate: "2026-05-17", expectedFinishDate: "2026-05-05" }));
    check("8. Finish before Start -> rejected", finishBeforeStartRes.status === 400);
    check("...with code invalid_expected_dates", (await finishBeforeStartRes.json()).code === "invalid_expected_dates");

    const sameDayRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} SameDay`, expectedStartDate: "2026-05-05", expectedFinishDate: "2026-05-05" }));
    check("9. Same-day Expected Start/Finish -> accepted (Tue 2026-05-05, a working day: expectedDays = 1)", sameDayRes.status === 201);
    const sameDayActivity = await sameDayRes.json();
    activityIds.push(sameDayActivity.id);
    check("9. ...expectedDays === 1 (both days included)", sameDayActivity.expectedDays === 1);

    const twelveDaysRes = await activitiesPOST(jsonReq(validRequestOriginPayload()));
    check("10. 05 May -> 17 May -> 201", twelveDaysRes.status === 201);
    const twelveDaysActivity = await twelveDaysRes.json();
    activityIds.push(twelveDaysActivity.id);
    check("10. ...expectedDays === 9 working days (Tue 05 May -> Sun 17 May spans a weekend)", twelveDaysActivity.expectedDays === 9);

    const forgedDaysRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} ForgedDays`, expectedDays: 9999 } as any));
    check("11. A forged client expectedDays is simply ignored — not even a field on the schema", forgedDaysRes.status === 201);
    const forgedDaysActivity = await forgedDaysRes.json();
    activityIds.push(forgedDaysActivity.id);
    check("...server's own real calculation persists instead (9), never 9999", forgedDaysActivity.expectedDays === 9 && forgedDaysActivity.expectedDays !== 9999);

    // Working-day transition: a historical (pre-transition, calendar-day)
    // stored expectedDays must NOT be silently rewritten by a full-form
    // re-save that sends the same dates — only a REAL date change recalculates.
    // A historical request-origin Activity as migrated: its stored Expected
    // Days is MANUAL (20261213090000_activity_expected_days_override backfills
    // expectedDaysOverridden = true for every request-origin Activity).
    await prisma.projectActivity.update({ where: { id: forgedDaysActivity.id }, data: { expectedDays: 12, expectedDaysOverridden: true } });
    const resaveSameDates = await (await activitiesPATCH(jsonReq({ title: `${TAG} ForgedDays Renamed`, expectedStartDate: "2026-05-05", expectedFinishDate: "2026-05-17" }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) })).json();
    check("11b. Re-saving with the SAME Expected dates keeps the stored historical expectedDays (12) — no silent recalculation", resaveSameDates.expectedDays === 12);
    // Request-origin Expected Days is a MANUAL estimate (same semantics as the
    // Project-level Expected Total Initial Days): Expected date changes never
    // recalculate it; only an explicit expectedDaysOverride does.
    const realDateChange = await (await activitiesPATCH(jsonReq({ expectedFinishDate: "2026-05-18" }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) })).json();
    check("11b. A REAL Expected Finish change on a request-origin Activity keeps its manual Expected Days (12) — never recalculated from dates", realDateChange.expectedDays === 12 && realDateChange.expectedFinishDate === "2026-05-18T00:00:00.000Z");
    const startChange = await (await activitiesPATCH(jsonReq({ expectedStartDate: "2026-05-04" }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) })).json();
    check("11b. ...nor does an Expected Start change (still 12)", startChange.expectedDays === 12);
    const manualEdit = await (await activitiesPATCH(jsonReq({ expectedDaysOverride: 7 }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) })).json();
    check("11c. An explicit expectedDaysOverride sets it (7), dates untouched", manualEdit.expectedDays === 7 && manualEdit.expectedStartDate === "2026-05-04T00:00:00.000Z" && manualEdit.expectedFinishDate === "2026-05-18T00:00:00.000Z");
    const afterMoreDates = await (await activitiesPATCH(jsonReq({ expectedStartDate: "2026-05-11", expectedFinishDate: "2026-05-25" }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) })).json();
    check("11c. ...and survives a later move of both Expected dates (still 7)", afterMoreDates.expectedDays === 7);
    const resetRes = await (await activitiesPATCH(jsonReq({ expectedDaysOverride: null }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) })).json();
    check("11c. An explicit reset (expectedDaysOverride: null) recalculates once from the current dates (Mon 05-11 -> Mon 05-25 = 11, both days included)", resetRes.expectedDays === 11);
    const badOverride = await activitiesPATCH(jsonReq({ expectedDaysOverride: -3 }, "PATCH"), { params: Promise.resolve({ id: forgedDaysActivity.id }) });
    check("11c. A negative override is rejected by validation (422), value unchanged", badOverride.status === 422 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: forgedDaysActivity.id } })).expectedDays === 11);

    // 12: DST/timezone safety — reuses the exact same workingDaysBetween
    // helper already proven DST-safe for Project.expectedTotalInitialDays
    // (UTC-midnight normalization, not local time) — verified structurally.
    const { workingDaysBetween, NO_HOLIDAYS } = await import("@/lib/date-only");
    check("12. Date math uses the shared UTC-date-only working-day helper (DST-safe by construction): Sun 2026-03-01 -> Mon 2026-03-09 = 6 (both days included)", workingDaysBetween(new Date("2026-03-01"), new Date("2026-03-09"), NO_HOLIDAYS) === 6);

    // ══════════════════════ 13-20. Actual Days / completion transition ══════════════════════
    // Since migration 20261227090000 Total Actual Days is date-based (the
    // Activity's own Start → Due Date, automatic/manual) and the completion
    // transition never computes, clears or recomputes it.
    console.log("\n=== 13-20. Total Actual Days: date-based (Start/Due), never derived from Expected Start or the completion transition ===\n");
    check("13. No Start/Due Date → Total Actual Days null before completion (Expected dates never used)", twelveDaysActivity.actualDays === null);

    const forgedActualRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} ForgedActual`, actualDays: 777 } as any));
    const forgedActualActivity = await forgedActualRes.json();
    activityIds.push(forgedActualActivity.id);
    check("14. A client-sent actualDays at creation is ignored — not even a field on the schema", forgedActualActivity.actualDays === null);

    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };
    const completeRes = await activitiesPATCH(jsonReq({ status: "COMPLETED", isCompleted: true }, "PATCH"), { params: Promise.resolve({ id: twelveDaysActivity.id }) });
    check("15. PATCHing status to COMPLETED -> 200", completeRes.status === 200);
    const completedActivity = await completeRes.json();
    check("16. Completing does NOT compute Actual Days from Expected Start (no Start/Due → still null)", completedActivity.actualDays === null);
    check("17. completedAt is a real, server-set timestamp (not a client-submitted date)", !!completedActivity.completedAt);

    const forgedCompletedAtRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} ForgedCompletedAt`, status: "COMPLETED", completedAt: "2020-01-01" } as any));
    const forgedCompletedAtActivity = await forgedCompletedAtRes.json();
    activityIds.push(forgedCompletedAtActivity.id);
    const createdAtYear = new Date(forgedCompletedAtActivity.completedAt).getUTCFullYear();
    check("17. Creating DIRECTLY as COMPLETED with a forged completedAt -> the server's own clock wins, not 2020", createdAtYear >= 2026);

    const legacyNoStartRes = await activitiesPOST(jsonReq({ title: `${TAG} LegacyNoStart`, projectId: requestOriginProject.id, departmentId: dept.id, taskTypeId: reqType.id, taskSubTypeId: devTaskType.id, ownerId: worker1.id, assignedUserIds: [worker1.id] } as any));
    // This should actually be rejected (missing dates) — simulate the TRUE
    // legacy case instead via direct DB write (pre-feature row), matching
    // every other legacy-safety test in this suite.
    check("(sanity) Creating without dates is still rejected — legacy rows never come from this path", legacyNoStartRes.status === 400);
    const legacyActivity = await fixtureCreateActivity(prisma, {
      data: { title: `${TAG} Legacy RO Activity`, projectId: requestOriginProject.id, departmentId: dept.id, createdById: adminUser.id, progress: 0 },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [legacyActivity.id] });
    activityIds.push(legacyActivity.id);
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const legacyCompleteRes = await activitiesPATCH(jsonReq({ status: "COMPLETED", isCompleted: true }, "PATCH"), { params: Promise.resolve({ id: legacyActivity.id }) });
    check("18. A legacy Activity with null Expected Start can still complete safely -> 200", legacyCompleteRes.status === 200);
    const legacyCompletedActivity = await legacyCompleteRes.json();
    check("18. ...Actual Days stays null (no expectedStartDate to compute from) — never fabricated", legacyCompletedActivity.actualDays === null);

    // 19/20: reopen and re-completion leave the duration alone; Start/Due drive it.
    const reopenRes = await activitiesPATCH(jsonReq({ status: "IN_PROGRESS", isCompleted: false }, "PATCH"), { params: Promise.resolve({ id: twelveDaysActivity.id }) });
    check("19. Reopening (COMPLETED -> IN_PROGRESS) -> 200", reopenRes.status === 200);
    const reopenedActivity = await reopenRes.json();
    check("19. ...Total Actual Days unchanged by the reopen (still null)", reopenedActivity.actualDays === null);
    const datedRes = await activitiesPATCH(jsonReq({ startDate: "2026-05-05", dueDate: "2026-05-15" }, "PATCH"), { params: Promise.resolve({ id: twelveDaysActivity.id }) });
    const dated = await datedRes.json();
    check("19b. Setting Start/Due Date (Tue 05 → Fri 15 May) gives the automatic working-day value", datedRes.status === 200 && typeof dated.actualDays === "number" && dated.actualDays > 0 && dated.actualDays <= 9 && dated.actualDaysOverridden === false, JSON.stringify({ d: dated.actualDays }));

    await new Promise((r) => setTimeout(r, 1100)); // ensure a different wall-clock second for a distinguishable completedAt/actualDays recompute
    const recompleteRes = await activitiesPATCH(jsonReq({ status: "COMPLETED", isCompleted: true }, "PATCH"), { params: Promise.resolve({ id: twelveDaysActivity.id }) });
    const recompletedActivity = await recompleteRes.json();
    check("20. Completing again keeps the date-based value (not recomputed from the completion date)", recompletedActivity.actualDays === dated.actualDays);

    // ══════════════════════ 24-29. Task Type snapshot semantics ══════════════════════
    console.log("\n=== 24-29. Task Type cost snapshot: open work follows the master cost, closed work keeps its historical cost ═��═\n");
    check("24. Activity snapshots the CURRENT Task Type cost at creation (100)", twelveDaysActivity.taskSubTypeCost !== null && Number(twelveDaysActivity.taskSubTypeCost) === 100);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const bumpCostRes = await taskTypesAdminPATCH(jsonReq({ cost: 150 }, "PATCH"), { params: Promise.resolve({ id: devTaskType.id }) });
    check("(fixture) Admin raises Development's cost from 100 to 150", bumpCostRes.status === 200 && (await bumpCostRes.json()).cost === 150);

    const rereadOldActivityRes = await activitiesGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: twelveDaysActivity.id }) });
    const rereadOldActivity = await rereadOldActivityRes.json();
    check("25. The EXISTING (COMPLETED) Activity's snapshot is STILL 100 — closed work is never re-priced to 150", Number(rereadOldActivity.taskSubTypeCost) === 100);

    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };
    const newActivityAfterBumpRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} AfterBump` }));
    const newActivityAfterBump = await newActivityAfterBumpRes.json();
    activityIds.push(newActivityAfterBump.id);
    check("26. A NEW Activity created after the bump receives the NEW current cost (150)", Number(newActivityAfterBump.taskSubTypeCost) === 150);

    const forgedSnapshotRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} ForgedSnapshot`, taskSubTypeCost: 99999 } as any));
    const forgedSnapshotActivity = await forgedSnapshotRes.json();
    activityIds.push(forgedSnapshotActivity.id);
    check("27. A client-forged taskSubTypeCost is ignored — the server's own resolved snapshot (150) persists instead", Number(forgedSnapshotActivity.taskSubTypeCost) === 150 && Number(forgedSnapshotActivity.taskSubTypeCost) !== 99999);

    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const secondTaskTypeRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG} Design`, cost: 200 }));
    const secondTaskType = await secondTaskTypeRes.json();
    taskTypeIds.push(secondTaskType.id);
    currentSession = { user: { id: worker1.id, role: Role.USER, customRoleId: null } };
    const changeTaskTypeRes = await activitiesPATCH(jsonReq({ taskSubTypeId: secondTaskType.id }, "PATCH"), { params: Promise.resolve({ id: newActivityAfterBump.id }) });
    check("28. Changing an Activity's Task Sub Type on edit -> 200", changeTaskTypeRes.status === 200);
    const changedTaskTypeActivity = await changeTaskTypeRes.json();
    check("28. ...snapshot updates to the NEWLY selected Sub Type's current cost (200)", Number(changedTaskTypeActivity.taskSubTypeCost) === 200);

    const unrelatedEditRes = await activitiesPATCH(jsonReq({ title: `${TAG} AfterBump Renamed` }, "PATCH"), { params: Promise.resolve({ id: newActivityAfterBump.id }) });
    const unrelatedEditActivity = await unrelatedEditRes.json();
    check("29. Leaving Task Sub Type UNCHANGED on an unrelated edit does NOT rewrite the snapshot", Number(unrelatedEditActivity.taskSubTypeCost) === 200);

    // ══════════════════════ 30-35. Owner / Related Users ══════════════════════
    console.log("\n=== 30-35. Owner required; Related Users (reused assignedUsers) OPTIONAL ═══\n");
    const missingOwnerRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} NoOwner`, ownerId: undefined }));
    check("30. Owner required for request-origin Activity -> rejected when omitted", missingOwnerRes.status === 400);

    const invalidOwnerRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} BadOwner`, ownerId: "cmx-not-a-real-user-id" }));
    check("31. An invalid/non-assignable Owner is rejected server-side", invalidOwnerRes.status === 400);
    check("...with code invalid_owner", (await invalidOwnerRes.json()).code === "invalid_owner");

    const controlRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} WithRelatedControl` }));
    const control = await controlRes.json();
    if (control.id) activityIds.push(control.id);
    const noRelatedRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} NoRelated`, assignedUserIds: [] }));
    const noRelated = await noRelatedRes.json();
    if (noRelated.id) activityIds.push(noRelated.id);
    check("32. Related Users are OPTIONAL: an empty list is accepted -> 201", noRelatedRes.status === 201, JSON.stringify(noRelated));
    check("32a. ...created with zero Related Users; Owner, Task Sub Type cost snapshot, Expected dates and Expected Days unchanged", noRelated.assignedUsers?.length === 0 && noRelated.ownerId === worker1.id && noRelated.taskSubTypeCost === control.taskSubTypeCost && noRelated.expectedDays === control.expectedDays && noRelated.expectedStartDate === control.expectedStartDate && noRelated.expectedFinishDate === control.expectedFinishDate, JSON.stringify({ a: noRelated.assignedUsers, c: [noRelated.taskSubTypeCost, control.taskSubTypeCost], d: [noRelated.expectedDays, control.expectedDays] }));
    const { assignedUserIds: _omit, ...payloadWithoutRelated } = validRequestOriginPayload();
    const omittedRes = await activitiesPOST(jsonReq({ ...payloadWithoutRelated, title: `${TAG} OmittedRelated` }));
    const omitted = await omittedRes.json();
    if (omitted.id) activityIds.push(omitted.id);
    check("32b. assignedUserIds omitted entirely -> also 201, zero Related Users", omittedRes.status === 201 && omitted.assignedUsers?.length === 0);
    const stillRequiredRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} NoSubType`, assignedUserIds: [], taskSubTypeId: undefined }));
    const stillRequired = await stillRequiredRes.json();
    check("32c. Other request-origin fields are STILL required (missing Task Sub Type -> 400, assignedUserIds not listed as missing)", stillRequiredRes.status === 400 && stillRequired.code === "request_origin_fields_required" && JSON.stringify(stillRequired.missingFields) === JSON.stringify(["taskSubTypeId"]));
    const addRelated = await activitiesPATCH(jsonReq({ assignedUserIds: [worker1.id, worker2.id] }, "PATCH"), { params: Promise.resolve({ id: noRelated.id }) });
    const added = await addRelated.json();
    check("32d. Related Users can be ADDED after creation -> 200, 2 Related Users", addRelated.status === 200 && added.assignedUsers?.length === 2);
    const editRelated = await activitiesPATCH(jsonReq({ assignedUserIds: [worker2.id], title: `${TAG} NoRelated Edited` }, "PATCH"), { params: Promise.resolve({ id: noRelated.id }) });
    const edited = await editRelated.json();
    check("32e. ...EDITED (replace set) -> 200, exactly worker2", editRelated.status === 200 && edited.assignedUsers?.length === 1 && edited.assignedUsers[0].id === worker2.id);
    const removeRelated = await activitiesPATCH(jsonReq({ assignedUserIds: [] }, "PATCH"), { params: Promise.resolve({ id: noRelated.id }) });
    const removed = await removeRelated.json();
    check("32f. ...and REMOVED entirely -> 200, zero Related Users; Owner/Expected Days/cost untouched", removeRelated.status === 200 && removed.assignedUsers?.length === 0 && removed.ownerId === worker1.id && removed.expectedDays === control.expectedDays && removed.taskSubTypeCost === control.taskSubTypeCost, JSON.stringify({ d: removed.expectedDays, c: removed.taskSubTypeCost }));
    const unrelatedEdit = await activitiesPATCH(jsonReq({ priority: "HIGH" }, "PATCH"), { params: Promise.resolve({ id: noRelated.id }) });
    check("32g. An unrelated edit of a request-origin Activity with zero Related Users -> 200", unrelatedEdit.status === 200);
    const standaloneRes = await activitiesPOST(jsonReq({ title: `${TAG} StandaloneToMove`, departmentId: dept.id, taskTypeId: reqType.id }));
    const standalone = await standaloneRes.json();
    if (standalone.id) activityIds.push(standalone.id);
    const moveRes = await activitiesPATCH(jsonReq({ projectId: requestOriginProject.id, expectedStartDate: "2026-05-05", expectedFinishDate: "2026-05-17", taskSubTypeId: devTaskType.id, ownerId: worker1.id }, "PATCH"), { params: Promise.resolve({ id: standalone.id }) });
    const moved = await moveRes.json();
    check("32h. Moving a Standalone Activity with zero Related Users into a request-origin Project (other fields supplied) -> 200", moveRes.status === 200 && moved.projectId === requestOriginProject.id && moved.assignedUsers?.length === 0, JSON.stringify(moved).slice(0, 300));
    const moveMissing = await activitiesPOST(jsonReq({ title: `${TAG} StandaloneToMove2`, departmentId: dept.id, taskTypeId: reqType.id }));
    const moveMissingAct = await moveMissing.json();
    if (moveMissingAct.id) activityIds.push(moveMissingAct.id);
    const moveMissingRes = await activitiesPATCH(jsonReq({ projectId: requestOriginProject.id }, "PATCH"), { params: Promise.resolve({ id: moveMissingAct.id }) });
    const moveMissingBody = await moveMissingRes.json();
    check("32i. ...but moving without the OTHER required fields is still rejected (400), assignedUserIds never listed", moveMissingRes.status === 400 && !moveMissingBody.missingFields?.includes("assignedUserIds"));
    const { getResourcePlanningEvents } = await import("@/lib/services/resource-planning-service");
    const rp = await getResourcePlanningEvents({ departmentId: dept.id, rangeStart: new Date("2026-05-01"), rangeEnd: new Date("2026-05-31"), timelineMode: "expected" });
    const rpItem = rp.events.find((e) => e.id === noRelated.id);
    // Owner-based Resource Planning (owner-approved 2026-12-24): the Owner, not Related Users, places it.
    check("32j. Resource Planning: the zero-Related-Users Activity is scheduled under its Owner (Owner-based board), not Unscheduled", rpItem?.ownerId === worker1.id && !rp.unscheduled.some((e) => e.id === noRelated.id), JSON.stringify(rpItem));

    const invalidRelatedUserRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} BadRelated`, assignedUserIds: ["cmx-not-a-real-user-id"] }));
    check("33. An invalid Related User is rejected server-side", invalidRelatedUserRes.status === 400);
    check("...with code assignee_not_assignable", (await invalidRelatedUserRes.json()).code === "assignee_not_assignable");

    const dupedUserIds = [worker1.id, worker1.id, worker2.id, worker1.id];
    const dupedRes = await activitiesPOST(jsonReq({ ...validRequestOriginPayload(), title: `${TAG} Duped`, assignedUserIds: dupedUserIds }));
    check("34. Duplicate Related User ids are handled safely -> 201 (deduplicated, not an error)", dupedRes.status === 201);
    const dupedActivity = await dupedRes.json();
    activityIds.push(dupedActivity.id);
    check("...exactly 2 unique assignees connected, not 4", dupedActivity.assignedUsers.length === 2);

    check("35. Manual Project Activities preserve old user semantics (assignedUsers optional, no Owner/Related requirement)", manualActivity.assignedUsers.length === 0 && manualActivityRes.status === 201);

    // ══════════════════════ 41-43. Task Type delete safety ══════════════════════
    console.log("\n=== 41-43. Task Type delete: blocked while referenced, safe for an unused one ═══\n");
    currentSession = { user: { id: adminUser.id, role: Role.ADMIN, customRoleId: null } };
    const deleteReferencedRes = await taskTypesAdminDELETE(jsonReq(undefined, "DELETE"), { params: Promise.resolve({ id: devTaskType.id }) });
    check("42. DELETE on a Task Type still referenced by an Activity -> 409 item_in_use", deleteReferencedRes.status === 409);
    check("...it was NOT deleted — still present", (await prisma.taskSubType.findUnique({ where: { id: devTaskType.id } })) !== null);
    check("...and no Activity was cascade-deleted by the blocked attempt", (await prisma.projectActivity.findUnique({ where: { id: twelveDaysActivity.id } })) !== null);

    const unusedTaskTypeRes = await taskTypesAdminPOST(jsonReq({ name: `${TAG} Unused`, cost: 5 }));
    const unusedTaskType = await unusedTaskTypeRes.json();
    const deleteUnusedRes = await taskTypesAdminDELETE(jsonReq(undefined, "DELETE"), { params: Promise.resolve({ id: unusedTaskType.id }) });
    check("41. An unused Task Type deletes cleanly -> 204", deleteUnusedRes.status === 204);

    const rereadAfterLifecycleRes = await activitiesGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: twelveDaysActivity.id }) });
    const rereadAfterLifecycle = await rereadAfterLifecycleRes.json();
    check("43. The existing Activity remains readable after Task Sub Type master lifecycle changes, still showing its Task Sub Type name", rereadAfterLifecycleRes.status === 200 && rereadAfterLifecycle.taskSubType?.name === devTaskType.name);

    // ══════════════════════ 52-54. Legacy Activity readability/editability ══════════════════════
    console.log("\n=== 52-54. Legacy Activities with no new fields remain readable/editable/completable ═══\n");
    const legacyManual = await fixtureCreateActivity(prisma, {
      data: { title: `${TAG} Legacy Manual`, projectId: manualProject.id, departmentId: dept.id, createdById: adminUser.id, progress: 0 },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [legacyManual.id] });
    activityIds.push(legacyManual.id);
    check("52. A legacy Activity (null new fields) is readable via GET", (await activitiesGET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: legacyManual.id }) })).status === 200);
    const legacyEditRes = await activitiesPATCH(jsonReq({ title: `${TAG} Legacy Manual Renamed` }, "PATCH"), { params: Promise.resolve({ id: legacyManual.id }) });
    check("53. ...and editable (unrelated field) without requiring any of the new fields to be backfilled first", legacyEditRes.status === 200);
    check("54. ...a legacy REQUEST-ORIGIN Activity (legacyActivity, completed above) transitioned status successfully too", legacyCompleteRes.status === 200);

    // Manual (non-request-origin) Activities: automatic by default; Expected
    // Days is now manually editable for EVERY Activity origin.
    const manualDated = await (await activitiesPATCH(jsonReq({ expectedStartDate: "2026-05-05", expectedFinishDate: "2026-05-12" }, "PATCH"), { params: Promise.resolve({ id: legacyManual.id }) })).json();
    check("55. Manual-project Activity: Expected dates still derive Expected Days (Tue 05-05 -> Tue 05-12 = 6, both days included)", manualDated.expectedDays === 6);
    const manualOverride = await activitiesPATCH(jsonReq({ expectedDaysOverride: 3 }, "PATCH"), { params: Promise.resolve({ id: legacyManual.id }) });
    const manualOverrideBody = await manualOverride.json();
    check("55. ...and Expected Days IS manually editable there too (200, 3, marked manual)", manualOverride.status === 200 && manualOverrideBody.expectedDays === 3 && manualOverrideBody.expectedDaysOverridden === true);
    const manualAfterDates = await (await activitiesPATCH(jsonReq({ expectedFinishDate: "2026-05-19" }, "PATCH"), { params: Promise.resolve({ id: legacyManual.id }) })).json();
    check("55. ...and the manual value survives a later Expected date change (still 3)", manualAfterDates.expectedDays === 3);

    // ══════════════════════ 60. Gantt date contract ══════════════════════
    // Updated for the approved Actual / Expected timeline modes: Actual mode
    // still reads startDate/dueDate; Expected fields are read ONLY through
    // the shared lib/timeline-mode.ts resolvers (never mixed), and Expected
    // Days is never touched by the Gantt.
    console.log("\n=== 60. Gantt: Actual reads startDate/dueDate; Expected only via lib/timeline-mode.ts ═══\n");
    const fs = await import("fs/promises");
    const ganttSrc = await fs.readFile("components/gantt/gantt-chart.tsx", "utf8");
    check("60. gantt-chart.tsx never reads or writes expectedDays", !/expectedDays/.test(ganttSrc));
    const timelineModeSrc = await fs.readFile("lib/timeline-mode.ts", "utf8");
    check("60. Actual mode maps startDate/dueDate; Expected maps expectedStartDate/expectedFinishDate (lib/timeline-mode.ts)", /mode === "expected" \? a\.expectedStartDate : a\.startDate/.test(timelineModeSrc) && /mode === "expected" \? a\.expectedFinishDate : a\.dueDate/.test(timelineModeSrc));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds.filter(Boolean) } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): activities", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.taskSubType.deleteMany({ where: { id: { in: taskTypeIds.filter(Boolean) } } });
    } catch (err) {
      console.warn("Cleanup step failed (non-fatal): task types", err instanceof Error ? err.message : err);
    }
    try {
      await prisma.project.deleteMany({ where: { id: { in: projectIds.filter(Boolean) } } });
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
  console.error(err);
  process.exit(1);
});
