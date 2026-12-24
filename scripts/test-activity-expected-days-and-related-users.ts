/**
 * Activities — editable Expected Days (every origin) + organization-wide
 * Related Users. Integration coverage through the REAL API routes (local
 * database only; every fixture is created and removed by this script).
 *
 *  M. Migration: expectedDaysOverridden NOT NULL DEFAULT false; every
 *     request-origin Activity that existed when it was applied is manual,
 *     every other one automatic.
 *  E. Expected Days for standalone, regular-Project and request-origin
 *     Activities: automatic working-day calculation without an override;
 *     a manual value (create or edit) survives later date changes; reset
 *     returns to automatic; Estimated Cost = Task Sub Type cost × persisted
 *     Expected Days; Actual Days / Actual Cost unaffected; cost-driver RBAC
 *     unchanged.
 *  R. Related Users: any active user across Companies/Departments (no
 *     membership), on create and edit; inactive users rejected as NEW
 *     selections but kept when already related; the actor still needs
 *     activity.edit in an implementing department; Owner eligibility and the
 *     Owner/assignee list endpoint unchanged.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-expected-days-and-related-users.ts
 */
import { membershipFixture } from "./membership-test-fixture";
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
const T = `AEDRU ${RUN_ID}`;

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
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { calculateWorkingDays } = await import("@/lib/date-only");
  const { loadWorkingCalendar } = await import("@/lib/services/working-calendar-service");
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const usersGET = (await import("@/app/api/users/route")).GET;

  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], taskTypes: [] as string[], subTypes: [] as string[], companies: [] as string[], requests: [] as string[] };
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
  const get = async (id: string) => json(await activityRoute.GET(req(undefined, "GET"), ctx(id)));
  const row = (id: string) => prisma.projectActivity.findUniqueOrThrow({ where: { id }, select: { expectedDays: true, expectedDaysOverridden: true, expectedStartDate: true, expectedFinishDate: true, actualDays: true, taskSubTypeCost: true, assignedUsers: { select: { id: true } }, ownerId: true } });
  async function makeUser(tag: string, role: any = Role.USER, isActive = true) {
    const u = await prisma.user.create({ data: { email: `aedru-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive } });
    ids.users.push(u.id);
    return u;
  }
  const grant = (userId: string, departmentId: string, role: any) =>
    membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

  try {
    // Fixtures: Company A (dept A) and Company B (dept B).
    const companyA = await prisma.company.create({ data: { name: `${T} Company A`, domain: `aedru-a-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company A`) } });
    const companyB = await prisma.company.create({ data: { name: `${T} Company B`, domain: `aedru-b-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company B`) } });
    ids.companies.push(companyA.id, companyB.id);
    const A = await createDepartment({ name: `${T} Dept A`, slug: `aedru-a-${RUN_ID}`, companyId: companyA.id });
    const Bd = await createDepartment({ name: `${T} Dept B`, slug: `aedru-b-${RUN_ID}`, companyId: companyB.id });
    ids.depts.push(A.id, Bd.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const subType = await prisma.taskSubType.create({ data: { name: `${T} subtype`, cost: 100 } });
    ids.subTypes.push(subType.id);

    const admin = await makeUser("admin", Role.ADMIN);
    const pmA = await makeUser("pm-a");
    await grant(pmA.id, A.id, DepartmentRole.PROJECT_MANAGER);
    const viewerA = await makeUser("viewer-a");
    await grant(viewerA.id, A.id, DepartmentRole.VIEWER);
    // Related-User candidates outside Dept A: a VIEWER in Company B, and a user with NO membership at all.
    const otherCompanyUser = await makeUser("other-company");
    await grant(otherCompanyUser.id, Bd.id, DepartmentRole.VIEWER);
    const noMembershipUser = await makeUser("no-membership");
    const inactiveUser = await makeUser("inactive", Role.USER, false);
    const laterInactive = await makeUser("later-inactive");

    const base = (title: string) => ({ title: `${T} ${title}`, taskTypeId: taskType.id, implementationWorkspaces: [{ departmentId: A.id }] });
    const CAL = await loadWorkingCalendar();
    const wd = (s: string, f: string) => calculateWorkingDays(s, f, CAL);

    // ═══ M. Migration ═══
    console.log("\n=== M. Migration ===\n");
    const col = await prisma.$queryRawUnsafe<{ is_nullable: string; column_default: string }[]>(`SELECT is_nullable, column_default FROM information_schema.columns WHERE table_name = 'ProjectActivity' AND column_name = 'expectedDaysOverridden'`);
    check("expectedDaysOverridden exists as NOT NULL DEFAULT false", col.length === 1 && col[0].is_nullable === "NO" && col[0].column_default === "false", col);
    const applied = await prisma.$queryRawUnsafe<{ finished_at: Date }[]>(`SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = '20261213090000_activity_expected_days_override'`);
    const appliedAt = applied[0]?.finished_at;
    check("Migration 20261213090000_activity_expected_days_override applied", !!appliedAt);
    if (appliedAt) {
      const roAuto = await prisma.projectActivity.count({ where: { createdAt: { lt: appliedAt }, project: { projectRequestId: { not: null } }, expectedDaysOverridden: false } });
      const otherManual = await prisma.projectActivity.count({ where: { createdAt: { lt: appliedAt }, OR: [{ projectId: null }, { project: { projectRequestId: null } }], expectedDaysOverridden: true } });
      check("Backfill: every request-origin Activity existing at migration time is MANUAL (kept its value across date changes before)", roAuto === 0, roAuto);
      check("Backfill: no other pre-existing Activity was marked manual (automatic, as before)", otherManual === 0, otherManual);
    }

    // ═══ E. Expected Days ═══
    console.log("\n=== E1. Standalone Activity ===\n");
    as(pmA);
    let r = await post({ ...base("standalone auto"), departmentId: A.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26" });
    const sAuto = r.body;
    check("Create without override → automatic working days (Mon 22 – Fri 26 Jun = 5, both days included), not manual", r.status === 201 && sAuto.expectedDays === 5 && sAuto.expectedDaysOverridden === false, r.body);
    r = await patch(sAuto.id, { expectedFinishDate: "2026-07-03" });
    check("Automatic value recalculates on a date change (22 Jun → 3 Jul = 10)", r.status === 200 && r.body.expectedDays === wd("2026-06-22", "2026-07-03") && r.body.expectedDays === 10, r.body.expectedDays);
    r = await patch(sAuto.id, { expectedDaysOverride: 12 });
    check("Edit: manual override 12 → persisted, marked manual", r.status === 200 && r.body.expectedDays === 12 && r.body.expectedDaysOverridden === true, r.body);
    r = await patch(sAuto.id, { expectedStartDate: "2026-06-29", expectedFinishDate: "2026-07-31" });
    check("Edit: manual 12 survives a later change of both dates", r.status === 200 && r.body.expectedDays === 12, r.body.expectedDays);
    r = await patch(sAuto.id, { title: `${T} standalone auto renamed`, expectedStartDate: "2026-06-29", expectedFinishDate: "2026-07-31" });
    check("Edit-form save resending unchanged dates keeps the manual value", r.status === 200 && r.body.expectedDays === 12 && r.body.expectedDaysOverridden === true);
    r = await patch(sAuto.id, { expectedDaysOverride: null });
    check("Reset (override null) → automatic again, recalculated from current dates (29 Jun → 31 Jul = 24)", r.status === 200 && r.body.expectedDays === wd("2026-06-29", "2026-07-31") && r.body.expectedDaysOverridden === false, r.body);

    r = await post({ ...base("standalone manual"), departmentId: A.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26", expectedDaysOverride: 7 });
    const sManual = r.body;
    check("Create WITH override 7 (calculated would be 4) → 7, marked manual", r.status === 201 && sManual.expectedDays === 7 && sManual.expectedDaysOverridden === true, r.body);
    r = await patch(sManual.id, { expectedFinishDate: "2026-07-10" });
    check("Create-time manual value survives a later date change (still 7)", r.status === 200 && r.body.expectedDays === 7);
    r = await post({ ...base("standalone manual no dates"), departmentId: A.id, expectedDaysOverride: 5 });
    check("Manual Expected Days without Expected dates → 5 (manual)", r.status === 201 && r.body.expectedDays === 5 && r.body.expectedDaysOverridden === true, r.body);
    r = await post({ ...base("standalone negative"), departmentId: A.id, expectedDaysOverride: -1 });
    check("Negative override rejected by validation (422)", r.status === 422, r.status);
    r = await post({ ...base("standalone forged"), departmentId: A.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26", expectedDays: 999 });
    check("A forged client `expectedDays` is still ignored (server value 5)", r.status === 201 && r.body.expectedDays === 5 && r.body.expectedDaysOverridden === false, r.body);

    console.log("\n=== E2. Regular Project Activity ===\n");
    as(admin, Role.ADMIN);
    const projRes = await (await import("@/app/api/projects/route")).POST(req({ title: `${T} Project`, departmentId: A.id, ownerIds: [admin.id], implementationWorkspaces: [{ departmentId: A.id }] }));
    const project = await json(projRes);
    if (project?.id) ids.projects.push(project.id);
    check("Fixture regular Project created", projRes.status === 201, project);
    as(pmA);
    r = await post({ ...base("project auto"), projectId: project.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26" });
    const pAct = r.body;
    check("Project Activity without override → automatic (5)", r.status === 201 && pAct.expectedDays === 5 && pAct.expectedDaysOverridden === false, r.body);
    r = await patch(pAct.id, { expectedDaysOverride: 6 });
    check("Project Activity: manual override 6 (previously rejected for non-request-origin)", r.status === 200 && r.body.expectedDays === 6 && r.body.expectedDaysOverridden === true, r.body);
    r = await patch(pAct.id, { expectedFinishDate: "2026-07-17" });
    check("…survives a date change (still 6)", r.status === 200 && r.body.expectedDays === 6);
    r = await post({ ...base("project manual"), projectId: project.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-06-26", expectedDaysOverride: 2 });
    check("Project Activity created with manual 2 → 2 (manual)", r.status === 201 && r.body.expectedDays === 2 && r.body.expectedDaysOverridden === true, r.body);

    console.log("\n=== E3. Request-origin Activity + Estimated Cost ===\n");
    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: A.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const roProject = await prisma.project.create({ data: { title: `${T} RO Project`, departmentId: A.id, ownerId: admin.id, projectRequestId: request.id, implementationWorkspaces: { create: [{ departmentId: A.id }] } } as any });
    ids.projects.push(roProject.id);
    const roBase = (title: string, extra: Record<string, unknown> = {}) => ({ ...base(title), projectId: roProject.id, taskSubTypeId: subType.id, ownerId: pmA.id, expectedStartDate: "2026-06-22", expectedFinishDate: "2026-07-03", ...extra });
    r = await post(roBase("ro auto"));
    const roAuto = r.body;
    check("Request-origin without override → automatic 10; Estimated Cost 100 × 10 = 1000", r.status === 201 && roAuto.expectedDays === 10 && roAuto.expectedDaysOverridden === false && Number(roAuto.estimatedCost) === 1000, r.body);
    r = await patch(roAuto.id, { expectedFinishDate: "2026-07-10" });
    check("…automatic: a date change recalculates (22 Jun → 10 Jul = 15) and Estimated Cost follows (1500)", r.status === 200 && r.body.expectedDays === 15 && Number(r.body.estimatedCost) === 1500, { d: r.body.expectedDays, c: r.body.estimatedCost });
    r = await post(roBase("ro manual", { expectedDaysOverride: 6 }));
    const roManual = r.body;
    check("Request-origin with manual 6 → 6; Estimated Cost uses it (600)", r.status === 201 && roManual.expectedDays === 6 && roManual.expectedDaysOverridden === true && Number(roManual.estimatedCost) === 600, r.body);
    r = await patch(roManual.id, { expectedStartDate: "2026-06-29", expectedFinishDate: "2026-08-14" });
    check("…manual value and Estimated Cost survive date changes (6, 600)", r.status === 200 && r.body.expectedDays === 6 && Number(r.body.estimatedCost) === 600, { d: r.body.expectedDays, c: r.body.estimatedCost });
    r = await patch(roManual.id, { expectedDaysOverride: 8 });
    check("Edit manual 6 → 8: Estimated Cost 800", r.status === 200 && r.body.expectedDays === 8 && Number(r.body.estimatedCost) === 800);
    const roManualRow = await row(roManual.id);
    check("Task Sub Type cost snapshot unchanged (100) — only Expected Days drives the estimate", Number(roManualRow.taskSubTypeCost) === 100);
    r = await patch(roManual.id, { status: ActivityStatus.COMPLETED });
    const completed = await get(roManual.id);
    // Total Actual Days is date-based (Start/Due Date) since migration
    // 20261227090000: this Activity has no Start/Due, so completion leaves it
    // empty — the manual Expected Days never feeds it.
    check("Completion: Total Actual Days independent of the manual Expected Days (no Start/Due → null; Expected 8 kept)", r.status === 200 && completed.actualDays === null && completed.expectedDays === 8, { actualDays: completed.actualDays, expectedDays: completed.expectedDays });
    r = await patch(roManual.id, { startDate: "2026-06-22", dueDate: "2026-06-26" });
    const completedWithDates = await get(roManual.id);
    check("Actual Cost = cost × Total Actual Days once Start/Due exist (100 × 5 = 500); Estimated Cost still 800", r.status === 200 && completedWithDates.actualDays === 5 && Number(completedWithDates.actualCost) === 500 && Number(completedWithDates.estimatedCost) === 800, { d: completedWithDates.actualDays, ac: completedWithDates.actualCost, ec: completedWithDates.estimatedCost });

    console.log("\n=== E4. RBAC unchanged ===\n");
    as(viewerA);
    r = await patch(sManual.id, { expectedDaysOverride: 3 });
    check("A VIEWER cannot change Expected Days (403)", r.status === 403, r.status);
    check("…value unchanged (7)", (await row(sManual.id)).expectedDays === 7);

    // ═══ R. Related Users ═══
    console.log("\n=== R. Related Users ===\n");
    as(pmA);
    const userList = (await json(await usersGET(req(undefined, "GET", "http://localhost/api/users")))) as { id: string }[];
    const listIds = new Set(userList.map((u) => u.id));
    check("Related Users source (GET /api/users) lists users from other Companies and without memberships", listIds.has(otherCompanyUser.id) && listIds.has(noMembershipUser.id) && listIds.has(pmA.id));
    check("…and never inactive users", !listIds.has(inactiveUser.id));
    const ownerList = (await json(await usersGET(req(undefined, "GET", `http://localhost/api/users?assignableFor=activity&departmentId=${A.id}`)))) as { id: string }[];
    check("Owner list (assignableFor=activity) is unchanged: excludes the other-Company VIEWER and the no-membership user", !ownerList.some((u) => u.id === otherCompanyUser.id || u.id === noMembershipUser.id) && ownerList.some((u) => u.id === pmA.id));

    r = await post({ ...base("related create"), departmentId: A.id, assignedUserIds: [otherCompanyUser.id, noMembershipUser.id, laterInactive.id] });
    const relAct = r.body;
    const relRow = relAct.id ? await row(relAct.id) : null;
    check("Create with Related Users from another Company and without membership → 201, persisted", r.status === 201 && !!relRow && [otherCompanyUser.id, noMembershipUser.id, laterInactive.id].every((id) => relRow.assignedUsers.some((u) => u.id === id)), r.body);
    r = await post({ ...base("related inactive"), departmentId: A.id, assignedUserIds: [inactiveUser.id] });
    check("Create with an INACTIVE Related User → 400 (no record)", r.status === 400 && r.body.code === "assignee_not_assignable" && !r.body.id, r.body);
    r = await post({ ...base("related unknown"), departmentId: A.id, assignedUserIds: ["does-not-exist"] });
    check("Create with an unknown user id → 400", r.status === 400, r.status);
    r = await post(roBase("ro related", { assignedUserIds: [otherCompanyUser.id] }));
    check("Request-origin Activity: Related User from another Company → 201", r.status === 201, r.body);
    r = await post({ ...base("owner other company"), departmentId: A.id, ownerId: otherCompanyUser.id });
    check("Owner eligibility unchanged: other-Company VIEWER as Owner → 400 invalid_owner", r.status === 400 && r.body.code === "invalid_owner", r.body);

    r = await patch(sAuto.id, { assignedUserIds: [noMembershipUser.id] });
    check("Edit: add a no-membership Related User → 200, persisted", r.status === 200 && (await row(sAuto.id)).assignedUsers.some((u) => u.id === noMembershipUser.id), r.body);
    r = await patch(sAuto.id, { assignedUserIds: [noMembershipUser.id, inactiveUser.id] });
    check("Edit: add an INACTIVE user → 400, unchanged", r.status === 400 && (await row(sAuto.id)).assignedUsers.length === 1, r.body);
    await prisma.user.update({ where: { id: laterInactive.id }, data: { isActive: false } });
    r = await patch(relAct.id, { title: `${T} related renamed`, assignedUserIds: [otherCompanyUser.id, noMembershipUser.id, laterInactive.id] });
    check("Edit: an already-related user who became inactive is preserved on save", r.status === 200 && (await row(relAct.id)).assignedUsers.some((u) => u.id === laterInactive.id), r.body);
    r = await patch(relAct.id, { assignedUserIds: [otherCompanyUser.id, noMembershipUser.id] });
    check("Edit: …and can still be removed", r.status === 200 && !(await row(relAct.id)).assignedUsers.some((u) => u.id === laterInactive.id));
    r = await patch(relAct.id, { assignedUserIds: [otherCompanyUser.id, noMembershipUser.id, laterInactive.id] });
    check("Edit: …but once removed, re-adding the inactive user is a NEW selection → 400", r.status === 400, r.status);
    r = await patch(sAuto.id, { ownerId: otherCompanyUser.id });
    check("Edit: Owner eligibility unchanged (other-Company VIEWER → rejected)", r.status === 400, r.body);

    as(viewerA);
    r = await patch(sAuto.id, { assignedUserIds: [noMembershipUser.id, otherCompanyUser.id] });
    check("RBAC unchanged: a VIEWER (no activity.edit) cannot add Related Users (403)", r.status === 403, r.status);
    as(otherCompanyUser);
    r = await patch(relAct.id, { title: "hijack" });
    check("Being a Related User grants no edit rights (other-Company VIEWER → 403)", r.status === 403, r.status);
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
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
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
