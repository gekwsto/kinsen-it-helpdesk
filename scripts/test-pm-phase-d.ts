/**
 * Project Management — Phase D integration suite.
 *
 *  C.  Activity Creator visibility (read-only; reuses ProjectActivity.createdById):
 *      effective only with an effective activity.view somewhere active; grants
 *      no edit/delete/status/Project access/Gantt; creation navigation never
 *      points at an inaccessible page; the creator is never auto-assigned.
 *  S.  Project selectors for Activity creation (listCreatableActivityProjects /
 *      GET /api/activities/creatable-projects): exact equivalence with
 *      canCreateActivityInProject over every fixture Project; grant-only
 *      Projects excluded; Audience / implementing / request-origin Owner /
 *      ADMIN included; search, pagination, labels; inactive departments.
 *  D.  Dependency / related-record privacy on RAW responses: unauthorized
 *      endpoints are masked (no id/title/status), both-unreadable edges are
 *      never returned, Gantt dependencies require both ends; rows unchanged.
 *  A.  Authentication on POST /api/activities: 401 unauthenticated / expired,
 *      403 forbidden, validation unchanged — never a side effect.
 *  G.  Gantt beyond 150 rows: every row is delivered (Activity + Project Gantt).
 *  B.  Dashboard consistency and no Ticket leakage through Creator/grants.
 *
 * REAL routes/services against the local database; synthetic fixtures only,
 * removed afterwards.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-pm-phase-d.ts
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
let simulateExpiredToken = false;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => {} } });
mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { PROJECT_LIST_CHANGED_CHANNEL: "kinsen_project_list_changed", publishProjectListInvalidation: () => {} } });
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

const RUN_ID = Date.now();

function findElementsByType(node: any, type: any, results: any[] = []): any[] {
  if (node == null || typeof node !== "object") return results;
  if (Array.isArray(node)) { for (const c of node) findElementsByType(c, type, results); return results; }
  if (node.type === type) results.push(node);
  const children = node.props?.children;
  if (children) findElementsByType(children, type, results);
  return results;
}

async function main() {
  // Expired-session simulation for requireAuth (the raw token decode it uses
  // to tell "expired" from "never signed in").
  const realSessionExpiry = await import("@/lib/session-expiry");
  mock.module("@/lib/session-expiry", {
    namedExports: { ...realSessionExpiry, readRawSessionExpiryState: async () => (simulateExpiredToken ? { hasToken: true, isExpired: true } : { hasToken: false, isExpired: false }) },
  });
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const pmRoute = await import("@/app/api/admin/users/[id]/project-management-access/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const activitiesRoute = await import("@/app/api/activities/route");
  const creatableRoute = await import("@/app/api/activities/creatable-projects/route");
  const dependencies = await import("@/app/api/dependencies/route");
  const pm = await import("@/lib/services/pm-visibility-service");
  const { canCreateActivityInProject, listCreatableActivityProjects } = await import("@/lib/services/project-access-service");
  const { canViewTicket, buildProjectListWhere } = await import("@/lib/services/department-scope-service");
  const { getProjectsDashboardData } = await import("@/lib/services/projects-dashboard-service");
  const { default: ActivityGanttPage } = await import("@/app/(main)/activities/gantt/page");
  const { default: ProjectGanttPage } = await import("@/app/(main)/projects/gantt/page");
  const { GanttChart } = await import("@/components/gantt/gantt-chart");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[], taskTypes: [] as string[], tickets: [] as string[] };
  const req = (body?: unknown, method = "POST", url = "http://localhost/x") => new NextRequest(url, { method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } } : null; };
  const mkUser = async (tag: string, opts: { role?: any; customRoleId?: string | null } = {}): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `pmd-${tag}-${RUN_ID}@kinsen.gr`, name: `PMD ${tag} ${RUN_ID}`, role: opts.role ?? Role.USER, customRoleId: opts.customRoleId ?? null, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PMD_${tag}_${RUN_ID}`, name: `PMD ${tag} ${RUN_ID}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string, isActive = true) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive } });
  const NONE = { projectBelongsTo: false, projectImplementedBy: false, activityBelongsTo: false, activityImplementedBy: false };
  const ALL = { projectBelongsTo: true, projectImplementedBy: true, activityBelongsTo: true, activityImplementedBy: true };
  const putGrants = async (operator: U, target: string, grants: { departmentId: string; [k: string]: unknown }[]) => {
    as(operator);
    const cur = await (await pmRoute.GET(req(undefined, "GET"), ctx(target))).json();
    const r = await pmRoute.PUT(req({ version: cur.version ?? null, grants: grants.map((g) => ({ ...NONE, ...g })) }, "PUT"), ctx(target));
    return r.status;
  };
  const redirects = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch (e) { return String((e as any)?.digest ?? (e as Error)?.message).includes("NEXT_REDIRECT"); } };
  const ganttOf = async (page: (a: any) => Promise<any>, params: Record<string, string>) => {
    const el = await page({ searchParams: Promise.resolve(params) });
    const [chart] = findElementsByType(el, GanttChart);
    return chart?.props as { groups: any[]; dependencies?: any[] } | undefined;
  };

  try {
    // ═══ Fixtures ═══
    const coA = await prisma.company.create({ data: { name: `PMD Co A ${RUN_ID}`, normalizedName: normalizeCompanyName(`PMD Co A ${RUN_ID}`) } });
    const coB = await prisma.company.create({ data: { name: `PMD Co B ${RUN_ID}`, normalizedName: normalizeCompanyName(`PMD Co B ${RUN_ID}`) } });
    ids.companies.push(coA.id, coB.id);
    const mkDept = async (name: string, slug: string, companyId: string) => { const d = await createDepartment({ name: `${name} ${RUN_ID}`, slug: `pmd-${slug}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const DA = await mkDept("PMD Dept A", "a", coA.id);
    const DB = await mkDept("PMD Dept B", "b", coA.id);
    const DC = await mkDept("PMD Dept C", "c", coB.id);
    const DG = await mkDept("PMD Gantt", "g", coA.id);
    const OFF = await mkDept("PMD Inactive", "off", coA.id);
    await prisma.department.update({ where: { id: OFF.id }, data: { isActive: false } });

    const taskType = await prisma.taskType.create({ data: { name: `PMD TaskType ${RUN_ID}` } });
    ids.taskTypes.push(taskType.id);
    const VIS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
    const dCreateNoView = await mkRole("CREATE_NOVIEW", "DEPARTMENT", ["project.view", "activity.create"]);
    const dActView = await mkRole("ACTVIEW", "DEPARTMENT", ["activity.view"]);
    const dCreator = await mkRole("CREATOR", "DEPARTMENT", ["project.view", "activity.view", "activity.create"]);
    const dViewOnly = await mkRole("VIEWONLY", "DEPARTMENT", ["project.view", "activity.view"]);
    const gVis = await mkRole("GVIS", "GLOBAL", [...VIS, "gantt.view"]);
    // The built-in global USER role holds activity.view + gantt.view by
    // default; the Creator fixtures use a restrictive global role instead so
    // "activity.view somewhere" / "no Gantt module" are controlled precisely.
    const gTicketOnly = await mkRole("GTICKETONLY", "GLOBAL", ["ticket.view"]);

    const admin = await mkUser("admin", { role: Role.ADMIN });
    const creatorNoView = await mkUser("creatornoview", { customRoleId: gTicketOnly.id }); await member(creatorNoView.id, DB.id, dCreateNoView.id);
    const creatorWithView = await mkUser("creatorview", { customRoleId: gTicketOnly.id }); await member(creatorWithView.id, DB.id, dCreateNoView.id);
    const cwvViewMembership = await member(creatorWithView.id, DC.id, dActView.id);
    const selU = await mkUser("selector", { customRoleId: gVis.id }); await member(selU.id, DB.id, dCreator.id);
    const viewOnlyU = await mkUser("viewonly"); await member(viewOnlyU.id, DB.id, dViewOnly.id);
    const inactiveMemberU = await mkUser("inactivemember"); await member(inactiveMemberU.id, DB.id, dCreator.id, false);
    const gv = await mkUser("grantviewer", { customRoleId: gVis.id });

    const proj = async (tag: string, belongs: string | null, impl: string[], extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `PMD ${tag} ${RUN_ID}`, departmentId: belongs, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, ...extra } as any }, { workspaces: impl });
      ids.projects.push(p.id); return p;
    };
    const act = async (tag: string, projectId: string | null, belongs: string, impl: string[], extra: Record<string, unknown> = {}) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `PMD ${tag} ${RUN_ID}`, projectId, departmentId: belongs, taskTypeId: taskType.id, startDate: new Date("2027-02-01"), dueDate: new Date("2027-02-05"), expectedStartDate: new Date("2027-02-01"), expectedFinishDate: new Date("2027-02-05"), ...extra } as any }, { workspaces: impl });
      ids.activities.push(a.id); return a;
    };
    const PB = await proj("PB own", DB.id, [DB.id]);
    const PA = await proj("PA grant-only", DA.id, [DA.id]);
    const PImpl = await proj("PImpl A-implB", DA.id, [DB.id]);
    const PAud = await proj("PAud A-audienceB", DA.id, [DA.id], { audienceDepartments: { connect: [{ id: DB.id }] } });
    const PC = await proj("PC other company", DC.id, [DC.id]);
    const POff = await proj("POff inactive-dept implB", OFF.id, [DB.id]);
    const PNoDept = await proj("PNoDept historical", null, [DB.id]);
    const pr = await prisma.projectRequest.create({ data: { title: `PMD Request ${RUN_ID}`, departmentId: DA.id } });
    ids.requests.push(pr.id);
    const POwner = await proj("POwner request-origin", DA.id, [DA.id], { projectRequestId: pr.id, owners: { connect: [{ id: selU.id }] } });
    // The Activity fixture adds Workspaces to parents — restore intended ones afterwards.
    const intended: [string, string[]][] = [[PB.id, [DB.id]], [PA.id, [DA.id]], [PImpl.id, [DB.id]], [PAud.id, [DA.id]], [PC.id, [DC.id]], [POff.id, [DB.id]], [PNoDept.id, [DB.id]], [POwner.id, [DA.id]]];
    const restoreWs = async () => { for (const [pid, ws] of intended) await prisma.projectImplementationWorkspace.deleteMany({ where: { projectId: pid, departmentId: { notIn: ws } } }); };
    const fixtureProjects = intended.map(([pid]) => pid);
    const activityBody = (title: string, projectId: string | null, extra: Record<string, unknown> = {}) => ({ title, projectId, taskTypeId: taskType.id, implementationWorkspaces: [{ departmentId: DA.id }], ...extra });

    // ═══ C. Activity Creator visibility ═══
    console.log("\nC. Activity Creator visibility");
    {
      // C1 — creator WITHOUT activity.view anywhere: creation succeeds, never redirected to an inaccessible page.
      as(creatorNoView);
      const r = await activitiesRoute.POST(req(activityBody(`PMD C1 created ${RUN_ID}`, PB.id)));
      const body = await r.json();
      if (body?.id) ids.activities.push(body.id);
      check("C1a creator with activity.create but NO activity.view creates in an accessible Project -> 201", r.status === 201, `got ${r.status} ${JSON.stringify(body).slice(0, 200)}`);
      check("C1b ...createdById is the session user", (await prisma.projectActivity.findUnique({ where: { id: body.id }, select: { createdById: true } }))?.createdById === creatorNoView.id);
      check("C1c ...viewerCanView = false and nextHref points at the readable Project, never the Activity", body.viewerCanView === false && body.nextHref === `/projects/${PB.id}`, `nextHref=${body.nextHref}`);
      const row = await prisma.projectActivity.findUnique({ where: { id: body.id }, select: { ownerId: true, assignedUsers: { select: { id: true } } } });
      check("C1d ...the creator is NOT made Owner or assignee", row?.ownerId !== creatorNoView.id && !row?.assignedUsers.some((u) => u.id === creatorNoView.id));
      check("C1e ...and cannot read it (Creator needs an effective activity.view somewhere) -> GET 403", (await activityRoute.GET(req(undefined, "GET"), ctx(body.id))).status === 403);

      // C2 — creator WITH activity.view in another active Department.
      as(creatorWithView);
      const r2 = await activitiesRoute.POST(req(activityBody(`PMD C2 created ${RUN_ID}`, PB.id)));
      const b2 = await r2.json();
      if (b2?.id) ids.activities.push(b2.id);
      check("C2a creator with activity.view elsewhere -> 201, viewerCanView = true, nextHref = the Activity", r2.status === 201 && b2.viewerCanView === true && b2.nextHref === `/activities/${b2.id}`, `got ${r2.status} ${b2.nextHref}`);
      const g = await activityRoute.GET(req(undefined, "GET"), ctx(b2.id));
      const gb = await g.json();
      check("C2b Creator can READ the Activity (GET 200, read-only flag set, no edit/delete capability)", g.status === 200 && gb.readOnlyViaGrant === true && gb.canEditActivity === false && gb.canDeleteActivity === false, `status=${g.status} ro=${gb.readOnlyViaGrant} edit=${gb.canEditActivity} del=${gb.canDeleteActivity}`);
      check("C2c Creator PATCH (title) -> 403", (await activityRoute.PATCH(req({ title: "hijack" }, "PATCH"), ctx(b2.id))).status === 403);
      check("C2d Creator PATCH (status) -> 403", (await activityRoute.PATCH(req({ status: "COMPLETED" }, "PATCH"), ctx(b2.id))).status === 403);
      check("C2e Creator PATCH (assignment) -> 403", (await activityRoute.PATCH(req({ assignedUserIds: [creatorWithView.id] }, "PATCH"), ctx(b2.id))).status === 403);
      check("C2f Creator DELETE -> 403 and the row still exists", (await activityRoute.DELETE(req(undefined, "DELETE"), ctx(b2.id))).status === 403 && !!(await prisma.projectActivity.findUnique({ where: { id: b2.id } })));
      const stored = await prisma.projectActivity.findUniqueOrThrow({ where: { id: b2.id }, select: { title: true, status: true } });
      check("C2g ...nothing changed", stored.title === `PMD C2 created ${RUN_ID}` && stored.status !== "COMPLETED");

      // Creator of an Activity in a Project the creator has NO access to.
      const CA = await act("C3 created in grant-only A", PA.id, DA.id, [DA.id], { createdById: creatorWithView.id });
      await restoreWs();
      check("C3a Creator reads its Activity in an otherwise inaccessible Project (GET 200)", (await activityRoute.GET(req(undefined, "GET"), ctx(CA.id))).status === 200);
      const cab = await (await activityRoute.GET(req(undefined, "GET"), ctx(CA.id))).json();
      check("C3b ...the Creator relationship never grants the Project: GET /api/projects/[id] -> 403", (await projectRoute.GET(req(undefined, "GET"), ctx(PA.id))).status === 403);
      check("C3c ...and the embedded Project is masked like a grant (no description leak)", !JSON.stringify(cab.project ?? {}).includes("description") || cab.project?.description == null);
      const readList = async (u: U) => { const w = await pm.buildActivityReadListWhere(u.id, u.role); return "denied" in w ? [] : (await prisma.projectActivity.findMany({ where: { AND: [w as any, { id: { in: ids.activities } }] }, select: { id: true } })).map((a) => a.id); };
      check("C3d Activities page read scope (buildActivityReadListWhere) includes the Creator's Activity", (await readList(creatorWithView)).includes(CA.id));
      // Workspace scoping stays intact: the Creator half follows the header /
      // explicit Department (unlike grants); unnarrowed under "All Workspaces".
      const readListIn = async (u: U, dept: string) => { const w = await pm.buildActivityReadListWhere(u.id, u.role, dept); return "denied" in w ? [] : (await prisma.projectActivity.findMany({ where: { AND: [w as any, { id: { in: ids.activities } }] }, select: { id: true } })).map((a) => a.id); };
      const inDC = await readListIn(creatorWithView, DC.id);
      check("C3h its own Activity workspace (Dept C) narrows the Creator half: Dept A / Dept B creations hidden there", !inDC.includes(CA.id) && !inDC.includes(b2.id), JSON.stringify(inDC));
      check("C3i ...both listed under All Workspaces", (await readList(creatorWithView)).includes(CA.id) && (await readList(creatorWithView)).includes(b2.id));
      check("C3j an explicit Department the Creator cannot access (Dept A, no grant) stays DENIED — Creator never opens a Department view", "denied" in (await pm.buildActivityReadListWhere(creatorWithView.id, creatorWithView.role, DA.id)));
      check("C3k ...its Dept A Activity is still listed under All Workspaces (no Department)", (await readList(creatorWithView)).includes(CA.id));
      const pickerList = await (await activitiesRoute.GET(req(undefined, "GET", "http://localhost/api/activities"))).json();
      check("C3d' ...but the OPERATIONAL picker list (GET /api/activities — Ticket link / dependency pickers) never offers it", Array.isArray(pickerList) && !pickerList.some((a: any) => a.id === CA.id));
      const other = await act("C3 not mine", PA.id, DA.id, [DA.id], { createdById: admin.id });
      await restoreWs();
      check("C3e ...but not an unrelated Activity in the same Project (GET 403, absent from the list)", (await activityRoute.GET(req(undefined, "GET"), ctx(other.id))).status === 403 && !(await readList(creatorWithView)).includes(other.id));
      check("C3f Creator gains no Gantt module access (Activity Gantt redirects without gantt.view)", await redirects(() => ActivityGanttPage({ searchParams: Promise.resolve({}) })));
      check("C3g canCreateActivityInProject(PA) stays false for the Creator", !(await canCreateActivityInProject(creatorWithView.id, creatorWithView.role, null, { id: PA.id, departmentId: DA.id, projectRequestId: null })).ok);

      // C4 — the qualifying activity.view membership deactivated -> Creator visibility ends.
      await membershipFixture.update({ where: { id: cwvViewMembership.id }, data: { isActive: false } });
      check("C4a inactive membership never authorizes: Creator visibility ends (GET 403)", (await activityRoute.GET(req(undefined, "GET"), ctx(CA.id))).status === 403);
      check("C4b ...and the read list no longer includes it", !(await readList(creatorWithView)).includes(CA.id));
      await membershipFixture.update({ where: { id: cwvViewMembership.id }, data: { isActive: true } });
      check("C4c reactivated -> visible again", (await activityRoute.GET(req(undefined, "GET"), ctx(CA.id))).status === 200);
    }

    // ═══ S. Project selectors ═══
    console.log("\nS. Project selectors for Activity creation");
    {
      check("S0 (fixture) selU has an effective grant on Dept A", (await putGrants(admin, selU.id, [{ departmentId: DA.id, ...ALL }])) === 200);
      const listAll = async (u: U, q?: string) => {
        const out: any[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 50; i++) {
          const page = await listCreatableActivityProjects(u.id, u.role, u.customRoleId, { take: 2, cursor, q: q ?? null });
          out.push(...page.projects);
          if (page.projects.length < 2) break;
          cursor = page.projects[page.projects.length - 1].id;
        }
        return out;
      };
      const full = await listCreatableActivityProjects(selU.id, selU.role, selU.customRoleId, { take: 200 });
      const mine = full.projects.filter((p) => fixtureProjects.includes(p.id)).map((p) => p.id);
      const expected: string[] = [];
      for (const pid of fixtureProjects) {
        const p = await prisma.project.findUniqueOrThrow({ where: { id: pid }, select: { id: true, departmentId: true, projectRequestId: true } });
        if (p.departmentId && (await canCreateActivityInProject(selU.id, selU.role, selU.customRoleId, p)).ok) expected.push(pid);
      }
      check("S1 equivalence: selector list == canCreateActivityInProject over every fixture Project", sameSet(mine, expected), `list=${mine.length} expected=${expected.length}`);
      check("S2 includes own-department, implementing, Audience, request-origin Owner and accessible inactive-department Projects", [PB.id, PImpl.id, PAud.id, POwner.id, POff.id].every((id) => mine.includes(id)), JSON.stringify(mine));
      check("S3 excludes a Project reachable ONLY through a visibility grant (PA) — even though selU can read it", !mine.includes(PA.id) && (await pm.hasProjectReadAccess(selU.id, selU.role, selU.customRoleId, { id: PA.id, departmentId: DA.id, projectRequestId: null })));
      check("S4 excludes another Company's inaccessible Project and a Project without a Department", !mine.includes(PC.id) && !mine.includes(PNoDept.id));
      const pb = full.projects.find((p) => p.id === PB.id);
      check("S5 labels: Department name and Company name are returned", pb?.department?.name === DB.name && pb?.companyName === coA.name, JSON.stringify({ d: pb?.department?.name, c: pb?.companyName }));
      const paged = (await listAll(selU)).map((p) => p.id);
      check("S6 cursor pagination (take=2) returns the same set, no duplicates, stable order", sameSet(paged, full.projects.map((p) => p.id)) && new Set(paged).size === paged.length);
      const search = (await listAll(selU, "PImpl")).map((p) => p.id);
      check("S7 search (case-insensitive title) narrows to the match", search.length >= 1 && search.includes(PImpl.id) && !search.includes(PB.id));
      const byId = await listCreatableActivityProjects(selU.id, selU.role, selU.customRoleId, { projectId: PA.id });
      check("S8 a forged ?projectId= of a grant-only Project returns nothing", byId.projects.length === 0);
      const adminList = (await listCreatableActivityProjects(admin.id, admin.role, null, { take: 200, q: String(RUN_ID) })).projects.map((p) => p.id);
      check("S9 ADMIN: every fixture Project with a Department is creatable", [PB.id, PA.id, PImpl.id, PAud.id, PC.id, POff.id, POwner.id].every((id) => adminList.includes(id)) && !adminList.includes(PNoDept.id));
      const viewOnlyList = await listCreatableActivityProjects(viewOnlyU.id, viewOnlyU.role, null, {});
      check("S10 a user without activity.create: canCreate=false and no Projects", viewOnlyList.canCreate === false && viewOnlyList.projects.length === 0);
      const inactiveList = await listCreatableActivityProjects(inactiveMemberU.id, inactiveMemberU.role, null, {});
      check("S11 an INACTIVE membership never authorizes (no Projects)", inactiveList.projects.every((p) => !fixtureProjects.includes(p.id)));
      as(selU);
      const apiRes = await creatableRoute.GET(req(undefined, "GET", `http://localhost/api/activities/creatable-projects?take=200&q=${RUN_ID}`));
      const apiBody = await apiRes.json();
      check("S12 API returns the same set as the service", apiRes.status === 200 && sameSet(apiBody.projects.map((p: any) => p.id), mine));
      as(null);
      check("S13 API unauthenticated -> 401", (await creatableRoute.GET(req(undefined, "GET", "http://localhost/api/activities/creatable-projects"))).status === 401);
      // Server revalidation matches the selector: grant-only refused, inactive-department accessible allowed.
      as(selU);
      const refused = await activitiesRoute.POST(req(activityBody(`PMD S14 refused ${RUN_ID}`, PA.id)));
      check("S14 POST into a grant-only Project -> 403 forbidden_project, no row", refused.status === 403 && (await refused.json()).code === "forbidden_project" && (await prisma.projectActivity.count({ where: { title: `PMD S14 refused ${RUN_ID}` } })) === 0);
      const offOk = await activitiesRoute.POST(req(activityBody(`PMD S15 inactive dept ${RUN_ID}`, POff.id)));
      const offBody = await offOk.json();
      if (offBody?.id) ids.activities.push(offBody.id);
      check("S15 POST into an accessible Project of an INACTIVE department -> 201 (no new restriction)", offOk.status === 201, `got ${offOk.status} ${JSON.stringify(offBody).slice(0, 160)}`);
      const audOk = await activitiesRoute.POST(req(activityBody(`PMD S16 audience ${RUN_ID}`, PAud.id)));
      const audBody = await audOk.json();
      if (audBody?.id) ids.activities.push(audBody.id);
      check("S16 POST into an Audience Project of another department -> 201, inherits that Project's department", audOk.status === 201 && audBody.departmentId === DA.id);
      await putGrants(admin, selU.id, []);
    }

    // ═══ D. Dependency privacy ═══
    console.log("\nD. Dependency / related-record privacy");
    {
      const AV = await act("D visible A", PA.id, DA.id, [DA.id]);
      const BH1 = await act("D hidden B1 SECRET-TITLE-ONE", PB.id, DB.id, [DB.id]);
      const BH2 = await act("D hidden B2 SECRET-TITLE-TWO", PB.id, DB.id, [DB.id]);
      await restoreWs();
      const e1 = await prisma.activityDependency.create({ data: { predecessorId: AV.id, successorId: BH1.id, type: "FINISH_TO_START", createdById: admin.id } });
      const e2 = await prisma.activityDependency.create({ data: { predecessorId: BH1.id, successorId: BH2.id, type: "FINISH_TO_START", createdById: admin.id } });
      check("D0 (fixture) gv has an Activity grant on Dept A only", (await putGrants(admin, gv.id, [{ departmentId: DA.id, activityBelongsTo: true, activityImplementedBy: true, projectBelongsTo: true }])) === 200);
      as(gv);
      const r = await dependencies.GET(req(undefined, "GET", `http://localhost/api/dependencies?activityId=${AV.id}`));
      const raw = await r.text();
      const deps = JSON.parse(raw);
      const edge = deps.find((d: any) => d.id === e1.id);
      check("D1 GET ?activityId=<readable> -> 200 with the edge", r.status === 200 && !!edge);
      check("D2 ...the unreadable endpoint is masked: id null, neutral title, no status, restricted flag", edge?.successorId === null && edge?.successor?.id === null && edge?.successor?.title === "Restricted activity" && edge?.successor?.status === null && edge?.successor?.restricted === true);
      check("D3 RAW response never contains the hidden Activity's id or title", !raw.includes(BH1.id) && !raw.includes("SECRET-TITLE-ONE") && !raw.includes(BH2.id) && !raw.includes("SECRET-TITLE-TWO"));
      check("D4 the readable endpoint stays intact", edge?.predecessorId === AV.id && edge?.predecessor?.title === AV.title);
      check("D5 GET ?activityId=<unreadable> -> 403", (await dependencies.GET(req(undefined, "GET", `http://localhost/api/dependencies?activityId=${BH1.id}`))).status === 403);
      const allRaw = await (await dependencies.GET(req(undefined, "GET", "http://localhost/api/dependencies"))).text();
      const all = JSON.parse(allRaw);
      check("D6 GET (no activityId): the both-unreadable edge is never returned", !all.some((d: any) => d.id === e2.id));
      check("D7 ...and the raw list leaks no hidden id/title", !allRaw.includes(BH1.id) && !allRaw.includes("SECRET-TITLE-ONE") && !allRaw.includes("SECRET-TITLE-TWO"));
      const detailRaw = await (await activityRoute.GET(req(undefined, "GET"), ctx(AV.id))).text();
      check("D8 Activity detail (grant viewer) raw response leaks no hidden dependency endpoint", !detailRaw.includes(BH1.id) && !detailRaw.includes("SECRET-TITLE-ONE"));
      const gantt = await ganttOf(ActivityGanttPage, {});
      const ganttJson = JSON.stringify(gantt ?? {});
      check("D9 Activity Gantt (grant viewer) renders the readable Activity", !!gantt && ganttJson.includes(AV.id));
      check("D10 ...Gantt dependencies require BOTH ends visible (edge to the hidden Activity omitted) and leak nothing", !(gantt?.dependencies ?? []).some((d: any) => d.id === e1.id || d.id === e2.id) && !ganttJson.includes(BH1.id) && !ganttJson.includes("SECRET-TITLE-ONE"));
      as(admin);
      const adminDeps = await (await dependencies.GET(req(undefined, "GET", `http://localhost/api/dependencies?activityId=${AV.id}`))).json();
      const adminEdge = adminDeps.find((d: any) => d.id === e1.id);
      check("D11 an authorized viewer (ADMIN) sees both real endpoints", adminEdge?.successorId === BH1.id && adminEdge?.successor?.title === BH1.title);
      const rows = await prisma.activityDependency.findMany({ where: { id: { in: [e1.id, e2.id] } }, select: { id: true, predecessorId: true, successorId: true } });
      check("D12 the stored dependency rows are unchanged", rows.length === 2 && rows.some((x) => x.id === e1.id && x.successorId === BH1.id) && rows.some((x) => x.id === e2.id && x.predecessorId === BH1.id));
      as(gv);
      check("D13 the grant viewer cannot delete a dependency (403/forbidden)", [401, 403].includes((await (await import("@/app/api/dependencies/[id]/route")).DELETE(req(undefined, "DELETE"), ctx(e1.id))).status));
      // B — no Ticket leakage through grants.
      const statusA = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: DA.id, isDefault: true }, select: { id: true } });
      const t = await prisma.ticket.create({ data: { title: `PMD linked ticket ${RUN_ID}`, description: "x", departmentId: DA.id, statusId: statusA.id, requesterId: admin.id, projectId: PA.id, activityId: AV.id } });
      ids.tickets.push(t.id);
      check("B1 a grant viewer of the Activity/Project still cannot view the linked Ticket", !(await canViewTicket(gv.id, gv.role, { ...t, assignedAgentId: null })));
      const avDetail = await (await activityRoute.GET(req(undefined, "GET"), ctx(AV.id))).text();
      check("B2 ...and the Activity detail response leaks no linked Ticket title", !avDetail.includes(`PMD linked ticket ${RUN_ID}`));
      as(creatorWithView);
      check("B3 a Creator cannot view a Ticket linked to its Activity either", !(await canViewTicket(creatorWithView.id, creatorWithView.role, { ...t, assignedAgentId: null })));
      await putGrants(admin, gv.id, []);
    }

    // ═══ A. Authentication on POST /api/activities ═══
    console.log("\nA. Authentication / authorization on POST /api/activities");
    {
      const count = (title: string) => prisma.projectActivity.count({ where: { title } });
      as(null);
      const t1 = `PMD A1 anon ${RUN_ID}`;
      const r1 = await activitiesRoute.POST(req(activityBody(t1, PB.id)));
      check("A1 unauthenticated -> 401 (not 500), no row", r1.status === 401 && (await count(t1)) === 0, `got ${r1.status}`);
      simulateExpiredToken = true;
      const t2 = `PMD A2 expired ${RUN_ID}`;
      const r2 = await activitiesRoute.POST(req(activityBody(t2, PB.id)));
      const b2 = await r2.json();
      simulateExpiredToken = false;
      check("A2 expired session -> 401 SESSION_EXPIRED, no row", r2.status === 401 && b2.code === "SESSION_EXPIRED" && (await count(t2)) === 0, `got ${r2.status} ${JSON.stringify(b2)}`);
      as(viewOnlyU);
      const t3 = `PMD A3 forbidden ${RUN_ID}`;
      const r3 = await activitiesRoute.POST(req(activityBody(t3, PB.id)));
      check("A3 authenticated without activity.create -> 403, no row", r3.status === 403 && (await count(t3)) === 0, `got ${r3.status}`);
      as(selU);
      const r4 = await activitiesRoute.POST(req({ title: "x", projectId: PB.id, taskTypeId: taskType.id, implementationWorkspaces: [{ departmentId: DA.id }] }));
      check("A4 validation error (title too short) keeps its existing 4xx (not 401/500)", r4.status >= 400 && r4.status < 500 && r4.status !== 401 && r4.status !== 403, `got ${r4.status}`);
      const r5 = await activitiesRoute.POST(req({ title: `PMD A5 no ws ${RUN_ID}`, projectId: PB.id, taskTypeId: taskType.id }));
      check("A5 missing implementing department -> 400 workspace_required (unchanged)", r5.status === 400 && (await r5.json()).code === "workspace_required");
      check("A6 no side effects from any refused attempt", (await count(`PMD A5 no ws ${RUN_ID}`)) === 0);
    }

    // ═══ G. Gantt beyond 150 rows ═══
    console.log("\nG. Gantt beyond 150 rows");
    {
      const N = 160;
      const PG = await proj("G Activity Gantt Project", DG.id, [DG.id]);
      const gIds: string[] = [];
      for (let i = 0; i < N; i++) {
        const day = new Date(Date.UTC(2027, 0, 1 + (i % 300)));
        const a = await fixtureCreateActivity(prisma, { data: { title: `PMD G row ${String(i).padStart(3, "0")} ${RUN_ID}`, projectId: PG.id, departmentId: DG.id, taskTypeId: taskType.id, expectedStartDate: day, expectedFinishDate: day, startDate: day, dueDate: day } as any, select: { id: true } }, { workspaces: [DG.id] });
        ids.activities.push(a.id); gIds.push(a.id);
      }
      const lastEdge = await prisma.activityDependency.create({ data: { predecessorId: gIds[0], successorId: gIds[N - 1], type: "FINISH_TO_START", createdById: admin.id } });
      as(admin);
      const ag = await ganttOf(ActivityGanttPage, { departmentId: DG.id });
      const rendered = (ag?.groups ?? []).flatMap((g: any) => (g.children ?? []).map((c: any) => c.id));
      check(`G1 Activity Gantt delivers all ${N} Activities (> 150) to the client`, gIds.every((id) => rendered.includes(id)), `rendered=${rendered.filter((id: string) => gIds.includes(id)).length}`);
      check("G2 ...including rows past 150 and the dependency to the last row", rendered.includes(gIds[N - 1]) && (ag?.dependencies ?? []).some((d: any) => d.id === lastEdge.id));
      const pIds: string[] = [];
      for (let i = 0; i < N; i++) {
        const p = await fixtureCreateProject(prisma, { data: { title: `PMD GP ${String(i).padStart(3, "0")} ${RUN_ID}`, departmentId: DG.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, expectedStartDate: new Date(Date.UTC(2027, 1, 1 + (i % 200))), expectedFinishDate: new Date(Date.UTC(2027, 1, 2 + (i % 200))) } as any, select: { id: true } }, { workspaces: [DG.id] });
        ids.projects.push(p.id); pIds.push(p.id);
      }
      const pg = await ganttOf(ProjectGanttPage, { departmentId: DG.id });
      const groupIds = (pg?.groups ?? []).map((g: any) => g.id);
      check(`G3 Project Gantt delivers all ${N} Projects (> 150) to the client`, pIds.every((id) => groupIds.includes(id)), `rendered=${groupIds.filter((id: string) => pIds.includes(id)).length}`);
      check("G4 ...the last Project (past 150) is present", groupIds.includes(pIds[N - 1]));
    }

    // ═══ B. Dashboard consistency ═══
    console.log("\nB. Projects Dashboard consistency");
    {
      await putGrants(admin, selU.id, [{ departmentId: DA.id, ...ALL }]);
      const d = await getProjectsDashboardData(selU.id, selU.role, DB.id);
      const op = await buildProjectListWhere(selU.id, selU.role, DB.id);
      const opIds = "denied" in op ? [] : (await prisma.project.findMany({ where: op as any, select: { id: true } })).map((p) => p.id);
      const gw = pm.projectGrantWhere(await pm.getEffectivePmVisibility(selU.id, selU.role), undefined);
      const gIds = gw ? (await prisma.project.findMany({ where: gw as any, select: { id: true } })).map((p) => p.id) : [];
      const expected = new Set([...opIds, ...gIds]);
      check("B4 dashboard total = header scope ∪ grants, regardless of the header (PA counted with header = Dept B)", !("denied" in d) && (d as any).totalProjects === expected.size && gIds.includes(PA.id), `total=${(d as any).totalProjects} expected=${expected.size}`);
      await putGrants(admin, selU.id, []);
    }
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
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
