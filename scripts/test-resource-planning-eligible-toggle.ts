/**
 * Resource Planning "Show eligible users" toggle —
 * getResourcePlanningResources(scope, { includeEligible }) and
 * getResourcePlanningData(viewer, { includeEligible }).
 *
 *  E1. Default (no option) and includeEligible:false: department members who
 *      own / are assigned to an in-scope Activity only — an eligible
 *      non-participant has no row.
 *  E2. includeEligible:true adds that user once, isParticipant:false, with
 *      exactly the eligibility flags of assignment-eligibility-service.
 *  E3. Deduplication: a user who is BOTH participant and eligible appears
 *      once, isParticipant:true; ids are unique overall.
 *  E4. ON = default rows ∪ (activity-/project-assignable users who are ACTIVE
 *      MEMBERS of the department), exactly — assignable non-members (e.g. an
 *      administrator's global fallback) never; every added row has a
 *      non-empty assignableFor.
 *  E5. Inactive users never appear (eligible member or participant).
 *  E6. Department isolation: another department's eligible member never
 *      appears here with the toggle ON (but does in their own department).
 *  E7. Sub-department narrowing still applies to the added users.
 *  E8. A department MEMBER taking part in an Activity without assignability
 *      keeps its row (assignableFor []) in both modes; a NON-member assignee
 *      never gets a row in either mode.
 *  E9. getResourcePlanningData forwards the flag; events / unscheduled are
 *      identical in both modes (the toggle never changes workload data).
 *  E10. A viewer without access to a department is denied with the toggle
 *      ON too (no eligible-user leak through the flag).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/test-resource-planning-eligible-toggle.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { prisma } from "@/lib/prisma";
import { Role, DepartmentRole, AuthProvider, MembershipSource, ProjectStatus, ActivityStatus } from "@prisma/client";
import { getAssignableUsersForActivity, getAssignableUsersForProject } from "@/lib/services/assignment-eligibility-service";
import { getResourcePlanningResources, getResourcePlanningData, type ResourcePlanningResource } from "@/lib/services/resource-planning-service";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const RUN = Date.now();

async function main() {
  const userIds: string[] = [];
  const deptIds: string[] = [];
  let subDeptId: string | undefined;
  const projectIds: string[] = [];
  try {
    const deptA = await prisma.department.create({ data: { name: `RPET A ${RUN}`, slug: `rpet-a-${RUN}` } });
    const deptB = await prisma.department.create({ data: { name: `RPET B ${RUN}`, slug: `rpet-b-${RUN}` } });
    deptIds.push(deptA.id, deptB.id);
    const sub = await prisma.subDepartment.create({ data: { name: `RPET Sub ${RUN}`, departmentId: deptA.id, isActive: true } });
    subDeptId = sub.id;

    const mk = async (tag: string, opts: { role?: Role; isActive?: boolean } = {}) => {
      const u = await prisma.user.create({
        data: { email: `rpet-${tag}-${RUN}@kinsen.gr`, name: `RPET ${tag} ${RUN}`, role: opts.role ?? Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: opts.isActive ?? true },
      });
      userIds.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL } });

    const partEligible = await mk("PartEligible"); // participant AND eligible
    const eligibleIdle = await mk("EligibleIdle"); // eligible, no participation
    const eligibleInSub = await mk("EligibleInSub"); // eligible, no participation, in the sub-department
    const inactiveEligible = await mk("InactiveEligible", { isActive: false });
    const otherDeptEligible = await mk("OtherDeptEligible"); // eligible in B only
    const orphanParticipant = await mk("OrphanParticipant"); // member (VIEWER) + participant, no eligibility
    const nonMemberAssignee = await mk("NonMemberAssignee"); // assigned to the activity, not a member
    const viewerAdmin = await mk("ViewerAdmin", { role: Role.ADMIN });
    for (const u of [partEligible, eligibleIdle, eligibleInSub, inactiveEligible]) await member(u.id, deptA.id);
    await member(otherDeptEligible.id, deptB.id);
    await membershipFixture.create({ data: { userId: orphanParticipant.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL } });
    for (const u of [partEligible, eligibleInSub]) {
      await prisma.subDepartmentMembership.create({ data: { userId: u.id, subDepartmentId: sub.id, departmentId: deptA.id, source: MembershipSource.MANUAL } });
    }

    const project = await fixtureCreateProject(prisma, {
      data: { title: `RPET Project ${RUN}`, departmentId: deptA.id, ownerId: partEligible.id, status: ProjectStatus.IN_PROGRESS },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });
    projectIds.push(project.id);
    const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
    const rpetActivity = await fixtureCreateActivity(prisma, {
      data: { title: `RPET Activity ${RUN}`, projectId: project.id, departmentId: deptA.id, subDepartmentId: sub.id, status: ActivityStatus.IN_PROGRESS,
        startDate: today, dueDate: today, ownerId: partEligible.id, assignedUsers: { connect: [{ id: partEligible.id }, { id: orphanParticipant.id }, { id: nonMemberAssignee.id }] } },
    });
    // Owner-based Resource Planning (owner-approved 2026-12-24): rows come from
    // Activity OWNERS. The orphan member and the non-member own one Activity
    // each (retained Owners — written directly, the API re-validates Owners).
    const orphanOwned = await fixtureCreateActivity(prisma, {
      data: { title: `RPET Orphan-owned ${RUN}`, projectId: project.id, departmentId: deptA.id, status: ActivityStatus.IN_PROGRESS, startDate: today, dueDate: today, ownerId: orphanParticipant.id },
    });
    const nonMemberOwned = await fixtureCreateActivity(prisma, {
      data: { title: `RPET NonMember-owned ${RUN}`, projectId: project.id, departmentId: deptA.id, status: ActivityStatus.IN_PROGRESS, startDate: today, dueDate: today, ownerId: nonMemberAssignee.id },
    });
    // Implemented by deptA, implementation sub-department = sub (the RP sub-department filter reads the association).
    await attachOwnDepartmentWorkspaces({ activityIds: [rpetActivity.id, orphanOwned.id, nonMemberOwned.id] });

    const ids = (rs: ResourcePlanningResource[]) => rs.map((r) => r.id);
    const find = (rs: ResourcePlanningResource[], id: string) => rs.filter((r) => r.id === id);

    console.log("\n=== Default / OFF ===\n");
    const dflt = await getResourcePlanningResources({ departmentId: deptA.id });
    const off = await getResourcePlanningResources({ departmentId: deptA.id }, { includeEligible: false });
    check("E1a. default = OFF (identical rows)", JSON.stringify(dflt) === JSON.stringify(off));
    check("E1b. OFF: eligible non-participant has no row", !ids(off).includes(eligibleIdle.id) && !ids(off).includes(eligibleInSub.id));
    check("E1c. OFF: every row is a participant", off.length > 0 && off.every((r) => r.isParticipant));

    console.log("\n=== ON ===\n");
    const on = await getResourcePlanningResources({ departmentId: deptA.id }, { includeEligible: true });
    const [actElig, projElig] = await Promise.all([getAssignableUsersForActivity(deptA.id), getAssignableUsersForProject(deptA.id)]);
    const idle = find(on, eligibleIdle.id);
    const expectFlags = [...(actElig.some((u) => u.id === eligibleIdle.id) ? ["activity"] : []), ...(projElig.some((u) => u.id === eligibleIdle.id) ? ["project"] : [])];
    check("E2a. ON: eligible non-participant appears exactly once", idle.length === 1);
    check("E2b. ...flagged isParticipant:false", idle[0]?.isParticipant === false);
    check("E2c. ...with the eligibility service's flags (includes 'activity' → valid drag target)", JSON.stringify(idle[0]?.assignableFor) === JSON.stringify(expectFlags) && expectFlags.includes("activity"), { got: idle[0]?.assignableFor, expectFlags });
    const pe = find(on, partEligible.id);
    check("E3a. participant + eligible user appears once, isParticipant:true", pe.length === 1 && pe[0].isParticipant === true && pe[0].assignableFor.includes("activity"));
    check("E3b. no duplicate ids in ON", new Set(ids(on)).size === on.length);
    const membersA = new Set((await prisma.departmentMembership.findMany({ where: { departmentId: deptA.id, isActive: true, user: { isActive: true } }, select: { userId: true } })).map((m) => m.userId));
    // Eligible = eligible to OWN an Activity (activity.assignable); Project assignability alone never adds a row.
    const expected = new Set([...off.map((r) => r.id), ...actElig.map((u) => u.id).filter((id) => membersA.has(id))]);
    check("E4a. ON = default rows ∪ (Activity-Owner-eligible users who are active members), exactly", expected.size === on.length && ids(on).every((id) => expected.has(id)));
    check("E4a'. assignable NON-members (e.g. the administrator viewer) never appear with the toggle ON", !ids(on).includes(viewerAdmin.id) && [...actElig, ...projElig].some((u) => !membersA.has(u.id)) && on.every((r) => membersA.has(r.id)));
    check("E4b. every added (non-Owner) row is eligible to own an Activity (out-of-office-only rows aside)", on.filter((r) => !r.isParticipant && !r.isOutOfOfficeOnly).every((r) => r.assignableFor.includes("activity")));
    check("E4c. OFF rows are unchanged in ON (same flags, still participants)", off.every((r) => JSON.stringify(find(on, r.id)[0]) === JSON.stringify(r)));
    check("E5. inactive eligible member never appears", !ids(on).includes(inactiveEligible.id) && !ids(off).includes(inactiveEligible.id));
    check("E6a. other department's eligible member absent from this department (ON)", !ids(on).includes(otherDeptEligible.id));
    const onB = await getResourcePlanningResources({ departmentId: deptB.id }, { includeEligible: true });
    check("E6b. ...but present in their own department (ON), as a non-participant", find(onB, otherDeptEligible.id)[0]?.isParticipant === false);
    check("E6c. ...and none of department A's members leak into B", ![eligibleIdle.id, eligibleInSub.id, partEligible.id].some((id) => ids(onB).includes(id)));
    const orphanOn = find(on, orphanParticipant.id)[0];
    const orphanOff = find(off, orphanParticipant.id)[0];
    check("E8. member OWNING an Activity without eligibility keeps its row in both modes (assignableFor [])", !!orphanOn && !!orphanOff && orphanOn.isParticipant && JSON.stringify(orphanOn.assignableFor) === "[]");
    check("E8b. a NON-member Owner never gets a row (OFF or ON)", !ids(off).includes(nonMemberAssignee.id) && !ids(on).includes(nonMemberAssignee.id));
    check("E8c. a user who is only a Related User gets no row by default (rpetActivity's Related Users other than its Owner)", off.filter((r) => r.id === partEligible.id).length === 1 && off.every((r) => [partEligible.id, orphanParticipant.id].includes(r.id)));

    console.log("\n=== Sub-department ===\n");
    const subOn = await getResourcePlanningResources({ departmentId: deptA.id, subDepartmentId: sub.id }, { includeEligible: true });
    const subOff = await getResourcePlanningResources({ departmentId: deptA.id, subDepartmentId: sub.id }, { includeEligible: false });
    check("E7a. sub-department ON: eligible sub-department member added (non-participant)", find(subOn, eligibleInSub.id)[0]?.isParticipant === false);
    check("E7b. sub-department ON: eligible member OUTSIDE the sub-department not added", !ids(subOn).includes(eligibleIdle.id));
    check("E7c. sub-department OFF: no eligible non-participant", !ids(subOff).includes(eligibleInSub.id));

    console.log("\n=== getResourcePlanningData ===\n");
    const rangeStart = new Date(today.getTime() - 3 * 86400000);
    const rangeEnd = new Date(today.getTime() + 3 * 86400000);
    const viewer = { userId: viewerAdmin.id, role: Role.ADMIN, customRoleId: null };
    const dOff = await getResourcePlanningData(viewer, { departmentId: deptA.id, rangeStart, rangeEnd });
    const dOn = await getResourcePlanningData(viewer, { departmentId: deptA.id, rangeStart, rangeEnd, includeEligible: true });
    if (dOff.denied || dOn.denied) {
      check("E9. admin viewer not denied", false);
    } else {
      check("E9a. data OFF (default) has no eligible non-participant", !ids(dOff.resources).includes(eligibleIdle.id));
      check("E9b. data ON forwards the flag", find(dOn.resources, eligibleIdle.id)[0]?.isParticipant === false);
      check("E9c. events / unscheduled identical in both modes (workload unchanged)", JSON.stringify(dOn.events) === JSON.stringify(dOff.events) && JSON.stringify(dOn.unscheduled) === JSON.stringify(dOff.unscheduled) && dOn.events.length > 0);
    }
    const denied = await getResourcePlanningData({ userId: eligibleIdle.id, role: Role.USER, customRoleId: null }, { departmentId: deptB.id, rangeStart, rangeEnd, includeEligible: true });
    check("E10. viewer without access to department B is denied with the toggle ON", denied.denied === true);
  } finally {
    await prisma.projectActivity.deleteMany({ where: { projectId: { in: projectIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.subDepartmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    if (subDeptId) await prisma.subDepartment.deleteMany({ where: { id: subDeptId } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup departments", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
