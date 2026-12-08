/**
 * Global Project Management — final security and consistency review.
 *
 *  1. Scope revocation through direct URLs / API calls: everything derived
 *     ONLY from a scope key disappears with it. Direct record access through a
 *     plain global action grant (the legacy rule, unchanged pending a
 *     decision) is pinned explicitly.
 *  2. Independently authorized access survives revocation (membership,
 *     Audience).
 *  3. Read-only vs write.
 *  4. Module-aware workspace (header contexts, path->key mapping, search and
 *     select endpoints).
 *  5. Ticket isolation (Project page related Tickets, dashboard Tickets tab).
 *  6. Activity aggregate visibility (Project API/page, list counts, exports,
 *     Activity-based filters, Project Gantt).
 *  7. Department Membership permissions after a global custom role is
 *     assigned through the real admin route; replacement semantics kept.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *   --experimental-test-module-mocks --import tsx scripts/test-global-project-management-consistency.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";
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

type Actor = { id: string; role: Role; customRoleId: string | null };
let currentSession: { user: Actor } | null = null;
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
const as = (u: Actor) => {
  currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } };
};

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const c of node) findAll(c, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children !== undefined) findAll(children, pred, out);
  return out;
}
function containsText(node: any, text: string): boolean {
  if (node == null) return false;
  if (typeof node === "string") return node.includes(text);
  if (Array.isArray(node)) return node.some((c) => containsText(c, text));
  if (typeof node === "object") return containsText(node.props?.children, text);
  return false;
}
async function redirectTarget(fn: () => Promise<unknown>): Promise<string | null> {
  try {
    await fn();
    return null;
  } catch (err: any) {
    const digest = String(err?.digest ?? "");
    if (digest.startsWith("NEXT_REDIRECT")) return digest.split(";")[2] ?? digest;
    throw err;
  }
}

const RUN = Date.now();

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

  const projectRoute = await import("@/app/api/projects/[id]/route");
  const projectExport = await import("@/app/api/projects/[id]/export/route");
  const projectsCollection = await import("@/app/api/projects/route");
  const listExport = await import("@/app/api/projects/export/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const workspaceActive = await import("@/app/api/workspace/active/route");
  const workspaceSearch = await import("@/app/api/workspace/search/route");
  const userAdmin = await import("@/app/api/admin/users/[id]/route");
  const requestsCollection = await import("@/app/api/project-requests/route");
  const dependencies = await import("@/app/api/dependencies/route");
  const { activityAccess } = await import("@/lib/services/workspace-authorization-service");
  const { default: ProjectPage } = await import("@/app/(main)/projects/[id]/page");
  const { default: DashboardPage } = await import("@/app/(main)/dashboard/page");
  const { ProjectRelatedTicketsCard } = await import("@/components/projects/project-related-tickets-card");
  const { ProjectActivitiesCard } = await import("@/components/projects/project-activities-card");
  const { ProjectActivitySequenceCard } = await import("@/components/projects/project-activity-sequence-card");
  const { DashboardTabs } = await import("@/components/dashboard/dashboard-tabs");
  const scope = await import("@/lib/services/department-scope-service");
  const workspace = await import("@/lib/services/workspace-service");
  const requests = await import("@/lib/services/project-request-service");
  const gantt = await import("@/lib/services/project-gantt-filter-service");
  const query = await import("@/lib/services/project-query-service");
  const { computeProjectFinancials } = await import("@/lib/services/project-financials-service");
  const { workspacePermissionKeyForPath } = await import("@/lib/workspace-module");
  const { hasPermission, hasDepartmentPermission } = await import("@/lib/permissions");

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
  const taskTypeIds: string[] = [];
  const subTypeIds: string[] = [];

  async function permId(key: string) {
    return (await prisma.permission.findUniqueOrThrow({ where: { key } })).id;
  }
  async function makeRole(tag: string, scopeKind: RoleScope, keys: string[]) {
    const r = await prisma.customRole.create({ data: { key: `GPC_${tag}_${RUN}`, name: `GPC ${tag} ${RUN}`, isBuiltIn: false, scope: scopeKind, isActive: true } });
    roleIds.push(r.id);
    roleKeys.push(r.key);
    for (const key of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: await permId(key) } });
    return r;
  }
  async function revoke(roleKey: string, key: string) {
    await prisma.rolePermission.deleteMany({ where: { roleKey, permissionId: await permId(key) } });
  }
  async function makeUser(tag: string, role: Role, customRoleId: string | null = null): Promise<Actor> {
    const u = await prisma.user.create({ data: { email: `gpc-${tag}-${RUN}@kinsen.gr`, name: `GPC ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  }
  async function member(userId: string, departmentId: string, customRoleId: string, isPrimary = true) {
    await membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.REQUESTER, customRoleId, source: MembershipSource.MANUAL, isActive: true, isPrimary } });
  }

  try {
    // ── Fixtures ───────────────────────────────────────────────────────────
    const deptA = await createDepartment({ name: `GPC-A-${RUN}`, slug: `gpc-a-${RUN}` });
    const deptB = await createDepartment({ name: `GPC-B-${RUN}`, slug: `gpc-b-${RUN}` });
    deptIds.push(deptA.id, deptB.id);
    const statusA = (await prisma.ticketStatus.findFirst({ where: { departmentId: deptA.id }, orderBy: { order: "asc" }, select: { id: true } }))!;

    const admin = await makeUser("admin", Role.ADMIN);
    const owner = await makeUser("owner", Role.USER);
    const noop = await makeRole("NOOP", RoleScope.GLOBAL, []);
    const deptView = await makeRole("DEPT_VIEW", RoleScope.DEPARTMENT, ["project.view", "activity.view"]);
    const deptProjectOnly = await makeRole("DEPT_PROJECT_ONLY", RoleScope.DEPARTMENT, ["project.view"]);
    const deptEdit = await makeRole("DEPT_EDIT", RoleScope.DEPARTMENT, ["project.view", "project.edit", "activity.view", "ticket.view", "ticket.view.all"]);
    const gpmRole = await makeRole("GPM", RoleScope.GLOBAL, [
      "project.scope.all", "activity.scope.all", "projectRequest.scope.all",
      "project.view", "project.create", "project.edit", "activity.view", "activity.create", "activity.edit", "gantt.view",
    ]);
    const viewerRole = await makeRole("VIEWER", RoleScope.GLOBAL, ["project.scope.all", "activity.scope.all", "project.view", "activity.view"]);
    const projOnlyRole = await makeRole("PROJ_ONLY", RoleScope.GLOBAL, ["project.scope.all", "project.view"]);

    // Request-origin Project in A, implemented by A and B, one Activity in each, with costs.
    const taskType = await prisma.taskType.create({ data: { name: `GPC type ${RUN}` } });
    taskTypeIds.push(taskType.id);
    const subType = await prisma.taskSubType.create({ data: { name: `GPC sub ${RUN}`, cost: new Prisma.Decimal(100) } });
    subTypeIds.push(subType.id);
    const request = await prisma.projectRequest.create({ data: { title: `GPC Request ${RUN}`, description: "Consistency fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: deptA.id, status: "APPROVED" } });
    requestIds.push(request.id);
    const projectX = await fixtureCreateProject(prisma, { data: { title: `GPC Project X ${RUN}`, departmentId: deptA.id, ownerId: owner.id, projectRequestId: request.id, owners: { connect: { id: owner.id } } } }, { workspaces: [deptA.id, deptB.id] });
    projectIds.push(projectX.id);
    const projectB = await fixtureCreateProject(prisma, { data: { title: `GPC Project B ${RUN}`, departmentId: deptB.id, ownerId: owner.id } });
    projectIds.push(projectB.id);
    const mkAct = async (deptId: string, tag: string) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `GPC Activity ${tag} ${RUN}`, departmentId: deptId, projectId: projectX.id, taskTypeId: taskType.id, taskSubTypeId: subType.id, taskSubTypeCost: new Prisma.Decimal(100), expectedDays: 2 } });
      activityIds.push(a.id);
      return a;
    };
    const actA = await mkAct(deptA.id, "A");
    const actB = await mkAct(deptB.id, "B");
    const ticketX = await prisma.ticket.create({ data: { title: `GPC Ticket X ${RUN}`, description: "linked fixture ticket", statusId: statusA.id, requesterId: owner.id, departmentId: deptA.id, projectId: projectX.id } });
    ticketIds.push(ticketX.id);
    const fullFinancials = computeProjectFinancials([actA, actB]);

    // ── 1/2. Revocation and independent access ─────────────────────────────
    console.log("\n1-2. Scope revocation via direct URLs/API; independent access preserved");
    const revokee = await makeUser("revokee", Role.USER, gpmRole.id);
    await member(revokee.id, deptA.id, deptView.id); // independent membership access in A only
    const audienceUser = await makeUser("audience", Role.USER, gpmRole.id);
    await prisma.project.update({ where: { id: projectB.id }, data: { audience: { connect: { id: audienceUser.id } } } });

    as(revokee);
    const before = {
      list: (await projectsCollection.GET(req("GET", undefined, `http://localhost/api/projects?departmentId=${deptB.id}`))).status,
      export: (await listExport.GET(req("GET", undefined, `http://localhost/api/projects/export?departmentId=${deptB.id}`))).status,
      select: (await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "project.view" }))).status,
      create: !("denied" in (await scope.resolveDepartmentForCreate(revokee.id, revokee.role, deptB.id, "activity.create"))),
      request: await requests.canViewProjectRequest(revokee.id, revokee.role, revokee.customRoleId, request),
    };
    check("1a. with scope: list/export for B 200, select B 200, create in B allowed, Request readable", before.list === 200 && before.export === 200 && before.select === 200 && before.create && before.request, JSON.stringify(before));

    for (const key of ["project.scope.all", "activity.scope.all", "projectRequest.scope.all"]) await revoke(gpmRole.key, key);
    as(revokee);
    const after = {
      list: (await projectsCollection.GET(req("GET", undefined, `http://localhost/api/projects?departmentId=${deptB.id}`))).status,
      export: (await listExport.GET(req("GET", undefined, `http://localhost/api/projects/export?departmentId=${deptB.id}`))).status,
      select: (await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "project.view" }))).status,
      selectAll: (await workspaceActive.POST(req("POST", { departmentId: workspace.ALL_WORKSPACES_VALUE, permissionKey: "activity.view" }))).status,
      search: ((await (await workspaceSearch.GET(req("GET", undefined, `http://localhost/api/workspace/search?q=GPC-B-${RUN}&permissionKey=project.view`))).json()).workspaces as { id: string }[]).some((w) => w.id === deptB.id),
      create: scope.resolveDepartmentForCreate(revokee.id, revokee.role, deptB.id, "activity.create"),
      requestCanView: await requests.canViewProjectRequest(revokee.id, revokee.role, revokee.customRoleId, request),
    };
    check("1b. revoked: GET /api/projects?departmentId=B -> 403", after.list === 403, `got ${after.list}`);
    check("1c. revoked: GET /api/projects/export?departmentId=B -> 403", after.export === 403, `got ${after.export}`);
    check("1d. revoked: selecting B / All Departments -> 403; search no longer finds B", after.select === 403 && after.selectAll === 403 && !after.search, JSON.stringify({ s: after.select, a: after.selectAll, q: after.search }));
    check("1e. revoked: create in B denied", "denied" in (await after.create));
    check("1f. revoked: Project Request (no other relationship) no longer readable", !after.requestCanView);
    const listAll = await scope.buildProjectListWhere(revokee.id, revokee.role);
    check("1g. revoked: Project list no longer organization-wide", Object.keys(listAll).length > 0);
    const cookieWs = await workspace.resolveActiveWorkspace(revokee.id, revokee.role, deptB.id);
    check("1h. revoked: a stale B workspace cookie falls back to the membership workspace", cookieWs.departmentId === deptA.id);
    const plainGet = { project: (await projectRoute.GET(req(), idp(projectB.id))).status, activity: (await activityRoute.GET(req(), idp(actB.id))).status, patch: (await projectRoute.PATCH(req("PATCH", { title: `GPC hijack ${RUN}` }), idp(projectB.id))).status };
    check("1i. revoked: the remaining plain global project.view/edit no longer reach B by direct URL/API (GET Project, GET Activity, PATCH -> 403)", plainGet.project === 403 && plainGet.activity === 403 && plainGet.patch === 403, JSON.stringify(plainGet));
    check("2a. independent membership access in A survives revocation (GET Project X / Activity A -> 200)", (await projectRoute.GET(req(), idp(projectX.id))).status === 200 && (await activityRoute.GET(req(), idp(actA.id))).status === 200);
    check("2b. membership list still covers A", (await prisma.project.count({ where: { AND: [listAll as object, { id: projectX.id }] } })) === 1);
    for (const key of ["project.view", "activity.view"]) await revoke(gpmRole.key, key);
    as(audienceUser);
    check("2c. Audience access survives losing every Project permission (GET Project B -> 200)", (await projectRoute.GET(req(), idp(projectB.id))).status === 200);
    as(revokee);
    check("2d. membership access in A survives losing the global view keys too", (await projectRoute.GET(req(), idp(projectX.id))).status === 200);
    check("2e. ... while B (no membership, no relationship) is now denied", (await projectRoute.GET(req(), idp(projectB.id))).status === 403);
    check("2f. requester keeps their own Request", await requests.canViewProjectRequest(owner.id, owner.role, owner.customRoleId, request));

    // ── 3. Read-only vs write ──────────────────────────────────────────────
    console.log("\n3. Read-only vs write");
    const viewer = await makeUser("viewer", Role.USER, viewerRole.id);
    as(viewer);
    check("3a. read-only global: GET Project/Activity -> 200", (await projectRoute.GET(req(), idp(projectB.id))).status === 200 && (await activityRoute.GET(req(), idp(actB.id))).status === 200);
    const w = {
      patchP: (await projectRoute.PATCH(req("PATCH", { title: `ro hijack ${RUN}` }), idp(projectB.id))).status,
      patchA: (await activityRoute.PATCH(req("PATCH", { title: `ro hijack ${RUN}` }), idp(actB.id))).status,
      delP: (await projectRoute.DELETE(req("DELETE"), idp(projectB.id))).status,
      create: (await projectsCollection.POST(req("POST", { title: `ro create ${RUN}`, departmentId: deptB.id, implementationWorkspaces: [{ departmentId: deptB.id }] }))).status,
    };
    check("3b. read-only global: PATCH/DELETE/POST -> 403", Object.values(w).every((s) => s === 403), JSON.stringify(w));

    // ── 4. Module-aware workspace ──────────────────────────────────────────
    console.log("\n4. Module-aware workspace");
    const mapping: Array<[string, string | null, string | null]> = [
      ["/projects", null, "project.view"], ["/projects/gantt", null, "project.view"], ["/projects/abc", null, "project.view"],
      ["/projects/new", null, "project.create"], ["/projects/resource-planning", null, "resourcePlanning.view"],
      ["/activities", null, "activity.view"], ["/activities/gantt", null, "activity.view"], ["/activities/new", null, "activity.create"],
      ["/dashboard", "projects", "project.view"], ["/dashboard", null, null], ["/tickets", null, null], ["/tickets/new", null, null],
      ["/project-requests", null, null], ["/admin/statuses", null, null], ["/projectsx", null, null],
    ];
    const badMap = mapping.filter(([p, tab, want]) => workspacePermissionKeyForPath(p, tab) !== want);
    check("4a. path -> module key mapping", badMap.length === 0, JSON.stringify(badMap));
    const pageKeys: Array<[string, string]> = [
      ["app/(main)/projects/page.tsx", "project.view"], ["app/(main)/projects/gantt/page.tsx", "project.view"],
      ["app/(main)/projects/new/page.tsx", "project.create"], ["app/(main)/projects/resource-planning/page.tsx", "resourcePlanning.view"],
      ["app/(main)/activities/page.tsx", "activity.view"], ["app/(main)/activities/gantt/page.tsx", "activity.view"],
      ["app/(main)/activities/new/page.tsx", "activity.create"], ["app/(main)/dashboard/page.tsx", "project.view"],
    ];
    const badPages = pageKeys.filter(([f, key]) => !readFileSync(f, "utf8").includes(`getModuleWorkspace(userId, role, "${key}")`) && !readFileSync(f, "utf8").includes(`getModuleWorkspace(session.user.id, session.user.role, "${key}")`));
    check("4b. every module page passes the same key the header maps its path to", badPages.length === 0, JSON.stringify(badPages));
    const ticketPagesUseMembership = ["app/(main)/tickets/page.tsx", "app/(main)/tickets/open/page.tsx", "app/(main)/tickets/new/page.tsx", "app/(main)/tickets/pending/page.tsx"].every((f) => !readFileSync(f, "utf8").includes("getModuleWorkspace"));
    check("4c. Ticket pages never use a module (organization-wide) workspace", ticketPagesUseMembership);

    const gpm2Role = await makeRole("GPM2", RoleScope.GLOBAL, ["project.scope.all", "project.view", "project.create", "activity.view"]);
    const scoped = await makeUser("scoped-member", Role.USER, gpm2Role.id);
    await member(scoped.id, deptA.id, deptEdit.id);
    cookieJar.clear();
    cookieJar.set(workspace.ACTIVE_WORKSPACE_COOKIE, deptB.id);
    const header = await workspace.getHeaderWorkspaces(scoped.id, scoped.role);
    check("4d. header: membership context = own Department A (what Ticket pages use), not the selected B", header.membership.departmentId === deptA.id);
    check("4e. header: organization-wide context = selected B, for exactly the scoped keys", header.orgWide?.context.departmentId === deptB.id && JSON.stringify([...(header.orgWide?.permissionKeys ?? [])].sort()) === JSON.stringify(["project.create", "project.view"]));
    const ticketWs = await workspace.getActiveWorkspace(scoped.id, scoped.role);
    check("4f. Ticket pages resolve A — the same workspace the header shows there", ticketWs.departmentId === header.membership.departmentId);
    const projectsWs = await workspace.getModuleWorkspace(scoped.id, scoped.role, "project.view");
    check("4g. Project pages resolve B — the same workspace the header shows there", projectsWs.departmentId === header.orgWide?.context.departmentId);
    const activitiesWs = await workspace.getModuleWorkspace(scoped.id, scoped.role, "activity.view");
    check("4h. Activity pages (no Activity scope) resolve the membership workspace A", activitiesWs.departmentId === deptA.id);
    as(scoped);
    const searchNoKey = (await (await workspaceSearch.GET(req("GET", undefined, `http://localhost/api/workspace/search?q=GPC-B-${RUN}`))).json()).workspaces as { id: string }[];
    const searchProjects = (await (await workspaceSearch.GET(req("GET", undefined, `http://localhost/api/workspace/search?q=GPC-B-${RUN}&permissionKey=project.view`))).json()).workspaces as { id: string }[];
    const searchActivities = (await (await workspaceSearch.GET(req("GET", undefined, `http://localhost/api/workspace/search?q=GPC-B-${RUN}&permissionKey=activity.view`))).json()).workspaces as { id: string }[];
    check("4i. search: B only on a module page the user holds scope for", !searchNoKey.some((d) => d.id === deptB.id) && searchProjects.some((d) => d.id === deptB.id) && !searchActivities.some((d) => d.id === deptB.id));
    const sel = {
      ticketPage: (await workspaceActive.POST(req("POST", { departmentId: deptB.id }))).status,
      activityPage: (await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "activity.view" }))).status,
      bogusKey: (await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "ticket.view" }))).status,
      projectPage: (await workspaceActive.POST(req("POST", { departmentId: deptB.id, permissionKey: "project.view" }))).status,
      memberDept: (await workspaceActive.POST(req("POST", { departmentId: deptA.id }))).status,
    };
    check("4j. select non-member B: Ticket page 403, Activity page 403, non-module key 403, Project page 200; own Department 200", sel.ticketPage === 403 && sel.activityPage === 403 && sel.bogusKey === 403 && sel.projectPage === 200 && sel.memberDept === 200, JSON.stringify(sel));

    // ── 5. Ticket isolation ────────────────────────────────────────────────
    console.log("\n5. Ticket isolation");
    const projOnly = await makeUser("proj-only", Role.USER, projOnlyRole.id);
    const relatedTicketsFor = async (u: Actor) => {
      as(u);
      const el = await ProjectPage({ params: Promise.resolve({ id: projectX.id }) });
      const [card] = findAll(el, (n) => n.type === ProjectRelatedTicketsCard);
      return ((card?.props.initialTickets ?? []) as { id: string }[]).map((t) => t.id);
    };
    check("5a. Project page: organization-wide Project user without Ticket access sees no linked Ticket", !(await relatedTicketsFor(projOnly)).includes(ticketX.id));
    check("5b. ... Administrator sees it", (await relatedTicketsFor(admin)).includes(ticketX.id));
    check("5c. ... its requester (direct relationship) sees it", (await relatedTicketsFor(owner)).includes(ticketX.id));
    check("5d. ... a member with ticket.view in its Department sees it", (await relatedTicketsFor(scoped)).includes(ticketX.id));
    cookieJar.clear();
    as(projOnly);
    const dashRedirect = await redirectTarget(() => DashboardPage({ searchParams: Promise.resolve({}) }));
    check("5e. dashboard: no Ticket workspace -> explicit /dashboard?tab=projects (no hidden fallback)", dashRedirect === "/dashboard?tab=projects", String(dashRedirect));
    const dashEl = await DashboardPage({ searchParams: Promise.resolve({ tab: "projects" }) });
    const [tabsEl] = findAll(dashEl, (n) => n.type === DashboardTabs);
    check("5f. dashboard: Tickets tab not offered to that user", tabsEl?.props.showTickets === false);
    as(scoped);
    const dashMember = await DashboardPage({ searchParams: Promise.resolve({ tab: "projects" }) });
    const [tabsMember] = findAll(dashMember, (n) => n.type === DashboardTabs);
    check("5g. dashboard: a user with a Ticket workspace keeps the Tickets tab", tabsMember?.props.showTickets === true);

    // ── 6. Activity aggregate visibility ───────────────────────────────────
    console.log("\n6. Activity aggregates");
    const aOnly = await makeUser("activity-a-only", Role.USER, noop.id);
    await member(aOnly.id, deptA.id, deptView.id);
    as(aOnly);
    const apiBody = await (await projectRoute.GET(req(), idp(projectX.id))).json();
    check("6a. Project API: only the visible Activity is returned", Array.isArray(apiBody.activities) && apiBody.activities.length === 1 && apiBody.activities[0].id === actA.id);
    check("6b. Project API: Project-wide cost rollup withheld", apiBody.estimatedCost === null && apiBody.actualCost === null && apiBody.financialsRestricted === true);
    check("6c. Project API: no per-Workspace Activity counts are exposed (Activity Workspaces are independent of the Project's)", !("workspaceActivityCounts" in apiBody));
    as(admin);
    const adminBody = await (await projectRoute.GET(req(), idp(projectX.id))).json();
    check("6d. Administrator: every Activity and the full rollup (calculation unchanged)", adminBody.activities.length === 2 && adminBody.financialsRestricted === false && adminBody.estimatedCost === fullFinancials.estimatedCost.toString());
    const pageFinancials = async (u: Actor) => {
      as(u);
      const el = await ProjectPage({ params: Promise.resolve({ id: projectX.id }) });
      // Request-origin Projects list Activities in the sequence card, manual ones in the plain card.
      const [acts] = findAll(el, (n) => n.type === ProjectActivitySequenceCard || n.type === ProjectActivitiesCard);
      return { restricted: containsText(el, "Restricted"), rows: ((acts?.props.initialActivities ?? []) as { id: string }[]).map((a) => a.id) };
    };
    const aOnlyPage = await pageFinancials(aOnly);
    check("6e. Project page: rollup shown as Restricted; only the visible Activity listed", aOnlyPage.restricted && aOnlyPage.rows.length === 1 && aOnlyPage.rows[0] === actA.id, JSON.stringify(aOnlyPage));
    const adminPage = await pageFinancials(admin);
    check("6f. Project page (Administrator): full rollup, both Activities", !adminPage.restricted && adminPage.rows.length === 2);
    as(aOnly);
    const listBody = await (await projectsCollection.GET(req("GET", undefined, `http://localhost/api/projects?search=${encodeURIComponent(`GPC Project X ${RUN}`)}`))).json();
    const listRow = (listBody.projects ?? listBody.data ?? listBody).find?.((p: { id: string }) => p.id === projectX.id);
    check("6g. Project list API: Activity count = visible Activities only (1)", listRow?._count?.activities === 1, JSON.stringify(listRow?._count));
    const xlsx = await projectExport.GET(req(), idp(projectX.id));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await xlsx.arrayBuffer()) as any);
    const activitiesSheet = wb.getWorksheet("Activities");
    const financialsSheet = wb.getWorksheet("Financials");
    const totalCell = String(financialsSheet?.getRow(financialsSheet.rowCount).getCell(1).value ?? "");
    // header + data rows + TOTAL row
    check("6h. single-Project export: Activities sheet lists only the visible Activity (and labels its total)", (activitiesSheet?.rowCount ?? 0) - 2 === 1 && String(activitiesSheet?.getRow(activitiesSheet.rowCount).getCell(1).value ?? "") === "TOTAL (Activities you can view only)");
    check("6i. single-Project export: Financials total labelled as visible Activities only", totalCell === "TOTAL (Activities you can view only)", totalCell);
    const listXlsx = await listExport.GET(req("GET", undefined, `http://localhost/api/projects/export?search=${encodeURIComponent(`GPC Project X ${RUN}`)}`));
    const lwb = new ExcelJS.Workbook();
    await lwb.xlsx.load(Buffer.from(await listXlsx.arrayBuffer()) as any);
    const lsheet = lwb.worksheets[0];
    const headerCells = (lsheet.getRow(1).values as unknown[]).map((v) => String(v ?? ""));
    const countCol = headerCells.indexOf("Activities");
    const xRow = Array.from({ length: lsheet.rowCount - 1 }, (_, i) => lsheet.getRow(i + 2)).find((r) => (r.values as unknown[]).some((v) => String(v ?? "").includes(`GPC Project X ${RUN}`)));
    check("6j. list export: Activities column = visible count (1)", countCol > 0 && Number(xRow?.getCell(countCol).value) === 1, `col ${countCol}`);
    const projOnlyHas = await query.buildProjectListQuery(projOnly.id, projOnly.role, undefined, { hasActivities: "true", search: `GPC Project X ${RUN}` } as any);
    const adminHas = await query.buildProjectListQuery(admin.id, admin.role, undefined, { hasActivities: "true", search: `GPC Project X ${RUN}` } as any);
    const countFor = async (q: any) => (q.denied ? -1 : prisma.project.count({ where: q.where }));
    check("6k. 'has Activities' filter can't reveal hidden Activities (Project-only user: 0; Administrator: 1)", (await countFor(projOnlyHas)) === 0 && (await countFor(adminHas)) === 1);
    const memberProjOnly = await makeUser("member-project-only", Role.USER, noop.id);
    await member(memberProjOnly.id, deptA.id, deptProjectOnly.id);
    const mGantt = await gantt.resolveProjectGanttScope(memberProjOnly.id, memberProjOnly.role, deptA.id, { departmentId: deptA.id, isAllSelected: false });
    const mBars = mGantt.kind === "ok" ? await prisma.projectActivity.count({ where: { AND: [mGantt.activityScopeWhere ?? {}, { id: { in: [actA.id, actB.id] } }] } }) : -1;
    check("6l. Project Gantt: member with project.view but no activity.view sees no Activity bars", mGantt.kind === "ok" && mBars === 0, `bars ${mBars}`);
    const aGantt = await gantt.resolveProjectGanttScope(aOnly.id, aOnly.role, deptA.id, { departmentId: deptA.id, isAllSelected: false });
    const aBars = aGantt.kind === "ok" ? await prisma.projectActivity.count({ where: { AND: [aGantt.activityScopeWhere ?? {}, { id: { in: [actA.id, actB.id] } }] } }) : -1;
    check("6m. Project Gantt: member with activity.view in A sees A's Activity bar only", aBars === 1, `bars ${aBars}`);

    // ── 7. Membership permissions after global custom role assignment ──────
    console.log("\n7. Department Membership permissions after assigning a global custom role");
    const target = await makeUser("assignee", Role.USER);
    await member(target.id, deptA.id, deptEdit.id);
    check("7a. before: base USER global grants apply (ticket.create)", await hasPermission(Role.USER, "ticket.create", null));
    as(admin);
    const assign = await userAdmin.PATCH(req("PATCH", { role: Role.USER, customRoleId: gpmRole.id }), idp(target.id));
    check("7b. assign the custom global role through the admin route -> 200", assign.status === 200, `got ${assign.status}`);
    const t = await prisma.user.findUniqueOrThrow({ where: { id: target.id }, select: { role: true, customRoleId: true } });
    const membership = await prisma.departmentMembership.findFirstOrThrow({ where: { userId: target.id, departmentId: deptA.id } });
    check("7c. membership row untouched (active, same custom Department role)", membership.isActive && membership.customRoleId === deptEdit.id);
    check("7d. membership permissions still effective (project.edit + ticket.view.all in A)", (await scope.canActOnEntity(target.id, t.role, deptA.id, "project.edit")) && (await hasDepartmentPermission(membership.role, "ticket.view.all", membership.customRoleId)));
    check("7e. replacement semantics kept: base USER's ticket.create no longer comes from the global role", !(await hasPermission(t.role, "ticket.create", t.customRoleId)));
    check("7f. the custom role's own grants apply", await hasPermission(t.role, "project.edit", t.customRoleId));
    check("7g. Admin UI explains the replacement (users and roles pages)", readFileSync("components/admin/user-management.tsx", "utf8").includes("replace the base global role's permissions entirely") && readFileSync("app/(main)/admin/roles/page.tsx", "utf8").includes("custom-global-role-replacement-note"));

    // ── 8. Option B: no unrestricted cross-Department access from plain global grants ──
    console.log("\n8. Plain global action grants no longer authorize every Department (built-in and custom roles)");
    const director = await makeUser("director", Role.DIRECTOR);
    const usrPlain = await makeUser("usr-plain", Role.USER); // built-in USER: global activity.view
    const usrAssignee = await makeUser("usr-assignee", Role.USER);
    await prisma.projectActivity.update({ where: { id: actB.id }, data: { assignedUsers: { connect: { id: usrAssignee.id } } } });
    const itAgent = await makeUser("it-agent", Role.IT_AGENT);
    const deptMgr = await makeUser("dept-mgr", Role.DEPARTMENT_MANAGER);
    const itMember = await makeUser("it-member", Role.IT_AGENT);
    await member(itMember.id, deptB.id, deptEdit.id);
    const viewerUser = await makeUser("viewer-8", Role.USER, viewerRole.id);
    const plainCustomRole = await makeRole("PLAIN_GLOBAL", RoleScope.GLOBAL, ["project.view", "project.edit", "activity.view", "activity.edit", "activity.dependency.manage"]);
    const plainCustom = await makeUser("plain-custom", Role.USER, plainCustomRole.id);

    check("8a. Ticket keys keep the pre-existing rule; Project/Activity/approve keys are scope-gated",
      scope.plainGlobalGrantCoversEveryDepartment("ticket.view") && scope.plainGlobalGrantCoversEveryDepartment("ticket.assign") &&
      !scope.plainGlobalGrantCoversEveryDepartment("project.view") && !scope.plainGlobalGrantCoversEveryDepartment("activity.edit") && !scope.plainGlobalGrantCoversEveryDepartment("projectRequest.approve"));

    type Probe = { project: number; activity: number; patchProject: number; patchActivity: number; listProject: boolean; listActivity: boolean };
    const probe = async (u: Actor): Promise<Probe> => {
      as(u);
      const pl = await scope.buildProjectListWhere(u.id, u.role);
      const al = await scope.buildActivityListWhere(u.id, u.role);
      return {
        project: (await projectRoute.GET(req(), idp(projectB.id))).status,
        activity: (await activityRoute.GET(req(), idp(actB.id))).status,
        patchProject: (await projectRoute.PATCH(req("PATCH", { title: `GPC hijack ${RUN}` }), idp(projectB.id))).status,
        patchActivity: (await activityRoute.PATCH(req("PATCH", { title: `GPC hijack ${RUN}` }), idp(actB.id))).status,
        listProject: !("denied" in pl) && (await prisma.project.count({ where: { AND: [pl as object, { id: projectB.id }] } })) === 1,
        listActivity: !("denied" in al) && (await prisma.projectActivity.count({ where: { AND: [al as object, { id: actB.id }] } })) === 1,
      };
    };
    const denied = (p: Probe) => p.project === 403 && p.activity === 403 && p.patchProject === 403 && p.patchActivity === 403 && !p.listProject && !p.listActivity;

    const pUsr = await probe(usrPlain);
    check("8b. built-in USER (global activity.view, no membership/relationship): Activity B by URL/API -> 403, not listed", pUsr.activity === 403 && !pUsr.listActivity, JSON.stringify(pUsr));
    const pIt = await probe(itAgent);
    check("8c. built-in IT_AGENT without membership: Project/Activity in B denied for view and edit, not listed", denied(pIt), JSON.stringify(pIt));
    const pDm = await probe(deptMgr);
    check("8d. built-in DEPARTMENT_MANAGER without membership: same", denied(pDm), JSON.stringify(pDm));
    const pCustom = await probe(plainCustom);
    check("8e. custom global role with plain project/activity view+edit (no scope): same — no role-specific bypass", denied(pCustom), JSON.stringify(pCustom));
    const pMember = await probe(itMember);
    check("8f. IT_AGENT WITH a membership in B: view Project/Activity and edit the Project (membership role grants project.edit) -> 200", pMember.project === 200 && pMember.activity === 200 && pMember.patchProject === 200 && pMember.listProject && pMember.listActivity, JSON.stringify(pMember));
    check("8g. ... but not edit the Activity (its membership role lacks activity.edit; the global IT_AGENT grant no longer stands in)", pMember.patchActivity === 403, JSON.stringify(pMember));
    as(usrAssignee);
    const assigneeView = (await activityRoute.GET(req(), idp(actB.id))).status;
    const assigneeEdit = (await activityRoute.PATCH(req("PATCH", { title: `GPC hijack ${RUN}` }), idp(actB.id))).status;
    check("8h. assigned USER (no membership) still opens their own Activity (My Activities relationship) but cannot edit it", assigneeView === 200 && assigneeEdit === 403, JSON.stringify({ assigneeView, assigneeEdit }));
    check("8i. ... and gains nothing else: another Activity in B -> 403", (await activityRoute.GET(req(), idp(actA.id))).status === 403);
    const noViewAssignee = await makeUser("assignee-noview", Role.USER, noop.id);
    await prisma.projectActivity.update({ where: { id: actB.id }, data: { assignedUsers: { connect: { id: noViewAssignee.id } } } });
    as(noViewAssignee);
    check("8j. participation respects the action rule: an assignee holding no activity.view anywhere -> 403", (await activityRoute.GET(req(), idp(actB.id))).status === 403);
    const pViewer = await probe(viewerUser);
    check("8k. global read-only user (scope + view keys): reads and lists B, every write -> 403", pViewer.project === 200 && pViewer.activity === 200 && pViewer.listProject && pViewer.listActivity && pViewer.patchProject === 403 && pViewer.patchActivity === 403, JSON.stringify(pViewer));
    const pDirector = await probe(director);
    check("8l. DIRECTOR unchanged: reads and lists B; edits only what it was granted (no project.edit/activity.edit) -> 403", pDirector.project === 200 && pDirector.activity === 200 && pDirector.listProject && pDirector.listActivity && pDirector.patchProject === 403 && pDirector.patchActivity === 403, JSON.stringify(pDirector));
    check("8m. DIRECTOR's granted global action keys still apply in every Department (project.create / activity.create in B)",
      (await scope.hasEffectiveEntityPermission(director.id, director.role, null, deptB.id, "project.create")) && (await scope.hasEffectiveEntityPermission(director.id, director.role, null, deptB.id, "activity.create")));
    as(admin);
    check("8n. ADMIN unchanged: reads B; edit/delete authority everywhere", (await projectRoute.GET(req(), idp(projectB.id))).status === 200 && (await activityRoute.GET(req(), idp(actB.id))).status === 200 &&
      (await scope.hasEffectiveProjectPermission(admin.id, admin.role, null, deptB.id, "project.delete")) && (await scope.hasEffectiveEntityPermission(admin.id, admin.role, null, deptB.id, "activity.delete")));
    check("8o. department-less record: plain global grant -> no; scope / DIRECTOR (read) / ADMIN -> yes",
      !(await scope.hasEffectiveProjectPermission(plainCustom.id, plainCustom.role, plainCustom.customRoleId, null, "project.view")) &&
      (await scope.hasEffectiveProjectPermission(viewerUser.id, viewerUser.role, viewerUser.customRoleId, null, "project.view")) &&
      (await scope.hasEffectiveProjectPermission(director.id, director.role, null, null, "project.view")) &&
      !(await scope.hasEffectiveProjectPermission(director.id, director.role, null, null, "project.edit")) &&
      (await scope.hasEffectiveProjectPermission(admin.id, admin.role, null, null, "project.edit")));
    check("8p. Tickets unaffected: IT_AGENT's plain global Ticket grants still apply in a non-member Department",
      (await scope.hasEffectiveEntityPermission(itAgent.id, itAgent.role, null, deptB.id, "ticket.view")) === (await hasPermission(Role.IT_AGENT, "ticket.view", null)) &&
      (await scope.hasEffectiveEntityPermission(itAgent.id, itAgent.role, null, deptB.id, "ticket.assign")) === (await hasPermission(Role.IT_AGENT, "ticket.assign", null)) &&
      (await hasPermission(Role.IT_AGENT, "ticket.view", null)));
    as(plainCustom);
    const depPost = (await dependencies.POST(req("POST", { predecessorId: actA.id, successorId: actB.id }))).status;
    check("8q. plain global activity.dependency.manage cannot link Activities outside the user's scope -> 403", depPost === 403, `got ${depPost}`);
    check("8r. ... while ADMIN may (record-scoped check passes)", await activityAccess({ userId: admin.id, role: admin.role, customRoleId: null }, actB, "activity.dependency.manage"));

    // ── 9. Project Requests: submission, own access and approval scope ─────
    console.log("\n9. Project Requests without memberships; approval needs scope for every Department");
    as(usrPlain);
    const submit = await requestsCollection.POST(req("POST", { title: `GPC submitted ${RUN}`, importance: 2, departmentId: deptB.id, intermediateApproverIds: [], skipIntermediateApproval: true }));
    const submitted = await prisma.projectRequest.findFirst({ where: { title: `GPC submitted ${RUN}` }, select: { id: true, requesterId: true, departmentId: true } });
    if (submitted) requestIds.push(submitted.id);
    check("9a. a USER without any Department Membership submits a Project Request -> 201", submit.status === 201 && !!submitted, `got ${submit.status}`);
    check("9b. ... and can open their own request", !!submitted && (await requests.canViewProjectRequest(usrPlain.id, usrPlain.role, null, submitted)));
    const pendingB = await prisma.projectRequest.create({ data: { title: `GPC pending B ${RUN}`, description: "Pending fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: deptB.id, status: "PENDING_APPROVAL" } });
    const approvedB = await prisma.projectRequest.create({ data: { title: `GPC approved B ${RUN}`, description: "Approved fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: deptB.id, status: "APPROVED" } });
    requestIds.push(pendingB.id, approvedB.id);
    const approvePlainRole = await makeRole("APPROVE_PLAIN", RoleScope.GLOBAL, ["projectRequest.approve"]);
    const approveScopedRole = await makeRole("APPROVE_SCOPED", RoleScope.GLOBAL, ["projectRequest.approve", "projectRequest.scope.all"]);
    const deptApproveRole = await makeRole("DEPT_APPROVE", RoleScope.DEPARTMENT, ["projectRequest.approve"]);
    const approverPlain = await makeUser("approver-plain", Role.USER, approvePlainRole.id);
    const approverScoped = await makeUser("approver-scoped", Role.USER, approveScopedRole.id);
    const approverA = await makeUser("approver-a", Role.USER, noop.id);
    await member(approverA.id, deptA.id, deptApproveRole.id);
    const awaiting = async (u: Actor) => prisma.projectRequest.count({ where: { AND: [requests.buildAwaitingMyApprovalWhere(u.id, await requests.resolveApprovalScope(u.id, u.role, u.customRoleId)), { id: pendingB.id }] } });
    const plainDecision = await requests.decideApproval(pendingB.id, approverPlain.id, approverPlain.role, approverPlain.customRoleId, "reject", "Fixture assessment.");
    check("9c. plain global projectRequest.approve: B's request not in the queue, not readable, decision -> forbidden",
      (await awaiting(approverPlain)) === 0 && !(await requests.canViewProjectRequest(approverPlain.id, approverPlain.role, approverPlain.customRoleId, pendingB)) && !plainDecision.ok && (plainDecision as any).error?.code === "forbidden", JSON.stringify(plainDecision));
    const plainCreate = await requests.createProjectFromApprovedRequest(approvedB.id, approverPlain.id, approverPlain.role, approverPlain.customRoleId, {} as any);
    check("9d. plain global projectRequest.approve: Project creation from B's approved request -> forbidden", !plainCreate.ok && (plainCreate as any).error?.code === "forbidden", JSON.stringify(plainCreate));
    check("9e. membership approver in A: approves in A, not in B", (await scope.hasEffectiveEntityPermission(approverA.id, approverA.role, approverA.customRoleId, deptA.id, "projectRequest.approve")) && !(await scope.hasEffectiveEntityPermission(approverA.id, approverA.role, approverA.customRoleId, deptB.id, "projectRequest.approve")) && (await awaiting(approverA)) === 0);
    check("9f. scope + approve: B's request queued and readable", (await awaiting(approverScoped)) === 1 && (await requests.canViewProjectRequest(approverScoped.id, approverScoped.role, approverScoped.customRoleId, pendingB)));
    const scopedDecision = await requests.decideApproval(pendingB.id, approverScoped.id, approverScoped.role, approverScoped.customRoleId, "reject", "Fixture assessment.");
    check("9g. scope + approve: decision in B -> ok", scopedDecision.ok, JSON.stringify(scopedDecision));
    check("9h. ADMIN approval scope unchanged (every Department; Administrative Override flow untouched)", (await requests.resolveApprovalScope(admin.id, admin.role, null)).hasGlobalApprove && (await scope.hasEffectiveEntityPermission(admin.id, admin.role, null, deptB.id, "projectRequest.approve")));
    check("9i. DIRECTOR (not granted approve) still cannot approve", !(await requests.resolveApprovalScope(director.id, director.role, null)).hasGlobalApprove && !(await scope.hasEffectiveEntityPermission(director.id, director.role, null, deptB.id, "projectRequest.approve")));
    check("9k. Roles admin page explains that global Project/Activity/approval keys need the scope key for every Department", readFileSync("app/(main)/admin/roles/page.tsx", "utf8").includes("global-action-scope-note"));
    check("9j. scope alone (projectRequest.scope.all without approve) still never approves", !(await scope.hasEffectiveEntityPermission(viewerUser.id, viewerUser.role, viewerUser.customRoleId, deptB.id, "projectRequest.approve")));
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["ticketHistory", () => prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ticketIds } } })],
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ticketIds } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: projectIds } }, { title: { contains: `${RUN}` }, departmentId: { in: deptIds } }] } })],
      ["requestHistory", () => (prisma as any).projectRequestHistory?.deleteMany?.({ where: { projectRequestId: { in: requestIds } } })],
      ["requestApprovers", () => prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } })],
      ["subTypes", () => prisma.taskSubType.deleteMany({ where: { id: { in: subTypeIds } } })],
      ["taskTypes", () => prisma.taskType.deleteMany({ where: { id: { in: taskTypeIds } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: userIds } } })],
      ["membershipAudit", () => (prisma as any).departmentMembershipAuditEvent?.deleteMany?.({ where: { userId: { in: userIds } } })],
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
