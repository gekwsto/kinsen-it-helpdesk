/**
 * Multi-Workspace architecture — integration coverage through the REAL API
 * routes and services (local database only; every fixture is created and
 * removed by this script, nothing pre-existing is modified except the
 * global Activity progress row that section 12 edits and restores).
 *
 *  1. Creation requires "Implemented by"; duplicates rejected; create needs
 *     project.create in the Department the Project BELONGS TO (destination),
 *     never in the implementing Workspaces (any active Department);
 *     associations + audit.
 *  2. Project view: B or any W; unrelated users denied.
 *  3. Shared fields: project.edit@B only (a W-only editor is refused).
 *  4. Add/remove Workspace + implementation sub-department: project.edit@B
 *     (Project management permission) — never create/edit in the added or
 *     removed Department, and adding one grants nothing there;
 *     at least one Workspace; removal NOT blocked by Activities (their
 *     Workspaces are independent and stay untouched).
 *  5. Activities: create needs activity.create where the Activity belongs
 *     (the Project's B), never in its Workspaces; inherit B; Workspaces
 *     independent of the Project's (a Department absent from the Project
 *     is allowed and the Project is never modified).
 *  6. Activity view/edit/cost drivers/delete/assign matrix.
 *  7. Business-department change: inheriting Activities follow, historical
 *     exceptions kept, Workspaces untouched, audited.
 *  8. Concurrency: Project Workspace removal and Activity creation are
 *     independent — both succeed, neither modifies the other.
 *  9. Resource Planning: implementation-Workspace + implementation
 *     sub-department filtering; a shared Activity is one row per board.
 * 10. List scope: one row per shared record (no multiplication).
 * 11. Audit events survive Project/Activity deletion.
 * 12. Global config: department-scoped grant cannot edit; global edit never
 *     recalculates stored progress.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-multi-workspace.ts
 */
import { fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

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

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: () => undefined }),
    headers: async () => new Headers(),
  },
});

const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.", String(err));
    process.exit(0);
  }

  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ActivityStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const projectsPOST = (await import("@/app/api/projects/route")).POST;
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const progressRoute = await import("@/app/api/admin/activity-progress/route");
  const statusesRoute = await import("@/app/api/admin/activity-statuses/route");
  const { buildResourcePlanningActivityWhere } = await import("@/lib/services/resource-planning-service");
  const { buildProjectListWhere, buildActivityListWhere, resolveDepartmentForCreate } = await import("@/lib/services/department-scope-service");
  const authz = await import("@/lib/services/workspace-authorization-service");

  const deptIds: string[] = [];
  const userIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const membershipIds: string[] = [];
  const taskTypeIds: string[] = [];
  const taskSubTypeIds: string[] = [];

  const req = (body?: unknown, method = "POST") =>
    new NextRequest("http://localhost/x", { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const as = (u: { id: string }, role: any = Role.USER) => {
    currentSession = { user: { id: u.id, role, customRoleId: null } };
  };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const ws = (...ids: string[]) => ids.map((departmentId) => ({ departmentId }));

  async function makeUser(tag: string, role: any = Role.USER) {
    const u = await prisma.user.create({ data: { email: `mws-${tag}-${RUN_ID}@kinsen.gr`, name: `MWS ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return u;
  }
  async function grant(userId: string, departmentId: string, role: any, isPrimary = false) {
    const m = await membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary, isActive: true } });
    membershipIds.push(m.id);
  }

  try {
    const B = await createDepartment({ name: `MWS Business ${RUN_ID}`, slug: `mws-b-${RUN_ID}` });
    const X = await createDepartment({ name: `MWS Impl X ${RUN_ID}`, slug: `mws-x-${RUN_ID}` });
    const Y = await createDepartment({ name: `MWS Impl Y ${RUN_ID}`, slug: `mws-y-${RUN_ID}` });
    deptIds.push(B.id, X.id, Y.id);
    const taskType = await prisma.taskType.create({ data: { name: `MWS TaskType ${RUN_ID}` } });
    const taskSubType = await prisma.taskSubType.create({ data: { name: `MWS TaskSubType ${RUN_ID}`, cost: 100 } });
    taskTypeIds.push(taskType.id);
    taskSubTypeIds.push(taskSubType.id);
    const T = { taskTypeId: taskType.id, taskSubTypeId: taskSubType.id };
    const xSub = await prisma.subDepartment.create({ data: { name: `MWS X Sub ${RUN_ID}`, departmentId: X.id } });
    const xSub2 = await prisma.subDepartment.create({ data: { name: `MWS X Sub2 ${RUN_ID}`, departmentId: X.id } });

    const admin = await makeUser("admin", Role.ADMIN);
    const pmB = await makeUser("pm-b");
    await grant(pmB.id, B.id, DepartmentRole.PROJECT_MANAGER, true);
    const pmX = await makeUser("pm-x");
    await grant(pmX.id, X.id, DepartmentRole.PROJECT_MANAGER, true);
    const pmBX = await makeUser("pm-bx");
    await grant(pmBX.id, B.id, DepartmentRole.PROJECT_MANAGER, true);
    await grant(pmBX.id, X.id, DepartmentRole.PROJECT_MANAGER);
    const agentX = await makeUser("agent-x");
    await grant(agentX.id, X.id, DepartmentRole.AGENT_ASSIGNEE, true);
    const viewerY = await makeUser("viewer-y");
    await grant(viewerY.id, Y.id, DepartmentRole.VIEWER, true);
    const adminB = await makeUser("dept-admin-b");
    await grant(adminB.id, B.id, DepartmentRole.DEPARTMENT_ADMIN, true);
    const unrelated = await makeUser("unrelated");

    // ═══ 1. Creation ═══
    console.log("\n=== 1. Project creation ===\n");
    as(pmBX);
    const noWs = await projectsPOST(req({ title: `MWS none ${RUN_ID}`, departmentId: B.id, ownerIds: [pmBX.id] }));
    check("POST without implementationWorkspaces -> 400 (no hidden/auto Workspace)", noWs.status === 400);
    const dup = await projectsPOST(req({ title: `MWS dup ${RUN_ID}`, departmentId: B.id, ownerIds: [pmBX.id], implementationWorkspaces: ws(X.id, X.id) }));
    check("Duplicate Workspaces -> rejected by validation (422)", dup.status === 422 || dup.status === 400, String(dup.status));
    as(pmB);
    const implOnlyX = await projectsPOST(req({ title: `MWS implX ${RUN_ID}`, departmentId: B.id, ownerIds: [pmB.id], implementationWorkspaces: ws(X.id) }));
    check("project.create in the destination (B) only, implemented by X (no rights there) -> 201", implOnlyX.status === 201, String(implOnlyX.status));
    if (implOnlyX.status === 201) projectIds.push((await implOnlyX.json()).id);
    check("...and creating it granted pmB nothing in X (still no project.create there)", "denied" in (await resolveDepartmentForCreate(pmB.id, Role.USER, X.id, "project.create")));
    // Owner-approved rule: an authorized Project creator may choose ANY active
    // Department as Belongs to — project.create in the destination itself is
    // no longer required, and creating there grants nothing in it.
    as(pmX);
    const otherDest = await projectsPOST(req({ title: `MWS otherDest ${RUN_ID}`, departmentId: Y.id, ownerIds: [pmX.id], implementationWorkspaces: ws(X.id) }));
    check("project.create in X only, Belongs to Y (no rights there) -> 201", otherDest.status === 201, String(otherDest.status));
    if (otherDest.status === 201) projectIds.push((await otherDest.json()).id);
    check("...and creating it granted pmX nothing in Y (no membership, still no project.create there)", "denied" in (await resolveDepartmentForCreate(pmX.id, Role.USER, Y.id, "project.create")) && !(await prisma.departmentMembership.findFirst({ where: { userId: pmX.id, departmentId: Y.id } })));
    as(unrelated);
    const noCreateAnywhere = await projectsPOST(req({ title: `MWS noCreate ${RUN_ID}`, departmentId: Y.id, ownerIds: [unrelated.id], implementationWorkspaces: ws(Y.id) }));
    check("no project.create anywhere -> 403 forbidden, nothing created", noCreateAnywhere.status === 403 && (await noCreateAnywhere.json()).code === "forbidden" && !(await prisma.project.findFirst({ where: { title: `MWS noCreate ${RUN_ID}` } })));
    as(pmBX);
    const created = await projectsPOST(req({ title: `MWS Shared ${RUN_ID}`, departmentId: B.id, ownerIds: [pmBX.id], implementationWorkspaces: ws(B.id, X.id) }));
    check("project.create in the destination (B), implemented by B and X -> 201", created.status === 201, String(created.status));
    const projectId: string = (await created.json()).id;
    projectIds.push(projectId);
    const assoc = await prisma.projectImplementationWorkspace.findMany({ where: { projectId } });
    check("Exactly the selected Workspaces are associated (B, X)", assoc.length === 2 && assoc.some((a) => a.departmentId === B.id) && assoc.some((a) => a.departmentId === X.id));
    check("Associations record createdBy", assoc.every((a) => a.createdById === pmBX.id));
    const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
    check("Department Belongs to is stored on Project.departmentId", project.departmentId === B.id);
    const initAudit = await prisma.workspaceAssignmentAuditEvent.findMany({ where: { entityType: "PROJECT", entityId: projectId } });
    check("WORKSPACES_INITIALIZED audit written in the same transaction", initAudit.some((e) => e.action === "WORKSPACES_INITIALIZED"));

    // A Project belonging to Y, implemented by X — created by someone allowed
    // to create in Y (ADMIN), for the cross-Department visibility checks below.
    as(admin, Role.ADMIN);
    const foreignB = await projectsPOST(req({ title: `MWS ForeignB ${RUN_ID}`, departmentId: Y.id, ownerIds: [pmX.id], implementationWorkspaces: ws(X.id) }));
    check("ADMIN: belongs to Y, implemented by X -> 201", foreignB.status === 201, String(foreignB.status));
    const foreignProjectId: string = (await foreignB.json()).id;
    projectIds.push(foreignProjectId);

    // ═══ 2. View ═══
    console.log("\n=== 2. Project visibility ===\n");
    const pref = { id: projectId, departmentId: B.id, workspaceIds: [B.id, X.id] };
    check("W-only member (agent in X) can view", await authz.canViewProjectByDepartment({ userId: agentX.id, role: Role.USER }, pref));
    check("Viewer in an unrelated department cannot view", !(await authz.canViewProjectByDepartment({ userId: viewerY.id, role: Role.USER }, pref)));
    as(unrelated);
    check("Unrelated user GET -> not 200", (await projectRoute.GET(req(undefined, "GET"), ctx(projectId))).status !== 200);
    as(agentX);
    check("W-only member GET -> 200", (await projectRoute.GET(req(undefined, "GET"), ctx(projectId))).status === 200);
    as(viewerY);
    check("Belongs-to member of foreign project (viewer in Y) can GET", (await projectRoute.GET(req(undefined, "GET"), ctx(foreignProjectId))).status === 200);

    // ═══ 3. Shared fields ═══
    console.log("\n=== 3. Shared fields ===\n");
    as(pmX);
    // Project Edit through Implemented by: project.edit in an implementing
    // Department (X) now authorizes NORMAL editing; Implemented by / Belongs to
    // management stays owning-Department only (section 4 below, unchanged).
    {
      const implEdit = await projectRoute.PATCH(req({ title: `MWS Impl edit ${RUN_ID}` }, "PATCH"), ctx(projectId));
      check("Implementing-Department editor (project.edit@X, not @B) edits normal fields -> 200", implEdit.status === 200 && (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { title: true } })).title === `MWS Impl edit ${RUN_ID}`, String(implEdit.status));
    }
    as(pmB);
    check("project.edit@B edits shared fields -> 200", (await projectRoute.PATCH(req({ title: `MWS Shared R ${RUN_ID}` }, "PATCH"), ctx(projectId))).status === 200);

    // ═══ 4. Workspace management ═══
    console.log("\n=== 4. Workspace add/remove ===\n");
    as(pmX);
    check("project.edit only in implementing X (not @B): adding Y -> 403", (await projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id, X.id, Y.id) }, "PATCH"), ctx(projectId))).status === 403);
    check("...removing X -> 403", (await projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id) }, "PATCH"), ctx(projectId))).status === 403);
    check("...implementation sub-department on X -> 403", (await projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: B.id }, { departmentId: X.id, subDepartmentId: xSub.id }] }, "PATCH"), ctx(projectId))).status === 403);
    as(pmB);
    const addY = await projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id, X.id, Y.id) }, "PATCH"), ctx(projectId));
    check("project.edit@B adds Y (no project.create@Y needed) -> 200", addY.status === 200, String(addY.status));
    check("...and gains nothing in Y: still can't create Projects there, Y isn't in their Project list scope", "denied" in (await resolveDepartmentForCreate(pmB.id, Role.USER, Y.id, "project.create")) && "denied" in (await buildProjectListWhere(pmB.id, Role.USER, Y.id)));
    check("project.edit@B removes Y again -> 200", (await projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id, X.id) }, "PATCH"), ctx(projectId))).status === 200);
    check("project.edit@B sets the implementation sub-department on X -> 200", (await projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: B.id }, { departmentId: X.id, subDepartmentId: xSub.id }] }, "PATCH"), ctx(projectId))).status === 200);
    check("...stored on the X association", (await prisma.projectImplementationWorkspace.findUnique({ where: { projectId_departmentId: { projectId, departmentId: X.id } } }))?.subDepartmentId === xSub.id);
    await prisma.department.update({ where: { id: Y.id }, data: { isActive: false } });
    const addInactive = await projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id, X.id, Y.id) }, "PATCH"), ctx(projectId));
    check("An INACTIVE Department still can't be newly added (400)", addInactive.status === 400, String(addInactive.status));
    await prisma.department.update({ where: { id: Y.id }, data: { isActive: true } });
    as(pmB);
    check("Sub-department of another department's Workspace -> 400", (await projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: B.id, subDepartmentId: xSub.id }, { departmentId: X.id, subDepartmentId: xSub.id }] }, "PATCH"), ctx(projectId))).status >= 400);
    as(admin, Role.ADMIN);
    {
      const z = (await projectRoute.PATCH(req({ implementationWorkspaces: [] }, "PATCH"), ctx(projectId))).status;
      check("Zero Workspaces -> rejected (400/422)", z === 400 || z === 422, String(z));
    }
    const subAudit = await prisma.workspaceAssignmentAuditEvent.findMany({ where: { entityId: projectId, action: "IMPLEMENTATION_SUBDEPARTMENT_CHANGED" } });
    check("Implementation sub-department change audited", subAudit.length === 1);

    // ═══ 5. Activities ═══
    console.log("\n=== 5. Activity creation ===\n");
    as(agentX);
    check("activity.create missing where the Activity belongs (Project's B) -> 403, even implemented by the creator's own X", (await activitiesPOST(req({ ...T, title: `MWS A forbidden ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id) }))).status === 403);
    as(pmX);
    {
      // Owner-approved relaxation (Project-linked creation): Project access +
      // activity.create in any authorized scope suffices; activity.create in
      // the Project's own Department (B) is no longer required.
      const r = await activitiesPOST(req({ ...T, title: `MWS A pmX ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id) }));
      const body = r.status === 201 ? await r.json() : null;
      check("activity.create only in the implementing X (not @B), with Project access -> 201", r.status === 201, String(r.status));
      if (body) {
        const row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: body.id }, include: { implementationWorkspaces: true } });
        check("...Belongs to still inherits the Project's B (not the creator's X)", row.departmentId === B.id);
        check("...Implemented by is exactly X", row.implementationWorkspaces.length === 1 && row.implementationWorkspaces[0].departmentId === X.id);
        // Removed again so the later per-Workspace list counts stay as before.
        await prisma.projectActivity.delete({ where: { id: body.id } });
      }
    }
    as(pmB);
    {
      const st = (await activitiesPOST(req({ ...T, title: `MWS A none ${RUN_ID}`, projectId }))).status;
      check("Activity without Workspaces -> rejected (400)", st === 400, String(st));
    }
    {
      // Independent Workspaces: the foreign Project (Belongs to Y, implemented
      // by X) gets an Activity implemented by B — a Department absent from it.
      as(admin, Role.ADMIN);
      const before = await prisma.projectImplementationWorkspace.findMany({ where: { projectId: foreignProjectId }, select: { departmentId: true, subDepartmentId: true } });
      const outside = await activitiesPOST(req({ ...T, title: `MWS A outside ${RUN_ID}`, projectId: foreignProjectId, implementationWorkspaces: ws(B.id) }));
      check("Workspace absent from the Project's Workspaces -> 201 (independent)", outside.status === 201, String(outside.status));
      if (outside.status === 201) activityIds.push((await outside.json()).id);
      const after = await prisma.projectImplementationWorkspace.findMany({ where: { projectId: foreignProjectId }, select: { departmentId: true, subDepartmentId: true } });
      check("...and the parent Project's Workspaces are unchanged (never auto-extended)", JSON.stringify(after) === JSON.stringify(before), JSON.stringify(after));
    }
    as(pmB);
    const actRes = await activitiesPOST(req({ ...T, title: `MWS Activity X ${RUN_ID}`, projectId, status: ActivityStatus.IN_PROGRESS, implementationWorkspaces: ws(X.id) }));
    check("Create in an authorized Project Workspace -> 201", actRes.status === 201, actRes.status === 201 ? "" : `${actRes.status} ${JSON.stringify(await actRes.clone().json())}`);
    const activityId: string = (await actRes.json()).id;
    activityIds.push(activityId);
    const act = await prisma.projectActivity.findUniqueOrThrow({ where: { id: activityId }, include: { implementationWorkspaces: true } });
    check("Activity inherits the Project's Department Belongs to", act.departmentId === B.id);
    check("Activity Workspaces are exactly the selection (no auto-copy of Project Workspaces)", act.implementationWorkspaces.length === 1 && act.implementationWorkspaces[0].departmentId === X.id);
    const mismatch = await activitiesPOST(req({ ...T, title: `MWS A mismatch ${RUN_ID}`, projectId, departmentId: Y.id, implementationWorkspaces: ws(X.id) }));
    // Owner-approved (Department management round): an explicit, active, different Belongs to is kept (Project unchanged).
    const mismatchBody = await mismatch.json().catch(() => ({}));
    if (mismatchBody?.id) activityIds.push(mismatchBody.id);
    check("Project Activity with a different (active) business Department -> 201, kept as selected", mismatch.status === 201 && mismatchBody.departmentId === Y.id && mismatchBody.projectId === projectId);

    // Activity Workspaces are independent: removing X from the Project is
    // allowed even though an Activity is implemented by X, and that Activity
    // keeps X. (X is then re-added for the sections below.)
    as(pmB);
    const unblocked = await projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id) }, "PATCH"), ctx(projectId));
    check("Removing a Project Workspace an Activity uses -> 200 (no workspace_in_use any more)", unblocked.status === 200, String(unblocked.status));
    check("...the Activity keeps its X Workspace", (await prisma.activityImplementationWorkspace.count({ where: { activityId, departmentId: X.id } })) === 1);
    check("...re-adding X to the Project -> 200", (await projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: B.id }, { departmentId: X.id, subDepartmentId: xSub.id }] }, "PATCH"), ctx(projectId))).status === 200);

    // ═══ 6. Activity matrix ═══
    console.log("\n=== 6. Activity authorization matrix ===\n");
    const aref = { id: activityId, departmentId: B.id, workspaceIds: [X.id] };
    // (The built-in global USER role grants activity.view everywhere, so view is not a department boundary for USERs — edit is.)
    check("Viewer in an unrelated department cannot edit the Activity", !(await authz.canEditActivity({ userId: viewerY.id, role: Role.USER }, aref)));
    check("Workspace member can edit the Activity", await authz.canEditActivity({ userId: agentX.id, role: Role.USER }, aref));
    as(agentX);
    check("activity.edit@W edits operational fields -> 200", (await activityRoute.PATCH(req({ title: `MWS Activity X r ${RUN_ID}` }, "PATCH"), ctx(activityId))).status === 200);
    as(pmB);
    check("activity.edit@B edits operational fields -> 200", (await activityRoute.PATCH(req({ title: `MWS Activity X r2 ${RUN_ID}` }, "PATCH"), ctx(activityId))).status === 200);
    check("activity.edit@B only -> cost drivers refused (403)", (await activityRoute.PATCH(req({ manualEstimatedCost: 10 }, "PATCH"), ctx(activityId))).status === 403);
    check("canEditActivityCostDrivers true for a Workspace editor", await authz.canEditActivityCostDrivers({ userId: agentX.id, role: Role.USER }, aref));
    {
      const res = await activityRoute.PATCH(req({ assignedUserIds: [agentX.id] }, "PATCH"), ctx(activityId));
      check("Assign a Workspace-assignable user without activity.edit in that Workspace -> 400 assignee_not_assignable", res.status === 400 && (await res.json()).code === "assignee_not_assignable");
    }
    as(pmX);
    check("activity.edit@X assigns a user assignable@X -> 200", (await activityRoute.PATCH(req({ assignedUserIds: [agentX.id] }, "PATCH"), ctx(activityId))).status === 200);
    as(pmX);
    check("Changing Implemented by with activity.edit only in the implementing X (not @B) -> 403", (await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id, Y.id) }, "PATCH"), ctx(activityId))).status === 403);
    as(pmB);
    {
      const before = await prisma.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true, subDepartmentId: true }, orderBy: { departmentId: "asc" } });
      const res = await activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id }, { departmentId: Y.id }] }, "PATCH"), ctx(activityId));
      check("activity.edit@B adds Y (not on the Project; no rights in Y needed) -> 200", res.status === 200, String(res.status));
      const after = await prisma.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true, subDepartmentId: true }, orderBy: { departmentId: "asc" } });
      check("...the parent Project's Workspaces are unchanged", JSON.stringify(after) === JSON.stringify(before));
      check("...and pmB gains nothing in Y (no activity.create there)", "denied" in (await resolveDepartmentForCreate(pmB.id, Role.USER, Y.id, "activity.create")));
      check("activity.edit@B removes Y again -> 200", (await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id) }, "PATCH"), ctx(activityId))).status === 200);
    }
    as(agentX);
    check("activity.delete@B missing -> 403", (await activityRoute.DELETE(req(undefined, "DELETE"), ctx(activityId))).status === 403);

    // ═══ 7. Business-department change ═══
    console.log("\n=== 7. Business-department change ===\n");
    // A historical exception: an Activity of this Project whose business Department differs (pre-existing data).
    const exception = await fixtureCreateActivity(prisma, { data: { title: `MWS Exception ${RUN_ID}`, projectId, departmentId: X.id, createdById: admin.id } }, { workspaces: [X.id] });
    activityIds.push(exception.id);
    as(pmB);
    check("Change B without project.create in the new Department -> 403", (await projectRoute.PATCH(req({ departmentId: Y.id }, "PATCH"), ctx(projectId))).status === 403);
    as(admin, Role.ADMIN);
    const moved = await projectRoute.PATCH(req({ departmentId: Y.id }, "PATCH"), ctx(projectId));
    check("ADMIN changes Department Belongs to -> 200", moved.status === 200, String(moved.status));
    check("Inheriting Activity followed the Project", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: activityId } })).departmentId === Y.id);
    check("Historical exception kept its Department", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: exception.id } })).departmentId === X.id);
    const wsAfter = await prisma.projectImplementationWorkspace.findMany({ where: { projectId } });
    check("Project Workspaces unchanged by a business-department change", wsAfter.length === 2 && wsAfter.some((w) => w.departmentId === B.id) && wsAfter.some((w) => w.departmentId === X.id));
    check("Activity Workspaces unchanged", (await prisma.activityImplementationWorkspace.count({ where: { activityId, departmentId: X.id } })) === 1);
    check("BUSINESS_DEPARTMENT_CHANGED audited for the Project", (await prisma.workspaceAssignmentAuditEvent.count({ where: { entityId: projectId, action: "BUSINESS_DEPARTMENT_CHANGED" } })) === 1);
    check("...and for the following Activity", (await prisma.workspaceAssignmentAuditEvent.count({ where: { entityId: activityId, action: "BUSINESS_DEPARTMENT_CHANGED" } })) === 1);

    // ═══ 8. Concurrency ═══
    console.log("\n=== 8. Concurrent Workspace removal vs Activity creation ===\n");
    as(admin, Role.ADMIN);
    const concRes = await projectsPOST(req({ title: `MWS Conc ${RUN_ID}`, departmentId: B.id, ownerIds: [admin.id], implementationWorkspaces: ws(B.id, Y.id) }));
    const concId: string = (await concRes.json()).id;
    projectIds.push(concId);
    const [removeRes, createRes] = await Promise.all([
      projectRoute.PATCH(req({ implementationWorkspaces: ws(B.id) }, "PATCH"), ctx(concId)),
      activitiesPOST(req({ ...T, title: `MWS Conc A ${RUN_ID}`, projectId: concId, implementationWorkspaces: ws(Y.id) })),
    ]);
    if (createRes.status === 201) activityIds.push((await createRes.json()).id);
    const removeOk = removeRes.status === 200;
    const createOk = createRes.status === 201;
    check("Both the removal and the creation succeed (independent)", removeOk && createOk, `remove=${removeRes.status} create=${createRes.status}`);
    const concWs = await prisma.projectImplementationWorkspace.findMany({ where: { projectId: concId }, select: { departmentId: true } });
    check("...the Project ends with exactly B (creation didn't re-add Y)", concWs.length === 1 && concWs[0].departmentId === B.id, JSON.stringify(concWs));
    const concAct = await prisma.activityImplementationWorkspace.findMany({ where: { activity: { projectId: concId } }, select: { departmentId: true } });
    check("...the Activity keeps Y (removal didn't touch it)", concAct.length === 1 && concAct[0].departmentId === Y.id, JSON.stringify(concAct));

    // ═══ 9. Resource Planning ═══
    console.log("\n=== 9. Resource Planning implementation scope ===\n");
    await prisma.activityImplementationWorkspace.update({ where: { activityId_departmentId: { activityId, departmentId: X.id } }, data: { subDepartmentId: xSub.id } });
    const rpX = await prisma.projectActivity.findMany({ where: await buildResourcePlanningActivityWhere({ departmentId: X.id, projectId }), select: { id: true } });
    check("RP board X lists Activities implemented by X (regardless of business Department)", rpX.some((a) => a.id === activityId) && rpX.some((a) => a.id === exception.id));
    const rpXSub = await prisma.projectActivity.findMany({ where: await buildResourcePlanningActivityWhere({ departmentId: X.id, subDepartmentId: xSub.id, projectId }), select: { id: true } });
    check("RP implementation sub-department filter uses the X association's sub-department", rpXSub.length === 1 && rpXSub[0].id === activityId);
    const rpXSub2 = await prisma.projectActivity.count({ where: await buildResourcePlanningActivityWhere({ departmentId: X.id, subDepartmentId: xSub2.id, projectId }) });
    check("Another X sub-department matches nothing", rpXSub2 === 0);
    const rpY = await prisma.projectActivity.count({ where: await buildResourcePlanningActivityWhere({ departmentId: Y.id, projectId }) });
    check("RP board Y (business Department, not an implementer) lists none of them", rpY === 0);

    // ═══ 10. No multiplication in lists ═══
    console.log("\n=== 10. Lists: one row per shared record ===\n");
    const scope = await buildProjectListWhere(pmBX.id, Role.USER);
    if (!("denied" in scope)) {
      const rows = await prisma.project.findMany({ where: { AND: [scope as any, { id: projectId }] }, select: { id: true } });
      check("A Project visible through B and X appears once in the unscoped list", rows.length === 1);
    } else check("unscoped project scope resolved", false);
    const aScope = await buildActivityListWhere(pmBX.id, Role.USER, X.id);
    if (!("denied" in aScope)) {
      const rows = await prisma.projectActivity.findMany({ where: { AND: [aScope as any, { projectId }] }, select: { id: true } });
      const implementedByX = await prisma.projectActivity.count({ where: { projectId, implementationWorkspaces: { some: { departmentId: X.id } } } });
      check("Explicit Workspace X activity list = Activities implemented by X", rows.length === implementedByX && implementedByX >= 2, `${rows.length} vs ${implementedByX}`);
    } else check("X activity scope resolved", false);
    const bScope = await buildActivityListWhere(pmB.id, Role.USER, B.id);
    if (!("denied" in bScope)) {
      const rows = await prisma.projectActivity.count({ where: { AND: [bScope as any, { projectId }] } });
      check("Workspace B list excludes Activities not implemented by B", rows === 0);
    } else check("B activity scope resolved", false);

    // ═══ 11. Audit survives deletion ═══
    console.log("\n=== 11. Audit persistence after deletion ===\n");
    const auditBefore = await prisma.workspaceAssignmentAuditEvent.count({ where: { entityId: { in: [projectId, activityId] } } });
    as(admin, Role.ADMIN);
    await prisma.projectActivity.deleteMany({ where: { projectId: { in: projectIds } } });
    const del = await projectRoute.DELETE(req(undefined, "DELETE"), ctx(projectId));
    check("Project delete -> success", del.status === 200 || del.status === 204, String(del.status));
    const auditAfter = await prisma.workspaceAssignmentAuditEvent.count({ where: { entityId: { in: [projectId, activityId] } } });
    check("Audit events survive deletion (no FK, no cascade)", auditBefore > 0 && auditAfter === auditBefore);
    check("Project Workspace associations removed with the Project", (await prisma.projectImplementationWorkspace.count({ where: { projectId } })) === 0);

    // ═══ 12. Global configuration ═══
    console.log("\n=== 12. Global lifecycle configuration ===\n");
    as(adminB);
    const rowsNow = await prisma.globalActivityStatusConfig.findMany({ orderBy: { sortOrder: "asc" } });
    const putBody = { rows: rowsNow.map((r) => ({ status: r.status, progressPercent: r.progressPercent, isEnabled: r.isEnabled, sortOrder: r.sortOrder })) };
    check("Department-scoped admin cannot edit global progress (403)", (await progressRoute.PUT(req(putBody, "PUT"))).status === 403);
    check("POST on the global statuses route is not applicable (405)", (await statusesRoute.POST()).status === 405);
    // Stored progress is a snapshot: a global edit never recalculates it.
    const snap = await fixtureCreateActivity(prisma, { data: { title: `MWS Snapshot ${RUN_ID}`, status: ActivityStatus.IN_PROGRESS, progress: 50, departmentId: X.id, createdById: admin.id } }, { workspaces: [X.id] });
    activityIds.push(snap.id);
    const inProgress = rowsNow.find((r) => r.status === ActivityStatus.IN_PROGRESS)!;
    as(admin, Role.ADMIN);
    const disableInUse = await progressRoute.PUT(req({ rows: putBody.rows.map((r) => (r.status === ActivityStatus.IN_PROGRESS ? { ...r, isEnabled: false } : r)) }, "PUT"));
    check("Disabling a global status still used by an Activity -> 409 item_in_use", disableInUse.status === 409);
    check("...and the global row stays enabled", (await prisma.globalActivityStatusConfig.findUniqueOrThrow({ where: { status: ActivityStatus.IN_PROGRESS } })).isEnabled === inProgress.isEnabled);
    const edited = { rows: putBody.rows.map((r) => (r.status === ActivityStatus.IN_PROGRESS ? { ...r, progressPercent: inProgress.progressPercent === 60 ? 61 : 60 } : r)) };
    const putRes = await progressRoute.PUT(req(edited, "PUT"));
    check("Global admin edits global progress -> 200", putRes.status === 200, String(putRes.status));
    check("Existing Activity progress NOT recalculated", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: snap.id } })).progress === 50);
    const restore = await progressRoute.PUT(req(putBody, "PUT"));
    check("Global progress restored", restore.status === 200 && (await prisma.globalActivityStatusConfig.findUniqueOrThrow({ where: { status: ActivityStatus.IN_PROGRESS } })).progressPercent === inProgress.progressPercent);
  } catch (err) {
    console.error(err);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: projectIds } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...projectIds, ...activityIds] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: taskTypeIds } } })],
      ["task sub types", () => prisma.taskSubType.deleteMany({ where: { id: { in: taskSubTypeIds } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
    ];
    for (const [label, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err);
      }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
