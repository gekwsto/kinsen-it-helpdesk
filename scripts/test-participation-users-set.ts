/**
 * listParticipantUsers (set-based, one EXISTS query) must return EXACTLY the
 * users resolveParticipants returns for the same scope — same participation
 * definition, same order — for every participation kind, inactive users
 * included, the legacy single `assignedUser` excluded. It backs the Project
 * Gantt "Participant" filter options (lib/services/project-gantt-filter-service.ts).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/test-participation-users-set.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { resolveParticipants, listParticipantUsers } from "@/lib/services/participation-service";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const RUN = Date.now();

async function main() {
  const userIds: string[] = [];
  const deptA = await createDepartment({ name: `PUS A ${RUN}`, slug: `pus-a-${RUN}` });
  const deptB = await createDepartment({ name: `PUS B ${RUN}`, slug: `pus-b-${RUN}` });
  const projectIds: string[] = [];
  try {
    const mk = async (tag: string, isActive = true) => {
      const u = await prisma.user.create({ data: { email: `pus-${tag.toLowerCase()}-${RUN}@kinsen.gr`, name: `PUS ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive } });
      userIds.push(u.id);
      return u;
    };
    const owner = await mk("Owner"), coOwner = await mk("CoOwner"), responsible = await mk("Responsible");
    const actOwner = await mk("ActOwner"), assignee = await mk("Assignee"), inactive = await mk("Inactive", false);
    const legacy = await mk("LegacyOnly"), outsider = await mk("Outsider"), bOwner = await mk("BOwner");
    const p1 = await fixtureCreateProject(prisma, {
      data: { title: `PUS P1 ${RUN}`, departmentId: deptA.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }, { id: coOwner.id }] }, responsiblePeople: { connect: [{ id: responsible.id }] } },
    });
    const p2 = await fixtureCreateProject(prisma, { data: { title: `PUS P2 ${RUN}`, departmentId: deptB.id, ownerId: bOwner.id } });
    projectIds.push(p1.id, p2.id);
    await fixtureCreateActivity(prisma, {
      data: { title: `PUS A1 ${RUN}`, projectId: p1.id, departmentId: deptA.id, ownerId: actOwner.id, assignedUserId: legacy.id, assignedUsers: { connect: [{ id: assignee.id }, { id: inactive.id }] } },
    });
    // An activity in department B under department A's project (cross-department activity).
    await fixtureCreateActivity(prisma, { data: { title: `PUS A2 ${RUN}`, projectId: p2.id, departmentId: deptB.id, assignedUsers: { connect: [{ id: assignee.id }] } } });
    void outsider;

    const scopes: [string, Parameters<typeof listParticipantUsers>[0]][] = [
      ["department A (projects + their activities)", { projectWhere: { departmentId: deptA.id }, activityWhere: { project: { departmentId: deptA.id } } }],
      ["both departments", { projectWhere: { departmentId: { in: [deptA.id, deptB.id] } }, activityWhere: { project: { departmentId: { in: [deptA.id, deptB.id] } } } }],
      ["projects only", { projectWhere: { departmentId: deptA.id } }],
      ["activities only", { activityWhere: { departmentId: deptB.id } }],
      ["empty scope", { projectWhere: { id: "none" }, activityWhere: { id: "none" } }],
    ];
    for (const [label, scope] of scopes) {
      const [a, b] = await Promise.all([resolveParticipants({ ...scope, includeActivityParentProjects: false }), listParticipantUsers(scope)]);
      check(`same users, same order — ${label}`, JSON.stringify(a.map((u) => u.id)) === JSON.stringify(b.map((u) => u.id)), { resolve: a.map((u) => u.name), list: b.map((u) => u.name) });
    }
    const deptAUsers = (await listParticipantUsers(scopes[0][1])).map((u) => u.id);
    check("every participation kind included (owner, co-owner, responsible, activity owner, assignee)", [owner, coOwner, responsible, actOwner, assignee].every((u) => deptAUsers.includes(u.id)));
    check("inactive participant included (flagged isActive=false)", (await listParticipantUsers(scopes[0][1])).find((u) => u.id === inactive.id)?.isActive === false);
    check("legacy single assignedUser is NOT a participant; outsider and other department's owner excluded", ![legacy.id, outsider.id, bOwner.id].some((id) => deptAUsers.includes(id)));
  } finally {
    await prisma.projectActivity.deleteMany({ where: { projectId: { in: projectIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const d of [deptA.id, deptB.id]) {
      for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: d } }).catch(() => {});
      await prisma.department.delete({ where: { id: d } }).catch(() => {});
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
