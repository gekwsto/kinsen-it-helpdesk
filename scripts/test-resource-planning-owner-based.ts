/**
 * Owner-based Resource Planning (owner-approved 2026-12-24).
 * Resource allocation, utilization and drag-and-drop use ONLY the Activity
 * Owner (ProjectActivity.ownerId); Related Users (assignedUsers) never
 * schedule, place or count an Activity and are never changed by the board.
 * Every fixture is created and removed by this script.
 *
 *  P. Placement (standalone, manual-Project, request-origin alike):
 *     Owner only → under the Owner; Owner + Related Users → only under the
 *     Owner; Related Users only / neither → Unscheduled "no-owner"; Owner also
 *     a Related User → one bar; a Related-User-only member has no row; an
 *     Owner without a row (non-member) → Unscheduled "owner-not-on-board"
 *     with ownerId hidden; Expected and Actual modes alike.
 *  U. Utilization counts owned Activities only; changing Related Users
 *     changes nothing on the board; Show eligible users adds eligible
 *     potential Owners once, without duplicates.
 *  D. Drag-and-drop through PATCH /api/activities/[id] with the board's
 *     marker: horizontal (dates only), vertical (Owner only), combined
 *     (atomic); Related Users untouched; invalid Owner → 400, nothing
 *     written (dates included); read-only and unrelated users → rejected,
 *     nothing written; Expected/Actual fields independent; duration
 *     overrides intact.
 *  O. Out of Office: an unavailable target Owner → 409, nothing written; an
 *     unavailable Related User never blocks the move.
 *  S. Department scope: another Department's Activities and Owners never
 *     appear; the read-only viewer's board is not editable server-side.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-resource-planning-owner-based.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateActivity, fixtureCreateProject, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { mock } from "node:test";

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
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

const RUN_ID = Date.now();
const T = `RPOB ${RUN_ID}`;
const D = (s: string) => new Date(`${s}T00:00:00.000Z`);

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
  const { getResourcePlanningData } = await import("@/lib/services/resource-planning-service");
  const activityRoute = await import("@/app/api/activities/[id]/route");

  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], requests: [] as string[] };
  const req = (body: unknown) => new NextRequest("http://localhost/x", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const as = (u: { id: string }, role: any = Role.USER) => (currentSession = { user: { id: u.id, role, customRoleId: null } });
  const patch = async (id: string, body: Record<string, unknown>) => {
    const res = await activityRoute.PATCH(req(body), { params: Promise.resolve({ id }) });
    return { status: res.status, body: await res.clone().json().catch(() => ({})) };
  };
  const row = (id: string) =>
    prisma.projectActivity.findUniqueOrThrow({
      where: { id },
      select: {
        ownerId: true, startDate: true, dueDate: true, expectedStartDate: true, expectedFinishDate: true,
        expectedDays: true, expectedDaysOverridden: true, actualDays: true, actualDaysOverridden: true,
        assignedUsers: { select: { id: true }, orderBy: { id: "asc" } },
      },
    });
  const snap = async (id: string) => JSON.stringify(await row(id));
  const related = async (id: string) => (await row(id)).assignedUsers.map((u) => u.id).sort().join();
  async function makeUser(tag: string, role: any = Role.USER) {
    const u = await prisma.user.create({ data: { email: `rpob-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return u;
  }
  const grant = (userId: string, departmentId: string, role: any) =>
    membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

  try {
    const A = await createDepartment({ name: `${T} Dept A`, slug: `rpob-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `rpob-b-${RUN_ID}` });
    ids.depts.push(A.id, B.id);

    const admin = await makeUser("admin", Role.ADMIN);
    const pmA = await makeUser("pm-a");
    await grant(pmA.id, A.id, DepartmentRole.PROJECT_MANAGER);
    const viewerA = await makeUser("viewer-a");
    await grant(viewerA.id, A.id, DepartmentRole.VIEWER);
    const pmB = await makeUser("pm-b");
    await grant(pmB.id, B.id, DepartmentRole.PROJECT_MANAGER);
    const owner1 = await makeUser("owner1");
    const owner2 = await makeUser("owner2");
    const relatedOnly = await makeUser("related-only");
    const idleEligible = await makeUser("idle-eligible");
    for (const u of [owner1, owner2, relatedOnly, idleEligible]) await grant(u.id, A.id, DepartmentRole.AGENT_ASSIGNEE);
    const notAssignable = await makeUser("not-assignable"); // member, no activity.assignable
    await grant(notAssignable.id, A.id, DepartmentRole.VIEWER);
    const outsider = await makeUser("outsider"); // not a member of A
    const ownerB = await makeUser("owner-b");
    await grant(ownerB.id, B.id, DepartmentRole.AGENT_ASSIGNEE);

    const manual = await fixtureCreateProject(prisma, { data: { title: `${T} Manual Project`, ownerId: admin.id, departmentId: A.id, status: "IN_PROGRESS" } });
    const pr = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: A.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(pr.id);
    const roProject = await fixtureCreateProject(prisma, { data: { title: `${T} RO Project`, ownerId: admin.id, departmentId: A.id, status: "IN_PROGRESS", projectRequestId: pr.id } });
    ids.projects.push(manual.id, roProject.id);
    await attachOwnDepartmentWorkspaces({ projectIds: [manual.id, roProject.id] });

    const mk = async (title: string, data: Record<string, unknown>, dept = A.id) => {
      const a = await fixtureCreateActivity(prisma, {
        data: {
          title: `${T} ${title}`, departmentId: dept, status: ActivityStatus.IN_PROGRESS,
          startDate: D("2027-04-05"), dueDate: D("2027-04-07"), expectedStartDate: D("2027-04-12"), expectedFinishDate: D("2027-04-14"),
          ...data,
        } as any,
      });
      await attachOwnDepartmentWorkspaces({ activityIds: [a.id] });
      ids.activities.push(a.id);
      return a.id;
    };
    const rel = (...us: { id: string }[]) => ({ assignedUsers: { connect: us.map((u) => ({ id: u.id })) } });

    // Per origin: Owner only · Owner + 2 Related Users · Related only · neither · Owner also Related.
    const origins = { standalone: null as string | null, manual: manual.id, request: roProject.id };
    const fx: Record<string, Record<string, string>> = {};
    for (const [origin, projectId] of Object.entries(origins)) {
      fx[origin] = {
        ownerOnly: await mk(`${origin} owner only`, { projectId, ownerId: owner1.id }),
        ownerPlusRelated: await mk(`${origin} owner + related`, { projectId, ownerId: owner1.id, ...rel(relatedOnly, owner2) }),
        relatedOnly: await mk(`${origin} related only`, { projectId, ...rel(relatedOnly) }),
        neither: await mk(`${origin} neither`, { projectId }),
        ownerAlsoRelated: await mk(`${origin} owner also related`, { projectId, ownerId: owner1.id, ...rel(owner1, relatedOnly) }),
      };
    }
    const offBoard = await mk("owner off board", { ownerId: outsider.id, ...rel(owner2) });
    const deptBAct = await mk("dept B", { ownerId: ownerB.id }, B.id);

    const range = { rangeStart: D("2027-04-01"), rangeEnd: D("2027-04-30") };
    const board = async (extra: Record<string, unknown> = {}, viewer: { id: string; role: any } = { id: admin.id, role: Role.ADMIN }) => {
      const r = await getResourcePlanningData({ userId: viewer.id, role: viewer.role, customRoleId: null }, { departmentId: A.id, ...range, ...extra } as any);
      if (r.denied) throw new Error("denied");
      return r;
    };
    const bars = (r: Awaited<ReturnType<typeof board>>, id: string) => r.events.filter((e) => e.id === id);
    const reason = (r: Awaited<ReturnType<typeof board>>, id: string) => r.unscheduled.find((e) => e.id === id)?.unscheduledReason ?? null;

    // ═══ P ═══
    for (const mode of ["actual", "expected"] as const) {
      console.log(`\n=== P. Placement (${mode}) ===\n`);
      const r = await board({ timelineMode: mode });
      const rowIds = r.resources.map((x) => x.id);
      for (const origin of Object.keys(origins)) {
        const f = fx[origin];
        check(`[${mode}] ${origin}: Owner-only Activity renders under its Owner`, bars(r, f.ownerOnly).length === 1 && bars(r, f.ownerOnly)[0].ownerId === owner1.id);
        check(`[${mode}] ${origin}: Owner + Related Users renders ONLY under the Owner`, bars(r, f.ownerPlusRelated).length === 1 && bars(r, f.ownerPlusRelated)[0].ownerId === owner1.id);
        check(`[${mode}] ${origin}: Related Users but no Owner → Unscheduled "no-owner"`, bars(r, f.relatedOnly).length === 0 && reason(r, f.relatedOnly) === "no-owner");
        check(`[${mode}] ${origin}: neither Owner nor Related Users → Unscheduled "no-owner"`, bars(r, f.neither).length === 0 && reason(r, f.neither) === "no-owner");
        check(`[${mode}] ${origin}: Owner also a Related User → exactly one bar`, bars(r, f.ownerAlsoRelated).length === 1);
      }
      check(`[${mode}] rows: the Owner has a row; a member who is ONLY a Related User does not`, rowIds.includes(owner1.id) && !rowIds.includes(relatedOnly.id));
      check(`[${mode}] owner2 (Related User of several Activities, Owner of none) has no row`, !rowIds.includes(owner2.id));
      check(`[${mode}] no event payload carries Related Users`, r.events.every((e) => !("assignedUserIds" in e)) && r.unscheduled.every((e) => !("assignedUserIds" in e)));
      const ob = r.unscheduled.find((e) => e.id === offBoard);
      check(`[${mode}] Owner without a row on this board (non-member) → Unscheduled "owner-not-on-board", never lost, ownerId hidden`, !!ob && ob.unscheduledReason === "owner-not-on-board" && ob.ownerId === null && bars(r, offBoard).length === 0 && !rowIds.includes(outsider.id));
      check(`[${mode}] the off-board Activity is not placed under its Related User`, !r.events.some((e) => e.id === offBoard));
      check(`[${mode}] Department scope: Dept B's Activity and Owner never appear on A`, !r.events.some((e) => e.id === deptBAct) && !r.unscheduled.some((e) => e.id === deptBAct) && !rowIds.includes(ownerB.id));
    }
    const noExp = await mk("no expected", { ownerId: owner1.id, expectedStartDate: null });
    const noDates = await mk("no actual", { ownerId: owner1.id, startDate: null, dueDate: null });
    const rE = await board({ timelineMode: "expected" });
    const rA = await board({ timelineMode: "actual" });
    check("Expected mode: Owner present but Expected Start missing → \"no-expected-dates\"", reason(rE, noExp) === "no-expected-dates");
    check("Actual mode: Owner present but no Start/Due → \"no-dates\"; the single-date fallback still applies (Expected-missing one placed)", reason(rA, noDates) === "no-dates" && bars(rA, noExp).length === 1);
    const outOfRange = await board({ timelineMode: "actual", rangeStart: D("2027-09-01"), rangeEnd: D("2027-09-30") });
    check("Outside the selected range: excluded from the timeline (not Unscheduled), Owner row stays", !outOfRange.events.some((e) => e.id === fx.standalone.ownerOnly) && !outOfRange.unscheduled.some((e) => e.id === fx.standalone.ownerOnly) && outOfRange.resources.some((x) => x.id === owner1.id));

    // ═══ U ═══
    console.log("\n=== U. Utilization and eligible users ===\n");
    const owned = (r: Awaited<ReturnType<typeof board>>, uid: string) => r.events.filter((e) => e.ownerId === uid).length;
    const before = await board({ timelineMode: "actual" });
    check("Utilization basis: owner1 owns 10 in-range Activities (incl. no-expected); relatedOnly / owner2 own 0", owned(before, owner1.id) === 10 && owned(before, relatedOnly.id) === 0 && owned(before, owner2.id) === 0, owned(before, owner1.id));
    await prisma.projectActivity.update({ where: { id: fx.manual.ownerOnly }, data: { assignedUsers: { connect: [{ id: relatedOnly.id }, { id: owner2.id }, { id: idleEligible.id }] } } });
    await prisma.projectActivity.update({ where: { id: fx.manual.ownerPlusRelated }, data: { assignedUsers: { set: [] } } });
    const afterRel = await board({ timelineMode: "actual" });
    const shape = (r: Awaited<ReturnType<typeof board>>) => JSON.stringify({ rows: r.resources.map((x) => x.id), ev: r.events.map((e) => [e.id, e.ownerId]), un: r.unscheduled.map((e) => [e.id, e.unscheduledReason]) });
    check("Changing Related Users (add 3 / clear all) changes nothing on the board: rows, bars, Unscheduled identical", shape(afterRel) === shape(before));
    const eligibleOn = await board({ timelineMode: "actual", includeEligible: true });
    const onIds = eligibleOn.resources.map((x) => x.id);
    check("Show eligible users ON adds eligible potential Owners (idleEligible, relatedOnly, owner2) as non-Owners", [idleEligible.id, relatedOnly.id, owner2.id].every((id) => eligibleOn.resources.find((x) => x.id === id)?.isParticipant === false));
    check("...without duplicating existing Owner rows; a non-assignable member is not added", new Set(onIds).size === onIds.length && onIds.filter((id) => id === owner1.id).length === 1 && !onIds.includes(notAssignable.id));
    check("...and adds no bars to them (allocation is ownership only)", owned(eligibleOn, relatedOnly.id) === 0 && owned(eligibleOn, idleEligible.id) === 0);

    // ═══ D ═══
    console.log("\n=== D. Drag-and-drop ===\n");
    as(pmA);
    const act = fx.standalone.ownerPlusRelated; // Owner owner1, Related relatedOnly + owner2
    const relBefore = await related(act);
    let r0 = await row(act);
    let res = await patch(act, { startDate: "2027-04-06", dueDate: "2027-04-08", resourcePlanningMode: "actual" });
    let r1 = await row(act);
    check("Horizontal (Actual): dates shift; Owner and Related Users unchanged; Expected dates untouched", res.status === 200 && +r1.startDate! === +D("2027-04-06") && r1.ownerId === owner1.id && (await related(act)) === relBefore && +r1.expectedStartDate! === +r0.expectedStartDate!, res.body);
    res = await patch(act, { ownerId: owner2.id, resourcePlanningMode: "actual" });
    r1 = await row(act);
    check("Vertical: Owner changes to the target row's user; Related Users exactly as stored; dates unchanged", res.status === 200 && r1.ownerId === owner2.id && (await related(act)) === relBefore && +r1.startDate! === +D("2027-04-06"), res.body);
    const movedBoard = await board({ timelineMode: "actual" });
    check("...the bar is now on owner2's row only (owner2 gets a row through ownership)", bars(movedBoard, act).length === 1 && bars(movedBoard, act)[0].ownerId === owner2.id && movedBoard.resources.some((x) => x.id === owner2.id));
    r0 = await row(act);
    res = await patch(act, { expectedStartDate: "2027-04-19", expectedFinishDate: "2027-04-21", ownerId: owner1.id, resourcePlanningMode: "expected" });
    r1 = await row(act);
    check("Combined (Expected): Owner and Expected dates change together; Actual dates and Related Users untouched", res.status === 200 && r1.ownerId === owner1.id && +r1.expectedStartDate! === +D("2027-04-19") && +r1.startDate! === +r0.startDate! && +r1.dueDate! === +r0.dueDate! && (await related(act)) === relBefore, res.body);

    let pre = await snap(act);
    res = await patch(act, { startDate: "2027-04-13", dueDate: "2027-04-15", ownerId: notAssignable.id, resourcePlanningMode: "actual" });
    check("Invalid Owner (member without activity.assignable) → 400 invalid_owner; NOTHING written (dates included — atomic)", res.status === 400 && res.body.code === "invalid_owner" && (await snap(act)) === pre, { s: res.status, b: res.body });
    res = await patch(act, { ownerId: outsider.id, resourcePlanningMode: "actual" });
    check("Owner outside the Implemented-by Department (non-member) → 400; nothing written", res.status === 400 && (await snap(act)) === pre, res.status);
    as(viewerA);
    res = await patch(act, { startDate: "2027-04-13", dueDate: "2027-04-15", ownerId: owner2.id, resourcePlanningMode: "actual" });
    check("Read-only member (VIEWER): direct API drag rejected (403); nothing written", res.status === 403 && (await snap(act)) === pre, res.status);
    as(pmB);
    res = await patch(act, { ownerId: owner2.id, resourcePlanningMode: "actual" });
    check("Unrelated Department editor: rejected (403/404); nothing written", (res.status === 403 || res.status === 404) && (await snap(act)) === pre, res.status);
    currentSession = null;
    res = await patch(act, { ownerId: owner2.id, resourcePlanningMode: "actual" });
    check("Unauthenticated: 401; nothing written", res.status === 401 && (await snap(act)) === pre, res.status);

    as(pmA);
    const ovr = fx.manual.ownerOnly;
    res = await patch(ovr, { actualDaysOverride: 9, expectedDaysOverride: 7 });
    check("(fixture) manual Total Actual Days 9 and Expected Days 7", res.status === 200 && res.body.actualDays === 9 && res.body.expectedDays === 7, res.body);
    res = await patch(ovr, { startDate: "2027-04-12", dueDate: "2027-04-16", ownerId: owner2.id, resourcePlanningMode: "actual" });
    r1 = await row(ovr);
    check("Combined drag keeps both manual duration overrides (9 / 7, still manual)", res.status === 200 && r1.ownerId === owner2.id && r1.actualDays === 9 && r1.actualDaysOverridden && r1.expectedDays === 7 && r1.expectedDaysOverridden, r1);

    // ═══ O ═══
    console.log("\n=== O. Out of Office ===\n");
    await prisma.outOfOfficeEntry.create({ data: { userId: owner2.id, startDate: D("2027-04-26"), endDate: D("2027-04-28") } });
    await prisma.outOfOfficeEntry.create({ data: { userId: relatedOnly.id, startDate: D("2027-04-26"), endDate: D("2027-04-28") } });
    const ooo = fx.request.ownerPlusRelated; // Owner owner1 (available), Related relatedOnly (absent) + owner2 (absent)
    res = await patch(ooo, { startDate: "2027-04-26", dueDate: "2027-04-27", resourcePlanningMode: "actual" });
    check("Unavailable Related Users never block an Owner-based move onto their absence (Owner available) → 200", res.status === 200, res.body);
    pre = await snap(ooo);
    res = await patch(ooo, { ownerId: owner2.id, resourcePlanningMode: "actual" });
    check("Reassigning to an Owner who is Out of Office on those dates → 409 out_of_office_conflict naming them; nothing written", res.status === 409 && res.body.code === "out_of_office_conflict" && String(res.body.error).includes(`${T} owner2`) && (await snap(ooo)) === pre, res.body);
    const sameOwner = fx.request.ownerOnly;
    await patch(sameOwner, { ownerId: owner2.id, resourcePlanningMode: "actual" });
    pre = await snap(sameOwner);
    res = await patch(sameOwner, { startDate: "2027-04-27", dueDate: "2027-04-28", resourcePlanningMode: "actual" });
    check("Moving an Activity of an absent Owner onto the absence → 409; nothing written", res.status === 409 && (await snap(sameOwner)) === pre, res.body);
    res = await patch(sameOwner, { startDate: "2027-04-27", dueDate: "2027-04-28" });
    check("The same change without the board marker (edit form) → 200: no global restriction", res.status === 200, res.body);
    const oooBoard = await board({ timelineMode: "actual" });
    check("Out of Office indicators still listed for the board's rows (owner2)", oooBoard.outOfOffice.some((e) => e.userId === owner2.id));
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["out of office", () => prisma.outOfOfficeEntry.deleteMany({ where: { userId: { in: ids.users } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: T } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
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
