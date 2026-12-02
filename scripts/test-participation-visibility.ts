/**
 * Participation-based user visibility — Resource Planning, Project Gantt,
 * Activity Gantt (lib/services/participation-service.ts).
 *
 *  P. resolveParticipants: every participation relation counted, each user
 *     once with all roles; uninvolved users (administrators included) never.
 *  R. Resource Planning rows (getResourcePlanningData):
 *       - admin without participation hidden; admin with participation shown;
 *       - regular users follow the same rule; multi-relationship users once;
 *       - eligible-but-uninvolved user has no row but stays assignable;
 *       - unscheduled work keeps its assignee row; project-only participants
 *         get a row without bars (no artificial workload);
 *       - Actual and Expected identical; project / status filters narrow;
 *       - drag eligibility (assignableFor) unchanged; inactive -> no row.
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
    check("R1. administrator WITHOUT participation is hidden", !rowIds.includes(adminIdle.id) && !rowIds.includes(viewer.id));
    check("R2. administrator WITH participation (co-owner) is visible", rowIds.includes(adminPart.id));
    check("R3. regular participants visible (owner, responsible, activity owner, assignee, P2 owner)", [owner, resp, actOwner, multi, p2owner].every((u) => rowIds.includes(u.id)));
    check("R4. multi-relationship user appears exactly once", rowIds.filter((id) => id === multi.id).length === 1);
    check("R5. eligible-but-uninvolved user has no row...", !rowIds.includes(eligibleIdle.id));
    check("R6. ...but remains a valid assignment target (eligibility unchanged)", (await getAssignableUsersForActivity(dept.id)).some((u) => u.id === eligibleIdle.id) && (await userHasAssignablePermissionForEntity(eligibleIdle.id, "activity", dept.id)));
    check("R7. inactive participant gets no row", !rowIds.includes(inactivePart.id));
    check("R8. unscheduled work stays accessible (A2 in unscheduled, its assignee has a row)", actual.unscheduled.some((e) => e.id === a2.id) && rowIds.includes(multi.id));
    const eventsFor = (id: string) => actual.events.filter((e) => e.assignedUserIds.includes(id)).length;
    check("R9. no artificial workload: project-only participants have zero events; assignee keeps its real event", eventsFor(owner.id) === 0 && eventsFor(p2owner.id) === 0 && eventsFor(adminPart.id) === 0 && eventsFor(multi.id) === 1);
    const flags = new Map(actual.resources.map((r) => [r.id, r.assignableFor]));
    check("R10. drag eligibility unchanged: eligible assignee is an activity drop target; non-assignable participants are not",
      flags.get(multi.id)!.includes("activity") && flags.get(owner.id)!.length === 0 && flags.get(actOwner.id)!.length === 0);
    const expected = await rp({ timelineMode: "expected" });
    check("R11. Expected mode shows exactly the same rows", JSON.stringify(expected.resources.map((r) => r.id).sort()) === JSON.stringify(rowIds.slice().sort()));
    const onlyP2 = await rp({ projectId: p2.id });
    check("R12. project filter (P2) -> only P2's participant", onlyP2.resources.map((r) => r.id).join() === p2owner.id);
    const inProgress = await rp({ status: ActivityStatus.IN_PROGRESS });
    const ipIds = inProgress.resources.map((r) => r.id);
    check("R13. activity status filter -> participants of matching activities + their project; P2 owner (no matching work) gone",
      ipIds.includes(actOwner.id) && ipIds.includes(multi.id) && ipIds.includes(owner.id) && !ipIds.includes(p2owner.id));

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
