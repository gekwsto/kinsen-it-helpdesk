/**
 * Department-scoped Project Management Visibility — integration suite.
 *
 * Four independent read-only relationships (project.view.belongsTo,
 * project.view.implementedBy, activity.view.belongsTo,
 * activity.view.implementedBy). A relationship is effective only when the
 * user holds the permission AND has an explicit per-user Department grant
 * (ProjectManagementDepartmentGrant) for it. Grants are additive READ access
 * and never authorize a mutation or Activity creation.
 *
 * Covers: grant management (API, authorization, validation, audit,
 * concurrency, no memberships / role changes), every permission
 * combination, the executive scenario, parent/child visibility, read-only
 * protection, existing-access regression, filters / search / Gantt /
 * Resource Planning, revocation.
 *
 * Through the REAL routes/services against the local database; synthetic
 * fixtures (two Companies) are removed afterwards.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-pm-department-visibility.ts
 */
import { fixtureCreateActivity, fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const sameSet = (a: Iterable<string>, b: Iterable<string>) => { const x = [...new Set(a)].sort(); const y = [...new Set(b)].sort(); return x.length === y.length && x.every((v, i) => v === y[i]); };

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => {} } });
mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { PROJECT_LIST_CHANGED_CHANNEL: "kinsen_project_list_changed", publishProjectListInvalidation: () => {} } });

const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const pmRoute = await import("@/app/api/admin/users/[id]/project-management-access/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const projectNotes = await import("@/app/api/projects/[id]/notes/route");
  const projectLinks = await import("@/app/api/projects/[id]/related-links/route");
  const projectOrder = await import("@/app/api/projects/[id]/activities/order/route");
  const projectExport = await import("@/app/api/projects/[id]/export/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const activityNotes = await import("@/app/api/activities/[id]/notes/route");
  const activityLinks = await import("@/app/api/activities/[id]/related-links/route");
  const activitiesRoute = await import("@/app/api/activities/route");
  const dependencies = await import("@/app/api/dependencies/route");
  const paletteSearch = (await import("@/app/api/command-palette/search/route")).GET;
  const pm = await import("@/lib/services/pm-visibility-service");
  const { buildProjectListQuery } = await import("@/lib/services/project-query-service");
  const { resolveProjectGanttScope, buildProjectGanttWhere, parseProjectGanttFilters, getProjectGanttFilterOptions } = await import("@/lib/services/project-gantt-filter-service");
  const { getResourcePlanningData } = await import("@/lib/services/resource-planning-service");
  const { canCreateActivityInProject, hasProjectViewAccess } = await import("@/lib/services/project-access-service");
  const { activityAccess } = await import("@/lib/services/workspace-authorization-service");
  const { canViewTicket, getNavVisibilityFlags, buildProjectListWhere } = await import("@/lib/services/department-scope-service");
  const { canViewProjectRequest } = await import("@/lib/services/project-request-service");
  const { canViewTicketLinkTargets } = await import("@/lib/services/ticket-link-access-service");
  const { getProjectsDashboardData } = await import("@/lib/services/projects-dashboard-service");
  const { default: ProjectGanttPage } = await import("@/app/(main)/projects/gantt/page");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[], taskTypes: [] as string[], taskSubTypes: [] as string[] };
  const req = (body?: unknown, method = "POST", url = "http://localhost/x") => new NextRequest(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U) => { currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } }; };
  const mkUser = async (tag: string, opts: { role?: any; customRoleId?: string | null; isActive?: boolean } = {}): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `pmv-${tag}-${RUN_ID}@kinsen.gr`, name: `PMV ${tag} ${RUN_ID}`, role: opts.role ?? Role.USER, customRoleId: opts.customRoleId ?? null, authProvider: AuthProvider.CREDENTIALS, isActive: opts.isActive ?? true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PMV_${tag}_${RUN_ID}`, name: `PMV ${tag} ${RUN_ID}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const ALL = { projectBelongsTo: true, projectImplementedBy: true, activityBelongsTo: true, activityImplementedBy: true };
  const NONE = { projectBelongsTo: false, projectImplementedBy: false, activityBelongsTo: false, activityImplementedBy: false };
  const getState = async (operator: U, target: string) => { as(operator); const r = await pmRoute.GET(req(undefined, "GET"), ctx(target)); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const put = async (operator: U, target: string, grants: { departmentId: string; [k: string]: unknown }[], version?: string | null) => {
    const v = version === undefined ? (await getState(operator, target)).body.version ?? null : version;
    as(operator);
    const r = await pmRoute.PUT(req({ version: v, grants: grants.map((g) => ({ ...NONE, ...g })) }, "PUT"), ctx(target));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const status = async (p: Promise<Response>) => (await p).status;
  const redirects = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch (e) { return String((e as any)?.digest ?? (e as Error)?.message).includes("NEXT_REDIRECT"); } };

  try {
    // ═══ Fixtures ═══
    const coA = await prisma.company.create({ data: { name: `PMV Co A ${RUN_ID}`, normalizedName: normalizeCompanyName(`PMV Co A ${RUN_ID}`) } });
    const coB = await prisma.company.create({ data: { name: `PMV Co B ${RUN_ID}`, normalizedName: normalizeCompanyName(`PMV Co B ${RUN_ID}`) } });
    ids.companies.push(coA.id, coB.id);
    const mkDept = async (name: string, slug: string, companyId: string) => { const d = await createDepartment({ name: `${name} ${RUN_ID}`, slug: `pmv-${slug}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const SE = await mkDept("PMV Software Engineering", "se", coA.id);
    const DA = await mkDept("PMV Data Analytics", "da", coA.id);
    const ITI = await mkDept("PMV IT Infrastructure", "iti", coA.id);
    const ACC = await mkDept("PMV Accounting", "acc", coA.id);
    const CF = await mkDept("PMV Commercial Finance", "cf", coA.id);
    const SEB = await mkDept("PMV Software Engineering", "seb", coB.id); // same name, other Company
    const OFF = await mkDept("PMV Inactive", "off", coA.id);
    await prisma.department.update({ where: { id: OFF.id }, data: { isActive: false } });

    const taskType = await prisma.taskType.create({ data: { name: `PMV TaskType ${RUN_ID}` } });
    const taskSubType = await prisma.taskSubType.create({ data: { name: `PMV TaskSubType ${RUN_ID}`, cost: 100 } });
    ids.taskTypes.push(taskType.id); ids.taskSubTypes.push(taskSubType.id);
    const VIS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
    const gExec = await mkRole("EXEC", "GLOBAL", [...VIS, "gantt.view", "resourcePlanning.view"]);
    const gVisOnly = await mkRole("VISONLY", "GLOBAL", VIS);
    const gPBT = await mkRole("PBT", "GLOBAL", ["project.view.belongsTo"]);
    const gPIB = await mkRole("PIB", "GLOBAL", ["project.view.implementedBy"]);
    const gABT = await mkRole("ABT", "GLOBAL", ["activity.view.belongsTo"]);
    const gAIB = await mkRole("AIB", "GLOBAL", ["activity.view.implementedBy"]);
    const gNone = await mkRole("NONE", "GLOBAL", ["gantt.view"]);
    const gUserManage = await mkRole("UM", "GLOBAL", ["user.manage"]);
    const gSecAdmin = await mkRole("SEC", "GLOBAL", ["user.manage", "role.manage"]);
    const dOps = await mkRole("OPS", "DEPARTMENT", ["project.view", "project.edit", "activity.view", "activity.edit", "activity.create", "activity.delete", "project.delete"]);
    const dView = await mkRole("DVIEW", "DEPARTMENT", ["project.view", "activity.view"]);

    const admin = await mkUser("admin", { role: Role.ADMIN });
    const director = await mkUser("director", { role: Role.DIRECTOR });
    const exec = await mkUser("exec", { customRoleId: gExec.id });
    const exec2 = await mkUser("exec2", { customRoleId: gExec.id }); await member(exec2.id, CF.id, dOps.id);
    const visOnly = await mkUser("visonly", { customRoleId: gVisOnly.id });
    const uPBT = await mkUser("pbt", { customRoleId: gPBT.id });
    const uPIB = await mkUser("pib", { customRoleId: gPIB.id });
    const uABT = await mkUser("abt", { customRoleId: gABT.id });
    const uAIB = await mkUser("aib", { customRoleId: gAIB.id });
    const noPerm = await mkUser("noperm", { customRoleId: gNone.id });
    const permNoGrant = await mkUser("permnogrant", { customRoleId: gExec.id });
    const disabledUser = await mkUser("disabled", { customRoleId: gExec.id });
    const disabledRoleRole = await mkRole("DISROLE", "GLOBAL", VIS);
    const disabledRoleUser = await mkUser("disrole", { customRoleId: disabledRoleRole.id });
    const userManageOnly = await mkUser("umonly", { customRoleId: gUserManage.id });
    const secAdmin = await mkUser("secadmin", { customRoleId: gSecAdmin.id });
    const accMember = await mkUser("accmember"); await member(accMember.id, ACC.id, dView.id);
    const other = await mkUser("other");

    const proj = async (tag: string, belongs: string, impl: string[]) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `PMV ${tag} ${RUN_ID}`, departmentId: belongs, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, description: `secret description ${tag}` } }, { workspaces: impl });
      ids.projects.push(p.id); return p;
    };
    const act = async (tag: string, projectId: string | null, belongs: string, impl: string[], extra: Record<string, unknown> = {}) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `PMV ${tag} ${RUN_ID}`, projectId, departmentId: belongs, startDate: new Date("2027-01-04"), dueDate: new Date("2027-01-08"), expectedStartDate: new Date("2027-01-04"), expectedFinishDate: new Date("2027-01-08"), ...extra } as any }, { workspaces: impl });
      ids.activities.push(a.id); return a;
    };
    const P1 = await proj("P1 Acc-implSE", ACC.id, [SE.id]);
    const P2 = await proj("P2 DA-implDA", DA.id, [DA.id]);
    const P3 = await proj("P3 SE-implITI", SE.id, [ITI.id]);
    const P4 = await proj("P4 Acc-implDA", ACC.id, [DA.id]);
    const P5 = await proj("P5 CF-implITI", CF.id, [ITI.id]);
    const P6 = await proj("P6 Acc-implAcc", ACC.id, [ACC.id]);
    const P7 = await proj("P7 SEB-implSEB", SEB.id, [SEB.id]);
    const P9 = await proj("P9 Acc-implITI+DA", ACC.id, [ITI.id, DA.id]);
    const A1 = await act("A1 Acc-implSE", P1.id, ACC.id, [SE.id], { assignedUsers: { connect: [{ id: accMember.id }] } });
    const A2 = await act("A2 Acc-implAcc", P1.id, ACC.id, [ACC.id]);
    const A3 = await act("A3 SE-implAcc", P6.id, SE.id, [ACC.id]);
    const A4 = await act("A4 DA-implDA", P2.id, DA.id, [DA.id]);
    const A5 = await act("A5 CF-implCF", P5.id, CF.id, [CF.id]);
    const A6 = await act("A6 standalone DA-implITI", null, DA.id, [ITI.id]);
    const A7 = await act("A7 Acc-implITI", P3.id, ACC.id, [ITI.id]);
    const A8 = await act("A8 SEB-implSEB", P7.id, SEB.id, [SEB.id]);
    const A9 = await act("A9 SE-implSE", P2.id, SE.id, [SE.id], { assignedUsers: { connect: [{ id: other.id }] } });
    // The Activity fixture adds a missing Workspace to the parent Project
    // (fixture convenience) — restore each Project's intended "Implemented by".
    const intendedProjectWs: [string, string[]][] = [[P1.id, [SE.id]], [P2.id, [DA.id]], [P3.id, [ITI.id]], [P4.id, [DA.id]], [P5.id, [ITI.id]], [P6.id, [ACC.id]], [P7.id, [SEB.id]], [P9.id, [ITI.id, DA.id]]];
    for (const [pid, wsIds] of intendedProjectWs) await prisma.projectImplementationWorkspace.deleteMany({ where: { projectId: pid, departmentId: { notIn: wsIds } } });
    const myProjects = [P1, P2, P3, P4, P5, P6, P7, P9].map((p) => p.id);
    const myActivities = [A1, A2, A3, A4, A5, A6, A7, A8, A9].map((a) => a.id);
    const EXPECTED_PROJECTS = [P1.id, P2.id, P3.id, P4.id, P9.id];
    const EXPECTED_ACTIVITIES = [A1.id, A3.id, A4.id, A6.id, A9.id];

    const visibleProjects = async (u: U) => (await prisma.project.findMany({ where: { AND: [{ id: { in: myProjects } }, await pm.viewableProjectReadWhere(u.id, u.role)] }, select: { id: true } })).map((p) => p.id);
    const visibleActivities = async (u: U) => (await prisma.projectActivity.findMany({ where: { AND: [{ id: { in: myActivities } }, await pm.viewableActivityReadWhere(u.id, u.role)] }, select: { id: true } })).map((a) => a.id);
    const membershipCount = async (userId: string) => prisma.departmentMembership.count({ where: { userId } });
    const rolePermFingerprint = async () => JSON.stringify(await prisma.rolePermission.findMany({ where: { roleKey: { in: ids.roleKeys } }, select: { roleKey: true, permissionId: true }, orderBy: [{ roleKey: "asc" }, { permissionId: "asc" }] }));
    const usersFingerprint = async () => JSON.stringify(await prisma.user.findMany({ where: { id: { in: ids.users } }, select: { id: true, role: true, customRoleId: true, isActive: true }, orderBy: { id: "asc" } }));

    // ═══ 0. Defaults ═══
    console.log("\n0. Installation defaults");
    {
      const perms = await prisma.permission.findMany({ where: { key: { in: VIS } }, select: { key: true } });
      check("0a all four permission keys are registered", perms.length === 4);
      // Installation defaults are verified on a FRESH installation (isolated
      // disposable database: every migration + the installation seed) — never
      // on the shared database, where the owner may legitimately have granted
      // these keys to roles (e.g. Department Manager). Same assertion.
      {
        const { createDisposableDatabase, dropDisposableDatabase } = await import("./test-support-disposable-db");
        const { PrismaClient } = await import("@prisma/client");
        const fresh = await createDisposableDatabase("pmv-install-defaults");
        const freshDb = new PrismaClient({ datasources: { db: { url: fresh.url } } });
        try {
          const freshPerms = await freshDb.permission.count({ where: { key: { in: VIS } } });
          const holders = await freshDb.rolePermission.findMany({ where: { permission: { key: { in: VIS } }, roleKey: { not: "ADMIN" } }, select: { roleKey: true, permission: { select: { key: true } } } });
          check("0b fresh installation: the four keys exist and NO non-ADMIN role holds any of them by default", freshPerms === 4 && holders.length === 0, JSON.stringify(holders));
          const adminHolds = await freshDb.rolePermission.count({ where: { permission: { key: { in: VIS } }, roleKey: "ADMIN" } });
          check("0b' fresh installation: ADMIN holds all four", adminHolds === 4, `count=${adminHolds}`);
        } finally {
          await freshDb.$disconnect();
          await dropDisposableDatabase(fresh.name);
        }
      }
      check("0c a user with the permissions but no grants sees nothing extra", (await visibleProjects(permNoGrant)).length === 0 && (await visibleActivities(permNoGrant)).length === 0);
    }

    // ═══ 18.1 Grant management ═══
    console.log("\n18.1 Grant management");
    const roleFpBefore = await rolePermFingerprint();
    const usersFpBefore = await usersFingerprint();
    const notifBefore = await prisma.notification.count({ where: { userId: { in: ids.users } } });
    {
      check("1a plain user cannot read another user's grants (403)", (await getState(other, exec.id)).status === 403);
      as(exec);
      const self = await pmRoute.PUT(req({ version: null, grants: [{ departmentId: CF.id, ...ALL }] }, "PUT"), ctx(exec.id));
      check("1b self-grant attempt without security-admin rights is refused (403)", self.status === 403);
      check("1c user.manage alone is not enough (403)", (await getState(userManageOnly, exec.id)).status === 403);
      check("1d user.manage + role.manage may manage grants (200)", (await getState(secAdmin, exec.id)).status === 200);
      as(exec2);
      check("1e a Department operator (project.edit etc. in CF) cannot grant (403)", (await pmRoute.PUT(req({ version: null, grants: [{ departmentId: CF.id, ...ALL }] }, "PUT"), ctx(exec.id))).status === 403);
      check("1f no grant row was created by refused attempts", (await prisma.projectManagementDepartmentGrant.count({ where: { userId: exec.id } })) === 0);
      currentSession = null;
      const unauth = await pmRoute.GET(req(undefined, "GET"), ctx(exec.id));
      check("1g unauthenticated GET is refused (401)", unauth.status === 401, `status=${unauth.status}`);

      const memBefore = await membershipCount(exec.id);
      const r = await put(admin, exec.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }]);
      check("1h Administrator grants Software Engineering + Data Analytics (200)", r.status === 200, JSON.stringify(r.body).slice(0, 200));
      check("1i two grant rows persisted", (await prisma.projectManagementDepartmentGrant.count({ where: { userId: exec.id } })) === 2);
      check("1j no DepartmentMembership created", (await membershipCount(exec.id)) === memBefore);
      check("1k no SubDepartmentMembership created", (await prisma.subDepartmentMembership.count({ where: { userId: exec.id } })) === 0);
      const created = await prisma.projectManagementGrantAuditEvent.findMany({ where: { userId: exec.id } });
      check("1l audit: two CREATED events with operator, Department and after-state", created.length === 2 && created.every((e) => e.action === "CREATED" && e.actorUserId === admin.id && e.before === null && !!e.after && !!e.departmentId));
      check("1m GET shows both Departments effective (Company-qualified)", r.body.grants?.length === 2 && r.body.grants.every((g: any) => g.effective.projectBelongsTo && g.effective.activityImplementedBy && g.companyName === coA.name));

      check("1n duplicate Department rejected (400 duplicate_department)", (await put(admin, exec.id, [{ departmentId: SE.id, ...ALL }, { departmentId: SE.id, ...ALL }])).body.code === "duplicate_department");
      check("1o unknown Department rejected (400 invalid_department)", (await put(admin, exec.id, [{ departmentId: "does-not-exist", ...ALL }])).body.code === "invalid_department");
      check("1p newly added inactive Department rejected (400 inactive_department)", (await put(admin, exec.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }, { departmentId: OFF.id, ...ALL }])).body.code === "inactive_department");
      as(admin);
      const bad = await pmRoute.PUT(req({ version: null, grants: [{ departmentId: SE.id, ...ALL, ticketView: true }] }, "PUT"), ctx(exec.id));
      check("1q unsupported relationship key rejected (400 validation_failed)", bad.status === 400 && (await bad.json()).code === "validation_failed");
      check("1r stale version rejected (409 stale_version)", (await put(admin, exec.id, [{ departmentId: SE.id, ...ALL }], "stale")).status === 409);
      check("1s rows unchanged after rejected writes", (await prisma.projectManagementDepartmentGrant.count({ where: { userId: exec.id } })) === 2);
      check("1t target user missing → 404", (await getState(admin, "no-such-user")).status === 404);

      // Different users, same Department, different configurations.
      check("1u second user gets a different configuration for Software Engineering", (await put(admin, uPBT.id, [{ departmentId: SE.id, ...ALL }])).status === 200);
      const seRows = await prisma.projectManagementDepartmentGrant.findMany({ where: { departmentId: SE.id, userId: { in: [exec.id, uPBT.id] } } });
      check("1v independent rows per user for the same Department", seRows.length === 2);

      // Update + removal + all-false = removal.
      const v1 = (await getState(admin, visOnly.id)).body.version;
      await put(admin, visOnly.id, [{ departmentId: SE.id, projectBelongsTo: true }, { departmentId: CF.id, activityBelongsTo: true }], v1);
      const upd = await put(admin, visOnly.id, [{ departmentId: SE.id, projectBelongsTo: true, projectImplementedBy: true }, { departmentId: CF.id }]);
      const vRows = await prisma.projectManagementDepartmentGrant.findMany({ where: { userId: visOnly.id } });
      check("1w update applied and all-false entry removed the Department", upd.status === 200 && vRows.length === 1 && vRows[0].departmentId === SE.id && vRows[0].viewProjectsImplementedBy);
      const actions = (await prisma.projectManagementGrantAuditEvent.findMany({ where: { userId: visOnly.id }, orderBy: { createdAt: "asc" } })).map((e) => e.action);
      check("1x audit records CREATED, UPDATED and REMOVED with before/after", actions.filter((a) => a === "CREATED").length === 2 && actions.includes("UPDATED") && actions.includes("REMOVED"));

      // Concurrency: two PUTs against the same version.
      const vc = (await getState(admin, visOnly.id)).body.version;
      as(admin);
      const [c1, c2] = await Promise.all([
        pmRoute.PUT(req({ version: vc, grants: [{ departmentId: SE.id, ...ALL }, { departmentId: ITI.id, ...NONE, projectBelongsTo: true }] }, "PUT"), ctx(visOnly.id)),
        pmRoute.PUT(req({ version: vc, grants: [{ departmentId: SE.id, ...ALL }, { departmentId: ACC.id, ...NONE, projectBelongsTo: true }] }, "PUT"), ctx(visOnly.id)),
      ]);
      const codes = [c1.status, c2.status].sort();
      check("1y concurrent updates: exactly one wins, the other gets 409", codes[0] === 200 && codes[1] === 409, String(codes));
      const cRows = await prisma.projectManagementDepartmentGrant.findMany({ where: { userId: visOnly.id } });
      check("1z no duplicate rows, no silent merge of the loser", cRows.length === 2 && new Set(cRows.map((r) => r.departmentId)).size === 2);
      await put(admin, visOnly.id, []);
      check("1aa empty grant list removes everything", (await prisma.projectManagementDepartmentGrant.count({ where: { userId: visOnly.id } })) === 0);

      check("1ab roles / role permissions unchanged by grant management", (await rolePermFingerprint()) === roleFpBefore);
      check("1ac users' role / custom role / active state unchanged", (await usersFingerprint()) === usersFpBefore);
      check("1ad no notifications generated by grant assignment", (await prisma.notification.count({ where: { userId: { in: ids.users } } })) === notifBefore);
    }

    // ═══ 18.2 Permission combinations ═══
    console.log("\n18.2 Permission combinations");
    {
      for (const u of [uPIB, uABT, uAIB]) await put(admin, u.id, [{ departmentId: SE.id, ...ALL }]);
      check("2a project.view.belongsTo only: Projects owned by SE (P3), not implemented-by SE (P1)", sameSet(await visibleProjects(uPBT), [P3.id]) && (await visibleActivities(uPBT)).length === 0);
      check("2b project.view.implementedBy only: P1 (implemented by SE), not P3", sameSet(await visibleProjects(uPIB), [P1.id]) && (await visibleActivities(uPIB)).length === 0, JSON.stringify({ p: await visibleProjects(uPIB), a: await visibleActivities(uPIB), P1: P1.id }));
      check("2c activity.view.belongsTo only: A3 + A9 (owned by SE), not A1", sameSet(await visibleActivities(uABT), [A3.id, A9.id]) && (await visibleProjects(uABT)).length === 0);
      check("2d activity.view.implementedBy only: A1 + A9 (implemented by SE), not A3", sameSet(await visibleActivities(uAIB), [A1.id, A9.id]) && (await visibleProjects(uAIB)).length === 0);
      await put(admin, permNoGrant.id, []);
      check("2e permission without any Department grant: nothing", (await visibleProjects(permNoGrant)).length === 0);
      await put(admin, noPerm.id, [{ departmentId: SE.id, ...ALL }]);
      check("2f Department grant without the permission: nothing", (await visibleProjects(noPerm)).length === 0 && (await visibleActivities(noPerm)).length === 0);
      const npState = (await getState(admin, noPerm.id)).body;
      check("2g admin UI reports the grant as configured but not effective", npState.grants?.[0] && !npState.grants[0].effective.projectBelongsTo && npState.grants[0].projectBelongsTo === true);
      await put(admin, visOnly.id, [{ departmentId: SE.id, projectImplementedBy: true }]);
      check("2h matching Department but wrong relationship (implementedBy grant, owned-by project P3): denied", !(await visibleProjects(visOnly)).includes(P3.id) && (await visibleProjects(visOnly)).includes(P1.id));
      await put(admin, visOnly.id, [{ departmentId: DA.id, projectImplementedBy: true }]);
      check("2i several implementing Departments: one granted one is enough (P9 implemented by ITI + DA)", (await visibleProjects(visOnly)).includes(P9.id));
      await put(admin, visOnly.id, [{ departmentId: SE.id, ...ALL }]);
      check("2j same-named Department in another Company is not covered (P7/A8)", !(await visibleProjects(visOnly)).includes(P7.id) && !(await visibleActivities(visOnly)).includes(A8.id));
      check("2k sibling Departments of the same Company are not covered (CF / ITI-only records)", !(await visibleProjects(visOnly)).includes(P5.id) && !(await visibleActivities(visOnly)).includes(A5.id));
      await put(admin, disabledUser.id, [{ departmentId: SE.id, ...ALL }]);
      await prisma.user.update({ where: { id: disabledUser.id }, data: { isActive: false } });
      check("2l disabled user: grants give nothing", (await visibleProjects(disabledUser)).length === 0);
      await put(admin, disabledRoleUser.id, [{ departmentId: SE.id, ...ALL }]);
      check("2m role active: grants effective", (await visibleProjects(disabledRoleUser)).length > 0);
      await prisma.customRole.update({ where: { id: disabledRoleRole.id }, data: { isActive: false } });
      check("2n role disabled: grants no longer effective", (await visibleProjects(disabledRoleUser)).length === 0);
      // Grant whose Department later becomes inactive.
      await put(admin, uPIB.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }]);
      await prisma.department.update({ where: { id: DA.id }, data: { isActive: false } });
      const pibState = (await getState(admin, uPIB.id)).body;
      check("2o grant on a since-deactivated Department is kept but not effective", !(await visibleProjects(uPIB)).includes(P2.id) && pibState.grants?.some((g: any) => g.departmentId === DA.id && g.departmentActive === false && !g.effective.projectImplementedBy), JSON.stringify({ v: await visibleProjects(uPIB), g: pibState.grants ?? pibState }).slice(0, 600));
      await prisma.department.update({ where: { id: DA.id }, data: { isActive: true } });
    }

    // ═══ 18.3 Executive scenario ═══
    console.log("\n18.3 Executive scenario");
    {
      as(exec);
      check("3a executive has no memberships and no scope-all", (await membershipCount(exec.id)) === 0);
      check("3b exact Project population (P1 P2 P3 P4 P9)", sameSet(await visibleProjects(exec), EXPECTED_PROJECTS), JSON.stringify(await visibleProjects(exec)));
      check("3c exact Activity population (A1 A3 A4 A6 A9)", sameSet(await visibleActivities(exec), EXPECTED_ACTIVITIES), JSON.stringify(await visibleActivities(exec)));
      const listQ = await buildProjectListQuery(exec.id, exec.role, undefined, {});
      const listRows = !listQ.denied ? (await prisma.project.findMany({ where: { AND: [listQ.where, { id: { in: myProjects } }] }, select: { id: true } })).map((p) => p.id) : [];
      check("3d All Projects list query = the authorized population", sameSet(listRows, EXPECTED_PROJECTS));
      const nav = await getNavVisibilityFlags(exec.id, exec.role, exec.customRoleId);
      check("3e navigation: Projects, Activities and both Gantts visible; no create flags", nav.canViewProjects && nav.canViewActivities && nav.canViewProjectGantt && nav.canViewActivityGantt && !nav.canCreateProjects && !nav.canCreateActivities);
      for (const p of [P1, P2, P3, P4, P9]) check(`3f GET /api/projects/${p.title.split(" ")[1]} → 200`, (await status(projectRoute.GET(req(undefined, "GET"), ctx(p.id)))) === 200);
      for (const p of [P5, P6, P7]) check(`3g GET /api/projects/${p.title.split(" ")[1]} → 403`, (await status(projectRoute.GET(req(undefined, "GET"), ctx(p.id)))) === 403);
      for (const a of [A1, A3, A4, A6, A9]) check(`3h GET /api/activities/${a.title.split(" ")[1]} → 200`, (await status(activityRoute.GET(req(undefined, "GET"), ctx(a.id)))) === 200);
      for (const a of [A2, A5, A7, A8]) check(`3i GET /api/activities/${a.title.split(" ")[1]} → 403`, (await status(activityRoute.GET(req(undefined, "GET"), ctx(a.id)))) === 403);
      check("3j Project notes / export readable for a granted Project", (await status(projectNotes.GET(req(undefined, "GET"), ctx(P1.id)))) === 200 && (await status(projectExport.GET(req(undefined, "GET"), ctx(P1.id)))) === 200);
      check("3k Project export refused for a hidden Project", (await status(projectExport.GET(req(undefined, "GET"), ctx(P6.id)))) === 403);
      check("3l Activity notes readable / hidden accordingly", (await status(activityNotes.GET(req(undefined, "GET"), ctx(A1.id)))) === 200 && (await status(activityNotes.GET(req(undefined, "GET"), ctx(A2.id)))) === 403);
      check("3m Tickets of a granted Department stay invisible", !(await canViewTicket(exec.id, exec.role, { departmentId: SE.id, subDepartmentId: null, requesterId: other.id, assignedAgentId: null, shareWithDepartment: true, shareWithSubDepartment: false, sharedWithDepartmentId: null })));
      const pr = await prisma.projectRequest.create({ data: { title: `PMV Req ${RUN_ID}`, departmentId: SE.id, requesterId: other.id, approverId: admin.id, status: "APPROVED", approvedAt: new Date("2026-11-01T10:00:00Z"), source: "STANDARD" } as any });
      ids.requests.push(pr.id);
      check("3n Project Requests of a granted Department stay invisible", !(await canViewProjectRequest(exec.id, exec.role, exec.customRoleId, pr)));

      // Gantt (requires gantt.view; exec holds it).
      const gscope = await resolveProjectGanttScope(exec.id, exec.role, "all", { departmentId: null, isAllSelected: false } as any);
      check("3o Project Gantt opens without any workspace (authorized union)", gscope.kind === "ok");
      if (gscope.kind === "ok") {
        const { projectWhere, activityWhere } = buildProjectGanttWhere(gscope.scopeWhere, parseProjectGanttFilters({}), gscope.activityScopeWhere);
        const gp = await prisma.project.findMany({ where: { AND: [projectWhere, { id: { in: myProjects } }] }, select: { id: true, activities: { where: activityWhere ?? {}, select: { id: true } } } });
        check("3p Project Gantt rows = authorized Projects", sameSet(gp.map((p) => p.id), EXPECTED_PROJECTS));
        const bars = gp.flatMap((p) => p.activities.map((a) => a.id));
        check("3q Project Gantt nested bars only for authorized Activities (A2/A7 hidden)", !bars.includes(A2.id) && !bars.includes(A7.id) && bars.includes(A1.id));
        const opts = await getProjectGanttFilterOptions(exec.id, exec.role, gscope.scopeWhere, undefined, undefined, gscope.activityScopeWhere);
        check("3r Gantt Department filter offers exactly the granted Departments", sameSet(opts.departments.map((d) => d.id), [SE.id, DA.id]));
        check("3s Gantt Project filter options only authorized Projects", opts.projects.filter((p) => myProjects.includes(p.id)).every((p) => EXPECTED_PROJECTS.includes(p.id)));
      }
      const forged = await resolveProjectGanttScope(exec.id, exec.role, CF.id, { departmentId: null, isAllSelected: false } as any);
      check("3t forged Gantt Department (not granted) → denied", forged.kind === "denied");
      check("3u Gantt page requires gantt.view (visOnly has none → redirect)", await (async () => { as(visOnly); return redirects(() => ProjectGanttPage({ searchParams: Promise.resolve({}) })); })());
      as(exec);

      // Resource Planning (requires resourcePlanning.view).
      const rp = await getResourcePlanningData({ userId: exec.id, role: exec.role, customRoleId: exec.customRoleId }, { departmentId: SE.id, rangeStart: new Date("2027-01-01"), rangeEnd: new Date("2027-01-31"), includeEligible: true });
      check("3v Resource Planning board for a granted Department opens read-only", !rp.denied && rp.readOnlyGrant === true);
      if (!rp.denied) {
        const evIds = [...rp.events, ...rp.unscheduled].map((e) => e.id);
        check("3w board events = authorized Activities implemented by SE (A1, A9)", sameSet(evIds.filter((id) => myActivities.includes(id)), [A1.id, A9.id]));
        check("3x no eligible / out-of-office-only rows on a grant board", rp.resources.every((r) => r.isParticipant && !r.isOutOfOfficeOnly));
      }
      const rpCF = await getResourcePlanningData({ userId: exec.id, role: exec.role, customRoleId: exec.customRoleId }, { departmentId: CF.id, rangeStart: new Date("2027-01-01"), rangeEnd: new Date("2027-01-31") });
      check("3y Resource Planning for a non-granted Department → denied", rpCF.denied);
      const rpNoModule = await getResourcePlanningData({ userId: visOnly.id, role: visOnly.role, customRoleId: visOnly.customRoleId }, { departmentId: SE.id, rangeStart: new Date("2027-01-01"), rangeEnd: new Date("2027-01-31") });
      check("3z Resource Planning still requires resourcePlanning.view", rpNoModule.denied);

      // Expand + revoke.
      const v = (await getState(admin, exec.id)).body.version;
      await put(admin, exec.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }, { departmentId: CF.id, ...ALL }], v);
      as(exec);
      check("3aa additional Department granted → its records become visible (P5, A5)", (await visibleProjects(exec)).includes(P5.id) && (await visibleActivities(exec)).includes(A5.id) && (await status(projectRoute.GET(req(undefined, "GET"), ctx(P5.id)))) === 200);
      await put(admin, exec.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }]);
      as(exec);
      check("3ab grant removed → visibility revoked immediately (API 403, list)", !(await visibleProjects(exec)).includes(P5.id) && (await status(projectRoute.GET(req(undefined, "GET"), ctx(P5.id)))) === 403);
    }

    // ═══ 18.4 Parent / child ═══
    console.log("\n18.4 Parent and child visibility");
    {
      as(exec);
      const p1 = await (await projectRoute.GET(req(undefined, "GET"), ctx(P1.id))).json();
      const p1Acts = (p1.activities ?? []).map((a: any) => a.id);
      check("4a visible Project with partial Activities: only A1 in the raw payload", p1Acts.includes(A1.id) && !p1Acts.includes(A2.id));
      check("4b Project-wide cost rollup withheld when Activities are hidden", p1.financialsRestricted === true && p1.estimatedCost === null);
      const p3 = await (await projectRoute.GET(req(undefined, "GET"), ctx(P3.id))).json();
      check("4c visible Project with no visible Activities: empty Activity list", (p3.activities ?? []).length === 0);
      const p2 = await (await projectRoute.GET(req(undefined, "GET"), ctx(P2.id))).json();
      check("4d visible Project with every Activity visible: full list", sameSet((p2.activities ?? []).map((a: any) => a.id), [A4.id, A9.id]));
      const a3 = await (await activityRoute.GET(req(undefined, "GET"), ctx(A3.id))).json();
      check("4e visible Activity with hidden parent: neutral 'Restricted project' label", a3.project?.restricted === true && a3.project.title === pm.RESTRICTED_PROJECT_TITLE && !JSON.stringify(a3.project).includes("P6"));
      check("4f hidden parent metadata (request link) not exposed", a3.project?.projectRequestId === null);
      check("4g parent Project stays inaccessible from the Activity", (await status(projectRoute.GET(req(undefined, "GET"), ctx(P6.id)))) === 403);
      const restricted = await pm.restrictedProjectActivityIds(exec.id, exec.role, [{ id: A3.id, projectId: P6.id }, { id: A1.id, projectId: P1.id }]);
      check("4h list/Gantt masking: A3 restricted, A1 (readable parent) not", restricted.has(A3.id) && !restricted.has(A1.id));
      const a1 = await (await activityRoute.GET(req(undefined, "GET"), ctx(A1.id))).json();
      check("4i Activity with readable parent keeps the real Project title", a1.project?.title === P1.title && !a1.project?.restricted);
      check("4j grant-only Activity payload flags read-only and no edit/delete rights", a1.readOnlyViaGrant === true && a1.canEditActivity === false && a1.canDeleteActivity === false);
    }

    // ═══ 18.5 Read-only protection ═══
    console.log("\n18.5 Read-only protection");
    {
      await put(admin, exec2.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }]);
      as(exec2); // holds project.edit / activity.edit / activity.create / deletes in CF
      check("5a grant-only Project: PATCH refused", (await status(projectRoute.PATCH(req({ title: "hacked" }, "PATCH"), ctx(P3.id)))) === 403);
      check("5b grant-only Project: DELETE refused", (await status(projectRoute.DELETE(req(undefined, "DELETE"), ctx(P3.id)))) === 403);
      check("5c grant-only Project: status change refused", (await status(projectRoute.PATCH(req({ status: "COMPLETED" }, "PATCH"), ctx(P1.id)))) === 403);
      check("5d grant-only Project: department transfer refused", (await status(projectRoute.PATCH(req({ departmentId: CF.id }, "PATCH"), ctx(P1.id)))) === 403);
      const ccreate = await canCreateActivityInProject(exec2.id, exec2.role, exec2.customRoleId, { id: P1.id, departmentId: P1.departmentId, projectRequestId: null });
      check("5e canCreateActivityInProject denies a grant-only Project despite activity.create in CF", !ccreate.ok && ccreate.denied === "project_access");
      const before = await prisma.projectActivity.count({ where: { projectId: P1.id } });
      const cr = await activitiesRoute.POST(req({ title: `PMV forged ${RUN_ID}`, projectId: P1.id, taskTypeId: taskType.id, taskSubTypeId: taskSubType.id, implementationWorkspaces: [{ departmentId: CF.id }], expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-08" }));
      const crBody = await cr.clone().json().catch(() => ({}));
      if (cr.status === 201 && crBody.id) ids.activities.push(crBody.id);
      check("5f forged POST /api/activities into a grant-only Project → 403, nothing created", cr.status === 403 && (await prisma.projectActivity.count({ where: { projectId: P1.id } })) === before, `status=${cr.status}`);
      check("5g grant-only Activity: PATCH (dates) refused", (await status(activityRoute.PATCH(req({ startDate: "2027-02-01", dueDate: "2027-02-05" }, "PATCH"), ctx(A1.id)))) === 403);
      check("5h grant-only Activity: status change refused", (await status(activityRoute.PATCH(req({ status: "COMPLETED" }, "PATCH"), ctx(A1.id)))) === 403);
      check("5i grant-only Activity: assignment / owner change refused", (await status(activityRoute.PATCH(req({ assignedUserIds: [exec2.id], ownerId: exec2.id }, "PATCH"), ctx(A1.id)))) === 403);
      check("5j grant-only Activity: DELETE refused", (await status(activityRoute.DELETE(req(undefined, "DELETE"), ctx(A1.id)))) === 403);
      check("5k grant-only Project: note creation refused", (await status(projectNotes.POST(req({ content: "x" }), ctx(P1.id)))) === 403);
      check("5l grant-only Activity: note creation refused", (await status(activityNotes.POST(req({ content: "x" }), ctx(A1.id)))) === 403);
      check("5m grant-only Project / Activity: related link creation refused", (await status(projectLinks.POST(req({ url: "https://example.com", title: "x" }), ctx(P1.id)))) === 403 && (await status(activityLinks.POST(req({ url: "https://example.com", title: "x" }), ctx(A1.id)))) === 403);
      check("5n grant-only Project: Activity reorder refused", (await status(projectOrder.PATCH(req({ activityIds: [A1.id] }, "PATCH"), ctx(P1.id)))) === 403);
      check("5o grant-only Activities: dependency creation refused", (await status(dependencies.POST(req({ predecessorId: A1.id, successorId: A9.id })))) === 403);
      check("5p ticket linking to a grant-only Project / Activity refused (link-target check)", !(await canViewTicketLinkTargets({ userId: exec2.id, role: exec2.role, customRoleId: exec2.customRoleId }, P1.id, null)) && !(await canViewTicketLinkTargets({ userId: exec2.id, role: exec2.role, customRoleId: exec2.customRoleId }, null, A1.id)));
      check("5q mention eligibility unchanged (operational activityAccess still false)", !(await activityAccess({ userId: exec2.id, role: exec2.role, customRoleId: exec2.customRoleId }, A1, "activity.view")));
      // Independent operational rights keep working.
      check("5r independent operational access (CF): PATCH own-Department Activity allowed", (await status(activityRoute.PATCH(req({ title: `PMV A5 renamed ${RUN_ID}` }, "PATCH"), ctx(A5.id)))) === 200);
      check("5s independent operational access: canCreateActivityInProject for a CF Project allowed", (await canCreateActivityInProject(exec2.id, exec2.role, exec2.customRoleId, { id: P5.id, departmentId: CF.id, projectRequestId: null })).ok);
      await put(admin, exec2.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }, { departmentId: CF.id, ...ALL }]);
      as(exec2);
      check("5t grant + independent operational access: creation still allowed", (await canCreateActivityInProject(exec2.id, exec2.role, exec2.customRoleId, { id: P5.id, departmentId: CF.id, projectRequestId: null })).ok);
      check("5u Project data unchanged after refused writes", (await prisma.project.findUniqueOrThrow({ where: { id: P1.id } })).title === P1.title && (await prisma.project.findUniqueOrThrow({ where: { id: P3.id } })).title === P3.title);
      check("5v Activity A1 unchanged after refused writes", JSON.stringify(await prisma.projectActivity.findUniqueOrThrow({ where: { id: A1.id }, select: { title: true, status: true, startDate: true, dueDate: true, ownerId: true } })) === JSON.stringify({ title: A1.title, status: A1.status, startDate: A1.startDate, dueDate: A1.dueDate, ownerId: A1.ownerId }));
    }

    // ═══ 18.6 Existing authorization regression ═══
    console.log("\n18.6 Existing authorization");
    {
      check("6a existing Department member keeps access (Accounting member → P6)", await hasProjectViewAccess(accMember.id, accMember.role, null, { id: P6.id, departmentId: ACC.id, projectRequestId: null }));
      check("6b existing member's list population unchanged by the feature (no grants)", sameSet((await visibleProjects(accMember)), [P1.id, P4.id, P6.id, P9.id]));
      check("6c Administrator sees everything", sameSet(await visibleProjects(admin), myProjects));
      check("6d Director sees everything", sameSet(await visibleProjects(director), myProjects));
      check("6e Administrator / Director get no grant overlay (view-all)", (await pm.getEffectivePmVisibility(admin.id, admin.role)).projectBelongsTo.length === 0);
      check("6f assignee relationship unaffected (accMember assigned to A1 sees it)", (await visibleActivities(accMember)).includes(A1.id));
    }

    // ═══ 18.7 Filters, search, dashboard, revocation ═══
    console.log("\n18.7 Filters, search, reports");
    {
      const dq = await buildProjectListQuery(exec.id, exec.role, SE.id, {});
      const dRows = !dq.denied ? (await prisma.project.findMany({ where: { AND: [dq.where, { id: { in: myProjects } }] }, select: { id: true } })).map((p) => p.id) : ["denied"];
      check("7a 'Implemented by' filter = granted Department narrows (SE → P1, P3)", sameSet(dRows, [P1.id, P3.id]));
      check("7b forged 'Implemented by' Department outside grants → denied", (await buildProjectListQuery(exec.id, exec.role, CF.id, {})).denied === true);
      check("7c forged 'Belongs to' Department outside grants → denied", (await buildProjectListQuery(exec.id, exec.role, undefined, { belongsToDepartmentId: CF.id })).denied === true);
      const btq = await buildProjectListQuery(exec.id, exec.role, undefined, { belongsToDepartmentId: SE.id });
      const btRows = !btq.denied ? (await prisma.project.findMany({ where: { AND: [btq.where, { id: { in: myProjects } }] }, select: { id: true } })).map((p) => p.id) : ["denied"];
      check("7d granted 'Belongs to' filter narrows (SE → P3)", sameSet(btRows, [P3.id]));
      const opts = await pm.withGrantedDepartmentOptions([], exec.id, exec.role, "project");
      check("7e Department filter options include the granted Departments, Company-qualified", sameSet(opts.map((o) => o.id), [SE.id, DA.id]) && opts.every((o) => o.companyName === coA.name));
      as(exec);
      const search = await (await paletteSearch(req(undefined, "GET", `http://localhost/api/command-palette/search?q=${encodeURIComponent(`PMV P`)}`))).json();
      const found = JSON.stringify(search);
      check("7f command-palette search returns granted Projects only", found.includes(P1.id) && !found.includes(P5.id) && !found.includes(P6.id) && !found.includes(P7.id));
      const dash = await getProjectsDashboardData(exec.id, exec.role, undefined);
      check("7g Projects dashboard is computed over the authorized read scope", !("denied" in dash));
      const aq = await pm.buildActivityReadListWhere(exec.id, exec.role, undefined, { grantDepartmentFilter: DA.id });
      const aRows = "denied" in aq ? ["denied"] : (await prisma.projectActivity.findMany({ where: { AND: [aq as any, { id: { in: myActivities } }] }, select: { id: true } })).map((a) => a.id);
      check("7h Activity Department filter narrows grants (DA → A4, A6)", sameSet(aRows, [A4.id, A6.id]));
      // Regression (owner acceptance): a MEMBER (CF) with grants (SE, DA) whose
      // header workspace is CF — the header can never select a grant-only
      // Department, so it must not narrow the grant half of the default
      // Project Gantt or the Projects dashboard.
      await put(admin, exec2.id, [{ departmentId: SE.id, ...ALL }, { departmentId: DA.id, ...ALL }]);
      const hdr = { departmentId: CF.id, isAllSelected: false } as any;
      const g2 = await resolveProjectGanttScope(exec2.id, exec2.role, undefined, hdr);
      const g2Rows = g2.kind === "ok" ? (await prisma.project.findMany({ where: { AND: [g2.scopeWhere as any, { id: { in: myProjects } }] }, select: { id: true } })).map((p) => p.id) : [g2.kind];
      check("7k Project Gantt, header = own CF, no Department filter: granted SE/DA Projects included", g2Rows.includes(P1.id) && !g2Rows.includes(P6.id), JSON.stringify(g2Rows));
      const g2se = await resolveProjectGanttScope(exec2.id, exec2.role, SE.id, hdr);
      const g2seRows = g2se.kind === "ok" ? (await prisma.project.findMany({ where: { AND: [g2se.scopeWhere as any, { id: { in: myProjects } }] }, select: { id: true } })).map((p) => p.id) : [g2se.kind];
      check("7l Project Gantt explicit SE filter still narrows (P1, P3 only)", sameSet(g2seRows, [P1.id, P3.id]), JSON.stringify(g2seRows));
      check("7m Project Gantt forged ungranted Department still denied (ACC)", (await resolveProjectGanttScope(exec2.id, exec2.role, ACC.id, hdr)).kind === "denied");
      const d2 = await getProjectsDashboardData(exec2.id, exec2.role, CF.id);
      // Expected = header (CF) operational scope ∪ every effective grant, computed independently.
      const opCF = await buildProjectListWhere(exec2.id, exec2.role, CF.id);
      const opIds = "denied" in opCF ? [] : (await prisma.project.findMany({ where: opCF as any, select: { id: true } })).map((p) => p.id);
      const grantW = pm.projectGrantWhere(await pm.getEffectivePmVisibility(exec2.id, exec2.role), undefined);
      const grantIds = grantW ? (await prisma.project.findMany({ where: grantW as any, select: { id: true } })).map((p) => p.id) : [];
      const expected2 = new Set([...opIds, ...grantIds]);
      check("7n Projects dashboard, header = own CF: total = header scope ∪ granted Projects (P1 counted)", !("denied" in d2) && (d2 as any).totalProjects === expected2.size && grantIds.includes(P1.id) && !opIds.includes(P1.id), `total=${(d2 as any).totalProjects} expected=${expected2.size} op=${opIds.length}`);
      // Revocation of the PERMISSION (role) removes visibility even with grants in place.
      const rp = await prisma.rolePermission.findFirstOrThrow({ where: { roleKey: gExec.key, permission: { key: "project.view.implementedBy" } } });
      await prisma.rolePermission.delete({ where: { roleKey_permissionId: { roleKey: rp.roleKey, permissionId: rp.permissionId } } });
      check("7i permission revoked → matching grant no longer effective (P1 hidden, P3 still via belongsTo)", !(await visibleProjects(exec)).includes(P1.id) && (await visibleProjects(exec)).includes(P3.id));
      as(exec);
      check("7j revoked permission enforced on direct API (P1 → 403)", (await status(projectRoute.GET(req(undefined, "GET"), ctx(P1.id)))) === 403);
      await prisma.rolePermission.create({ data: { roleKey: gExec.key, permissionId: rp.permissionId } });
    }
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["dependencies", () => prisma.activityDependency.deleteMany({ where: { OR: [{ predecessorId: { in: ids.activities } }, { successorId: { in: ids.activities } }] } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["grant audit", () => prisma.projectManagementGrantAuditEvent.deleteMany({ where: { userId: { in: ids.users } } })],
      ["grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["task sub types", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.taskSubTypes } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error("Crashed:", err); process.exit(1); });
