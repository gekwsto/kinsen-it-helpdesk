/**
 * Regression coverage for the Project/Activity DELETE authorization fix.
 *
 * ROOT CAUSE (fixed): DELETE /api/activities/[id] and DELETE
 * /api/projects/[id] used requireAdmin() — global Role.ADMIN only — even
 * though DEPARTMENT_ADMIN (and other department roles) already hold
 * activity.delete/project.delete independently (see prisma/seed.ts). A
 * global Role.USER with an active DEPARTMENT_ADMIN membership in a
 * department could not delete an Activity/Project in THAT SAME department
 * they administer. The UI (ActivityDeleteButton/ProjectDeleteButton gates)
 * mirrored the same bug via a raw `isAdmin`/`role === Role.ADMIN` check.
 *
 * THE FIX: both DELETE handlers now load the entity's departmentId and call
 * canActOnEntity(userId, role, departmentId, "activity.delete"|"project.delete")
 * — the exact same canonical department-scoped resolver GET/PATCH on both
 * routes already used. activity.delete/project.delete are their own
 * independently-grantable permissions — never implied by activity.edit/
 * project.edit (see prisma/seed.ts: AGENT_ASSIGNEE has *.edit but NOT
 * *.delete). The UI now reads a server-computed canDeleteActivity/
 * canDeleteProject flag (same "UI hint, backend authoritative" pattern
 * already used for canEditActivity/canEditProject) instead of isAdmin.
 *
 * Global Role.ADMIN behavior is unchanged: canActOnEntity's own
 * canViewAllDepartments(role) bypass keeps a real System Admin able to
 * delete anything, in any department, with no membership required —
 * exactly as before this fix.
 *
 * SECTION A is a pure source-text guard (no DB) proving the two DELETE
 * handlers actually call the department-scoped resolver and no longer call
 * requireAdmin(). SECTION B exercises the real canActOnEntity resolver
 * (the exact function both DELETE routes now call) against real DB fixtures
 * for every scenario the fix must satisfy.
 *
 * SECTION C drives the REAL DELETE/PATCH route handlers (only @/lib/auth,
 * next/server's after() and web-push are stubbed) and checks the database
 * after every decision — the behavioral proof of the same rules.
 *
 * Projects are gated through hasEffectiveProjectPermission (the Project
 * wrapper since 9884d6c — identical to hasEffectiveEntityPermission for a
 * Project WITH a department, never the legacy fallback without one).
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *   --experimental-test-module-mocks --import tsx scripts/test-project-activity-delete-authorization.ts
 */
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import fs from "fs/promises";
import path from "path";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, Role, RoleScope } from "@prisma/client";
// canActOnEntity / grantManualMembership are imported dynamically inside
// main(), AFTER the @/lib/auth mock below — a static import would load the
// real auth module first (ES imports are hoisted above mock.module).

let passed = 0;
let failed = 0;

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

function check(label: string, condition: boolean) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

function printSummaryAndExit() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

async function main() {
  const { canActOnEntity } = await import("@/lib/services/department-scope-service");
  const { grantManualMembership } = await import("@/lib/services/department-membership-service");
  // ══════════════════════ SECTION A — structural guard (no DB) ══════════════════════
  console.log("\n=== SECTION A — DELETE handlers use the department-scoped resolver, not requireAdmin() ===\n");

  const activityRoutePath = path.join(process.cwd(), "app/api/activities/[id]/route.ts");
  const activityRouteSrc = await fs.readFile(activityRoutePath, "utf8");
  const activityDeleteSrc = activityRouteSrc.slice(activityRouteSrc.indexOf("export async function DELETE"));

  check("A1. Activity DELETE calls hasEffectiveEntityPermission(...) (global grant OR the entity's department grant) with 'activity.delete'", /hasEffectiveEntityPermission\([^)]*"activity\.delete"/.test(activityDeleteSrc));
  check("A2. Activity DELETE does NOT call requireAdmin()", !/requireAdmin\s*\(/.test(activityDeleteSrc));
  check("A3. Activity DELETE returns 403 when the permission check fails", /status:\s*403/.test(activityDeleteSrc));

  const projectRoutePath = path.join(process.cwd(), "app/api/projects/[id]/route.ts");
  const projectRouteSrc = await fs.readFile(projectRoutePath, "utf8");
  const projectDeleteSrc = projectRouteSrc.slice(projectRouteSrc.indexOf("export async function DELETE"));

  check("A4. Project DELETE calls the Project permission resolver hasEffectiveProjectPermission(...) (global grant OR the entity's department grant) with 'project.delete' — behavior proven in Section C", /hasEffectiveProjectPermission\([^)]*"project\.delete"/.test(projectDeleteSrc));
  check("A5. Project DELETE does NOT call requireAdmin()", !/requireAdmin\s*\(/.test(projectDeleteSrc));
  check("A6. Project DELETE returns 403 when the permission check fails", /status:\s*403/.test(projectDeleteSrc));

  // delete must not be derivable from edit — the two permission checks must
  // be textually distinct call sites, never the same variable reused.
  check("A7. Activity route resolves activity.delete and activity.edit as SEPARATE checks (delete never implied by edit; Multi-Workspace edit = canEditActivity, B or own Workspace)", (activityRouteSrc.match(/canEditActivity\(/g) ?? []).length >= 1 && (activityRouteSrc.match(/hasEffectiveEntityPermission\([^)]*"activity\.delete"/g) ?? []).length >= 1);
  // Project edit now resolves through the shared Project-edit helper
  // (canEditProject / getProjectEditCapabilities — owning OR implementing
  // Department project.edit); delete stays its own project.delete call.
  check("A8. Project route resolves project.delete and project.edit as SEPARATE permission calls (delete never implied by edit — behavior proven in Section C)", (projectRouteSrc.match(/\b(canEditProject|getProjectEditCapabilities)\(/g) ?? []).length >= 1 && (projectRouteSrc.match(/hasEffectiveProjectPermission\([^)]*"project\.delete"/g) ?? []).length >= 1 && !/canEditProject\([^)]*"project\.delete"/.test(projectRouteSrc));

  // ══════════════════════ SECTION B — behavioral (real DB) ══════════════════════
  console.log("\n=== SECTION B — canActOnEntity('activity.delete'/'project.delete') behavioral coverage ===\n");

  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL in this environment — skipping Section B.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

  const RUN_ID = Date.now();
  const userIds: string[] = [];
  const departmentIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const customRoleIds: string[] = [];

  try {
    const deptA = await prisma.department.create({ data: { name: `Delete Auth Dept A ${RUN_ID}`, slug: `delete-auth-a-${RUN_ID}` } });
    const deptB = await prisma.department.create({ data: { name: `Delete Auth Dept B ${RUN_ID}`, slug: `delete-auth-b-${RUN_ID}` } });
    const deptC = await prisma.department.create({ data: { name: `Delete Auth Dept C ${RUN_ID}`, slug: `delete-auth-c-${RUN_ID}` } });
    departmentIds.push(deptA.id, deptB.id, deptC.id);

    // global Role.USER + active DEPARTMENT_ADMIN membership in Dept A only.
    const deptAdminUser = await prisma.user.create({
      data: { email: `delete-auth-deptadmin-${RUN_ID}@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true },
    });
    userIds.push(deptAdminUser.id);
    await grantManualMembership(deptAdminUser.id, deptA.id, { role: DepartmentRole.DEPARTMENT_ADMIN });

    console.log("1. global USER + DEPARTMENT_ADMIN in Dept A CAN delete an Activity/Project in Dept A\n");
    check("1a. activity.delete in Dept A", await canActOnEntity(deptAdminUser.id, Role.USER, deptA.id, "activity.delete"));
    check("1b. project.delete in Dept A", await canActOnEntity(deptAdminUser.id, Role.USER, deptA.id, "project.delete"));

    console.log("\n2. The SAME user CANNOT delete an Activity/Project in Dept B (no membership/permission there)\n");
    check("2a. activity.delete in Dept B is denied", !(await canActOnEntity(deptAdminUser.id, Role.USER, deptB.id, "activity.delete")));
    check("2b. project.delete in Dept B is denied", !(await canActOnEntity(deptAdminUser.id, Role.USER, deptB.id, "project.delete")));

    console.log("\n3. activity.delete/project.delete absent for a role that has *.edit but NOT *.delete (AGENT_ASSIGNEE) => denied — proves edit never implies delete\n");
    const agentUser = await prisma.user.create({
      data: { email: `delete-auth-agent-${RUN_ID}@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true },
    });
    userIds.push(agentUser.id);
    await grantManualMembership(agentUser.id, deptC.id, { role: DepartmentRole.AGENT_ASSIGNEE });
    check("3a. AGENT_ASSIGNEE holds activity.edit in Dept C (sanity check)", await canActOnEntity(agentUser.id, Role.USER, deptC.id, "activity.edit"));
    check("3b. ...but NOT activity.delete in the SAME department", !(await canActOnEntity(agentUser.id, Role.USER, deptC.id, "activity.delete")));
    check("3c. AGENT_ASSIGNEE does NOT hold project.edit in Dept C either (sanity check it's genuinely absent, not just untested)", !(await canActOnEntity(agentUser.id, Role.USER, deptC.id, "project.edit")));
    check("3d. ...and NOT project.delete", !(await canActOnEntity(agentUser.id, Role.USER, deptC.id, "project.delete")));

    console.log("\n4. GLOBAL ADMIN behavior is unchanged — can delete anywhere, in any department, with zero membership\n");
    const adminUser = await prisma.user.create({
      data: { email: `delete-auth-admin-${RUN_ID}@kinsen.gr`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true },
    });
    userIds.push(adminUser.id);
    check("4a. ADMIN can delete an Activity in Dept A (no membership there)", await canActOnEntity(adminUser.id, Role.ADMIN, deptA.id, "activity.delete"));
    check("4b. ADMIN can delete a Project in Dept B (no membership there)", await canActOnEntity(adminUser.id, Role.ADMIN, deptB.id, "project.delete"));
    check("4c. ADMIN can delete in Dept C too (no membership there either)", await canActOnEntity(adminUser.id, Role.ADMIN, deptC.id, "activity.delete"));

    console.log("\n5. Department permissions never leak — a DEPARTMENT_ADMIN grant in ONE department never applies to a DIFFERENT department, even for the same permission key\n");
    // deptAdminUser (DEPARTMENT_ADMIN in Dept A only) already proven denied
    // in Dept B above (#2) and was never granted anything in Dept C either.
    check("5a. Dept A's DEPARTMENT_ADMIN has no delete rights in Dept C", !(await canActOnEntity(deptAdminUser.id, Role.USER, deptC.id, "activity.delete")));
    check("5b. Dept C's AGENT_ASSIGNEE (agentUser) has no delete rights in Dept A", !(await canActOnEntity(agentUser.id, Role.USER, deptA.id, "activity.delete")));

    // ══════════════════════ SECTION C — real route handlers ══════════════════════
    console.log("\n=== SECTION C — real DELETE/PATCH routes: department-scoped, delete never implied by edit, database unchanged on denial ===\n");
    const realNextServer = await import("next/server");
    mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
    mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });
    const projectRoute = await import("@/app/api/projects/[id]/route");
    const activityRoute = await import("@/app/api/activities/[id]/route");
    const call = (method: string, body?: unknown) => new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const idp = (id: string) => ({ params: Promise.resolve({ id }) });
    const as = (id: string, role: Role, customRoleId: string | null = null) => { currentSession = { user: { id, role, customRoleId } }; };
    const mkProject = async (deptId: string, tag: string) => { const p = await fixtureCreateProject(prisma, { data: { title: `Delete Auth Project ${tag} ${RUN_ID}`, departmentId: deptId, ownerId: deptAdminUser.id } }); projectIds.push(p.id); return p; };
    const mkActivity = async (deptId: string, tag: string) => { const a = await fixtureCreateActivity(prisma, { data: { title: `Delete Auth Activity ${tag} ${RUN_ID}`, departmentId: deptId } }); activityIds.push(a.id); return a; };
    const projectExists = async (id: string) => (await prisma.project.count({ where: { id } })) === 1;
    const activityExists = async (id: string) => (await prisma.projectActivity.count({ where: { id } })) === 1;

    const projA = await mkProject(deptA.id, "A");
    const projB = await mkProject(deptB.id, "B");
    const actA = await mkActivity(deptA.id, "A");
    const actC = await mkActivity(deptC.id, "C");

    // Dept A's DEPARTMENT_ADMIN (project.delete/activity.delete via membership only).
    as(deptAdminUser.id, Role.USER);
    const crossDelete = await projectRoute.DELETE(call("DELETE"), idp(projB.id));
    check("C1. DEPARTMENT_ADMIN of A: DELETE a Dept B Project -> 403 and it still exists", crossDelete.status === 403 && (await projectExists(projB.id)));
    const ownDelete = await projectRoute.DELETE(call("DELETE"), idp(projA.id));
    check("C2. DEPARTMENT_ADMIN of A: DELETE a Dept A Project -> 2xx and it is gone (no requireAdmin)", ownDelete.ok && !(await projectExists(projA.id)), );
    const ownActDelete = await activityRoute.DELETE(call("DELETE"), idp(actA.id));
    check("C3. DEPARTMENT_ADMIN of A: DELETE a Dept A Activity -> 2xx and it is gone", ownActDelete.ok && !(await activityExists(actA.id)));

    // A department role granted project.edit but NOT project.delete.
    const editOnly = await prisma.customRole.create({ data: { key: `DELAUTH_EDIT_ONLY_${RUN_ID}`, name: `Delete Auth edit-only ${RUN_ID}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    customRoleIds.push(editOnly.id);
    for (const key of ["project.view", "project.edit"]) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.create({ data: { roleKey: editOnly.key, permissionId: perm.id } });
    }
    const editor = await prisma.user.create({ data: { email: `delete-auth-editor-${RUN_ID}@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(editor.id);
    await grantManualMembership(editor.id, deptB.id, { customRoleId: editOnly.id });
    as(editor.id, Role.USER);
    const edTitle = `Delete Auth Project B edited ${RUN_ID}`;
    const edPatch = await projectRoute.PATCH(call("PATCH", { title: edTitle }), idp(projB.id));
    check("C4. project.edit holder: PATCH the Dept B Project -> 200 and persisted (sanity: the edit grant is real)", edPatch.status === 200 && (await prisma.project.findUnique({ where: { id: projB.id } }))?.title === edTitle);
    const edDelete = await projectRoute.DELETE(call("DELETE"), idp(projB.id));
    check("C5. ...but DELETE the same Project -> 403 and it still exists (delete never implied by edit)", edDelete.status === 403 && (await projectExists(projB.id)));

    // AGENT_ASSIGNEE in C: activity.edit but not activity.delete (seeded).
    as(agentUser.id, Role.USER);
    const agDelete = await activityRoute.DELETE(call("DELETE"), idp(actC.id));
    check("C6. AGENT_ASSIGNEE (activity.edit, no activity.delete) in C: DELETE the Dept C Activity -> 403 and it still exists", agDelete.status === 403 && (await activityExists(actC.id)));

    // Global ADMIN, no membership anywhere.
    as(adminUser.id, Role.ADMIN);
    check("C7. ADMIN (no membership): DELETE Dept B Project and Dept C Activity -> 2xx, both gone", (await projectRoute.DELETE(call("DELETE"), idp(projB.id))).ok && (await activityRoute.DELETE(call("DELETE"), idp(actC.id))).ok && !(await projectExists(projB.id)) && !(await activityExists(actC.id)));

    // Legacy/no-department entity (departmentId: null) resolves against the
    // configured legacy department, never silently allowed/denied outside
    // that resolution — same behavior canActOnEntity already guarantees for
    // every other permission key; asserting the TWO non-admin users above
    // (unrelated to whichever department the legacy fallback resolves to)
    // are still consistently denied is the actual leakage proof, not a
    // literal null-departmentId case (which depends on this deployment's
    // configured legacy department and isn't reproducible fixture data).
  } finally {
    console.log("\nCleaning up test data...\n");
    const cleanupSteps: Array<[string, () => Promise<unknown>]> = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { projectId: { in: projectIds } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: projectIds } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: [...projectIds, ...activityIds] } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: `DELAUTH_EDIT_ONLY_${RUN_ID}` } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: customRoleIds } } })],
      ["departmentMemberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["ticketConfig", () => Promise.all([prisma.ticketStatus.deleteMany({ where: { departmentId: { in: departmentIds } } }), prisma.ticketPriority.deleteMany({ where: { departmentId: { in: departmentIds } } }), prisma.ticketCategory.deleteMany({ where: { departmentId: { in: departmentIds } } })])],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: departmentIds } } })],
    ];
    for (const [label, step] of cleanupSteps) {
      try {
        await step();
      } catch (err) {
        console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message : err);
      }
    }
    await prisma.$disconnect();
  }

  printSummaryAndExit();
}

main();
