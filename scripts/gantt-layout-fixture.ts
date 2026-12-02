/**
 * Shared fixture for the Project Gantt layout/filter browser checks:
 * two Companies, three Departments, long Project/Activity titles, a
 * multi-year date range, many Activities, assignees, Actual + Expected
 * dates. Everything is tagged with the run id and removed by cleanup().
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, Role, ActivityStatus, DepartmentRole, MembershipSource } from "@prisma/client";

export const LONG_PROJECT_TITLE =
  "Enterprise-wide migration of the legacy fleet maintenance and rental contract management platform to the new cloud infrastructure with full audit trail";
export const LONG_ACTIVITY_TITLE =
  "Coordinate the extended data reconciliation workshop with finance, operations and the external auditors for every regional branch";

export interface GanttFixture {
  run: number;
  password: string;
  admin: { id: string; email: string };
  member: { id: string; email: string };
  /** Only a1 (one authorized department). */
  single: { id: string; email: string };
  /** a1 DEPARTMENT_MANAGER + b1 VIEWER (project.view) + a2 REQUESTER (NO project.view). */
  mixed: { id: string; email: string };
  assignees: { id: string; name: string }[];
  companies: { alpha: string; beta: string };
  departments: { a1: string; a2: string; b1: string };
  departmentNames: { a1: string; a2: string; b1: string };
  projects: { long: string; wide: string; other: string; beta: string };
  projectTitles: { long: string; wide: string; other: string; beta: string };
  activityIds: string[];
  statusDefinitionIds: string[];
}

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

export async function seedGanttFixture(): Promise<GanttFixture> {
  const run = Date.now();
  const password = `Gnt-${run}-Pw!`;
  const hash = await bcrypt.hash(password, 10);
  const alpha = await prisma.company.create({ data: { name: `GNT Alpha ${run}`, normalizedName: `gnt alpha ${run}` } });
  const beta = await prisma.company.create({ data: { name: `GNT Beta ${run}`, normalizedName: `gnt beta ${run}` } });
  const names = { a1: `GNT Ops ${run}`, a2: `GNT Finance ${run}`, b1: `GNT Fleet ${run}` };
  const a1 = await createDepartment({ name: names.a1, slug: `gnt-ops-${run}` });
  const a2 = await createDepartment({ name: names.a2, slug: `gnt-fin-${run}` });
  const b1 = await createDepartment({ name: names.b1, slug: `gnt-fleet-${run}` });
  await prisma.department.update({ where: { id: a1.id }, data: { companyId: alpha.id } });
  await prisma.department.update({ where: { id: a2.id }, data: { companyId: alpha.id } });
  await prisma.department.update({ where: { id: b1.id }, data: { companyId: beta.id } });

  const admin = await prisma.user.create({ data: { email: `gnt-admin-${run}@kinsen.gr`, name: "GNT Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  // Member of a1 + a2 only (DEPARTMENT_MANAGER holds project.view / activity.view / gantt.view).
  const member = await prisma.user.create({ data: { email: `gnt-member-${run}@kinsen.gr`, name: "GNT Member", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  await membershipFixture.create({ data: { userId: member.id, departmentId: a1.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  await membershipFixture.create({ data: { userId: member.id, departmentId: a2.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const single = await prisma.user.create({ data: { email: `gnt-single-${run}@kinsen.gr`, name: "GNT Single", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  await membershipFixture.create({ data: { userId: single.id, departmentId: a1.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const mixed = await prisma.user.create({ data: { email: `gnt-mixed-${run}@kinsen.gr`, name: "GNT Mixed", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  await membershipFixture.create({ data: { userId: mixed.id, departmentId: a1.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  await membershipFixture.create({ data: { userId: mixed.id, departmentId: a2.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  await membershipFixture.create({ data: { userId: mixed.id, departmentId: b1.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const assignees = [] as { id: string; name: string }[];
  // Alice + Bob work in a1 (Bob also in a2); Carol ONLY in b1 (other Company) — an options-leak probe.
  for (const n of ["Alice Planner", "Bob Builder", "Carol Fleet"]) {
    const u = await prisma.user.create({ data: { email: `gnt-${n.split(" ")[0].toLowerCase()}-${run}@kinsen.gr`, name: `${n} ${run}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    assignees.push({ id: u.id, name: u.name! });
  }

  const statuses = await prisma.projectStatusDefinition.findMany({ where: { isActive: true }, orderBy: { sortOrder: "asc" } });
  const s0 = statuses[0];
  const s1 = statuses[1] ?? statuses[0];

  const mk = (title: string, departmentId: string, start: string, end: string, st = s0) =>
    fixtureCreateProject(prisma, {
      data: {
        title, departmentId, ownerId: admin.id, statusDefinitionId: st.id, status: st.canonicalStatus,
        startDate: d(start), endDate: d(end), expectedStartDate: d(start), expectedFinishDate: d(end),
      },
    });
  const long = await mk(`${LONG_PROJECT_TITLE} ${run}`, a1.id, "2026-09-01", "2027-03-31");
  const wide = await mk(`GNT Multi-year programme ${run}`, a1.id, "2025-01-06", "2028-06-30", s1);
  const other = await mk(`GNT Finance close ${run}`, a2.id, "2026-10-01", "2027-01-31");
  const betaP = await mk(`GNT Fleet renewal ${run}`, b1.id, "2026-11-01", "2027-02-28");

  const activityIds: string[] = [];
  const statusesCycle: ActivityStatus[] = [ActivityStatus.TODO, ActivityStatus.IN_PROGRESS, ActivityStatus.ON_HOLD, ActivityStatus.COMPLETED];
  for (let i = 0; i < 24; i++) {
    const start = new Date(Date.UTC(2026, 8, 1 + i * 6));
    const end = new Date(start.getTime() + 20 * 86400000);
    const a = await fixtureCreateActivity(prisma, {
      data: {
        title: i === 0 ? `${LONG_ACTIVITY_TITLE} ${run}` : `GNT Activity ${String(i + 1).padStart(2, "0")} ${run}`,
        projectId: i < 16 ? long.id : wide.id,
        departmentId: a1.id,
        status: statusesCycle[i % statusesCycle.length],
        startDate: start, dueDate: end, expectedStartDate: start, expectedFinishDate: end,
        isMilestone: i === 5,
        createdById: admin.id,
        assignedUsers: { connect: [{ id: assignees[i % 2].id }] },
      },
    });
    activityIds.push(a.id);
  }
  for (const [projectId, departmentId, assignee] of [[other.id, a2.id, assignees[1].id], [betaP.id, b1.id, assignees[2].id]] as const) {
    const a = await fixtureCreateActivity(prisma, {
      data: {
        title: `GNT ${departmentId === a2.id ? "Finance" : "Fleet"} task ${run}`, projectId, departmentId, status: ActivityStatus.IN_PROGRESS,
        startDate: d("2026-11-10"), dueDate: d("2026-12-20"), expectedStartDate: d("2026-11-10"), expectedFinishDate: d("2026-12-20"),
        createdById: admin.id, assignedUsers: { connect: [{ id: assignee }] },
      },
    });
    activityIds.push(a.id);
  }

  // Multi-Workspace: the Gantt is implementation-only — every fixture record
  // is implemented by its own Department (explicit; never derived at runtime).
  await attachOwnDepartmentWorkspaces({ projectIds: [long.id, wide.id, other.id, betaP.id], activityIds });

  return {
    run, password,
    admin: { id: admin.id, email: admin.email }, member: { id: member.id, email: member.email },
    single: { id: single.id, email: single.email }, mixed: { id: mixed.id, email: mixed.email }, assignees,
    companies: { alpha: alpha.id, beta: beta.id },
    departments: { a1: a1.id, a2: a2.id, b1: b1.id }, departmentNames: names,
    projects: { long: long.id, wide: wide.id, other: other.id, beta: betaP.id },
    projectTitles: { long: long.title, wide: wide.title, other: other.title, beta: betaP.title },
    activityIds,
    statusDefinitionIds: [s0.id, s1.id],
  };
}

export async function cleanupGanttFixture(f: GanttFixture) {
  const deptIds = Object.values(f.departments);
  const userIds = [f.admin.id, f.member.id, f.single.id, f.mixed.id, ...f.assignees.map((a) => a.id)];
  await prisma.activityDependency.deleteMany({ where: { OR: [{ predecessorId: { in: f.activityIds } }, { successorId: { in: f.activityIds } }] } }).catch(() => {});
  await prisma.projectActivity.deleteMany({ where: { id: { in: f.activityIds } } }).catch((e) => console.warn("cleanup activities", e.message));
  await prisma.project.deleteMany({ where: { id: { in: Object.values(f.projects) } } }).catch((e) => console.warn("cleanup projects", e.message));
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
  await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
  for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) {
    await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
  }
  await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
  await prisma.company.deleteMany({ where: { id: { in: Object.values(f.companies) } } }).catch(() => {});
}
