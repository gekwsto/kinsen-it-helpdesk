/**
 * Global Department visibility defines SCOPE, not action permissions.
 *
 * canViewAllDepartments roles (ADMIN/DIRECTOR) see every Department. Before
 * this correction canActOnEntity (and the create/picker resolvers) treated
 * that visibility as EVERY permission in every Department, so a DIRECTOR —
 * whose role is configured WITHOUT project.edit/delete, activity.edit/delete,
 * ticket.changeStatus/assign/department.change or projectRequest.approve —
 * could still perform all of them. Now (viewAllRoleCovers):
 *  - read keys stay global for view-all roles;
 *  - any other key needs the role's own configured grant (hasPermission —
 *    ADMIN keeps everything) or a real membership permission in the
 *    entity's own Department.
 *
 * Real route handlers, real roles/permissions, isolated fixtures; only
 * @/lib/auth (and the side-effect-only push/after hooks) are mocked.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *   --experimental-test-module-mocks --import tsx scripts/test-view-all-action-permission-separation.ts
 */
// Fixture statuses exclude system-reserved ones (e.g. Merged) — canonical predicate.
import { ORDINARY_STATUS_WHERE } from "@/lib/services/ticket-merge-status";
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

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
const as = (u: { id: string; role: Role; customRoleId: string | null }) => {
  currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } };
};

const RUN = Date.now();

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

  const projectRoute = await import("@/app/api/projects/[id]/route");
  const projectNotes = await import("@/app/api/projects/[id]/notes/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const ticketRoute = await import("@/app/api/tickets/[id]/route");
  const ticketStatus = await import("@/app/api/tickets/[id]/status/route");
  const ticketAssign = await import("@/app/api/tickets/[id]/assign/route");
  const ticketDepartment = await import("@/app/api/tickets/[id]/department/route");
  const ticketResolution = await import("@/app/api/tickets/[id]/resolution-time/route");
  const ticketsCollection = await import("@/app/api/tickets/route");
  const approval = await import("@/app/api/project-requests/[id]/approval/route");
  const scope = await import("@/lib/services/department-scope-service");
  const { hasPermission } = await import("@/lib/permissions");

  const req = (method = "GET", body?: unknown) =>
    new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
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
    const r = await prisma.customRole.create({ data: { key: `VAS_${tag}_${RUN}`, name: `VAS ${tag} ${RUN}`, isBuiltIn: false, scope: scopeKind, isActive: true } });
    roleIds.push(r.id);
    roleKeys.push(r.key);
    for (const key of keys) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: perm.id } });
    }
    return r;
  }
  async function makeUser(tag: string, role: Role, customRoleId: string | null = null) {
    const u = await prisma.user.create({ data: { email: `vas-${tag}-${RUN}@kinsen.gr`, name: `VAS ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  }

  try {
    const deptA = await createDepartment({ name: `VAS-A-${RUN}`, slug: `vas-a-${RUN}` });
    const deptB = await createDepartment({ name: `VAS-B-${RUN}`, slug: `vas-b-${RUN}` });
    deptIds.push(deptA.id, deptB.id);
    const statusesA = await prisma.ticketStatus.findMany({ where: { departmentId: deptA.id, ...ORDINARY_STATUS_WHERE }, orderBy: { order: "asc" }, select: { id: true, isDefault: true, name: true } });
    const defaultA = statusesA.find((s) => s.isDefault) ?? statusesA[0];
    const otherA = statusesA.find((s) => s.id !== defaultA.id && !/resolv|clos|cancel/i.test(s.name)) ?? statusesA.find((s) => s.id !== defaultA.id)!;

    const requester = await makeUser("requester", Role.USER);
    const director = await makeUser("director", Role.DIRECTOR);
    const admin = await makeUser("admin", Role.ADMIN);
    const VIEW_KEYS = ["project.view", "activity.view", "ticket.view", "ticket.view.all"];
    const grantedRole = await makeRole("DIRECTOR_GRANTED", RoleScope.GLOBAL, [...VIEW_KEYS, "project.edit", "activity.edit", "ticket.changeStatus", "ticket.assign", "ticket.department.change", "projectRequest.approve"]);
    const directorGranted = await makeUser("director-granted", Role.DIRECTOR, grantedRole.id);
    const deptEditRole = await makeRole("DEPT_EDITOR", RoleScope.DEPARTMENT, [...VIEW_KEYS, "project.edit", "activity.edit", "ticket.changeStatus", "ticket.department.change"]);
    const directorMember = await makeUser("director-member", Role.DIRECTOR);
    await membershipFixture.create({ data: { userId: directorMember.id, departmentId: deptA.id, role: DepartmentRole.REQUESTER, customRoleId: deptEditRole.id, source: MembershipSource.MANUAL, isActive: true } });
    const noopGlobal = await makeRole("NOOP", RoleScope.GLOBAL, []);
    const deptUser = await makeUser("dept-user", Role.USER, noopGlobal.id);
    await membershipFixture.create({ data: { userId: deptUser.id, departmentId: deptA.id, role: DepartmentRole.REQUESTER, customRoleId: deptEditRole.id, source: MembershipSource.MANUAL, isActive: true } });
    const audienceUser = await makeUser("audience", Role.USER, noopGlobal.id);

    const mkProject = async (deptId: string, tag: string, extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `VAS Project ${tag} ${RUN}`, departmentId: deptId, ownerId: requester.id, ...extra } });
      projectIds.push(p.id);
      return p;
    };
    const mkActivity = async (deptId: string, tag: string) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `VAS Activity ${tag} ${RUN}`, departmentId: deptId } });
      activityIds.push(a.id);
      return a;
    };
    const mkTicket = async (tag: string) => {
      const t = await prisma.ticket.create({ data: { title: `VAS Ticket ${tag} ${RUN}`, description: "fixture ticket body", statusId: defaultA.id, requesterId: requester.id, departmentId: deptA.id } });
      ticketIds.push(t.id);
      return t;
    };
    const mkRequest = async (tag: string) => {
      const r = await prisma.projectRequest.create({ data: { title: `VAS Request ${tag} ${RUN}`, description: "View-all separation fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: requester.id, departmentId: deptA.id, status: "PENDING_APPROVAL" } });
      requestIds.push(r.id);
      return r;
    };

    const projectA = await mkProject(deptA.id, "A", { audience: { connect: { id: audienceUser.id } } });
    const projectB = await mkProject(deptB.id, "B");
    const activityA = await mkActivity(deptA.id, "A");
    const ticketA = await mkTicket("A");
    const requestA = await mkRequest("A");

    const snapshot = async () =>
      JSON.stringify({
        project: await prisma.project.findUnique({ where: { id: projectA.id }, select: { title: true, updatedAt: true } }),
        projectNotes: await prisma.projectNote.count({ where: { projectId: projectA.id } }),
        activity: await prisma.projectActivity.findUnique({ where: { id: activityA.id }, select: { title: true, updatedAt: true } }),
        ticket: await prisma.ticket.findUnique({ where: { id: ticketA.id }, select: { statusId: true, assignedAgentId: true, departmentId: true, resolutionTimeMinutes: true, updatedAt: true } }),
        request: await prisma.projectRequest.findUnique({ where: { id: requestA.id }, select: { status: true, approverId: true, updatedAt: true } }),
      });

    // ── 0. Configured permissions (never modified by this suite) ──
    console.log("\n0. Configured role permissions ===\n");
    const dirMutations = ["project.edit", "project.delete", "activity.edit", "activity.delete", "ticket.changeStatus", "ticket.assign", "ticket.department.change", "ticket.resolutionTime.edit", "projectRequest.approve", "goal.create"];
    const dirHeld = await Promise.all(dirMutations.map((k) => hasPermission(Role.DIRECTOR, k, null)));
    check("0a. DIRECTOR's configured role holds none of: " + dirMutations.join(", "), dirHeld.every((v) => !v), JSON.stringify(dirHeld));
    check("0b. ...and does hold the read keys and project.create/activity.create", (await hasPermission(Role.DIRECTOR, "project.view", null)) && (await hasPermission(Role.DIRECTOR, "ticket.view", null)) && (await hasPermission(Role.DIRECTOR, "project.create", null)) && (await hasPermission(Role.DIRECTOR, "activity.create", null)));

    // ── 1. Director: global visibility, no mutation permission ──
    console.log("\n1. DIRECTOR without a mutation grant: reads 200, every mutation 403, nothing persisted ===\n");
    as(director);
    check("1a. reads: Project, Activity, Ticket GET -> 200", (await projectRoute.GET(req(), idp(projectA.id))).status === 200 && (await activityRoute.GET(req(), idp(activityA.id))).status === 200 && (await ticketRoute.GET(req(), idp(ticketA.id))).status === 200);
    const before = await snapshot();
    const denied = {
      projectPatch: (await projectRoute.PATCH(req("PATCH", { title: `hijack ${RUN}` }), idp(projectA.id))).status,
      projectDelete: (await projectRoute.DELETE(req("DELETE"), idp(projectA.id))).status,
      projectNote: (await projectNotes.POST(req("POST", { body: "note" }), idp(projectA.id))).status,
      activityPatch: (await activityRoute.PATCH(req("PATCH", { title: `hijack ${RUN}` }), idp(activityA.id))).status,
      activityDelete: (await activityRoute.DELETE(req("DELETE"), idp(activityA.id))).status,
      ticketStatus: (await ticketStatus.PATCH(req("PATCH", { statusId: otherA.id }), idp(ticketA.id))).status,
      ticketAssign: (await ticketAssign.PATCH(req("PATCH", { assignedAgentId: null }), idp(ticketA.id))).status,
      ticketDepartment: (await ticketDepartment.PATCH(req("PATCH", { departmentId: deptB.id }), idp(ticketA.id))).status,
      ticketResolution: (await ticketResolution.PATCH(req("PATCH", { resolutionTimeMinutes: 30 }), idp(ticketA.id))).status,
      approval: (await approval.POST(req("POST", { decision: "approve", businessAssessment: "ok" }), idp(requestA.id))).status,
    };
    check("1b. Project PATCH / DELETE / note POST -> 403", denied.projectPatch === 403 && denied.projectDelete === 403 && denied.projectNote === 403, JSON.stringify(denied));
    check("1c. Activity PATCH / DELETE -> 403", denied.activityPatch === 403 && denied.activityDelete === 403, JSON.stringify(denied));
    check("1d. Ticket status / assign / department change / resolution time -> 403", denied.ticketStatus === 403 && denied.ticketAssign === 403 && denied.ticketDepartment === 403 && denied.ticketResolution === 403, JSON.stringify(denied));
    check("1e. Project Request final approval -> 403", denied.approval === 403, JSON.stringify(denied));
    check("1f. every denied request left the database unchanged", (await snapshot()) === before);
    // UI agreement: the hints the pages/APIs hand the client come from the same resolvers.
    const actBody = await (await activityRoute.GET(req(), idp(activityA.id))).json();
    check("1g. UI: Activity detail reports canEditActivity/canDeleteActivity false", actBody.canEditActivity === false && actBody.canDeleteActivity === false);
    const projBody = await (await projectRoute.GET(req(), idp(projectA.id))).json();
    check("1h. UI: Project detail offers no Workspace-transfer editor (editors only)", projBody.workspaceTransfer === null);
    check("1i. UI: ticket-detail action flags (canActOnEntity, same call as the page) are false", !(await scope.canActOnEntity(director.id, Role.DIRECTOR, deptA.id, "ticket.changeStatus")) && !(await scope.canActOnEntity(director.id, Role.DIRECTOR, deptA.id, "ticket.assign")) && !(await scope.canActOnEntity(director.id, Role.DIRECTOR, deptA.id, "ticket.department.change")));
    const pick = async (key: string) => (await scope.getAccessibleDepartmentSummaries(director.id, Role.DIRECTOR, key)).map((d) => d.id);
    const [pDeptChange, pSubCreate, pPendingAccept, pView, pCreate] = await Promise.all([pick("ticket.department.change"), pick("subdepartment.create"), pick("ticket.pending.accept"), pick("ticket.view"), pick("project.create")]);
    check("1j. UI pickers: no department offered for ticket.department.change / subdepartment.create / ticket.pending.accept", pDeptChange.length === 0 && pSubCreate.length === 0 && pPendingAccept.length === 0, JSON.stringify([pDeptChange.length, pSubCreate.length, pPendingAccept.length]));
    check("1k. ...while read scope (ticket.view) and the configured project.create still cover every department", pView.includes(deptA.id) && pView.includes(deptB.id) && pCreate.includes(deptA.id) && pCreate.includes(deptB.id));
    const nav = await scope.getNavVisibilityFlags(director.id, Role.DIRECTOR, null);
    check("1l. UI nav: create Projects/Activities shown (configured), create Goals hidden (not configured; POST /api/goals denies it), Ticket submission kept (documented exception)", nav.canCreateProjects && nav.canCreateActivities && !nav.canCreateGoals && nav.canCreateTickets && nav.canViewProjects && nav.canViewTickets);
    check("1m. legitimate create stays: resolveDepartmentForCreate(project.create) resolves any department", "departmentId" in (await scope.resolveDepartmentForCreate(director.id, Role.DIRECTOR, deptB.id, "project.create")));

    // ── 2. Director explicitly granted mutation permissions (global CustomRole) ──
    console.log("\n2. DIRECTOR with an explicit global grant exercises it in every department ===\n");
    as(directorGranted);
    const g = {
      projectPatch: (await projectRoute.PATCH(req("PATCH", { title: `VAS Project A granted ${RUN}` }), idp(projectA.id))).status,
      projectPatchB: (await projectRoute.PATCH(req("PATCH", { title: `VAS Project B granted ${RUN}` }), idp(projectB.id))).status,
      activityPatch: (await activityRoute.PATCH(req("PATCH", { title: `VAS Activity A granted ${RUN}` }), idp(activityA.id))).status,
      ticketStatus: (await ticketStatus.PATCH(req("PATCH", { statusId: otherA.id }), idp(ticketA.id))).status,
      ticketAssign: (await ticketAssign.PATCH(req("PATCH", { assignedAgentId: null }), idp(ticketA.id))).status,
    };
    check("2a. Project PATCH (A and B) -> 200 and persisted", g.projectPatch === 200 && g.projectPatchB === 200 && (await prisma.project.findUnique({ where: { id: projectB.id } }))?.title === `VAS Project B granted ${RUN}`, JSON.stringify(g));
    check("2b. Activity PATCH -> 200 and persisted", g.activityPatch === 200 && (await prisma.projectActivity.findUnique({ where: { id: activityA.id } }))?.title === `VAS Activity A granted ${RUN}`, JSON.stringify(g));
    check("2c. Ticket status change and assign -> 200, status persisted", g.ticketStatus === 200 && g.ticketAssign === 200 && (await prisma.ticket.findUnique({ where: { id: ticketA.id } }))?.statusId === otherA.id, JSON.stringify(g));
    const gApprove = await approval.POST(req("POST", { decision: "approve", businessAssessment: "Granted director approves." }), idp(requestA.id));
    const afterApprove = await prisma.projectRequest.findUnique({ where: { id: requestA.id }, select: { status: true, approverId: true } });
    check("2d. Final approval -> 200 as an ordinary approver (APPROVED, approverId = director)", gApprove.status === 200 && afterApprove?.status === "APPROVED" && afterApprove.approverId === directorGranted.id, `status ${gApprove.status}`);
    check("2e. ...not granted project.delete / activity.delete: DELETE -> 403", (await projectRoute.DELETE(req("DELETE"), idp(projectB.id))).status === 403 && (await activityRoute.DELETE(req("DELETE"), idp(activityA.id))).status === 403);
    check("2f. UI agrees: Activity detail canEditActivity true, canDeleteActivity false", await (async () => { const b = await (await activityRoute.GET(req(), idp(activityA.id))).json(); return b.canEditActivity === true && b.canDeleteActivity === false; })());
    const gTicket = await mkTicket("GrantedMove");
    const gMove = await ticketDepartment.PATCH(req("PATCH", { departmentId: deptB.id }), idp(gTicket.id));
    check("2g. Global ticket.department.change: moves a ticket into a department without membership -> 200", gMove.status === 200 && (await prisma.ticket.findUnique({ where: { id: gTicket.id } }))?.departmentId === deptB.id, `status ${gMove.status}`);

    // ── 3. Director with a DEPARTMENT-scoped grant (membership in A only) ──
    console.log("\n3. DIRECTOR's department membership permissions stay effective — in that department only ===\n");
    as(directorMember);
    check("3a. Project A PATCH -> 200 (membership grant); Project B PATCH -> 403", (await projectRoute.PATCH(req("PATCH", { title: `VAS Project A member ${RUN}` }), idp(projectA.id))).status === 200 && (await projectRoute.PATCH(req("PATCH", { title: `nope ${RUN}` }), idp(projectB.id))).status === 403);
    check("3b. Ticket A status change -> 200", (await ticketStatus.PATCH(req("PATCH", { statusId: defaultA.id }), idp(ticketA.id))).status === 200);
    const mTicket = await mkTicket("MemberMove");
    const mMove = await ticketDepartment.PATCH(req("PATCH", { departmentId: deptB.id }), idp(mTicket.id));
    check("3c. Moving a ticket A -> B needs standing in B too: 403 and the ticket stays in A (visibility no longer skips the target check)", mMove.status === 403 && (await prisma.ticket.findUnique({ where: { id: mTicket.id } }))?.departmentId === deptA.id, `status ${mMove.status}`);
    check("3d. UI picker for ticket.department.change offers exactly the membership department", JSON.stringify((await scope.getAccessibleDepartmentSummaries(directorMember.id, Role.DIRECTOR, "ticket.department.change")).map((d) => d.id)) === JSON.stringify([deptA.id]));

    // ── 4. Regular user: department permissions unchanged ──
    console.log("\n4. Regular user's department permissions unchanged ===\n");
    as(deptUser);
    check("4a. Project A PATCH -> 200, Project B PATCH -> 403", (await projectRoute.PATCH(req("PATCH", { title: `VAS Project A user ${RUN}` }), idp(projectA.id))).status === 200 && (await projectRoute.PATCH(req("PATCH", { title: `nope ${RUN}` }), idp(projectB.id))).status === 403);
    check("4b. Ticket A status change -> 200; assign (not granted) -> 403", (await ticketStatus.PATCH(req("PATCH", { statusId: otherA.id }), idp(ticketA.id))).status === 200 && (await ticketAssign.PATCH(req("PATCH", { assignedAgentId: null }), idp(ticketA.id))).status === 403);
    as(audienceUser);
    check("4c. Audience member (participation, no grant): Project GET 200, PATCH 403", (await projectRoute.GET(req(), idp(projectA.id))).status === 200 && (await projectRoute.PATCH(req("PATCH", { title: `nope ${RUN}` }), idp(projectA.id))).status === 403);
    as(requester);
    check("4d. Ticket requester's own close/cancel path (isOwner) unchanged: canActOnEntity(owner) true", await scope.canActOnEntity(requester.id, Role.USER, deptA.id, "ticket.changeStatus", true));

    // ── 5. Administrator ──
    console.log("\n5. ADMINISTRATOR keeps full authority and the audited override rule ===\n");
    as(admin);
    check("5a. Project / Activity PATCH -> 200; Ticket status/assign/resolution -> 200", (await projectRoute.PATCH(req("PATCH", { title: `VAS Project A admin ${RUN}` }), idp(projectA.id))).status === 200 && (await activityRoute.PATCH(req("PATCH", { title: `VAS Activity A admin ${RUN}` }), idp(activityA.id))).status === 200 && (await ticketStatus.PATCH(req("PATCH", { statusId: defaultA.id }), idp(ticketA.id))).status === 200 && (await ticketAssign.PATCH(req("PATCH", { assignedAgentId: null }), idp(ticketA.id))).status === 200 && (await ticketResolution.PATCH(req("PATCH", { resolutionTimeMinutes: 45 }), idp(ticketA.id))).status === 200);
    // decideApproval's ADMIN rule (unchanged): an ordinary explicit approve
    // grant -> normal approver; the runtime ADMIN bypass alone -> the audited
    // Administrative Override is required. Asserted against whichever the
    // CONFIGURED permissions select (the override path itself is covered in
    // depth by test-project-request-admin-management.ts).
    const { hasExplicitProjectRequestGrant } = await import("@/lib/services/project-request-approver-eligibility-service");
    const adminOrdinary = await hasExplicitProjectRequestGrant(admin.id, Role.ADMIN, null, deptA.id, "projectRequest.approve");
    const adminReq = await mkRequest("AdminDecision");
    const adminApprove = await approval.POST(req("POST", { decision: "approve", businessAssessment: "Admin." }), idp(adminReq.id));
    const adminBody = JSON.stringify(await adminApprove.json());
    const adminRow = await prisma.projectRequest.findUnique({ where: { id: adminReq.id }, select: { status: true } });
    check(
      `5b. ADMIN approval follows the unchanged rule (${adminOrdinary ? "explicit grant -> ordinary approval" : "no explicit grant -> audited override required, request untouched"})`,
      adminOrdinary ? adminApprove.status === 200 && adminRow?.status === "APPROVED" : adminApprove.status !== 200 && adminBody.includes("override") && adminRow?.status === "PENDING_APPROVAL",
      `status ${adminApprove.status} ${adminBody.slice(0, 120)}`
    );
    const aTicket = await mkTicket("AdminMove");
    check("5c. Ticket department change into any department -> 200", (await ticketDepartment.PATCH(req("PATCH", { departmentId: deptB.id }), idp(aTicket.id))).status === 200);
    check("5d. Project / Activity DELETE -> 2xx", (await projectRoute.DELETE(req("DELETE"), idp(projectB.id))).ok && (await activityRoute.DELETE(req("DELETE"), idp(activityA.id))).ok);
    const adminNav = await scope.getNavVisibilityFlags(admin.id, Role.ADMIN, null);
    check("5e. ADMIN nav keeps every create action; pickers keep every department", adminNav.canCreateGoals && adminNav.canCreateProjects && adminNav.canCreateActivities && adminNav.canCreateTickets && (await scope.getAccessibleDepartmentSummaries(admin.id, Role.ADMIN, "subdepartment.create")).some((d) => d.id === deptB.id));

    // ── 6. Intentional requester-side exception: Ticket SUBMISSION only ──
    console.log("\n6. DIRECTOR may SUBMIT a Ticket without ticket.create (documented exception) — and gains nothing else ===\n");
    check("6-pre. DIRECTOR's configured role holds no ticket.create / ticket.assign / ticket.changeStatus", !(await hasPermission(Role.DIRECTOR, "ticket.create", null)) && !(await hasPermission(Role.DIRECTOR, "ticket.assign", null)) && !(await hasPermission(Role.DIRECTOR, "ticket.changeStatus", null)));
    as(director);
    const submit = await ticketsCollection.POST(req("POST", { title: `VAS Director submits ${RUN}`, description: "Submitted by a Director as a requester.", departmentId: deptA.id }));
    const submitted = await prisma.ticket.findFirst({ where: { title: `VAS Director submits ${RUN}` }, select: { id: true, requesterId: true, departmentId: true, assignedAgentId: true, projectId: true, resolutionTimeMinutes: true } });
    if (submitted) ticketIds.push(submitted.id);
    check("6a. POST /api/tickets -> 201; the Director is the ticket's requester in the chosen department", submit.status === 201 && submitted?.requesterId === director.id && submitted.departmentId === deptA.id, `status ${submit.status}`);
    if (submitted) {
      const own = {
        assign: (await ticketAssign.PATCH(req("PATCH", { assignedAgentId: director.id }), idp(submitted.id))).status,
        move: (await ticketDepartment.PATCH(req("PATCH", { departmentId: deptB.id }), idp(submitted.id))).status,
        resolution: (await ticketResolution.PATCH(req("PATCH", { resolutionTimeMinutes: 15 }), idp(submitted.id))).status,
        link: (await ticketRoute.PATCH(req("PATCH", { projectId: projectA.id }), idp(submitted.id))).status,
        del: (await ticketRoute.DELETE(req("DELETE"), idp(submitted.id))).status,
      };
      const after = await prisma.ticket.findUnique({ where: { id: submitted.id }, select: { assignedAgentId: true, departmentId: true, projectId: true, resolutionTimeMinutes: true } });
      check("6b. ...on their OWN submitted ticket: assign / department move / resolution time / project link / DELETE all refused", own.assign === 403 && own.move === 403 && own.resolution === 403 && own.link === 403 && own.del !== 200 && own.del !== 204, JSON.stringify(own));
      check("6c. ...and the ticket is unchanged and still exists", !!after && after.assignedAgentId === null && after.departmentId === deptA.id && after.projectId === null && after.resolutionTimeMinutes === submitted.resolutionTimeMinutes);
      check("6d. ...no ticket-management permission is implied: canActOnEntity(changeStatus/assign/department.change) false without the requester flag", !(await scope.canActOnEntity(director.id, Role.DIRECTOR, deptA.id, "ticket.changeStatus")) && !(await scope.canActOnEntity(director.id, Role.DIRECTOR, deptA.id, "ticket.assign")) && !(await scope.canActOnEntity(director.id, Role.DIRECTOR, deptA.id, "ticket.department.change")));
      const other = await mkTicket("NotDirectors");
      check("6e. ...and status change on someone else's ticket -> 403 (only the ordinary requester close/cancel right on their own ticket, shared by every requester)", (await ticketStatus.PATCH(req("PATCH", { statusId: otherA.id }), idp(other.id))).status === 403);
    }
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["ticketHistory", () => prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ticketIds } } })],
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ticketIds } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } })],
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
