/**
 * Global Project Management through dynamic RBAC — acceptance suite.
 *
 * Organization-wide SCOPE keys (lib/global-scope-permissions.ts):
 *   project.scope.all, activity.scope.all, projectRequest.scope.all
 * lift the action keys the SAME global role holds from "my Department
 * Memberships" to "every Department". Scope never grants an action, never
 * comes from a DepartmentMembership, and never touches Tickets.
 *
 * Covers the ten acceptance criteria with real route handlers and services,
 * custom roles created through the data model, users with NO Department
 * Membership, and isolated fixtures removed afterwards. Only @/lib/auth,
 * next/headers (cookie store) and side-effect-only hooks are mocked.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *   --experimental-test-module-mocks --import tsx scripts/test-global-project-management-rbac.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthProvider, MembershipSource, DepartmentRole, Role, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

type SessionUser = { id: string; role: Role; customRoleId: string | null };
let currentSession: { user: SessionUser } | null = null;
const cookieJar = new Map<string, string>();
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name)! } : undefined),
      set: (name: string, value: string) => void cookieJar.set(name, value),
    }),
    headers: async () => new Headers(),
  },
});
const as = (u: SessionUser) => {
  currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } };
};

const RUN = Date.now();
const isUnrestricted = (w: unknown) => !!w && typeof w === "object" && !("denied" in (w as object)) && Object.keys(w as object).length === 0;
const isDenied = (w: unknown) => !!w && typeof w === "object" && "denied" in (w as object);

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

  const projectRoute = await import("@/app/api/projects/[id]/route");
  const projectsCollection = await import("@/app/api/projects/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const ticketRoute = await import("@/app/api/tickets/[id]/route");
  const approval = await import("@/app/api/project-requests/[id]/approval/route");
  const workspaceActive = await import("@/app/api/workspace/active/route");
  const workspaceSearch = await import("@/app/api/workspace/search/route");
  const rolePermRoute = await import("@/app/api/admin/roles/[id]/permissions/[permId]/route");
  const scope = await import("@/lib/services/department-scope-service");
  const workspace = await import("@/lib/services/workspace-service");
  const globalScope = await import("@/lib/services/global-scope-service");
  const requests = await import("@/lib/services/project-request-service");
  const gantt = await import("@/lib/services/project-gantt-filter-service");
  const dashboard = await import("@/lib/services/projects-dashboard-service");

  const req = (method = "GET", body?: unknown, url = "http://localhost/x") =>
    new NextRequest(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const idp = (id: string) => ({ params: Promise.resolve({ id }) });

  const userIds: string[] = [];
  const deptIds: string[] = [];
  const roleIds: string[] = [];
  const roleKeys: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const ticketIds: string[] = [];
  const requestIds: string[] = [];

  async function makeRole(tag: string, scopeKind: RoleScope, keys: string[]) {
    const r = await prisma.customRole.create({ data: { key: `GPM_${tag}_${RUN}`, name: `GPM ${tag} ${RUN}`, isBuiltIn: false, scope: scopeKind, isActive: true } });
    roleIds.push(r.id);
    roleKeys.push(r.key);
    for (const key of keys) await grant(r.key, key);
    return r;
  }
  async function grant(roleKey: string, permKey: string) {
    const perm = await prisma.permission.findUniqueOrThrow({ where: { key: permKey } });
    await prisma.rolePermission.upsert({ where: { roleKey_permissionId: { roleKey, permissionId: perm.id } }, update: {}, create: { roleKey, permissionId: perm.id } });
  }
  async function revoke(roleKey: string, permKey: string) {
    const perm = await prisma.permission.findUniqueOrThrow({ where: { key: permKey } });
    await prisma.rolePermission.deleteMany({ where: { roleKey, permissionId: perm.id } });
  }
  async function makeUser(tag: string, role: Role, customRoleId: string | null = null): Promise<SessionUser> {
    const u = await prisma.user.create({ data: { email: `gpm-${tag}-${RUN}@kinsen.gr`, name: `GPM ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  }

  try {
    // ── Fixtures ───────────────────────────────────────────────────────────
    const deptA = await createDepartment({ name: `GPM-A-${RUN}`, slug: `gpm-a-${RUN}` });
    const deptB = await createDepartment({ name: `GPM-B-${RUN}`, slug: `gpm-b-${RUN}` });
    deptIds.push(deptA.id, deptB.id);
    const statusA = (await prisma.ticketStatus.findFirst({ where: { departmentId: deptA.id }, orderBy: { order: "asc" }, select: { id: true } }))!;

    const owner = await makeUser("owner", Role.USER);
    const admin = await makeUser("admin", Role.ADMIN);
    const director = await makeUser("director", Role.DIRECTOR);
    const itAgent = await makeUser("it-agent", Role.IT_AGENT);

    const GPM_KEYS = [
      "project.scope.all", "activity.scope.all", "projectRequest.scope.all",
      "project.view", "project.create", "project.edit",
      "activity.view", "activity.create", "activity.edit", "activity.assign",
      "gantt.view", "resourcePlanning.view",
    ];
    const gpmRole = await makeRole("MANAGER", RoleScope.GLOBAL, GPM_KEYS);
    const viewerRole = await makeRole("VIEWER", RoleScope.GLOBAL, ["project.scope.all", "activity.scope.all", "project.view", "activity.view", "gantt.view"]);
    const projectsOnlyRole = await makeRole("PROJECTS_ONLY", RoleScope.GLOBAL, ["project.scope.all", "project.view", "project.edit", "gantt.view"]);
    const scopeOnlyRole = await makeRole("SCOPE_ONLY", RoleScope.GLOBAL, ["project.scope.all", "activity.scope.all"]);
    const noScopeRole = await makeRole("NO_SCOPE", RoleScope.GLOBAL, ["project.view", "activity.view"]);
    const deptRole = await makeRole("DEPT", RoleScope.DEPARTMENT, ["project.view", "project.edit", "activity.view"]);
    const bothRole = await makeRole("BOTH", RoleScope.BOTH, ["project.view"]);

    const gpm = await makeUser("manager", Role.USER, gpmRole.id);
    const viewer = await makeUser("viewer", Role.USER, viewerRole.id);
    const projectsOnly = await makeUser("projects-only", Role.USER, projectsOnlyRole.id);
    const scopeOnly = await makeUser("scope-only", Role.USER, scopeOnlyRole.id);
    const noScope = await makeUser("no-scope", Role.USER, noScopeRole.id);
    const deptUser = await makeUser("dept-user", Role.USER);
    await membershipFixture.create({ data: { userId: deptUser.id, departmentId: deptA.id, role: DepartmentRole.REQUESTER, customRoleId: deptRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });

    const mkProject = async (deptId: string, tag: string) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `GPM Project ${tag} ${RUN}`, departmentId: deptId, ownerId: owner.id } });
      projectIds.push(p.id);
      return p;
    };
    const mkActivity = async (deptId: string, tag: string, projectId?: string) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `GPM Activity ${tag} ${RUN}`, departmentId: deptId, ...(projectId ? { projectId } : {}) } });
      activityIds.push(a.id);
      return a;
    };
    const projectA = await mkProject(deptA.id, "A");
    const projectB = await mkProject(deptB.id, "B");
    const activityB = await mkActivity(deptB.id, "B", projectB.id);
    const activityA = await mkActivity(deptA.id, "A", projectA.id);
    const ticketB = await prisma.ticket.create({ data: { title: `GPM Ticket ${RUN}`, description: "fixture ticket body", statusId: statusA.id, requesterId: owner.id, departmentId: deptA.id } });
    ticketIds.push(ticketB.id);
    const requestB = await prisma.projectRequest.create({ data: { title: `GPM Request ${RUN}`, description: "Global scope fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: deptB.id, status: "PENDING_APPROVAL" } });
    requestIds.push(requestB.id);
    const fixtureProjectIds = [projectA.id, projectB.id];
    const fixtureActivityIds = [activityA.id, activityB.id];
    const countProjects = async (w: unknown) => prisma.project.count({ where: { AND: [w as object, { id: { in: fixtureProjectIds } }] } });
    const countActivities = async (w: unknown) => prisma.projectActivity.count({ where: { AND: [w as object, { id: { in: fixtureActivityIds } }] } });

    // ── 1/2. Global Project Manager: every Department, no membership ───────
    console.log("\n1-2. Global Project Manager (custom GLOBAL role, no Department Membership)");
    check("1a. holds no Department Membership", (await prisma.departmentMembership.count({ where: { userId: gpm.id } })) === 0);
    const gpmProjects = await scope.buildProjectListWhere(gpm.id, gpm.role);
    check("1b. Project list scope is unrestricted and lists both Departments' Projects", isUnrestricted(gpmProjects) && (await countProjects(gpmProjects)) === 2);
    const gpmProjectsB = await scope.buildProjectListWhere(gpm.id, gpm.role, deptB.id);
    check("1c. filtering to a non-member Department is allowed (not denied) and scoped to it", !isDenied(gpmProjectsB) && (await countProjects(gpmProjectsB)) === 1);
    const gpmActivities = await scope.buildActivityListWhere(gpm.id, gpm.role);
    check("1d. Activity list scope is unrestricted", isUnrestricted(gpmActivities) && (await countActivities(gpmActivities)) === 2);
    const depts = (await scope.getAccessibleDepartmentSummaries(gpm.id, gpm.role, "project.view")).map((d) => d.id);
    check("1e. Department filter/picker offers non-member Departments", depts.includes(deptA.id) && depts.includes(deptB.id));
    const creatable = (await scope.getCreatableDepartmentOptions(gpm.id, gpm.role, "project.create")).map((d) => d.id);
    check("1f. create picker offers every Department (global project.create + scope)", creatable.includes(deptB.id));
    const createB = await scope.resolveDepartmentForCreate(gpm.id, gpm.role, deptB.id, "activity.create");
    check("1g. create resolves in a non-member Department", !("denied" in createB) && createB.departmentId === deptB.id);
    const createNone = await scope.resolveDepartmentForCreate(gpm.id, gpm.role, null, "project.create");
    check("1h. create without a Department asks for one (workspace_required), never pending_setup", "denied" in createNone && createNone.denied === "workspace_required");

    as(gpm);
    check("2a. GET Project in non-member Department -> 200", (await projectRoute.GET(req(), idp(projectB.id))).status === 200);
    const patchP = await projectRoute.PATCH(req("PATCH", { title: `GPM Project B edited ${RUN}` }), idp(projectB.id));
    check("2b. PATCH Project there -> 200", patchP.status === 200, `got ${patchP.status}`);
    check("2c. GET Activity there -> 200", (await activityRoute.GET(req(), idp(activityB.id))).status === 200);
    const patchA = await activityRoute.PATCH(req("PATCH", { title: `GPM Activity B edited ${RUN}` }), idp(activityB.id));
    check("2d. PATCH Activity there -> 200", patchA.status === 200, `got ${patchA.status}`);
    const created = await projectsCollection.POST(req("POST", { title: `GPM Created ${RUN}`, departmentId: deptB.id, implementationWorkspaces: [{ departmentId: deptB.id }] }));
    const createdBody = await created.json().catch(() => ({}));
    if (createdBody?.id) projectIds.push(createdBody.id);
    check("2e. POST Project into a non-member Department -> 201/200", created.status === 201 || created.status === 200, `got ${created.status} ${JSON.stringify(createdBody).slice(0, 160)}`);
    const listRes = await projectsCollection.GET(req("GET", undefined, `http://localhost/api/projects?departmentId=${deptB.id}&limit=50`));
    check("2f. GET /api/projects?departmentId=<non-member> -> 200", listRes.status === 200);

    console.log("\n   Project Requests (projectRequest.scope.all)");
    check("2g. can view a Request in a non-member Department", await requests.canViewProjectRequest(gpm.id, gpm.role, gpm.customRoleId, requestB));
    const gpmReqScope = await requests.resolveApprovalScope(gpm.id, gpm.role, gpm.customRoleId);
    check("2h. History reads every Request; no approval scope", gpmReqScope.readsAllRequests === true && !gpmReqScope.hasGlobalApprove && gpmReqScope.approveDepartmentIds.length === 0);
    check("2i. History where is unrestricted", Object.keys(requests.buildHistoryWhere(gpm.id, gpmReqScope)).length === 0);
    const awaiting = requests.buildAwaitingMyApprovalWhere(gpm.id, gpmReqScope) as { id?: { in: string[] } };
    check("2j. Awaiting-approval queue stays empty (scope is not approval)", Array.isArray(awaiting.id?.in) && awaiting.id!.in.length === 0);

    // ── 3. Read-only global user cannot write ──────────────────────────────
    console.log("\n3. Global read-only (scope + view keys only)");
    check("3a. lists every Department's Projects", isUnrestricted(await scope.buildProjectListWhere(viewer.id, viewer.role)));
    as(viewer);
    check("3b. GET Project/Activity in non-member Department -> 200", (await projectRoute.GET(req(), idp(projectB.id))).status === 200 && (await activityRoute.GET(req(), idp(activityB.id))).status === 200);
    const vPatchP = (await projectRoute.PATCH(req("PATCH", { title: `viewer hijack ${RUN}` }), idp(projectB.id))).status;
    const vPatchA = (await activityRoute.PATCH(req("PATCH", { title: `viewer hijack ${RUN}` }), idp(activityB.id))).status;
    check("3c. PATCH Project / Activity -> 403", vPatchP === 403 && vPatchA === 403, `project ${vPatchP}, activity ${vPatchA}`);
    const vCreate = await projectsCollection.POST(req("POST", { title: `viewer create ${RUN}`, departmentId: deptB.id, implementationWorkspaces: [{ departmentId: deptB.id }] }));
    check("3d. POST Project -> 403", vCreate.status === 403, `got ${vCreate.status}`);
    check("3e. create picker is empty", (await scope.getCreatableDepartmentOptions(viewer.id, viewer.role, "project.create")).length === 0);

    // ── 4. Sensitive actions stay independent ──────────────────────────────
    console.log("\n4. Approval / deletion stay independently controlled");
    as(gpm);
    const delP = (await projectRoute.DELETE(req("DELETE"), idp(projectB.id))).status;
    const delA = (await activityRoute.DELETE(req("DELETE"), idp(activityB.id))).status;
    check("4a. DELETE Project / Activity without *.delete -> 403", delP === 403 && delA === 403, `project ${delP}, activity ${delA}`);
    const appr = await approval.POST(req("POST", { decision: "approve", businessAssessment: "Scope is not approval." }), idp(requestB.id));
    check("4b. Final approval without projectRequest.approve -> 403", appr.status === 403, `got ${appr.status}`);
    check("4c. Request still PENDING_APPROVAL", (await prisma.projectRequest.findUniqueOrThrow({ where: { id: requestB.id } })).status === "PENDING_APPROVAL");
    check("4d. scope never lifts approval/eligibility keys", !(await globalScope.holdsGlobalScope(gpm.id, gpm.role, "projectRequest.approve")) && !(await globalScope.holdsGlobalScope(gpm.id, gpm.role, "activity.assignable")) && !(await globalScope.holdsGlobalScope(gpm.id, gpm.role, "ticket.view")));

    // ── 5. Projects-only access exposes no Requests, Activities or Tickets ─
    console.log("\n5. Projects-only global access");
    check("5a. Projects: every Department", isUnrestricted(await scope.buildProjectListWhere(projectsOnly.id, projectsOnly.role)));
    const poActs = await scope.buildActivityListWhere(projectsOnly.id, projectsOnly.role);
    check("5b. Activities: none listed", !isUnrestricted(poActs) && (await countActivities(poActs)) === 0);
    check("5c. Activity list for a Department -> denied", isDenied(await scope.buildActivityListWhere(projectsOnly.id, projectsOnly.role, deptB.id)));
    check("5d. Project Request not viewable", !(await requests.canViewProjectRequest(projectsOnly.id, projectsOnly.role, projectsOnly.customRoleId, requestB)));
    check("5e. Ticket list matches nothing", (await prisma.ticket.count({ where: { AND: [(await scope.buildTicketListWhere(projectsOnly.id, projectsOnly.role)) as object, { id: ticketB.id }] } })) === 0);
    as(projectsOnly);
    check("5f. GET Activity -> 403, GET Ticket -> 403", (await activityRoute.GET(req(), idp(activityB.id))).status === 403 && (await ticketRoute.GET(req(), idp(ticketB.id))).status === 403);
    const poGantt = await gantt.resolveProjectGanttScope(projectsOnly.id, projectsOnly.role, gantt.GANTT_ALL_DEPARTMENTS, { departmentId: null, isAllSelected: true });
    check("5g. Project Gantt: all Departments selectable", poGantt.kind === "ok" && poGantt.canSelectAllDepartments);
    const poGanttActs = poGantt.kind === "ok" ? poGantt.activityScopeWhere : undefined;
    check("5h. Project Gantt Activity bars limited to the user's own Activity scope (none)", !!poGanttActs && (await countActivities(poGanttActs)) === 0);
    const poDash = await dashboard.getProjectsDashboardData(projectsOnly.id, projectsOnly.role, deptB.id);
    check("5i. Projects dashboard for a Department: Projects counted, zero Activity metrics, not denied", !("denied" in poDash) && poDash.totalProjects >= 1 && poDash.totalActivities === 0);
    const poFlags = await scope.getNavVisibilityFlags(projectsOnly.id, projectsOnly.role, projectsOnly.customRoleId);
    check("5j. navigation: Projects yes; Activities, Tickets no", poFlags.canViewProjects && !poFlags.canViewActivities && !poFlags.canViewTickets && !poFlags.canCreateTickets);

    // ── 6. Gantt, Resource Planning, dashboards, selectors, workspace ──────
    console.log("\n6. Gantt / Resource Planning / dashboard / workspace selector");
    const gGantt = await gantt.resolveProjectGanttScope(gpm.id, gpm.role, gantt.GANTT_ALL_DEPARTMENTS, { departmentId: null, isAllSelected: true });
    check("6a. Project Gantt (All) for the manager: unrestricted", gGantt.kind === "ok" && isUnrestricted(gGantt.scopeWhere) && gGantt.activityScopeWhere === undefined);
    check("6b. Activity Gantt scope unrestricted", isUnrestricted(await scope.buildImplementationScopeWhere(gpm.id, gpm.role, "activity.view")));
    const rp = await scope.buildResourcePlanningWhere(gpm.id, gpm.role, deptB.id);
    check("6c. Resource Planning in a non-member Department allowed", !isDenied(rp));
    check("6d. Resource Planning denied without resourcePlanning.view (viewer)", isDenied(await scope.buildResourcePlanningWhere(viewer.id, viewer.role, deptB.id)));
    const gDash = await dashboard.getProjectsDashboardData(gpm.id, gpm.role, undefined);
    check("6e. Projects dashboard (All) counts both Departments", !("denied" in gDash) && gDash.totalProjects >= 2 && gDash.totalActivities >= 2);
    const moduleWs = await workspace.resolveActiveWorkspace(gpm.id, gpm.role, deptB.id, { orgWideScope: true });
    check("6f. module workspace accepts a non-member Department", moduleWs.departmentId === deptB.id && moduleWs.canViewAllDepartments && !moduleWs.isSystemAdmin);
    const moduleAll = await workspace.resolveActiveWorkspace(gpm.id, gpm.role, workspace.ALL_WORKSPACES_VALUE, { orgWideScope: true });
    check("6g. module workspace accepts All Departments", moduleAll.isAllSelected && moduleAll.departmentId === null);
    const moduleDefault = await workspace.resolveActiveWorkspace(gpm.id, gpm.role, null, { orgWideScope: true });
    check("6h. no selection and no membership -> All Departments (never the empty state)", moduleDefault.isAllSelected);
    const ticketWs = await workspace.resolveActiveWorkspace(gpm.id, gpm.role, deptB.id);
    check("6i. Ticket (membership) workspace ignores the selection: no Department", ticketWs.departmentId === null && ticketWs.departments.length === 0 && !ticketWs.isAllSelected);
    cookieJar.clear();
    as(projectsOnly);
    const poSetAll = await workspaceActive.POST(req("POST", { departmentId: workspace.ALL_WORKSPACES_VALUE, permissionKey: "activity.view" }));
    check("6i2. Projects-only user cannot select All from an Activities page (no Activity scope) -> 403", poSetAll.status === 403);
    as(gpm);
    const setB = await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "project.view" }));
    check("6j. POST /api/workspace/active non-member Department (from a Projects page) -> 200", setB.status === 200);
    const setAll = await workspaceActive.POST(req("POST", { departmentId: workspace.ALL_WORKSPACES_VALUE, permissionKey: "activity.view" }));
    check("6k. POST /api/workspace/active All (from an Activities page) -> 200", setAll.status === 200);
    const search = await workspaceSearch.GET(req("GET", undefined, `http://localhost/api/workspace/search?q=GPM-B-${RUN}&permissionKey=project.view`));
    const searchBody = await search.json();
    check("6l. workspace search finds non-member Departments", search.status === 200 && searchBody.workspaces.some((w: { id: string }) => w.id === deptB.id));
    as(deptUser);
    const deptSet = await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "project.view" }));
    check("6m. a department user still cannot select a non-member Department -> 403", deptSet.status === 403);
    const deptSearch = await (await workspaceSearch.GET(req("GET", undefined, `http://localhost/api/workspace/search?q=GPM-B-${RUN}&permissionKey=project.view`))).json();
    check("6n. ... nor find it in search", !deptSearch.workspaces.some((w: { id: string }) => w.id === deptB.id));

    // ── 7. Unauthorized direct API calls ───────────────────────────────────
    console.log("\n7. Unauthorized direct API calls");
    as(scopeOnly);
    const so = {
      projectGet: (await projectRoute.GET(req(), idp(projectB.id))).status,
      activityGet: (await activityRoute.GET(req(), idp(activityB.id))).status,
      projectPatch: (await projectRoute.PATCH(req("PATCH", { title: `scope hijack ${RUN}` }), idp(projectB.id))).status,
      activityDelete: (await activityRoute.DELETE(req("DELETE"), idp(activityB.id))).status,
    };
    check("7a. scope keys alone: GET/PATCH/DELETE -> 403", Object.values(so).every((s) => s === 403), JSON.stringify(so));
    check("7b. scope keys alone: no list scope", !isUnrestricted(await scope.buildProjectListWhere(scopeOnly.id, scopeOnly.role)) && !isUnrestricted(await scope.buildActivityListWhere(scopeOnly.id, scopeOnly.role)));
    const soSet = await workspaceActive.POST(req("POST", { departmentId: workspace.ALL_WORKSPACES_VALUE, permissionKey: "project.view" }));
    check("7c. scope keys alone: cannot select All Departments -> 403", soSet.status === 403);
    as(projectsOnly);
    const poDel = (await projectRoute.DELETE(req("DELETE"), idp(projectB.id))).status;
    check("7d. Projects-only: DELETE Project -> 403", poDel === 403);

    // ── 8. Revocation ──────────────────────────────────────────────────────
    console.log("\n8. Revocation through the existing role lifecycle");
    await revoke(gpmRole.key, "project.scope.all");
    const revokedProjects = await scope.buildProjectListWhere(gpm.id, gpm.role);
    check("8a. project.scope.all removed -> Project list no longer organization-wide", !isUnrestricted(revokedProjects) && (await countProjects(revokedProjects)) === 0);
    check("8b. ... non-member Department filter denied again", isDenied(await scope.buildProjectListWhere(gpm.id, gpm.role, deptB.id)));
    check("8c. ... Activities unaffected (independent scope)", isUnrestricted(await scope.buildActivityListWhere(gpm.id, gpm.role)));
    await revoke(gpmRole.key, "projectRequest.scope.all");
    check("8d. projectRequest.scope.all removed -> Request no longer viewable", !(await requests.canViewProjectRequest(gpm.id, gpm.role, gpm.customRoleId, requestB)));
    await revoke(gpmRole.key, "activity.scope.all");
    check("8e. all scope removed -> no workspace-wide selector", !(await globalScope.holdsGlobalScope(gpm.id, gpm.role, "project.view")) && !(await globalScope.holdsGlobalScope(gpm.id, gpm.role, "activity.view")));
    await revoke(gpmRole.key, "activity.edit");
    as(gpm);
    const revokedPatch = (await activityRoute.PATCH(req("PATCH", { title: `after revoke ${RUN}` }), idp(activityB.id))).status;
    check("8f. action key removed -> PATCH Activity -> 403", revokedPatch === 403, `got ${revokedPatch}`);
    await prisma.customRole.update({ where: { id: viewerRole.id }, data: { isActive: false } });
    check("8g. custom role deactivated -> no organization-wide scope", !isUnrestricted(await scope.buildProjectListWhere(viewer.id, viewer.role)));
    await prisma.customRole.update({ where: { id: viewerRole.id }, data: { isActive: true } });

    // ── 9. Department-scoped assignments never grant organization-wide access
    console.log("\n9. Department-scoped assignments cannot grant organization-wide access");
    as(admin);
    const scopePerm = await prisma.permission.findUniqueOrThrow({ where: { key: "project.scope.all" } });
    const toDept = await rolePermRoute.POST(req("POST"), { params: Promise.resolve({ id: deptRole.id, permId: scopePerm.id }) });
    const toDeptBody = await toDept.json();
    check("9a. granting project.scope.all to a DEPARTMENT role -> 400 invalid_permission_scope", toDept.status === 400 && toDeptBody.code === "invalid_permission_scope");
    const toBoth = await rolePermRoute.POST(req("POST"), { params: Promise.resolve({ id: bothRole.id, permId: scopePerm.id }) });
    check("9b. granting it to a BOTH role -> 400", toBoth.status === 400);
    const toGlobal = await rolePermRoute.POST(req("POST"), { params: Promise.resolve({ id: noScopeRole.id, permId: scopePerm.id }) });
    check("9c. granting it to a GLOBAL role -> 200", toGlobal.status === 200 || toGlobal.status === 201, `got ${toGlobal.status}`);
    await revoke(noScopeRole.key, "project.scope.all");
    // Even if the key were forced onto a membership role directly in the DB:
    await grant(deptRole.key, "project.scope.all");
    const duScope = await scope.resolveWorkspaceScopeDepartments(deptUser.id, deptUser.role, "project.view");
    check("9d. membership role holding project.scope.all: still only its own Department", "ids" in duScope && duScope.ids.length === 1 && duScope.ids[0] === deptA.id);
    check("9e. ... no access to another Department's Project", !(await scope.hasEffectiveEntityPermission(deptUser.id, deptUser.role, deptUser.customRoleId, deptB.id, "project.view")));
    as(deptUser);
    check("9f. ... GET Project in that Department -> 403", (await projectRoute.GET(req(), idp(projectB.id))).status === 403);
    await revoke(deptRole.key, "project.scope.all");

    // ── 10. Existing behaviour unchanged ───────────────────────────────────
    console.log("\n10. Administrator, Director, department-user and built-in behaviour unchanged");
    check("10a. Administrator: unrestricted Projects and Activities", isUnrestricted(await scope.buildProjectListWhere(admin.id, admin.role)) && isUnrestricted(await scope.buildActivityListWhere(admin.id, admin.role)));
    check("10b. Director: unrestricted reads", isUnrestricted(await scope.buildProjectListWhere(director.id, director.role)));
    check("10c. Director: still no project.edit outside a grant", !(await scope.hasEffectiveEntityPermission(director.id, director.role, null, deptB.id, "project.edit")));
    check("10d. Director: unchanged workspace (every Department)", (await workspace.resolveActiveWorkspace(director.id, director.role, deptB.id)).departmentId === deptB.id);
    const itList = await scope.buildProjectListWhere(itAgent.id, itAgent.role);
    check("10e. built-in IT_AGENT (global project.view, no scope): list stays membership-scoped", !isUnrestricted(itList) && (await countProjects(itList)) === 0);
    check("10f. global view grant without scope (custom role): list stays membership-scoped", !isUnrestricted(await scope.buildProjectListWhere(noScope.id, noScope.role)));
    check("10g. global view grant without scope: no workspace-wide selector", !(await globalScope.holdsGlobalScope(noScope.id, noScope.role, "project.view")) && !(await globalScope.holdsGlobalScope(noScope.id, noScope.role, "activity.view")));
    const duList = await scope.buildProjectListWhere(deptUser.id, deptUser.role);
    check("10h. department user: own Department's Project only", (await countProjects(duList)) === 1 && (await scope.canActOnEntity(deptUser.id, deptUser.role, deptA.id, "project.edit")) && !(await scope.canActOnEntity(deptUser.id, deptUser.role, deptB.id, "project.edit")));
    check("10i. department user: unchanged membership workspace", (await workspace.resolveActiveWorkspace(deptUser.id, deptUser.role, null)).departmentId === deptA.id);
    // Isolated from real/custom role data (an administrator may legitimately
    // grant scope keys to their own roles): the MIGRATION and the SEED grant
    // the scope keys to no role but ADMIN, and a freshly created role holds none.
    {
      const fs = await import("node:fs");
      const SCOPE_KEYS = ["project.scope.all", "activity.scope.all", "projectRequest.scope.all"];
      const migrationSql = fs.readFileSync("prisma/migrations/20261214090000_global_project_management_scope_permissions/migration.sql", "utf8").replace(/^--.*$/gm, "");
      const grantedRoleKeys = Array.from(migrationSql.matchAll(/INSERT INTO "RolePermission"[\s\S]*?SELECT '([A-Z_]+)'/g)).map((m) => m[1]);
      const seedSrc = fs.readFileSync("prisma/seed.ts", "utf8");
      const rolePermsBlock = seedSrc.slice(seedSrc.indexOf("const ROLE_PERMISSIONS"), seedSrc.indexOf("};", seedSrc.indexOf("const ROLE_PERMISSIONS")));
      const fresh = await makeRole("FRESH_NO_GRANTS", RoleScope.GLOBAL, []);
      const freshScope = await prisma.rolePermission.count({ where: { roleKey: fresh.key, permission: { key: { in: SCOPE_KEYS } } } });
      check("10j. scope keys are auto-granted to no role but ADMIN: migration grants ADMIN only, the seed names them for no role, a new role holds none",
        JSON.stringify(grantedRoleKeys) === JSON.stringify(["ADMIN"]) && !SCOPE_KEYS.some((k) => rolePermsBlock.includes(`"${k}"`)) && /ADMIN: PERMISSIONS\.map\(\(p\) => p\.key\)/.test(rolePermsBlock) && freshScope === 0,
        JSON.stringify({ grantedRoleKeys, freshScope }));
    }
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["ticketHistory", () => prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ticketIds } } })],
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ticketIds } } })],
      ["createdProjects", async () => {
        const extra = await prisma.project.findMany({ where: { title: { contains: `${RUN}` }, departmentId: { in: deptIds } }, select: { id: true } });
        projectIds.push(...extra.map((p) => p.id).filter((id) => !projectIds.includes(id)));
      }],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: projectIds } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: userIds } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: roleIds } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
    ];
    for (const [label, step] of steps) {
      try {
        await step();
      } catch (err) {
        console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err);
      }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Crashed:", err);
  process.exit(1);
});
