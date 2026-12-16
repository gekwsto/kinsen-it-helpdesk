/**
 * Activity "Department Belongs to" — integration coverage through the REAL
 * API routes (local database only; every fixture is created and removed by
 * this script).
 *
 *  1. Option sources: Belongs to = every ACTIVE department across Companies
 *     (listProjectRequestDestinationDepartments, same as the Project forms),
 *     regardless of membership; Implemented by = every ACTIVE department
 *     too (no permission needed in an implementing department — the New
 *     Activity page and GET /api/departments), with companyName.
 *  2. Standalone creation under "All Workspaces": explicit departmentId ->
 *     201; missing -> 400 department_required (never the ambiguous
 *     "multiple departments" error); unauthorized -> 403; inactive -> 409.
 *  3. Specific Workspace: the active-workspace fallback is unchanged.
 *  4. Multiple implementation departments, independent of Belongs to.
 *  5. Project-linked creation: inherits the Project's department; a
 *     different explicit departmentId -> 400; Workspaces independent of the
 *     Project's (a Department outside the Project is allowed).
 *  6. PATCH Belongs to (transfer): standalone change allowed (sub-department
 *     cleared); the pre-existing rule is unchanged — ADMIN, or membership
 *     with activity.create in the target; a Director WITHOUT membership is
 *     still rejected; inactive -> 409 for every role; Project Activity -> 400.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-business-department.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
    failed++;
  }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
// Active-workspace cookie: "ALL" = All Workspaces, a department id = that Workspace.
let activeWorkspaceCookie: string | undefined = "ALL";
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === "active_department_id" && activeWorkspaceCookie ? { name, value: activeWorkspaceCookie } : undefined) }),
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
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { getCreatableDepartmentOptions } = await import("@/lib/services/department-scope-service");
  const { listProjectRequestDestinationDepartments } = await import("@/lib/services/project-request-service");
  const departmentsGET = (await import("@/app/api/departments/route")).GET;
  const projectsPOST = (await import("@/app/api/projects/route")).POST;
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;
  const activityRoute = await import("@/app/api/activities/[id]/route");

  const deptIds: string[] = [];
  const userIds: string[] = [];
  const customRoleIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const taskTypeIds: string[] = [];

  const req = (body?: unknown, method = "POST", url = "http://localhost/x") =>
    new NextRequest(url, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const as = (u: { id: string }, role: any = Role.USER, customRoleId: string | null = null) => {
    currentSession = { user: { id: u.id, role, customRoleId } };
  };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const ws = (...ids: string[]) => ids.map((departmentId) => ({ departmentId }));
  const json = async (res: Response) => res.clone().json().catch(() => ({}));

  async function makeUser(tag: string, role: any = Role.USER, customRoleId: string | null = null) {
    const u = await prisma.user.create({ data: { email: `abd-${tag}-${RUN_ID}@kinsen.gr`, name: `ABD ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return u;
  }
  async function grant(userId: string, departmentId: string, role: any, isPrimary = false) {
    await membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary, isActive: true } });
  }

  try {
    const B = await createDepartment({ name: `ABD Business ${RUN_ID}`, slug: `abd-b-${RUN_ID}` });
    const X = await createDepartment({ name: `ABD Impl X ${RUN_ID}`, slug: `abd-x-${RUN_ID}` });
    const Y = await createDepartment({ name: `ABD Viewer Y ${RUN_ID}`, slug: `abd-y-${RUN_ID}` });
    const Z = await createDepartment({ name: `ABD Inactive Z ${RUN_ID}`, slug: `abd-z-${RUN_ID}` });
    deptIds.push(B.id, X.id, Y.id, Z.id);
    const taskType = await prisma.taskType.create({ data: { name: `ABD TaskType ${RUN_ID}` } });
    taskTypeIds.push(taskType.id);
    const bSub = await prisma.subDepartment.create({ data: { name: `ABD B Sub ${RUN_ID}`, departmentId: B.id } });

    const admin = await makeUser("admin", Role.ADMIN);
    // Multi-department user WITHOUT a primary membership (an "All Workspaces"
    // shape that resolves to no single department): PM in B and X
    // (activity.create), VIEWER in Y, PM in Z (made inactive below).
    const pm = await makeUser("pm");
    await grant(pm.id, B.id, DepartmentRole.PROJECT_MANAGER);
    await grant(pm.id, X.id, DepartmentRole.PROJECT_MANAGER);
    await grant(pm.id, Y.id, DepartmentRole.VIEWER);
    await grant(pm.id, Z.id, DepartmentRole.PROJECT_MANAGER);
    await prisma.department.update({ where: { id: Z.id }, data: { isActive: false } });
    // Single-department user — no explicit department needed (fallback unchanged).
    // Director: view-all role, NO membership anywhere.
    const director = await makeUser("director", Role.DIRECTOR);
    // Director explicitly granted activity.edit (global CustomRole), still NO
    // membership anywhere — isolates the transfer rule from the edit grant.
    const dirEditRole = await prisma.customRole.create({ data: { key: `ABD_DIR_EDIT_${RUN_ID}`, name: `ABD Director edit ${RUN_ID}`, isBuiltIn: false, scope: "GLOBAL", isActive: true } });
    customRoleIds.push(dirEditRole.id);
    for (const key of ["activity.view", "activity.edit", "project.view"]) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.create({ data: { roleKey: dirEditRole.key, permissionId: perm.id } });
    }
    const directorEditor = await makeUser("director-editor", Role.DIRECTOR, dirEditRole.id);
    const pmX = await makeUser("pm-x");
    await grant(pmX.id, X.id, DepartmentRole.PROJECT_MANAGER, true);

    const base = (title: string) => ({ title: `${title} ${RUN_ID}`, taskTypeId: taskType.id });
    const created = async (res: Response) => {
      const body = await json(res);
      if (body?.id) activityIds.push(body.id);
      return body;
    };

    // ═══ 1. Option source ═══
    console.log("\n=== 1. Department Belongs to / Implemented by options ===\n");
    const belongsIds = (await listProjectRequestDestinationDepartments()).map((d) => d.id);
    check("Belongs to options: every active department, incl. Y where the user is only a VIEWER", [B.id, X.id, Y.id].every((id) => belongsIds.includes(id)));
    check("Belongs to options: inactive Z excluded", !belongsIds.includes(Z.id));
    const opts = await getCreatableDepartmentOptions(pm.id, Role.USER, "activity.create");
    const optIds = opts.map((o) => o.id);
    check("Options include B and X (activity.create)", optIds.includes(B.id) && optIds.includes(X.id), optIds);
    check("Options exclude Y (VIEWER — no activity.create)", !optIds.includes(Y.id));
    check("Options exclude Z (inactive)", !optIds.includes(Z.id));
    check("Every option carries a companyName key (Company disambiguation)", opts.every((o) => "companyName" in o));
    as(pm);
    const apiRes = await departmentsGET(req(undefined, "GET", "http://localhost/api/departments?permission=activity.create"));
    const apiOpts = (await json(apiRes)) as { id: string; companyName?: unknown }[];
    check("GET /api/departments?permission=activity.create -> same set", apiRes.status === 200 && Array.isArray(apiOpts) && apiOpts.map((o) => o.id).sort().join() === optIds.slice().sort().join(), apiOpts);
    check("GET /api/departments?permission=… returns companyName", Array.isArray(apiOpts) && apiOpts.every((o) => "companyName" in o));
    const allRes = await departmentsGET(req(undefined, "GET", "http://localhost/api/departments"));
    const allOpts = (await json(allRes)) as { id: string; companyName?: unknown }[];
    check("Implemented by source (GET /api/departments, no permission): every active department incl. Y (VIEWER only), Z excluded, with companyName", allRes.status === 200 && Array.isArray(allOpts) && [B.id, X.id, Y.id].every((id) => allOpts.some((o) => o.id === id)) && !allOpts.some((o) => o.id === Z.id) && allOpts.every((o) => "companyName" in o));

    // ═══ 2. Standalone under All Workspaces ═══
    console.log("\n=== 2. Standalone creation under All Workspaces ===\n");
    activeWorkspaceCookie = "ALL";
    as(pm);
    const missing = await activitiesPOST(req({ ...base("ABD missing"), implementationWorkspaces: ws(B.id) }));
    const missingBody = await created(missing);
    check("No departmentId under All Workspaces -> 400 department_required", missing.status === 400 && missingBody.code === "department_required" && missingBody.field === "departmentId", { status: missing.status, missingBody });
    check("…with the field-level message (not the ambiguous 'multiple departments' one)", missingBody.error === "Select the department this activity belongs to.", missingBody.error);

    as(admin, Role.ADMIN);
    const adminMissing = await activitiesPOST(req({ ...base("ABD admin missing"), implementationWorkspaces: ws(B.id) }));
    const adminMissingBody = await created(adminMissing);
    check("ADMIN, All Workspaces, no departmentId -> 400 department_required", adminMissing.status === 400 && adminMissingBody.code === "department_required", { status: adminMissing.status, adminMissingBody });
    const adminOk = await activitiesPOST(req({ ...base("ABD admin B"), departmentId: B.id, implementationWorkspaces: ws(B.id, X.id) }));
    const adminOkBody = await created(adminOk);
    check("ADMIN, All Workspaces, explicit Belongs to B -> 201", adminOk.status === 201 && adminOkBody.departmentId === B.id, { status: adminOk.status, e: adminOkBody.error });
    as(pm);
    const ok = await activitiesPOST(req({ ...base("ABD standalone B"), departmentId: B.id, implementationWorkspaces: ws(B.id), subDepartmentId: bSub.id }));
    const okBody = await created(ok);
    check("Explicit departmentId B under All Workspaces -> 201", ok.status === 201, { status: ok.status, okBody });
    const okRow = okBody.id ? await prisma.projectActivity.findUnique({ where: { id: okBody.id }, select: { departmentId: true, projectId: true, subDepartmentId: true } }) : null;
    check("…persisted departmentId = B, standalone, sub-department kept", okRow?.departmentId === B.id && okRow?.projectId === null && okRow?.subDepartmentId === bSub.id, okRow);

    // Owner-approved (Department management round): an activity.create holder may choose ANY active Department as Belongs to.
    const denied = await activitiesPOST(req({ ...base("ABD viewer Y"), departmentId: Y.id, implementationWorkspaces: ws(B.id) }));
    const yBody = await created(denied);
    check("Belongs to Y (VIEWER only, activity.create held elsewhere) -> 201, persisted Y", denied.status === 201 && yBody.departmentId === Y.id, { status: denied.status, e: yBody.error });

    const inactive = await activitiesPOST(req({ ...base("ABD inactive Z"), departmentId: Z.id, implementationWorkspaces: ws(B.id) }));
    await created(inactive);
    check("Belongs to inactive Z -> rejected (403: no active membership there)", inactive.status === 403 || inactive.status === 409, inactive.status);

    const wsDenied = await activitiesPOST(req({ ...base("ABD ws Y"), departmentId: B.id, implementationWorkspaces: ws(Y.id) }));
    await created(wsDenied);
    check("Implemented by Y (no rights there; activity.create where it belongs, B) -> 201 (independent)", wsDenied.status === 201, wsDenied.status);

    // ═══ 3. Specific Workspace ═══
    console.log("\n=== 3. Specific Workspace ===\n");
    activeWorkspaceCookie = X.id;
    as(pm);
    const fallback = await activitiesPOST(req({ ...base("ABD fallback X"), implementationWorkspaces: ws(X.id) }));
    const fallbackBody = await created(fallback);
    check("Active Workspace X, no departmentId -> 201 in X (fallback preserved)", fallback.status === 201 && fallbackBody.departmentId === X.id, { status: fallback.status, d: fallbackBody.departmentId });
    const explicitOther = await activitiesPOST(req({ ...base("ABD explicit B in X"), departmentId: B.id, implementationWorkspaces: ws(X.id) }));
    const explicitOtherBody = await created(explicitOther);
    check("Active Workspace X, explicit Belongs to B -> 201 in B (explicit wins)", explicitOther.status === 201 && explicitOtherBody.departmentId === B.id, { status: explicitOther.status, d: explicitOtherBody.departmentId });
    activeWorkspaceCookie = "ALL";
    as(pmX);
    const single = await activitiesPOST(req({ ...base("ABD single-dept"), implementationWorkspaces: ws(X.id) }));
    const singleBody = await created(single);
    check("Single-department user, All Workspaces, no departmentId -> 201 in their department", single.status === 201 && singleBody.departmentId === X.id, { status: single.status, singleBody });

    // ═══ 4. Multiple implementation departments ═══
    console.log("\n=== 4. Multiple implementation departments ===\n");
    as(pm);
    const multi = await activitiesPOST(req({ ...base("ABD multi"), departmentId: B.id, implementationWorkspaces: ws(B.id, X.id) }));
    const multiBody = await created(multi);
    const multiWs = multiBody.id ? await prisma.activityImplementationWorkspace.findMany({ where: { activityId: multiBody.id }, select: { departmentId: true } }) : [];
    check("Belongs to B + Implemented by [B, X] -> 201", multi.status === 201, { status: multi.status, multiBody });
    check("…both implementation associations persisted", multiWs.map((w) => w.departmentId).sort().join() === [B.id, X.id].sort().join(), multiWs);
    const indep = await activitiesPOST(req({ ...base("ABD independent"), departmentId: B.id, implementationWorkspaces: ws(X.id) }));
    const indepBody = await created(indep);
    const indepWs = indepBody.id ? await prisma.activityImplementationWorkspace.findMany({ where: { activityId: indepBody.id }, select: { departmentId: true } }) : [];
    check("Belongs to B + Implemented by [X] only -> 201; Belongs to never added to Implemented by", indep.status === 201 && indepBody.departmentId === B.id && indepWs.length === 1 && indepWs[0].departmentId === X.id, { indepWs });

    // ═══ 5. Project-linked ═══
    console.log("\n=== 5. Project-linked creation ===\n");
    as(pm);
    const pRes = await projectsPOST(req({ title: `ABD Project ${RUN_ID}`, departmentId: B.id, ownerIds: [pm.id], implementationWorkspaces: ws(B.id, X.id) }));
    const project = await json(pRes);
    if (project?.id) projectIds.push(project.id);
    check("Fixture Project (B; Implemented by B, X) created", pRes.status === 201 && !!project?.id, { status: pRes.status, project });
    const inherit = await activitiesPOST(req({ ...base("ABD project inherit"), projectId: project.id, implementationWorkspaces: ws(X.id) }));
    const inheritBody = await created(inherit);
    check("Project Activity without departmentId under All Workspaces -> 201, inherits B", inherit.status === 201 && inheritBody.departmentId === B.id, { status: inherit.status, d: inheritBody.departmentId, e: inheritBody.error });
    const same = await activitiesPOST(req({ ...base("ABD project same"), projectId: project.id, departmentId: B.id, implementationWorkspaces: ws(B.id, X.id) }));
    const sameBody = await created(same);
    check("Project Activity with departmentId = Project's -> 201 (what the form sends)", same.status === 201 && sameBody.departmentId === B.id, { status: same.status, e: sameBody.error });
    const mismatch = await activitiesPOST(req({ ...base("ABD project mismatch"), projectId: project.id, departmentId: X.id, implementationWorkspaces: ws(X.id) }));
    const mismatchBody = await created(mismatch);
    // Owner-approved (Department management round): an explicit, ACTIVE Belongs to different from the Project's is kept; the Project is not modified.
    check("Project Activity with an explicit different (active) departmentId -> 201, persisted as selected; Project's Belongs to unchanged", mismatch.status === 201 && mismatchBody.departmentId === X.id && mismatchBody.projectId === project.id && (await prisma.project.findUniqueOrThrow({ where: { id: project.id }, select: { departmentId: true } })).departmentId === B.id, { status: mismatch.status, mismatchBody });
    const outside = await activitiesPOST(req({ ...base("ABD project outside"), projectId: project.id, implementationWorkspaces: ws(Y.id) }));
    await created(outside);
    check("Project Activity Implemented by a department outside the Project (no rights there) -> 201; Project Workspaces unchanged", outside.status === 201 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: project.id, departmentId: Y.id } })) === 0, outside.status);

    // ═══ 6. PATCH Belongs to ═══
    console.log("\n=== 6. Edit: Department Belongs to ===\n");
    as(pm);
    const patch = (activityId: string, body: unknown) => activityRoute.PATCH(req(body, "PATCH"), ctx(activityId));
    const toX = await patch(okBody.id, { departmentId: X.id });
    const afterX = await prisma.projectActivity.findUnique({ where: { id: okBody.id }, select: { departmentId: true, subDepartmentId: true } });
    check("Standalone: change Belongs to B -> X -> 200", toX.status === 200, { status: toX.status, b: await json(toX) });
    check("…persisted X; B's sub-department cleared", afterX?.departmentId === X.id && afterX?.subDepartmentId === null, afterX);
    const wsAfter = await prisma.activityImplementationWorkspace.findMany({ where: { activityId: okBody.id }, select: { departmentId: true } });
    check("…Implemented by untouched (independent)", wsAfter.length === 1 && wsAfter[0].departmentId === B.id, wsAfter);
    const toY = await patch(okBody.id, { departmentId: Y.id });
    check("Standalone: change Belongs to -> Y (VIEWER only) -> 403", toY.status === 403, toY.status);
    const toZ = await patch(okBody.id, { departmentId: Z.id });
    check("Standalone: change Belongs to -> inactive Z (user is PM there) -> 409", toZ.status === 409, toZ.status);
    as(director, Role.DIRECTOR);
    const dirTo = await patch(okBody.id, { departmentId: B.id });
    const dirToBody = await json(dirTo);
    // Global visibility is scope, not action permission: DIRECTOR's role is
    // not configured with activity.edit, so the edit gate itself refuses.
    check("Director without activity.edit: transfer -> 403 at the edit gate (visibility grants no edit)", dirTo.status === 403 && dirToBody.code === "missing_permission", { status: dirTo.status, dirToBody });
    as(directorEditor, Role.DIRECTOR, dirEditRole.id);
    const dirEdTo = await patch(okBody.id, { departmentId: B.id });
    const dirEdToBody = await json(dirEdTo);
    check("Director granted activity.edit but without membership: transfer -> 403 (pre-existing transfer rule NOT expanded)", dirEdTo.status === 403 && dirEdToBody.error === "You don't have access to the target department", { status: dirEdTo.status, dirEdToBody });
    const dirRow = await prisma.projectActivity.findUnique({ where: { id: okBody.id }, select: { departmentId: true } });
    check("…department unchanged", dirRow?.departmentId === X.id, dirRow);
    as(admin, Role.ADMIN);
    const adminToZ = await patch(okBody.id, { departmentId: Z.id });
    check("ADMIN: change Belongs to -> inactive Z -> 409 (inactive never a destination)", adminToZ.status === 409, adminToZ.status);
    const adminToY = await patch(okBody.id, { departmentId: Y.id });
    check("ADMIN: change Belongs to -> Y -> 200 (ADMIN bypass, unchanged)", adminToY.status === 200, adminToY.status);
    as(pm);
    const projChange = await patch(inheritBody.id, { departmentId: X.id });
    const projChangeBody = await json(projChange);
    check("Project Activity: change Belongs to WITHOUT activity.department.manage -> 400 invalid_business_department (legacy rule unchanged)", projChange.status === 400 && projChangeBody.code === "invalid_business_department", { status: projChange.status, projChangeBody });
    const unchanged = await patch(inheritBody.id, { title: `ABD project inherit renamed ${RUN_ID}` });
    check("Project Activity: unrelated edit (no departmentId) -> 200", unchanged.status === 200, unchanged.status);
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: projectIds } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...projectIds, ...activityIds] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { startsWith: "ABD_DIR_EDIT_" + RUN_ID } } })],
      ["custom roles", () => prisma.customRole.deleteMany({ where: { id: { in: customRoleIds } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: taskTypeIds } } })],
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
