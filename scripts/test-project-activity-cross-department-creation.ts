/**
 * Project-linked Activity creation — owner-approved relaxation of the
 * department rule (formerly "You can't create activities in the department
 * this project belongs to.").
 *
 * New rule (canCreateActivityInProject, lib/services/project-access-service.ts):
 *   Project access (hasProjectViewAccess: department scope, Project
 *   Workspace, Audience or request-origin Owner) AND activity.create held
 *   globally or through ANY active membership in an active Department.
 *   NOT required: activity.create in the Project's own Department,
 *   membership in its Department/Company, the matching header Department,
 *   project.edit, activity.scope.all.
 *
 * Standalone creation (Department management round, owner-approved):
 * activity.create held through any valid path allows ANY active Belongs To.
 * Unchanged and re-asserted here: edit/delete, Belongs To inheritance (default),
 * Implemented By independence, calculations, realtime invalidations.
 *
 * Through the REAL routes/pages against the local database; synthetic
 * fixtures (two Companies) are removed afterwards.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-activity-cross-department-creation.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
let currentCookieValue: string | undefined;
const pubs = { activity: 0, project: 0 };
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === "active_department_id" && currentCookieValue ? { value: currentCookieValue } : undefined) }),
    headers: async () => new Headers(),
  },
});
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => { pubs.activity++; } } });
mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { PROJECT_LIST_CHANGED_CHANNEL: "kinsen_project_list_changed", publishProjectListInvalidation: () => { pubs.project++; } } });

const RUN_ID = Date.now();
function findAll(node: unknown, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
  const n = node as any;
  if (pred(n)) out.push(n);
  if (n?.props?.children) findAll(n.props.children, pred, out);
  return out;
}

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const { default: NewActivityPage } = await import("@/app/(main)/activities/new/page");
  const { ActivityNewForm } = await import("@/components/activities/activity-new-form");
  const { default: NewTicketPage } = await import("@/app/(main)/tickets/new/page");
  const { CreateTicketForm } = await import("@/components/tickets/ticket-form");
  const { default: TicketDetailPage } = await import("@/app/(main)/tickets/[id]/page");
  const { TicketDetailClient } = await import("@/components/tickets/ticket-detail-client");
  const { canCreateActivityInProject } = await import("@/lib/services/project-access-service");
  const { hasEffectiveModulePermission } = await import("@/lib/services/department-scope-service");
  const { activityAccess } = await import("@/lib/services/workspace-authorization-service");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], activities: [] as string[], taskTypes: [] as string[], taskSubTypes: [] as string[], roles: [] as string[], roleKeys: [] as string[], tickets: [] as string[] };
  const req = (body?: unknown, method = "POST") => new NextRequest("http://localhost/x", { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const ws = (...d: string[]) => d.map((departmentId) => ({ departmentId }));
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U) => { currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } }; };
  const mkUser = async (tag: string, opts: { role?: any; customRoleId?: string | null } = {}): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `pacd-${tag}-${RUN_ID}@kinsen.gr`, name: `PACD ${tag} ${RUN_ID}`, role: opts.role ?? Role.USER, customRoleId: opts.customRoleId ?? null, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PACD_${tag}_${RUN_ID}`, name: `PACD ${tag} ${RUN_ID}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, opts: { customRoleId?: string; role?: any; isActive?: boolean } = {}) =>
    membershipFixture.create({ data: { userId, departmentId, role: opts.role ?? DepartmentRole.VIEWER, customRoleId: opts.customRoleId ?? null, source: MembershipSource.MANUAL, isPrimary: false, isActive: opts.isActive ?? true } });
  const create = async (body: Record<string, unknown>) => {
    const res = await activitiesPOST(req(body));
    const json = await res.json().catch(() => ({}));
    if (res.status === 201 && json.id) ids.activities.push(json.id);
    return { status: res.status, body: json };
  };
  const wsOf = async (activityId: string) => (await prisma.activityImplementationWorkspace.findMany({ where: { activityId }, select: { departmentId: true } })).map((w) => w.departmentId).sort();
  const projectSnapshot = async (projectId: string) => JSON.stringify(await prisma.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { departmentId: true, ownerId: true, status: true, projectRequestId: true, implementationWorkspaces: { select: { departmentId: true, subDepartmentId: true }, orderBy: { departmentId: "asc" } }, owners: { select: { id: true }, orderBy: { id: "asc" } }, audience: { select: { id: true }, orderBy: { id: "asc" } }, audienceDepartments: { select: { id: true }, orderBy: { id: "asc" } } },
  }));

  try {
    // ═══ Fixtures ═══
    const coA = await prisma.company.create({ data: { name: `PACD Co A ${RUN_ID}`, normalizedName: normalizeCompanyName(`PACD Co A ${RUN_ID}`) } });
    const coB = await prisma.company.create({ data: { name: `PACD Co B ${RUN_ID}`, normalizedName: normalizeCompanyName(`PACD Co B ${RUN_ID}`) } });
    ids.companies.push(coA.id, coB.id);
    const P = await createDepartment({ name: `PACD Project Dept ${RUN_ID}`, slug: `pacd-p-${RUN_ID}`, companyId: coA.id });
    const D2 = await createDepartment({ name: `PACD Dept 2 ${RUN_ID}`, slug: `pacd-d2-${RUN_ID}`, companyId: coA.id });
    const DB = await createDepartment({ name: `PACD Dept B ${RUN_ID}`, slug: `pacd-db-${RUN_ID}`, companyId: coB.id });
    const DOFF = await createDepartment({ name: `PACD Inactive ${RUN_ID}`, slug: `pacd-off-${RUN_ID}`, companyId: coA.id });
    ids.depts.push(P.id, D2.id, DB.id, DOFF.id);
    const taskType = await prisma.taskType.create({ data: { name: `PACD TaskType ${RUN_ID}` } });
    const taskSubType = await prisma.taskSubType.create({ data: { name: `PACD TaskSubType ${RUN_ID}`, cost: 100 } });
    ids.taskTypes.push(taskType.id); ids.taskSubTypes.push(taskSubType.id);
    const T = { taskTypeId: taskType.id, taskSubTypeId: taskSubType.id };
    const DATES = { expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-08" };

    const roleCreateView = await mkRole("CV", "DEPARTMENT", ["activity.create", "activity.view", "project.view"]);
    const roleCreate = await mkRole("C", "DEPARTMENT", ["activity.create"]);
    const roleView = await mkRole("V", "DEPARTMENT", ["project.view", "activity.view"]);
    const roleCreateDisabled = await mkRole("CDIS", "DEPARTMENT", ["activity.create"]);
    const globalCreate = await mkRole("GC", "GLOBAL", ["activity.create"]);
    const globalCreateDisabled = await mkRole("GCDIS", "GLOBAL", ["activity.create"]);
    const globalLink = await mkRole("GLINK", "GLOBAL", ["ticket.create", "ticket.view", "ticket.linkProjectActivity"]);

    const admin = await mkUser("admin", { role: Role.ADMIN });
    // Project-Department member (the "same department" baseline).
    const sameDept = await mkUser("same"); await member(sameDept.id, P.id, { customRoleId: roleCreateView.id });
    // activity.create only in D2 (same Company), Project access via individual Audience.
    const crossDept = await mkUser("cross"); await member(crossDept.id, D2.id, { customRoleId: roleCreate.id });
    // activity.create only in DB (other Company), Project access via Audience Department DB.
    const crossCo = await mkUser("crossco"); await member(crossCo.id, DB.id, { customRoleId: roleCreate.id });
    // Several memberships: view-only in D2, create in DB; header set to D2.
    const multi = await mkUser("multi"); await member(multi.id, D2.id, { customRoleId: roleView.id }); await member(multi.id, DB.id, { customRoleId: roleCreate.id });
    // Global custom role with activity.create, no memberships at all.
    const globalUser = await mkUser("global", { customRoleId: globalCreate.id });
    // project.view in D2 where the Project is IMPLEMENTED (no Audience, no P membership).
    const wsUser = await mkUser("ws"); await member(wsUser.id, D2.id, { customRoleId: roleCreateView.id });
    // Denials.
    const noCreate = await mkUser("nocreate"); await member(noCreate.id, D2.id, { customRoleId: roleView.id });
    const noAccess = await mkUser("noaccess"); await member(noAccess.id, D2.id, { customRoleId: roleCreate.id });
    const inactiveMembership = await mkUser("inmem"); await member(inactiveMembership.id, DB.id, { customRoleId: roleCreate.id, isActive: false });
    const inactiveDept = await mkUser("indept"); await member(inactiveDept.id, DOFF.id, { customRoleId: roleCreate.id });
    const inactiveRole = await mkUser("inrole"); await member(inactiveRole.id, D2.id, { customRoleId: roleCreateDisabled.id });
    const inactiveGlobal = await mkUser("inglobal", { customRoleId: globalCreateDisabled.id });
    // Request-origin Owner (Project access only through Owners), activity.create in DB.
    const reqOwner = await mkUser("reqowner"); await member(reqOwner.id, DB.id, { customRoleId: roleCreate.id });
    // An Activity Owner assignable in DB (built-in Project Manager).
    const pmDB = await mkUser("pm-db"); await member(pmDB.id, DB.id, { role: DepartmentRole.PROJECT_MANAGER });
    // Ticket flow: global link role + activity.create in D2 only / none.
    const ticketCreator = await mkUser("tcreate", { customRoleId: globalLink.id }); await member(ticketCreator.id, D2.id, { customRoleId: roleCreate.id });
    const ticketNoCreate = await mkUser("tnocreate", { customRoleId: globalLink.id }); await member(ticketNoCreate.id, D2.id, { customRoleId: roleView.id });
    await prisma.department.update({ where: { id: DOFF.id }, data: { isActive: false } });
    await prisma.customRole.updateMany({ where: { id: { in: [roleCreateDisabled.id, globalCreateDisabled.id] } }, data: { isActive: false } });

    const audienceUsers = [crossDept, multi, globalUser, noCreate, inactiveMembership, inactiveDept, inactiveRole, inactiveGlobal, ticketCreator, ticketNoCreate].map((u) => ({ id: u.id }));
    const manual = await fixtureCreateProject(prisma, { data: { title: `PACD Manual ${RUN_ID}`, departmentId: P.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, audience: { connect: audienceUsers }, audienceDepartments: { connect: [{ id: DB.id }] } } }, { workspaces: [P.id] });
    ids.projects.push(manual.id);
    const implementedByD2 = await fixtureCreateProject(prisma, { data: { title: `PACD Impl D2 ${RUN_ID}`, departmentId: P.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [P.id, D2.id] });
    ids.projects.push(implementedByD2.id);
    const pr = await prisma.projectRequest.create({ data: { title: `PACD Req ${RUN_ID}`, departmentId: P.id, requesterId: admin.id, approverId: admin.id, approvedAt: new Date("2026-11-01T10:00:00Z"), status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(pr.id);
    const reqProject = await fixtureCreateProject(prisma, { data: { title: `PACD ReqOrigin ${RUN_ID}`, departmentId: P.id, ownerId: reqOwner.id, owners: { connect: [{ id: reqOwner.id }] }, projectRequestId: pr.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [P.id] });
    ids.projects.push(reqProject.id);
    const manualBefore = await projectSnapshot(manual.id);
    const reqBefore = await projectSnapshot(reqProject.id);

    // ═══ 1. Allowed ═══
    console.log("\n=== 1. Project-linked creation allowed (Project access + activity.create anywhere) ===\n");
    as(sameDept);
    const same = await create({ ...T, ...DATES, title: `PACD same ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(P.id) });
    check("1a. same Department (activity.create@P) → 201", same.status === 201, JSON.stringify(same));

    as(crossDept);
    check("1b0. precondition: crossDept holds no activity.scope.all and no membership in P", !(await hasEffectiveModulePermission(crossDept.id, Role.USER, null, "activity.scope.all")) && (await prisma.departmentMembership.count({ where: { userId: crossDept.id, departmentId: P.id } })) === 0);
    pubs.activity = 0; pubs.project = 0;
    const cross = await create({ ...T, ...DATES, title: `PACD cross ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("1b. cross-Department (activity.create only in D2, Audience access) → 201", cross.status === 201, JSON.stringify(cross));
    check("1c. ...realtime: Activity list and Project list invalidations published", pubs.activity === 1 && pubs.project === 1, JSON.stringify(pubs));

    as(crossCo);
    const co = await create({ ...T, ...DATES, title: `PACD crossco ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(DB.id) });
    check("1d. cross-Company (activity.create only in DB of Company B, Audience Department access) → 201", co.status === 201, JSON.stringify(co));

    as(multi);
    currentCookieValue = D2.id; // header shows D2, where the user holds NO activity.create
    const mul = await create({ ...T, title: `PACD multi ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("1e. several memberships (create only in DB), header Department = D2 (view only) → 201", mul.status === 201, JSON.stringify(mul));
    currentCookieValue = P.id; // a Department the user isn't even a member of
    const mul2 = await create({ ...T, title: `PACD multi2 ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(DB.id) });
    check("1f. ...header pointing at a non-member Department → still 201 (workspace selection never decides)", mul2.status === 201, JSON.stringify(mul2));
    currentCookieValue = undefined;

    as(globalUser);
    const glob = await create({ ...T, title: `PACD global ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(DB.id) });
    check("1g. global activity.create (custom GLOBAL role, no memberships) → 201", glob.status === 201, JSON.stringify(glob));

    as(wsUser);
    const wsc = await create({ ...T, title: `PACD wsuser ${RUN_ID}`, projectId: implementedByD2.id, implementationWorkspaces: ws(D2.id) });
    check("1h. Project access via project.view in its implementing Workspace (no P membership, no Audience) → 201", wsc.status === 201, JSON.stringify(wsc));

    as(reqOwner);
    const req1 = await create({ ...T, ...DATES, title: `PACD req ${RUN_ID}`, projectId: reqProject.id, ownerId: pmDB.id, implementationWorkspaces: ws(DB.id) });
    check("1i. request-origin Project, access only as its Owner, activity.create only in DB (Company B) → 201", req1.status === 201, JSON.stringify(req1));
    const reqMissing = await create({ ...T, title: `PACD req missing ${RUN_ID}`, projectId: reqProject.id, implementationWorkspaces: ws(DB.id) });
    check("1j. ...request-origin required fields still enforced (400 request_origin_fields_required)", reqMissing.status === 400 && reqMissing.body.code === "request_origin_fields_required", JSON.stringify(reqMissing));

    // ═══ 2. Ownership, Implemented By, calculations ═══
    console.log("\n=== 2. Belongs To / Implemented By / calculations / Project unchanged ===\n");
    const row = (id: string) => prisma.projectActivity.findUniqueOrThrow({ where: { id } });
    for (const [label, r] of [["cross", cross], ["crossco", co], ["multi", mul], ["global", glob], ["req", req1]] as const) {
      if (r.status !== 201) continue;
      const a: any = await row(r.body.id);
      check(`2a. [${label}] Belongs To inherited from the Project (P), never the creator's Department`, a.departmentId === P.id, a.departmentId);
    }
    if (cross.status === 201) check("2b. Implemented By = exactly the selected D2 (differs from Belongs To P)", JSON.stringify(await wsOf(cross.body.id)) === JSON.stringify([D2.id]));
    if (co.status === 201) check("2c. Implemented By in another Company (DB) stored as selected", JSON.stringify(await wsOf(co.body.id)) === JSON.stringify([DB.id]));
    if (same.status === 201 && cross.status === 201 && co.status === 201) {
      const [s, c, k]: any[] = await Promise.all([row(same.body.id), row(cross.body.id), row(co.body.id)]);
      check("2d. Expected Days identical to the same-Department Activity for identical dates", s.expectedDays != null && s.expectedDays === c.expectedDays && s.expectedDays === k.expectedDays, `${s.expectedDays}/${c.expectedDays}/${k.expectedDays}`);
      check("2e. Estimated Cost = Task Sub Type cost × Expected Days (same as same-Department)", cross.body.estimatedCost === same.body.estimatedCost && Number(cross.body.estimatedCost) === 100 * Number(c.expectedDays), `${cross.body.estimatedCost} vs ${same.body.estimatedCost}`);
    }
    if (req1.status === 201) check("2f. request-origin Activity receives its sequence", (req1.body.sequence ?? null) !== null, String(req1.body.sequence));
    check("2g. manual Project unchanged (Department, owners, Workspaces, Audience)", (await projectSnapshot(manual.id)) === manualBefore);
    check("2h. request-origin Project unchanged", (await projectSnapshot(reqProject.id)) === reqBefore);
    check("2i. Project associations: activities attached to the right Projects", (await prisma.projectActivity.count({ where: { projectId: manual.id } })) === 6 && (await prisma.projectActivity.count({ where: { projectId: reqProject.id } })) === 1, `${await prisma.projectActivity.count({ where: { projectId: manual.id } })}`);

    // ═══ 3. Denied ═══
    console.log("\n=== 3. Still denied ===\n");
    as(noCreate);
    let d = await create({ ...T, title: `PACD nocreate ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("3a. Project access but no activity.create anywhere → 403 forbidden_activity_create", d.status === 403 && d.body.code === "forbidden_activity_create", JSON.stringify(d));
    as(noAccess);
    d = await create({ ...T, title: `PACD noaccess ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("3b. activity.create (D2) but no access to the Project → 403 forbidden_project", d.status === 403 && d.body.code === "forbidden_project", JSON.stringify(d));
    currentCookieValue = P.id;
    d = await create({ ...T, title: `PACD noaccess2 ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("3c. ...forged header cookie naming the Project's Department → still 403 forbidden_project", d.status === 403 && d.body.code === "forbidden_project", JSON.stringify(d));
    currentCookieValue = undefined;
    as(inactiveMembership);
    d = await create({ ...T, title: `PACD inmem ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(DB.id) });
    check("3d. activity.create only via an INACTIVE membership → 403 forbidden_activity_create", d.status === 403 && d.body.code === "forbidden_activity_create", JSON.stringify(d));
    as(inactiveDept);
    d = await create({ ...T, title: `PACD indept ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("3e. activity.create only in an INACTIVE Department → 403 forbidden_activity_create", d.status === 403 && d.body.code === "forbidden_activity_create", JSON.stringify(d));
    as(inactiveRole);
    d = await create({ ...T, title: `PACD inrole ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("3f. activity.create only via a DISABLED Department custom role (falls back to base VIEWER) → 403", d.status === 403 && d.body.code === "forbidden_activity_create", JSON.stringify(d));
    as(inactiveGlobal);
    d = await create({ ...T, title: `PACD inglobal ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    check("3g. activity.create only via a DISABLED global custom role → 403", d.status === 403 && d.body.code === "forbidden_activity_create", JSON.stringify(d));
    as(noCreate);
    d = await create({ ...T, title: `PACD forgedbody ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id), permissions: ["activity.create"], customRoleId: globalCreate.id, role: "ADMIN", activeDepartmentId: P.id });
    check("3h. forged body claims (permissions/customRoleId/role/activeDepartmentId) ignored → still 403", d.status === 403, JSON.stringify(d));
    as(crossDept);
    d = await create({ ...T, title: `PACD forgeddept ${RUN_ID}`, projectId: manual.id, departmentId: D2.id, implementationWorkspaces: ws(D2.id) });
    // Owner-approved (Department management round): an explicit ACTIVE Belongs to differing from the Project's is a legitimate selection, kept as chosen.
    check("3i. explicit (active) departmentId differing from the Project's → 201, persisted as selected; Project unchanged", d.status === 201 && d.body.departmentId === D2.id && d.body.projectId === manual.id && (await prisma.project.findUniqueOrThrow({ where: { id: manual.id }, select: { departmentId: true } })).departmentId !== D2.id, JSON.stringify(d));
    d = await create({ ...T, title: `PACD missing ${RUN_ID}`, projectId: `missing-${RUN_ID}`, implementationWorkspaces: ws(D2.id) });
    check("3j. nonexistent Project → 404", d.status === 404, JSON.stringify(d));
    currentSession = null;
    d = await create({ ...T, title: `PACD anon ${RUN_ID}`, projectId: manual.id, implementationWorkspaces: ws(D2.id) });
    // Pre-existing behaviour (unchanged at HEAD): requireAuth throws into the
    // route's generic catch → 500. What matters here: refused, nothing created.
    check("3k. unauthenticated → refused (pre-existing 500 from requireAuth), nothing created", d.status >= 400 && (await prisma.projectActivity.count({ where: { title: `PACD anon ${RUN_ID}` } })) === 0, JSON.stringify(d));

    // ═══ 4. Standalone unchanged ═══
    console.log("\n=== 4. Standalone creation unchanged ===\n");
    as(crossDept);
    d = await create({ ...T, title: `PACD standalone P ${RUN_ID}`, departmentId: P.id, implementationWorkspaces: ws(D2.id) });
    // Owner-approved (Department management round): any active Belongs to for a user holding activity.create through
    // any valid path — no destination membership / activity.create / activity.scope.all.
    check("4a. standalone Belongs To P without activity.create@P (held in D2) → 201, persisted P", d.status === 201 && d.body.departmentId === P.id, JSON.stringify(d));
    d = await create({ ...T, title: `PACD standalone D2 ${RUN_ID}`, departmentId: D2.id, implementationWorkspaces: ws(D2.id) });
    check("4b. standalone Belongs To D2 with activity.create@D2 → 201 (unchanged)", d.status === 201, JSON.stringify(d));
    as(globalUser);
    d = await create({ ...T, title: `PACD standalone global ${RUN_ID}`, departmentId: P.id, implementationWorkspaces: ws(P.id) });
    check("4c. standalone in P with a plain global activity.create grant (no activity.scope.all) → 201, persisted P", d.status === 201 && d.body.departmentId === P.id, JSON.stringify(d));

    // ═══ 5. Edit/delete unchanged; visibility after creation ═══
    console.log("\n=== 5. Edit / delete unchanged; creator visibility ===\n");
    if (cross.status === 201) {
      as(crossDept);
      const p = await activityRoute.PATCH(req({ title: `PACD cross renamed ${RUN_ID}` }, "PATCH"), ctx(cross.body.id));
      check("5a. creator without activity.edit cannot edit the Activity (403, unchanged)", p.status === 403, String(p.status));
      const del = await activityRoute.DELETE(req(undefined, "DELETE"), ctx(cross.body.id));
      check("5b. creator without activity.delete cannot delete it (403, unchanged)", del.status === 403, String(del.status));
      check("5c. ...Activity still exists", (await prisma.projectActivity.count({ where: { id: cross.body.id } })) === 1);
      const view = await activityAccess({ userId: crossDept.id, role: Role.USER, customRoleId: null }, { id: cross.body.id, departmentId: P.id }, "activity.view");
      console.log(`  i  creator (activity.create only, no activity.view in P/D2) can view the created Activity: ${view}`);
      check("5d. creator's visibility follows the existing (unchanged) activity.view rule — no access granted by creation", view === false);
    }
    if (wsc.status === 201) {
      const view = await activityAccess({ userId: wsUser.id, role: Role.USER, customRoleId: null }, { id: wsc.body.id, departmentId: P.id }, "activity.view");
      check("5e. creator with activity.view in the implementing Workspace can view the created Activity", view === true);
    }
    as(sameDept);
    if (cross.status === 201) {
      const p = await activityRoute.PATCH(req({ title: `PACD cross r2 ${RUN_ID}` }, "PATCH"), ctx(cross.body.id));
      check("5f. Project-Department editor rules unchanged (CV role lacks activity.edit → 403)", p.status === 403, String(p.status));
    }
    as(admin);
    if (cross.status === 201) check("5g. ADMIN edits it (200, unchanged)", (await activityRoute.PATCH(req({ title: `PACD cross admin ${RUN_ID}` }, "PATCH"), ctx(cross.body.id))).status === 200);

    // ═══ 6. Helper + pages ═══
    console.log("\n=== 6. Central helper and UI entry points ===\n");
    const helper = (u: U, p: { id: string; departmentId: string | null; projectRequestId: string | null }) => canCreateActivityInProject(u.id, u.role, u.customRoleId, p);
    const mref = { id: manual.id, departmentId: P.id, projectRequestId: null };
    check("6a. helper: crossDept ok; noCreate → activity_create; noAccess → project_access",
      (await helper(crossDept, mref)).ok && JSON.stringify(await helper(noCreate, mref)) === JSON.stringify({ ok: false, denied: "activity_create" }) && JSON.stringify(await helper(noAccess, mref)) === JSON.stringify({ ok: false, denied: "project_access" }));
    as(crossDept);
    currentCookieValue = D2.id;
    let page = await NewActivityPage({ searchParams: Promise.resolve({ projectId: manual.id }) } as any);
    let form = findAll(page, (n) => n?.type === ActivityNewForm)[0]?.props;
    check("6b. New Activity page (?projectId= cross-Department Project): preselected, Belongs To fixed to P while header = D2", form?.preselectedProjectId === manual.id && form?.defaultDepartmentId === P.id && form?.departmentId === P.id, JSON.stringify({ p: form?.preselectedProjectId, d: form?.defaultDepartmentId }));
    check("6c. ...Belongs To options include the Project's Department", (form?.belongsToOptions ?? []).some((o: { id: string }) => o.id === P.id));
    check("6c2. ...projectListUnavailable = true (no project.view in P: the form loads only the preselected Project)", form?.projectListUnavailable === true, String(form?.projectListUnavailable));
    as(sameDept);
    const samePage = findAll(await NewActivityPage({ searchParams: Promise.resolve({ projectId: manual.id }) } as any), (n) => n?.type === ActivityNewForm)[0]?.props;
    check("6c3. ...a P member with project.view keeps the normal Project list (projectListUnavailable = false)", samePage?.preselectedProjectId === manual.id && samePage?.projectListUnavailable === false, String(samePage?.projectListUnavailable));
    as(noAccess);
    page = await NewActivityPage({ searchParams: Promise.resolve({ projectId: manual.id }) } as any);
    form = findAll(page, (n) => n?.type === ActivityNewForm)[0]?.props;
    check("6d. ...no Project access → no preselection (the form still renders)", !!form && form.preselectedProjectId === null);
    currentCookieValue = undefined;

    // Ticket flows: the inline "New Activity" is no longer disabled merely
    // because activity.create isn't held in the ticket's (= Project's) Department.
    as(ticketCreator);
    const ntp = await NewTicketPage();
    const ntf = findAll(ntp, (n) => n?.type === CreateTicketForm)[0]?.props;
    check("6e. New Ticket form: canCreateProjectActivityAnywhere = true for activity.create in D2 only", ntf?.canCreateProjectActivityAnywhere === true, String(ntf?.canCreateProjectActivityAnywhere));
    check("6f. ...activityCreateDepartmentIds still excludes P (standalone needs activity.create there)", !!ntf && !ntf.activityCreateDepartmentIds.includes(P.id));
    as(ticketNoCreate);
    const ntf2 = findAll(await NewTicketPage(), (n) => n?.type === CreateTicketForm)[0]?.props;
    check("6g. ...no activity.create anywhere → false", ntf2?.canCreateProjectActivityAnywhere === false, String(ntf2?.canCreateProjectActivityAnywhere));
    const status = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: P.id, isDefault: true, systemKey: null } });
    const ticket = await prisma.ticket.create({ data: { title: `PACD Ticket ${RUN_ID}`, description: "d", requesterId: ticketCreator.id, departmentId: P.id, statusId: status.id } });
    ids.tickets.push(ticket.id);
    const ticket2 = await prisma.ticket.create({ data: { title: `PACD Ticket2 ${RUN_ID}`, description: "d", requesterId: ticketNoCreate.id, departmentId: P.id, statusId: status.id } });
    ids.tickets.push(ticket2.id);
    as(ticketCreator);
    const tdc = findAll(await TicketDetailPage({ params: Promise.resolve({ id: ticket.id }) } as any), (n) => n?.type === TicketDetailClient)[0]?.props;
    check("6h. Ticket detail (ticket in P): canCreateActivityInDept false, canCreateProjectActivityInDept true (Project-required dialog)", tdc?.canCreateActivityInDept === false && tdc?.canCreateProjectActivityInDept === true, JSON.stringify({ a: tdc?.canCreateActivityInDept, b: tdc?.canCreateProjectActivityInDept }));
    as(ticketNoCreate);
    const tdc2 = findAll(await TicketDetailPage({ params: Promise.resolve({ id: ticket2.id }) } as any), (n) => n?.type === TicketDetailClient)[0]?.props;
    check("6i. ...no activity.create anywhere → both false", tdc2?.canCreateActivityInDept === false && tdc2?.canCreateProjectActivityInDept === false);
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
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
