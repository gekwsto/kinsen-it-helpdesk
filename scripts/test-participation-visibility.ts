/**
 * Participation-based user visibility — Resource Planning, Project Gantt,
 * Activity Gantt (lib/services/participation-service.ts).
 *
 *  P. resolveParticipants: every participation relation counted, each user
 *     once with all roles; uninvolved users (administrators included) never.
 *  R. Resource Planning rows (getResourcePlanningData) — STRICT rule: an
 *     active DepartmentMembership in the selected department AND Owner /
 *     Assigned User of an in-scope Activity of that department:
 *       - members with Activity participation shown (once);
 *       - project-level-only participants, non-member assignees, members
 *         without Activities, administrators (member or not) without
 *         Activities, participation in ANOTHER department -> hidden;
 *       - eligible-but-uninvolved member has no row by default but stays
 *         assignable; "Show eligible users" adds eligible MEMBERS only;
 *       - unscheduled work keeps its assignee row; date range and
 *         Actual/Expected mode never change rows; project / status filters
 *         narrow; drag eligibility (assignableFor) unchanged; inactive -> no row.
 *  G. Project Gantt: participant options and hierarchy-preserving filter.
 *  A. Activity Gantt: participation-based ?userId= filter.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/test-participation-visibility.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, DepartmentRole } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { resolveParticipants, participantActivityWhere } from "@/lib/services/participation-service";
import { getResourcePlanningData } from "@/lib/services/resource-planning-service";
import { getAssignableUsersForActivity, userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { buildProjectGanttWhere, getProjectGanttFilterOptions, parseProjectGanttFilters } from "@/lib/services/project-gantt-filter-service";
import { membershipFixture } from "./membership-test-fixture";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const RUN = Date.now();
const day = (n: number) => new Date(Date.UTC(2027, 0, 10 + n));

async function main() {
  const userIds: string[] = [];
  const deptIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const dept = await createDepartment({ name: `PV Dept ${RUN}`, slug: `pv-dept-${RUN}` });
  deptIds.push(dept.id);
  const mk = async (tag: string, role: Role = Role.USER, isActive = true) => {
    const u = await prisma.user.create({ data: { email: `pv-${tag}-${RUN}@kinsen.gr`, name: `PV ${tag} ${RUN}`, role, authProvider: AuthProvider.CREDENTIALS, isActive } });
    userIds.push(u.id);
    return u;
  };
  const viewer = await mk("viewer", Role.ADMIN);
  const adminIdle = await mk("admin-idle", Role.ADMIN);
  const adminPart = await mk("admin-part", Role.ADMIN);
  const owner = await mk("owner");
  const resp = await mk("resp");
  const actOwner = await mk("act-owner");
  const multi = await mk("multi");
  const p2owner = await mk("p2-owner");
  const eligibleIdle = await mk("eligible-idle");
  const inactivePart = await mk("inactive-part", Role.USER, false);
  await membershipFixture.create({ data: { userId: eligibleIdle.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  await membershipFixture.create({ data: { userId: multi.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  // Strict Resource Planning rule fixtures (membership AND Activity participation).
  await membershipFixture.create({ data: { userId: actOwner.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } }); // member + activity owner
  await membershipFixture.create({ data: { userId: resp.id, departmentId: dept.id, role: DepartmentRole.VIEWER, source: "MANUAL" } }); // member, project-level only
  await membershipFixture.create({ data: { userId: adminIdle.id, departmentId: dept.id, role: DepartmentRole.VIEWER, source: "MANUAL" } }); // admin member, no activities
  const outsider = await mk("outsider-assignee"); // NOT a member, assigned to A1
  // Active user whose membership is INACTIVE (e.g. left the department), still assigned to A1.
  const formerMember = await mk("former-member");
  await membershipFixture.create({ data: { userId: formerMember.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL", isActive: false } });

  const p1 = await fixtureCreateProject(prisma, {
    data: {
      title: `PV P1 ${RUN}`, departmentId: dept.id, ownerId: owner.id,
      owners: { connect: [{ id: owner.id }, { id: adminPart.id }] },
      responsiblePeople: { connect: [{ id: resp.id }, { id: multi.id }, { id: inactivePart.id }] },
      startDate: day(0), endDate: day(30), expectedStartDate: day(0), expectedFinishDate: day(30),
    },
  });
  await attachOwnDepartmentWorkspaces({ projectIds: [p1.id] });
  const p2 = await fixtureCreateProject(prisma, { data: { title: `PV P2 ${RUN}`, departmentId: dept.id, ownerId: p2owner.id, owners: { connect: [{ id: p2owner.id }] } } });
  await attachOwnDepartmentWorkspaces({ projectIds: [p2.id] });
  projectIds.push(p1.id, p2.id);
  const a1 = await fixtureCreateActivity(prisma, {
    data: { title: `PV A1 ${RUN}`, projectId: p1.id, departmentId: dept.id, status: ActivityStatus.IN_PROGRESS, ownerId: actOwner.id,
      startDate: day(1), dueDate: day(5), expectedStartDate: day(2), expectedFinishDate: day(6), assignedUsers: { connect: [{ id: multi.id }] } },
  });
  await attachOwnDepartmentWorkspaces({ activityIds: [a1.id] });
  const a2 = await fixtureCreateActivity(prisma, {
    data: { title: `PV A2 ${RUN}`, projectId: p1.id, departmentId: dept.id, status: ActivityStatus.TODO, assignedUsers: { connect: [{ id: multi.id }] } },
  });
  await attachOwnDepartmentWorkspaces({ activityIds: [a2.id] });
  activityIds.push(a1.id, a2.id);
  await prisma.projectActivity.update({ where: { id: a1.id }, data: { assignedUsers: { connect: [{ id: outsider.id }, { id: formerMember.id }] } } });
  // A second department: resp (member of dept only) and p2owner (member of dept2 only) take part in its Activity.
  const dept2 = await createDepartment({ name: `PV Dept2 ${RUN}`, slug: `pv-dept2-${RUN}` });
  deptIds.push(dept2.id);
  await membershipFixture.create({ data: { userId: p2owner.id, departmentId: dept2.id, role: DepartmentRole.AGENT_ASSIGNEE, source: "MANUAL" } });
  const p3 = await fixtureCreateProject(prisma, { data: { title: `PV P3 ${RUN}`, departmentId: dept2.id, ownerId: owner.id } });
  await attachOwnDepartmentWorkspaces({ projectIds: [p3.id] });
  projectIds.push(p3.id);
  const a3 = await fixtureCreateActivity(prisma, { data: { title: `PV A3 ${RUN}`, projectId: p3.id, departmentId: dept2.id, status: ActivityStatus.TODO, startDate: day(3), dueDate: day(4), ownerId: p2owner.id, assignedUsers: { connect: [{ id: resp.id }, { id: p2owner.id }] } } });
  await attachOwnDepartmentWorkspaces({ activityIds: [a3.id] });
  activityIds.push(a3.id);
  const viewerCtx = { userId: viewer.id, role: Role.ADMIN, customRoleId: null };

  try {
    console.log("\n=== P. resolveParticipants ===\n");
    const parts = await resolveParticipants({ projectWhere: { departmentId: dept.id }, activityWhere: { departmentId: dept.id } });
    const byId = new Map(parts.map((p) => [p.id, p]));
    check("P1. owner, admin co-owner, responsible, activity owner, assignee, P2 owner all participate", [owner, adminPart, resp, actOwner, multi, p2owner].every((u) => byId.has(u.id)));
    check("P2. uninvolved admin and eligible-but-uninvolved user are not participants", !byId.has(adminIdle.id) && !byId.has(eligibleIdle.id) && !byId.has(viewer.id));
    check("P3. multi-relationship user listed once with both roles", parts.filter((p) => p.id === multi.id).length === 1 && ["PROJECT_RESPONSIBLE", "ACTIVITY_ASSIGNEE"].every((r) => byId.get(multi.id)!.roles.includes(r as never)));
    check("P4. roles are exact (owner=PROJECT_OWNER, admin=PROJECT_CO_OWNER, actOwner=ACTIVITY_OWNER)",
      byId.get(owner.id)!.roles.join() === "PROJECT_OWNER" && byId.get(adminPart.id)!.roles.join() === "PROJECT_CO_OWNER" && byId.get(actOwner.id)!.roles.join() === "ACTIVITY_OWNER");

    console.log("\n=== R. Resource Planning rows ===\n");
    const rp = async (extra: Record<string, unknown> = {}) => {
      const r = await getResourcePlanningData(viewerCtx, { departmentId: dept.id, rangeStart: day(0), rangeEnd: day(40), ...extra });
      if (r.denied) throw new Error("denied");
      return r;
    };
    const actual = await rp();
    const rowIds = actual.resources.map((r) => r.id);
    check("R1. administrator without Activity participation hidden — non-member viewer AND admin who IS a member", !rowIds.includes(viewer.id) && !rowIds.includes(adminIdle.id));
    check("R2. administrator who only co-owns a Project (no membership, no Activity) is hidden — no bypass", !rowIds.includes(adminPart.id));
    // Owner-based Resource Planning (owner-approved 2026-12-24): only Activity OWNERS qualify a row.
    check("R3. the department member OWNING an Activity is visible; a member who is only a Related User (multi) is not", rowIds.includes(actOwner.id) && !rowIds.includes(multi.id));
    check("R3b. project-level-only participants are hidden — member Responsible Person and non-member Project owners", !rowIds.includes(resp.id) && !rowIds.includes(owner.id) && !rowIds.includes(p2owner.id));
    check("R3c. a NON-member assigned to an Activity is hidden", !rowIds.includes(outsider.id));
    check("R3d. rows are exactly: active members ∩ Activity Owners", JSON.stringify(rowIds.slice().sort()) === JSON.stringify([actOwner.id].sort()), JSON.stringify(actual.resources.map((r) => r.name)));
    check("R4. every row appears exactly once", new Set(rowIds).size === rowIds.length);
    check("R5. eligible-but-uninvolved member has no row by default...", !rowIds.includes(eligibleIdle.id));
    check("R6. ...but remains a valid assignment target (eligibility unchanged)", (await getAssignableUsersForActivity(dept.id)).some((u) => u.id === eligibleIdle.id) && (await userHasAssignablePermissionForEntity(eligibleIdle.id, "activity", dept.id)));
    check("R7. inactive participant gets no row", !rowIds.includes(inactivePart.id));
    check("R8. unscheduled work stays accessible (A2 has Related Users but no Owner -> Unscheduled 'no-owner')", actual.unscheduled.some((e) => e.id === a2.id && e.unscheduledReason === "no-owner"));
    const eventsFor = (id: string) => actual.events.filter((e) => e.ownerId === id).length;
    check("R9. A1 renders once, under its Owner only — its Related Users (multi, outsider, former member) get no bar", eventsFor(actOwner.id) === 1 && eventsFor(multi.id) === 0 && actual.events.filter((e) => e.id === a1.id).length === 1);
    const flags = new Map(actual.resources.map((r) => [r.id, r.assignableFor]));
    const activityAssignableIds = new Set((await getAssignableUsersForActivity(dept.id)).map((u) => u.id));
    check("R10. drag eligibility unchanged: each row's 'activity' flag equals its activity assignability", actual.resources.every((r) => flags.get(r.id)!.includes("activity") === activityAssignableIds.has(r.id)) && flags.get(actOwner.id)!.includes("activity"));
    const expected = await rp({ timelineMode: "expected" });
    check("R11. Expected mode shows exactly the same rows", JSON.stringify(expected.resources.map((r) => r.id).sort()) === JSON.stringify(rowIds.slice().sort()));
    const farRange = await rp({ rangeStart: day(300), rangeEnd: day(340) });
    check("R11b. a visible range containing none of their Activities does not remove qualifying participants", JSON.stringify(farRange.resources.map((r) => r.id).sort()) === JSON.stringify(rowIds.slice().sort()) && farRange.events.length === 0);
    const onlyP2 = await rp({ projectId: p2.id });
    check("R12. project filter (P2, no Activities) -> no rows (project ownership never qualifies)", onlyP2.resources.length === 0);
    const inProgress = await rp({ status: ActivityStatus.IN_PROGRESS });
    const ipIds = inProgress.resources.map((r) => r.id).sort();
    check("R13. activity status filter narrows to Owners of matching Activities (IN_PROGRESS A1 -> its Owner only)", JSON.stringify(ipIds) === JSON.stringify([actOwner.id].sort()));
    const todo = await rp({ status: ActivityStatus.TODO });
    check("R13b. TODO (A2: Related User only, no Owner) -> no rows", todo.resources.length === 0 && todo.unscheduled.some((e) => e.id === a2.id && e.unscheduledReason === "no-owner"));
    const other = await rp({ departmentId: dept2.id });
    const otherIds = other.resources.map((r) => r.id);
    check("R14. ownership in ANOTHER department never qualifies: dept2 shows its member Owner p2owner, not resp (member of dept only, Related User there)", otherIds.includes(p2owner.id) && !otherIds.includes(resp.id));
    check("R14b. ...and resp's dept2 Activity does not make resp visible in dept", !rowIds.includes(resp.id));
    const eligibleOn = await rp({ includeEligible: true });
    const onIds = eligibleOn.resources.map((r) => r.id);
    check("R15. Show eligible users ON adds eligible MEMBERS without Activities (eligibleIdle; adminIdle via admin assignability)", onIds.includes(eligibleIdle.id) && onIds.includes(adminIdle.id) && eligibleOn.resources.find((r) => r.id === eligibleIdle.id)!.isParticipant === false);
    check("R15b. ...never non-members, even assignable administrators / non-member assignees", !onIds.includes(viewer.id) && !onIds.includes(adminPart.id) && !onIds.includes(outsider.id) && !onIds.includes(owner.id));
    check("R15c. ...and every ON row is an active member of the department", (await prisma.departmentMembership.count({ where: { departmentId: dept.id, isActive: true, userId: { in: onIds } } })) === onIds.length);
    const inactiveMembership = await prisma.departmentMembership.findFirst({ where: { userId: formerMember.id, departmentId: dept.id } });
    const expectedOn = await rp({ timelineMode: "expected", includeEligible: true });
    const farOn = await rp({ rangeStart: new Date(Date.UTC(2020, 0, 1)), rangeEnd: new Date(Date.UTC(2020, 0, 31)), includeEligible: true });
    const farExpectedOn = await rp({ rangeStart: new Date(Date.UTC(2020, 0, 1)), rangeEnd: new Date(Date.UTC(2020, 0, 31)), timelineMode: "expected", includeEligible: true });
    check("R16. fixture: the former member is an active user with an INACTIVE membership, assigned to A1",
      formerMember.isActive && inactiveMembership?.isActive === false && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: a1.id }, include: { assignedUsers: { select: { id: true } } } })).assignedUsers.some((u) => u.id === formerMember.id));
    check("R16b. an inactive membership never qualifies — no row in Actual, Expected, or with Show eligible users ON (both modes)",
      [actual, expected, eligibleOn, expectedOn, farOn, farExpectedOn].every((r) => !r.resources.some((x) => x.id === formerMember.id)));
    check("R17. Show eligible users ON gives the SAME rows in Expected mode and for a range with none of their Activities",
      [expectedOn, farOn, farExpectedOn].every((r) => JSON.stringify(r.resources.map((x) => x.id).sort()) === JSON.stringify(onIds.slice().sort())));
    check("R17b. ...and in every mode/range ON never includes a non-member (outsider assignee, non-member admins / Project owners)",
      [expectedOn, farOn, farExpectedOn].every((r) => { const ids = r.resources.map((x) => x.id); return ![viewer.id, adminPart.id, outsider.id, owner.id, p2owner.id].some((id) => ids.includes(id)); }));

    console.log("\n=== G. Project Gantt ===\n");
    const scopeWhere = { departmentId: dept.id };
    const opts = await getProjectGanttFilterOptions(viewer.id, Role.ADMIN, scopeWhere, dept.id, undefined);
    const optIds = opts.participants.map((u) => u.id);
    check("G1. participant options: all participants once; uninvolved admin / eligible user never", [owner, adminPart, resp, actOwner, multi, p2owner].every((u) => optIds.includes(u.id)) && !optIds.includes(adminIdle.id) && !optIds.includes(eligibleIdle.id) && new Set(optIds).size === optIds.length);
    const gantt = async (participantId: string, activityStatus?: string) => {
      const { projectWhere, activityWhere } = buildProjectGanttWhere(scopeWhere, parseProjectGanttFilters({ participantId, activityStatus }));
      return prisma.project.findMany({ where: projectWhere, select: { id: true, activities: { select: { id: true }, ...(activityWhere ? { where: activityWhere } : {}) } } });
    };
    const byResp = await gantt(resp.id);
    check("G2. project-level participant -> their project with ALL its activities", byResp.length === 1 && byResp[0].id === p1.id && byResp[0].activities.length === 2);
    const byActOwner = await gantt(actOwner.id);
    check("G3. activity-level participant -> parent project with only their activity", byActOwner.length === 1 && byActOwner[0].activities.map((a) => a.id).join() === a1.id);
    const byP2 = await gantt(p2owner.id);
    check("G4. owner of a project without activities still sees that project", byP2.length === 1 && byP2[0].id === p2.id);
    const byAdminIdle = await gantt(adminIdle.id);
    check("G5. uninvolved administrator -> nothing", byAdminIdle.length === 0);
    const respTodo = await gantt(resp.id, "TODO");
    check("G6. participant + activity status combine per activity", respTodo.length === 1 && respTodo[0].activities.map((a) => a.id).join() === a2.id);

    console.log("\n=== A. Activity Gantt ===\n");
    const actIds = async (userId: string) => (await prisma.projectActivity.findMany({ where: { AND: [{ departmentId: dept.id }, participantActivityWhere(userId)] }, select: { id: true } })).map((a) => a.id).sort();
    check("A1. project-level participant -> every activity of the project", JSON.stringify(await actIds(resp.id)) === JSON.stringify([a1.id, a2.id].sort()));
    check("A2. activity owner -> only their activity", JSON.stringify(await actIds(actOwner.id)) === JSON.stringify([a1.id]));
    check("A3. uninvolved administrator -> none", (await actIds(adminIdle.id)).length === 0);
  } finally {
    await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
