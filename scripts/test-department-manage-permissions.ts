/**
 * Project & Activity Department management (owner-approved):
 *   project.department.manage / activity.department.manage
 *   + Activity creation with any active "Department Belongs to" / "Implemented by".
 *
 * Exercised through the real route handlers (PATCH/GET /api/projects/[id],
 * POST /api/activities, PATCH/GET /api/activities/[id], the Role permission
 * grant route) with a mocked session, verifying PERSISTED database values.
 *
 *  R  permission registration (catalogue, module, ADMIN-only default,
 *     not global-only, no scope key, independent enable/disable)
 *  P  Project Department management (legacy unchanged; new path global /
 *     Department-scoped at the persisted Departments; unrelated grant,
 *     read-only, permission-only all denied; cross-Company without
 *     destination rights; atomic mixed PATCH; unchanged values; inactive /
 *     unknown destination; migrated Project without Belongs to; Project
 *     Request origin; access recalculated / lost after reassignment)
 *  C  Activity creation (standalone + Project-linked, cross-Company, explicit
 *     Belongs to kept, defaults unchanged, no new permission needed,
 *     unauthorized denied, inactive / unknown rejected)
 *  E  Activity Department management (same matrix; parent Project, siblings
 *     and linked Tickets unchanged; business data intact)
 *
 * Fixture-only (own Companies, Departments, custom roles, users, records);
 * never touches owner roles/permissions/memberships/grants.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-department-manage-permissions.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined, getAll: () => [] }), headers: async () => new Headers() } });

const RUN_ID = Date.now();
const T = `DMP ${RUN_ID}`;
const PKEY = "project.department.manage";
const AKEY = "activity.department.manage";

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus, ActivityStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { GLOBAL_ONLY_PERMISSION_KEYS, scopeAllKeyFor } = await import("@/lib/global-scope-permissions");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activitiesRoute = await import("@/app/api/activities/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const grantRoute = await import("@/app/api/admin/roles/[id]/permissions/[permId]/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], tickets: [] as string[], roles: [] as string[], roleKeys: [] as string[], requests: [] as string[], taskTypes: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const mkUser = async (tag: string, role: any = Role.USER, customRoleId: string | null = null): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `dmp-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `DMP_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

  const as = async <R>(u: U, fn: () => Promise<R>): Promise<R> => { currentSession = { user: u }; try { return await fn(); } finally { currentSession = null; } };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const jsonReq = (url: string, method: string, body: unknown) => new NextRequest(url, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const call = async (fn: () => Promise<Response>) => { try { const r = await fn(); let body: any = null; try { body = await r.json(); } catch { /* empty */ } return { status: r.status, body }; } catch (e: any) { return { status: `threw:${e?.message ?? e}` as any, body: null }; } };
  const patchProject = (u: U, pid: string, body: unknown) => as(u, () => call(() => projectRoute.PATCH(jsonReq(`http://localhost/api/projects/${pid}`, "PATCH", body), ctx(pid))));
  const getProject = (u: U, pid: string) => as(u, () => call(() => projectRoute.GET(new NextRequest(`http://localhost/api/projects/${pid}`), ctx(pid))));
  const patchActivity = (u: U, aid: string, body: unknown) => as(u, () => call(() => activityRoute.PATCH(jsonReq(`http://localhost/api/activities/${aid}`, "PATCH", body), ctx(aid))));
  const getActivity = (u: U, aid: string) => as(u, () => call(() => activityRoute.GET(new NextRequest(`http://localhost/api/activities/${aid}`), ctx(aid))));
  const createActivity = async (u: U, body: Record<string, unknown>) => {
    const r = await as(u, () => call(() => activitiesRoute.POST(jsonReq("http://localhost/api/activities", "POST", body))));
    if (r.body?.id) ids.activities.push(r.body.id);
    return r;
  };
  const projState = async (pid: string) => {
    const p = await prisma.project.findUniqueOrThrow({ where: { id: pid }, select: { title: true, departmentId: true, subDepartmentId: true, implementationWorkspaces: { select: { departmentId: true } } } });
    return { title: p.title, departmentId: p.departmentId, subDepartmentId: p.subDepartmentId, ws: p.implementationWorkspaces.map((w) => w.departmentId).sort() };
  };
  const actState = async (aid: string) => {
    const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid }, select: { title: true, departmentId: true, projectId: true, status: true, progress: true, startDate: true, dueDate: true, expectedStartDate: true, expectedFinishDate: true, expectedDays: true, expectedDaysOverridden: true, taskTypeId: true, taskSubTypeId: true, taskSubTypeCost: true, ownerId: true, priority: true, isMilestone: true, assignedUsers: { select: { id: true } }, implementationWorkspaces: { select: { departmentId: true } } } });
    return { ...a, assignedUsers: a.assignedUsers.map((x) => x.id).sort(), ws: a.implementationWorkspaces.map((w) => w.departmentId).sort(), implementationWorkspaces: undefined };
  };
  const businessData = (s: Awaited<ReturnType<typeof actState>>) => JSON.stringify({ status: s.status, progress: s.progress, startDate: s.startDate, dueDate: s.dueDate, expectedStartDate: s.expectedStartDate, expectedFinishDate: s.expectedFinishDate, expectedDays: s.expectedDays, expectedDaysOverridden: s.expectedDaysOverridden, taskTypeId: s.taskTypeId, taskSubTypeId: s.taskSubTypeId, taskSubTypeCost: s.taskSubTypeCost?.toString() ?? null, ownerId: s.ownerId, priority: s.priority, isMilestone: s.isMilestone, assignedUsers: s.assignedUsers, projectId: s.projectId });
  const sameSet = (a: string[], b: string[]) => a.slice().sort().join(",") === b.slice().sort().join(",");

  try {
    // ── fixtures ────────────────────────────────────────────────────────────
    const coA = await prisma.company.create({ data: { name: `${T} CoA`, normalizedName: normalizeCompanyName(`${T} CoA`) } });
    const coB = await prisma.company.create({ data: { name: `${T} CoB`, normalizedName: normalizeCompanyName(`${T} CoB`) } });
    ids.companies.push(coA.id, coB.id);
    const mkDept = async (tag: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `dmp-${tag.toLowerCase()}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN", coA.id);
    const IMPL = await mkDept("IMPL", coA.id);
    const UNREL = await mkDept("UNREL", coA.id);
    const DEST = await mkDept("DEST", coB.id);
    const DEST2 = await mkDept("DEST2", coB.id);
    const INACT = await mkDept("INACT", coB.id);
    await prisma.department.update({ where: { id: INACT.id }, data: { isActive: false } });

    const EDIT_KEYS = ["project.view", "project.edit", "activity.view", "activity.edit"];
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", EDIT_KEYS);
    const dEditorP = await mkRole("D_EDITOR_P", "DEPARTMENT", [...EDIT_KEYS, PKEY]);
    const dEditorA = await mkRole("D_EDITOR_A", "DEPARTMENT", [...EDIT_KEYS, AKEY]);
    const dManageOnly = await mkRole("D_MANAGE_ONLY", "DEPARTMENT", [PKEY, AKEY]);
    const dViewerM = await mkRole("D_VIEWER_M", "DEPARTMENT", ["project.view", "activity.view", PKEY, AKEY]);
    const dCreator = await mkRole("D_CREATOR", "DEPARTMENT", ["project.view", "activity.view", "activity.create"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view", "activity.view"]);
    const gManage = await mkRole("G_MANAGE", "GLOBAL", [PKEY, AKEY]);
    const gToggle = await mkRole("G_TOGGLE", "GLOBAL", []);
    const dToggle = await mkRole("D_TOGGLE", "DEPARTMENT", []);

    const ownEd = await mkUser("ownEd"); await member(ownEd.id, OWN.id, dEditor.id);
    const implEd = await mkUser("implEd"); await member(implEd.id, IMPL.id, dEditor.id);
    const implEdP = await mkUser("implEdP"); await member(implEdP.id, IMPL.id, dEditorP.id);
    const implEdA = await mkUser("implEdA"); await member(implEdA.id, IMPL.id, dEditorA.id);
    const implEdG = await mkUser("implEdG", Role.USER, gManage.id); await member(implEdG.id, IMPL.id, dEditor.id);
    const implEdUnrel = await mkUser("implEdUnrel"); await member(implEdUnrel.id, IMPL.id, dEditor.id); await member(implEdUnrel.id, UNREL.id, dManageOnly.id);
    const viewerM = await mkUser("viewerM"); await member(viewerM.id, OWN.id, dViewerM.id);
    const manageOnly = await mkUser("manageOnly"); await member(manageOnly.id, OWN.id, dManageOnly.id);
    const creator = await mkUser("creator"); await member(creator.id, OWN.id, dCreator.id);
    const viewer = await mkUser("viewer"); await member(viewer.id, OWN.id, dViewer.id);
    const admin = await mkUser("admin", Role.ADMIN);
    const owner = await mkUser("owner");
    const taskType = await prisma.taskType.create({ data: { name: `${T} TaskType` }, select: { id: true } });
    ids.taskTypes.push(taskType.id);
    const ticketStatus = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: OWN.id, name: "Open" }, select: { id: true } });

    const mkProject = async (tag: string, departmentId: string | null, ws: string[], extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${tag}`, departmentId, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, status: ProjectStatus.IN_PROGRESS, ...extra } as any }, { workspaces: ws });
      ids.projects.push(p.id);
      return p;
    };
    const mkActivity = async (tag: string, departmentId: string | null, ws: string[], projectId: string | null = null) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${tag}`, departmentId, projectId, status: ActivityStatus.IN_PROGRESS, progress: 50, taskTypeId: taskType.id, ownerId: owner.id, startDate: new Date("2026-12-01"), dueDate: new Date("2026-12-20"), expectedStartDate: new Date("2026-12-01"), expectedFinishDate: new Date("2026-12-18"), expectedDays: 7, assignedUsers: { connect: [{ id: owner.id }] } } as any }, { workspaces: ws });
      ids.activities.push(a.id);
      return a;
    };
    const membershipCount = () => prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });
    const grantCount = () => prisma.projectManagementDepartmentGrant.count({ where: { userId: { in: ids.users } } });
    const membershipsBefore = await membershipCount();

    // ── R: permission registration ─────────────────────────────────────────
    console.log("\nR — permission registration\n");
    const perms = await prisma.permission.findMany({ where: { key: { in: [PKEY, AKEY] } }, select: { id: true, key: true, module: true, description: true } });
    const pp = perms.find((p) => p.key === PKEY);
    const ap = perms.find((p) => p.key === AKEY);
    check("R1 project.department.manage exists in module 'projects' with the approved description", pp?.module === "projects" && pp?.description === "Manage Department Belongs to and Implemented by assignments for Projects the user is authorized to edit.", JSON.stringify(pp));
    check("R2 activity.department.manage exists in module 'activities' with the approved description", ap?.module === "activities" && ap?.description === "Manage Department Belongs to and Implemented by assignments for Activities the user is authorized to edit.", JSON.stringify(ap));
    const holders = await prisma.rolePermission.findMany({ where: { permissionId: { in: perms.map((p) => p.id) }, roleKey: { notIn: ids.roleKeys } }, select: { roleKey: true } });
    check("R3 no role except ADMIN holds either key by default (built-in or custom)", holders.every((h) => h.roleKey === "ADMIN"), JSON.stringify(holders));
    check("R4 neither key is global-only (Department-scoped grants allowed) and neither has a scope key", !GLOBAL_ONLY_PERMISSION_KEYS.has(PKEY) && !GLOBAL_ONLY_PERMISSION_KEYS.has(AKEY) && scopeAllKeyFor(PKEY) === null && scopeAllKeyFor(AKEY) === null);
    const toggle = async (roleId: string, permId: string, method: "POST" | "DELETE") =>
      as(admin, () => call(() => (grantRoute as any)[method](new NextRequest(`http://localhost/api/admin/roles/${roleId}/permissions/${permId}`, { method }), { params: Promise.resolve({ id: roleId, permId }) })));
    const keysOf = async (roleKey: string) => (await prisma.rolePermission.findMany({ where: { roleKey }, select: { permission: { select: { key: true } } } })).map((r) => r.permission.key).sort();
    const t1 = await toggle(gToggle.id, pp!.id, "POST");
    check("R5 a GLOBAL role can be granted project.department.manage alone (activity key stays off)", t1.status < 300 && sameSet(await keysOf(gToggle.key), [PKEY]), `${t1.status} ${JSON.stringify(await keysOf(gToggle.key))}`);
    const t2 = await toggle(dToggle.id, ap!.id, "POST");
    check("R6 a DEPARTMENT-scoped role can be granted activity.department.manage alone", t2.status < 300 && sameSet(await keysOf(dToggle.key), [AKEY]), `${t2.status} ${JSON.stringify(await keysOf(dToggle.key))}`);
    const t3 = await toggle(gToggle.id, pp!.id, "DELETE");
    const t4 = await toggle(dToggle.id, ap!.id, "DELETE");
    check("R7 both can be disabled independently", t3.status < 300 && t4.status < 300 && (await keysOf(gToggle.key)).length === 0 && (await keysOf(dToggle.key)).length === 0, `${t3.status} ${t4.status}`);

    // ── P: Projects ────────────────────────────────────────────────────────
    console.log("\nP — Project Department management\n");
    // Owning-Department editor (legacy path) — unchanged behaviour.
    const P0 = await mkProject("P0", OWN.id, [IMPL.id]);
    let g = await getProject(ownEd, P0.id);
    check("P1 owning editor: may manage Departments (legacy), not via the new permission", g.body?.viewerCanManageProjectDepartments === true && g.body?.viewerCanManageProjectDepartmentsViaPermission === false, JSON.stringify({ m: g.body?.viewerCanManageProjectDepartments, v: g.body?.viewerCanManageProjectDepartmentsViaPermission }));
    let r = await patchProject(ownEd, P0.id, { implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST.id }] });
    check("P2 owning editor: adds a cross-Company Implemented by (legacy rule unchanged)", r.status === 200 && sameSet((await projState(P0.id)).ws, [IMPL.id, DEST.id]), String(r.status));
    r = await patchProject(ownEd, P0.id, { departmentId: DEST.id });
    check("P3 owning editor WITHOUT destination project.create: Belongs to change still 403 (legacy destination rule preserved)", r.status === 403 && (await projState(P0.id)).departmentId === OWN.id, `${r.status} ${r.body?.code}`);

    // Implementing editor without the permission.
    const P1 = await mkProject("P1", OWN.id, [IMPL.id]);
    const p1Before = await projState(P1.id);
    g = await getProject(implEd, P1.id);
    check("P4 implementing editor without permission: can edit, cannot manage Departments", g.body?.viewerCanEditProject === true && g.body?.viewerCanManageProjectDepartments === false, JSON.stringify({ e: g.body?.viewerCanEditProject, m: g.body?.viewerCanManageProjectDepartments }));
    r = await patchProject(implEd, P1.id, { departmentId: DEST.id });
    const r2 = await patchProject(implEd, P1.id, { implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST2.id }] });
    const r3 = await patchProject(implEd, P1.id, { title: `${T} P1 mixed`, departmentId: DEST.id });
    check("P5 implementing editor without permission: Belongs to / Implemented by / mixed PATCH all 403, nothing persisted", r.status === 403 && r2.status === 403 && r3.status === 403 && JSON.stringify(await projState(P1.id)) === JSON.stringify(p1Before), `${r.status} ${r2.status} ${r3.status}`);
    r = await patchProject(implEd, P1.id, { title: `${T} P1 renamed`, departmentId: OWN.id, implementationWorkspaces: [{ departmentId: IMPL.id }] });
    check("P6 unchanged protected values in an ordinary edit payload are accepted", r.status === 200 && (await projState(P1.id)).title === `${T} P1 renamed`, `${r.status} ${r.body?.error ?? ""}`);

    // Implementing editor WITH the permission (Department-scoped at an Implemented by Department).
    const P2 = await mkProject("P2", OWN.id, [IMPL.id]);
    const P2act = await mkActivity("P2 inheriting activity", OWN.id, [IMPL.id], P2.id);
    g = await getProject(implEdP, P2.id);
    check("P7 implementing editor + scoped permission: Department management via permission", g.body?.viewerCanManageProjectDepartments === true && g.body?.viewerCanManageProjectDepartmentsViaPermission === true);
    r = await patchProject(implEdP, P2.id, { title: `${T} P2 x`, departmentId: INACT.id });
    check("P8 inactive destination rejected, mixed PATCH atomic (title unchanged)", r.status >= 400 && r.status < 500 && (await projState(P2.id)).departmentId === OWN.id && (await projState(P2.id)).title === `${T} P2`, `${r.status} ${r.body?.code}`);
    r = await patchProject(implEdP, P2.id, { departmentId: "nonexistent-dept-id" });
    check("P9 unknown destination rejected", r.status >= 400 && r.status < 500 && (await projState(P2.id)).departmentId === OWN.id, `${r.status} ${r.body?.code}`);
    r = await patchProject(implEdP, P2.id, { implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: INACT.id }] });
    check("P10 adding an inactive Implemented by rejected", r.status === 400 && sameSet((await projState(P2.id)).ws, [IMPL.id]), `${r.status} ${r.body?.code}`);
    r = await patchProject(implEdP, P2.id, { title: `${T} P2 moved`, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST2.id }] });
    let s = await projState(P2.id);
    check("P11 cross-Company Belongs to + Implemented by change WITHOUT destination membership / project.create / scope.all: 200, persisted", r.status === 200 && s.departmentId === DEST.id && sameSet(s.ws, [IMPL.id, DEST2.id]) && s.title === `${T} P2 moved`, `${r.status} ${r.body?.error ?? ""} ${JSON.stringify(s)}`);
    check("P12 existing reassignment behaviour preserved: the inheriting Activity followed the Project", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: P2act.id }, select: { departmentId: true } })).departmentId === DEST.id);
    const audits = await prisma.workspaceAssignmentAuditEvent.findMany({ where: { entityId: P2.id }, select: { action: true } });
    check("P13 audited (BUSINESS_DEPARTMENT_CHANGED + WORKSPACE_ADDED)", audits.some((a) => a.action === "BUSINESS_DEPARTMENT_CHANGED") && audits.some((a) => a.action === "WORKSPACE_ADDED"), JSON.stringify(audits));
    g = await getProject(implEdP, P2.id);
    check("P14 access recalculated: still editable through the persisted Implemented by (IMPL)", g.body?.viewerCanEditProject === true && g.body?.viewerCanManageProjectDepartments === true);
    r = await patchProject(implEdP, P2.id, { implementationWorkspaces: [{ departmentId: DEST2.id }] });
    s = await projState(P2.id);
    check("P15 replace Implemented by (remove the user's own Department) via permission: 200", r.status === 200 && sameSet(s.ws, [DEST2.id]), `${r.status} ${r.body?.error ?? ""}`);
    g = await getProject(implEdP, P2.id);
    r = await patchProject(implEdP, P2.id, { title: `${T} P2 after loss` });
    check("P16 only authorization path removed → access lost (GET denied, PATCH 403)", g.status === 403 && r.status === 403, `${g.status} ${r.status}`);

    // Global grant.
    const P3 = await mkProject("P3", OWN.id, [IMPL.id]);
    r = await patchProject(implEdG, P3.id, { departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST2.id }, { departmentId: IMPL.id }] });
    s = await projState(P3.id);
    check("P17 GLOBAL project.department.manage + implementing edit: cross-Company change 200", r.status === 200 && s.departmentId === DEST.id && sameSet(s.ws, [IMPL.id, DEST2.id]), `${r.status} ${r.body?.error ?? ""}`);

    // Unrelated / read-only / permission-only.
    const P4 = await mkProject("P4", OWN.id, [IMPL.id]);
    const p4Before = JSON.stringify(await projState(P4.id));
    const ru = await patchProject(implEdUnrel, P4.id, { departmentId: DEST.id });
    const ru2 = await patchProject(implEdUnrel, P4.id, { implementationWorkspaces: [{ departmentId: DEST.id }] });
    check("P18 permission held only in an UNRELATED Department: 403", ru.status === 403 && ru2.status === 403 && JSON.stringify(await projState(P4.id)) === p4Before, `${ru.status} ${ru2.status}`);
    const rv = await patchProject(viewerM, P4.id, { departmentId: DEST.id });
    const gv = await getProject(viewerM, P4.id);
    check("P19 read-only user WITH the permission (owning Department): 403, no Department management offered", rv.status === 403 && gv.body?.viewerCanManageProjectDepartments === false && JSON.stringify(await projState(P4.id)) === p4Before, `${rv.status} ${gv.body?.viewerCanManageProjectDepartments}`);
    const rm = await patchProject(manageOnly, P4.id, { departmentId: DEST.id });
    const gm = await getProject(manageOnly, P4.id);
    check("P20 the permission alone grants no read or edit (GET 403, PATCH 403)", rm.status === 403 && gm.status === 403 && JSON.stringify(await projState(P4.id)) === p4Before, `${rm.status} ${gm.status}`);

    // Migrated Project without Belongs to; Project Request origin.
    const P5 = await mkProject("P5 migrated", null, [IMPL.id]);
    r = await patchProject(implEdP, P5.id, { departmentId: DEST.id });
    check("P21 historically migrated Project with no Belongs to: assigned via permission", r.status === 200 && (await projState(P5.id)).departmentId === DEST.id, `${r.status} ${r.body?.error ?? ""}`);
    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: owner.id, approverId: owner.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const P6 = await mkProject("P6 request-origin", OWN.id, [IMPL.id], { projectRequestId: request.id });
    r = await patchProject(implEdP, P6.id, { departmentId: DEST.id, implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST2.id }] });
    s = await projState(P6.id);
    check("P22 Project Request-origin Project: Departments changed via permission", r.status === 200 && s.departmentId === DEST.id && sameSet(s.ws, [IMPL.id, DEST2.id]), `${r.status} ${r.body?.error ?? ""}`);

    // Revocation of the permission itself.
    const P7 = await mkProject("P7", OWN.id, [IMPL.id]);
    const revokedRole = await mkRole("D_EDITOR_P_REVOKE", "DEPARTMENT", [...EDIT_KEYS, PKEY]);
    const revUser = await mkUser("revUser"); await member(revUser.id, IMPL.id, revokedRole.id);
    check("P23 before revocation: may manage Departments", (await getProject(revUser, P7.id)).body?.viewerCanManageProjectDepartments === true);
    await toggle(revokedRole.id, pp!.id, "DELETE");
    r = await patchProject(revUser, P7.id, { departmentId: DEST.id });
    check("P24 permission revoked: Department change 403, ordinary editing kept", r.status === 403 && (await getProject(revUser, P7.id)).body?.viewerCanEditProject === true && (await projState(P7.id)).departmentId === OWN.id, String(r.status));

    // ── C: Activity creation ──────────────────────────────────────────────
    console.log("\nC — Activity creation\n");
    const base = { taskTypeId: taskType.id, status: "TODO", priority: "MEDIUM", assignedUserIds: [] as string[] };
    let c = await createActivity(creator, { ...base, title: `${T} C1 standalone cross-company`, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST2.id }, { departmentId: IMPL.id }] });
    let ca = c.body?.id ? await actState(c.body.id) : null;
    check("C1 standalone: any active cross-Company Belongs to + Implemented by, no destination rights, no new permission", c.status === 201 && ca?.departmentId === DEST.id && sameSet(ca!.ws, [DEST2.id, IMPL.id]), `${c.status} ${c.body?.error ?? ""}`);
    c = await createActivity(creator, { ...base, title: `${T} C2 standalone own`, departmentId: OWN.id, implementationWorkspaces: [{ departmentId: OWN.id }] });
    check("C2 standalone in the user's own Department: unchanged", c.status === 201 && (await actState(c.body.id)).departmentId === OWN.id, `${c.status}`);
    const PC = await mkProject("PC parent", OWN.id, [OWN.id]);
    const pcBefore = JSON.stringify(await projState(PC.id));
    c = await createActivity(creator, { ...base, title: `${T} C3 project default`, projectId: PC.id, implementationWorkspaces: [{ departmentId: OWN.id }] });
    check("C3 from a Project without an explicit Belongs to: inherits the Project's (default unchanged)", c.status === 201 && (await actState(c.body.id)).departmentId === OWN.id, `${c.status} ${c.body?.error ?? ""}`);
    c = await createActivity(creator, { ...base, title: `${T} C4 project explicit`, projectId: PC.id, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST2.id }] });
    ca = c.body?.id ? await actState(c.body.id) : null;
    check("C4 from a Project with an explicit different cross-Company Belongs to: persisted as selected", c.status === 201 && ca?.departmentId === DEST.id && ca?.projectId === PC.id && sameSet(ca!.ws, [DEST2.id]), `${c.status} ${c.body?.error ?? ""}`);
    check("C5 the parent Project is not modified by Activity creation", JSON.stringify(await projState(PC.id)) === pcBefore);
    c = await createActivity(creator, { ...base, title: `${T} C6 inactive`, departmentId: INACT.id, implementationWorkspaces: [{ departmentId: OWN.id }] });
    const c6b = await createActivity(creator, { ...base, title: `${T} C6 inactive project`, projectId: PC.id, departmentId: INACT.id, implementationWorkspaces: [{ departmentId: OWN.id }] });
    const c6c = await createActivity(creator, { ...base, title: `${T} C6 unknown`, departmentId: "nonexistent-dept-id", implementationWorkspaces: [{ departmentId: OWN.id }] });
    const c6d = await createActivity(creator, { ...base, title: `${T} C6 inactive impl`, departmentId: OWN.id, implementationWorkspaces: [{ departmentId: INACT.id }] });
    check("C6 inactive / unknown Belongs to and inactive Implemented by rejected", [c.status, c6b.status, c6c.status, c6d.status].every((x) => typeof x === "number" && x >= 400 && x < 500), `${c.status} ${c6b.status} ${c6c.status} ${c6d.status}`);
    c = await createActivity(viewer, { ...base, title: `${T} C7 no create`, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST.id }] });
    const c7b = await createActivity(viewer, { ...base, title: `${T} C7 no create project`, projectId: PC.id, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST.id }] });
    const c7c = await createActivity(manageOnly, { ...base, title: `${T} C7 manage only`, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST.id }] });
    check("C7 without activity.create (incl. holding only the department.manage keys): creation denied", c.status === 403 && c7b.status === 403 && c7c.status === 403, `${c.status} ${c7b.status} ${c7c.status}`);
    const PX = await mkProject("PX inaccessible", UNREL.id, [UNREL.id]);
    c = await createActivity(creator, { ...base, title: `${T} C8 no project access`, projectId: PX.id, departmentId: OWN.id, implementationWorkspaces: [{ departmentId: OWN.id }] });
    check("C8 Project-linked creation still needs access to the Project", c.status === 403, `${c.status}`);

    // ── E: Activity Department management ─────────────────────────────────
    console.log("\nE — Activity Department management\n");
    const PE = await mkProject("PE parent", OWN.id, [OWN.id, IMPL.id]);
    const AE = await mkActivity("AE project activity", OWN.id, [IMPL.id], PE.id);
    const AS = await mkActivity("AS sibling", OWN.id, [IMPL.id], PE.id);
    const ticket = await prisma.ticket.create({ data: { title: `${T} linked ticket`, description: "d", requesterId: owner.id, departmentId: OWN.id, statusId: ticketStatus.id, projectId: PE.id, activityId: AE.id } as any });
    ids.tickets.push(ticket.id);
    const peBefore = JSON.stringify(await projState(PE.id));
    const asBefore = JSON.stringify(await actState(AS.id));
    const ticketState = async () => JSON.stringify(await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id }, select: { departmentId: true, projectId: true, activityId: true, statusId: true } }));
    const ticketBefore = await ticketState();
    const aeBefore = await actState(AE.id);

    let ga = await getActivity(implEd, AE.id);
    check("E1 editor without permission: Project Activity Belongs to / Implemented by not offered", ga.body?.viewerCanChangeActivityBelongsTo === false && ga.body?.viewerCanChangeActivityImplementedBy === false && ga.body?.canEditActivity === true, JSON.stringify({ b: ga.body?.viewerCanChangeActivityBelongsTo, i: ga.body?.viewerCanChangeActivityImplementedBy }));
    let ra = await patchActivity(implEd, AE.id, { departmentId: DEST.id });
    const ra2 = await patchActivity(implEd, AE.id, { implementationWorkspaces: [{ departmentId: DEST2.id }] });
    const ra3 = await patchActivity(implEd, AE.id, { title: `${T} AE mixed`, implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST2.id }] });
    check("E2 editor without permission: Belongs to 400 (legacy rule), Implemented by 403, mixed PATCH 403 atomic", ra.status === 400 && ra2.status === 403 && ra3.status === 403 && JSON.stringify(await actState(AE.id)) === JSON.stringify(aeBefore), `${ra.status} ${ra2.status} ${ra3.status}`);
    ra = await patchActivity(implEd, AE.id, { title: `${T} AE renamed`, departmentId: OWN.id, implementationWorkspaces: [{ departmentId: IMPL.id }] });
    check("E3 unchanged protected values in an ordinary edit payload are accepted", ra.status === 200 && (await actState(AE.id)).title === `${T} AE renamed`, `${ra.status} ${ra.body?.error ?? ""}`);

    ga = await getActivity(implEdA, AE.id);
    check("E4 editor + scoped permission (at the Activity's own Implemented by): both selectors offered", ga.body?.viewerCanChangeActivityBelongsTo === true && ga.body?.viewerCanChangeActivityImplementedBy === true && ga.body?.viewerCanManageActivityDepartmentsViaPermission === true);
    ra = await patchActivity(implEdA, AE.id, { departmentId: INACT.id });
    const raU = await patchActivity(implEdA, AE.id, { departmentId: "nonexistent-dept-id" });
    const raW = await patchActivity(implEdA, AE.id, { implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: INACT.id }] });
    check("E5 inactive / unknown destination and inactive Implemented by rejected", [ra.status, raU.status, raW.status].every((x) => typeof x === "number" && x >= 400 && x < 500) && (await actState(AE.id)).departmentId === OWN.id, `${ra.status} ${raU.status} ${raW.status}`);
    const beforeMove = await actState(AE.id);
    ra = await patchActivity(implEdA, AE.id, { title: `${T} AE renamed`, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST2.id }] });
    let ae = await actState(AE.id);
    check("E6 Project Activity: cross-Company Belongs to + Implemented by changed WITHOUT destination rights: 200, persisted", ra.status === 200 && ae.departmentId === DEST.id && sameSet(ae.ws, [IMPL.id, DEST2.id]) && ae.projectId === PE.id, `${ra.status} ${ra.body?.error ?? ""} ${JSON.stringify({ d: ae.departmentId, ws: ae.ws })}`);
    check("E7 business data intact (status, progress, dates, Expected Days, Task Type, costs, owner, related users, Project)", businessData(ae) === businessData(beforeMove), `${businessData(beforeMove)} → ${businessData(ae)}`);
    check("E8 parent Project, sibling Activity and linked Ticket unchanged", JSON.stringify(await projState(PE.id)) === peBefore && JSON.stringify(await actState(AS.id)) === asBefore && (await ticketState()) === ticketBefore);
    ga = await getActivity(implEdA, AE.id);
    check("E9 access recalculated: still editable through the persisted Implemented by (IMPL)", ga.status === 200 && ga.body?.canEditActivity === true);
    ra = await patchActivity(implEdA, AE.id, { implementationWorkspaces: [{ departmentId: DEST2.id }] });
    check("E10 replace Implemented by (drop the user's own Department) via permission: 200", ra.status === 200 && sameSet((await actState(AE.id)).ws, [DEST2.id]), `${ra.status} ${ra.body?.error ?? ""}`);
    ga = await getActivity(implEdA, AE.id);
    ra = await patchActivity(implEdA, AE.id, { title: `${T} AE after loss` });
    check("E11 only authorization path removed → access lost (GET 403, PATCH 403)", ga.status === 403 && ra.status === 403, `${ga.status} ${ra.status}`);

    const A2 = await mkActivity("A2 standalone", OWN.id, [IMPL.id]);
    ra = await patchActivity(implEd, A2.id, { departmentId: DEST.id });
    check("E12 standalone, editor without permission: legacy destination rule preserved (403 without destination membership)", ra.status === 403 && (await actState(A2.id)).departmentId === OWN.id, `${ra.status}`);
    const a2Before = await actState(A2.id);
    ra = await patchActivity(implEdG, A2.id, { departmentId: DEST.id, implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST.id }] });
    const a2 = await actState(A2.id);
    check("E13 GLOBAL activity.department.manage: standalone cross-Company change 200, business data intact", ra.status === 200 && a2.departmentId === DEST.id && sameSet(a2.ws, [IMPL.id, DEST.id]) && businessData(a2) === businessData(a2Before), `${ra.status} ${ra.body?.error ?? ""}`);

    const A3 = await mkActivity("A3 project activity", OWN.id, [IMPL.id], PE.id);
    const a3Before = JSON.stringify(await actState(A3.id));
    const ru3 = await patchActivity(implEdUnrel, A3.id, { departmentId: DEST.id });
    const ru4 = await patchActivity(implEdUnrel, A3.id, { implementationWorkspaces: [{ departmentId: DEST.id }] });
    check("E14 permission only in an UNRELATED Department: denied", ru3.status === 400 && ru4.status === 403 && JSON.stringify(await actState(A3.id)) === a3Before, `${ru3.status} ${ru4.status}`);
    const rpOnly = await patchActivity(implEdP, A3.id, { implementationWorkspaces: [{ departmentId: DEST.id }] });
    check("E15 project.department.manage does not authorize Activity Department changes (independent keys)", rpOnly.status === 403 && JSON.stringify(await actState(A3.id)) === a3Before, `${rpOnly.status}`);
    const rv3 = await patchActivity(viewerM, A3.id, { departmentId: DEST.id });
    const rv4 = await patchActivity(viewerM, A3.id, { implementationWorkspaces: [{ departmentId: DEST.id }] });
    const gv3 = await getActivity(viewerM, A3.id);
    check("E16 read-only user WITH the permission: denied, selectors not offered", rv3.status === 403 && rv4.status === 403 && gv3.body?.viewerCanChangeActivityBelongsTo === false && gv3.body?.viewerCanChangeActivityImplementedBy === false && JSON.stringify(await actState(A3.id)) === a3Before, `${rv3.status} ${rv4.status}`);
    const rm3 = await patchActivity(manageOnly, A3.id, { departmentId: DEST.id });
    const gm3 = await getActivity(manageOnly, A3.id);
    check("E17 the permission alone grants no read or edit", rm3.status === 403 && gm3.status === 403 && JSON.stringify(await actState(A3.id)) === a3Before, `${rm3.status} ${gm3.status}`);
    // Parent Project Departments never authorize: the grant at the PARENT's Implemented by (OWN is also PE's) but not the Activity's own.
    // A4 belongs to UNREL, implemented by DEST2; the user edits it through DEST2 (not the owning Department, so the legacy rule doesn't apply)
    // and holds the key only at OWN — the PARENT Project's Department.
    const A4 = await mkActivity("A4 own depts differ from parent", UNREL.id, [DEST2.id], PE.id);
    const parentOnly = await mkUser("parentOnly"); await member(parentOnly.id, DEST2.id, dEditor.id); await member(parentOnly.id, OWN.id, dManageOnly.id);
    const a4Before = JSON.stringify(await actState(A4.id));
    const rp4 = await patchActivity(parentOnly, A4.id, { implementationWorkspaces: [{ departmentId: DEST2.id }, { departmentId: DEST.id }] });
    check("E18 permission held only at the PARENT Project's Departments (not the Activity's own): denied", rp4.status === 403 && JSON.stringify(await actState(A4.id)) === a4Before, `${rp4.status}`);

    const A5 = await mkActivity("A5 migrated", null, [IMPL.id]);
    ra = await patchActivity(implEdA, A5.id, { departmentId: DEST.id });
    check("E19 historically migrated Activity without Belongs to: assigned via permission", ra.status === 200 && (await actState(A5.id)).departmentId === DEST.id, `${ra.status} ${ra.body?.error ?? ""}`);

    // Owner-approved correction: Belongs to combined with a Project move is allowed on the permission path
    // (the move's own existing checks still apply — see section M for the legacy and denied cases).
    const A6 = await mkActivity("A6 move", OWN.id, [IMPL.id], PE.id);
    ra = await patchActivity(implEdA, A6.id, { projectId: PC.id, departmentId: DEST.id });
    check("E20 permission holder: Belongs to combined with a Project move — explicit Belongs to kept", ra.status === 200 && (await actState(A6.id)).projectId === PC.id && (await actState(A6.id)).departmentId === DEST.id, `${ra.status} ${ra.body?.code}`);

    // ── M: combined Project move + Department change (owner-approved) ─────
    console.log("\nM — combined Project move + Department change\n");
    // Movers edit through IMPL and hold activity.create in IMPL (the existing right to move into an IMPL Project).
    const dMoverM = await mkRole("D_MOVER_M", "DEPARTMENT", [...EDIT_KEYS, "activity.create", AKEY]);
    const dMover = await mkRole("D_MOVER", "DEPARTMENT", [...EDIT_KEYS, "activity.create"]);
    const moverM = await mkUser("moverM"); await member(moverM.id, IMPL.id, dMoverM.id);
    const mover = await mkUser("mover"); await member(mover.id, IMPL.id, dMover.id);
    const PQ = await mkProject("PQ destination", IMPL.id, [IMPL.id]);
    const pqBefore = JSON.stringify(await projState(PQ.id));
    const M1 = await mkActivity("M1", OWN.id, [IMPL.id], PE.id);
    const m1Before = await actState(M1.id);
    const peBeforeMove = JSON.stringify(await projState(PE.id)); // after the fixture Activities above (the fixture helper may attach their Workspaces to PE)
    let rm1 = await patchActivity(moverM, M1.id, { projectId: PQ.id, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: IMPL.id }, { departmentId: DEST2.id }] });
    let m1 = await actState(M1.id);
    check("M1 authorized combined save: Project moved, explicit cross-Company Belongs to kept (not the destination Project's), Implemented by changed — 200", rm1.status === 200 && m1.projectId === PQ.id && m1.departmentId === DEST.id && sameSet(m1.ws, [IMPL.id, DEST2.id]), `${rm1.status} ${rm1.body?.error ?? ""} ${JSON.stringify({ p: m1.projectId, d: m1.departmentId, ws: m1.ws })}`);
    const { projectId: _p1, ...m1RestBefore } = JSON.parse(businessData(m1Before));
    const { projectId: _p2, ...m1RestAfter } = JSON.parse(businessData(m1));
    const pqAfter = JSON.stringify(await projState(PQ.id));
    const peAfter = JSON.stringify(await projState(PE.id));
    check("M2a …business data intact", JSON.stringify(m1RestAfter) === JSON.stringify(m1RestBefore), `${JSON.stringify(m1RestBefore)} → ${JSON.stringify(m1RestAfter)}`);
    check("M2b …destination and source Projects unchanged", pqAfter === pqBefore && peAfter === peBeforeMove, `${pqBefore} → ${pqAfter} | ${peBeforeMove} → ${peAfter}`);
    const M2 = await mkActivity("M2", OWN.id, [IMPL.id], PE.id);
    rm1 = await patchActivity(moverM, M2.id, { projectId: PQ.id, departmentId: OWN.id });
    check("M3 explicitly re-sent CURRENT Belongs to on a move (permission path) is kept, not overwritten by the destination's", rm1.status === 200 && (await actState(M2.id)).projectId === PQ.id && (await actState(M2.id)).departmentId === OWN.id, `${rm1.status} ${rm1.body?.error ?? ""}`);
    const M3 = await mkActivity("M3", OWN.id, [IMPL.id], PE.id);
    rm1 = await patchActivity(moverM, M3.id, { projectId: PQ.id });
    check("M4 permission holder moving WITHOUT a Belongs to: inherits the destination Project's (default unchanged)", rm1.status === 200 && (await actState(M3.id)).departmentId === IMPL.id, `${rm1.status}`);
    const M4 = await mkActivity("M4", OWN.id, [IMPL.id], PE.id);
    const m4Before = JSON.stringify(await actState(M4.id));
    rm1 = await patchActivity(mover, M4.id, { title: `${T} M4 mixed`, projectId: PQ.id, departmentId: DEST.id });
    check("M5 WITHOUT activity.department.manage: combined save rejected (400, legacy rule), nothing persisted", rm1.status === 400 && JSON.stringify(await actState(M4.id)) === m4Before, `${rm1.status} ${rm1.body?.code}`);
    rm1 = await patchActivity(mover, M4.id, { projectId: PQ.id, departmentId: OWN.id });
    check("M6 WITHOUT the permission: a move re-sending the current Belongs to keeps the legacy inherit rule (destination's Department)", rm1.status === 200 && (await actState(M4.id)).projectId === PQ.id && (await actState(M4.id)).departmentId === IMPL.id, `${rm1.status}`);
    const M5 = await mkActivity("M5", OWN.id, [IMPL.id], PE.id);
    const m5Before = JSON.stringify(await actState(M5.id));
    rm1 = await patchActivity(implEdA, M5.id, { projectId: PQ.id, departmentId: DEST.id, implementationWorkspaces: [{ departmentId: DEST2.id }] });
    check("M7 permission holder lacking the existing Project-move right (activity.create in the destination Project's Department): 403, atomic", rm1.status === 403 && JSON.stringify(await actState(M5.id)) === m5Before, `${rm1.status} ${rm1.body?.code}`);
    const M6 = await mkActivity("M6", OWN.id, [IMPL.id], PE.id);
    const m6Before = JSON.stringify(await actState(M6.id));
    const unrelMover = await mkUser("unrelMover"); await member(unrelMover.id, IMPL.id, dMover.id); await member(unrelMover.id, UNREL.id, dManageOnly.id);
    rm1 = await patchActivity(unrelMover, M6.id, { projectId: PQ.id, departmentId: DEST.id });
    check("M8 permission only in an UNRELATED Department: combined save rejected, nothing persisted", rm1.status === 400 && JSON.stringify(await actState(M6.id)) === m6Before, `${rm1.status}`);
    rm1 = await patchActivity(moverM, M6.id, { projectId: PQ.id, departmentId: INACT.id });
    check("M9 combined save to an inactive Belongs to rejected, nothing persisted", rm1.status === 409 && JSON.stringify(await actState(M6.id)) === m6Before, `${rm1.status}`);
    rm1 = await patchActivity(moverM, M6.id, { projectId: null, departmentId: DEST.id });
    check("M10 permission path: move OUT to standalone with an explicit Belongs to — kept", rm1.status === 200 && (await actState(M6.id)).projectId === null && (await actState(M6.id)).departmentId === DEST.id, `${rm1.status} ${rm1.body?.error ?? ""}`);

    // ── restrictions ──────────────────────────────────────────────────────
    console.log("\nX — restrictions\n");
    check("X1 no membership created or changed by any operation", (await membershipCount()) === membershipsBefore + 3 /* fixtures added later: revUser (1), parentOnly (2) */ + 4 /* moverM, mover, unrelMover (2) */);
    check("X2 no Visibility Grant created", (await grantCount()) === 0);
    const audienceRows = await prisma.project.count({ where: { id: { in: ids.projects }, OR: [{ audience: { some: { id: { in: ids.users.filter((u) => u !== owner.id) } } } }, { owners: { some: { id: { in: ids.users.filter((u) => u !== owner.id) } } } }] } });
    check("X3 no ownership / Audience assigned to the acting users", audienceRows === 0, String(audienceRows));
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.error(`Cleanup step "${label}" failed:`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } })) + (await prisma.projectActivity.count({ where: { id: { in: ids.activities } } }));
    check("Cleanup: no fixture Department / user / Project / Activity left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
