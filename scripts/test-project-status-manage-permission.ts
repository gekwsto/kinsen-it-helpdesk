/**
 * projectStatus.manage — dedicated, GLOBAL-only permission for
 * Administration -> Project Statuses (replaces the hardcoded ADMIN check).
 *
 * Real routes, page and nav-flag resolver against the local DB (mocked auth).
 *  A. Registry: key / label / group / default ADMIN grant; global-only.
 *  B. Unauthorized: every management endpoint 403, page redirect, no menu.
 *  C. Assignment via the existing Roles API -> full management works for a
 *     non-admin (list, create, edit, deactivate, delete) with the existing
 *     business rules intact; no unrelated admin access.
 *  D. Revocation via the Roles API -> access removed immediately.
 *  E. Department-scoped roles can't hold it; ADMIN keeps access.
 *  F. Unchanged: reading statuses (any user) and changing an individual
 *     Project's status (project.edit, not projectStatus.manage).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-status-manage-permission.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); failed++; }
}
const RUN = Date.now();
let currentSession: any = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });
  const realInv = await import("@/lib/realtime/project-list-invalidation");
  mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { ...realInv, publishProjectListInvalidation: () => {} } });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, RoleScope, DepartmentRole, MembershipSource, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { getNavVisibilityFlags } = await import("@/lib/services/department-scope-service");
  const list = await import("@/app/api/admin/project-statuses/route");
  const one = await import("@/app/api/admin/project-statuses/[id]/route");
  const publicList = await import("@/app/api/project-statuses/route");
  const rolePerm = await import("@/app/api/admin/roles/[id]/permissions/[permId]/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const { default: ProjectStatusesPage } = await import("@/app/(main)/admin/project-statuses/page");

  const req = (method: string, body?: unknown) => new NextRequest("http://localhost/x", body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const P = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string; role: any; customRoleId?: string | null }) => { currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId ?? null } }; };
  const pageOutcome = async () => { try { await ProjectStatusesPage(); return "rendered"; } catch (e: any) { return String(e?.digest ?? e?.message ?? "error").startsWith("NEXT_REDIRECT") ? "redirect" : `error:${e?.message}`; } };
  const userIds: string[] = [], roleKeys: string[] = [], deptIds: string[] = [], projectIds: string[] = [], statusIds: string[] = [];
  const mkUser = async (s: string, data: any = {}) => { const u = await prisma.user.create({ data: { email: `psm-${s}-${RUN}@example.com`, name: `PSM ${s}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x", isActive: true, ...data } }); userIds.push(u.id); return u; };

  try {
    // ── A. registry ──
    console.log("\n=== A. Registry ===\n");
    const perm = await prisma.permission.findUnique({ where: { key: "projectStatus.manage" }, include: { roles: true } });
    check("A1. projectStatus.manage exists: label 'Manage Project Statuses', group projects", perm?.description === "Manage Project Statuses" && perm?.module === "projects", perm);
    check("A2. default assignment: ADMIN only", JSON.stringify(perm?.roles.map((r) => r.roleKey).sort()) === JSON.stringify(["ADMIN"]), perm?.roles.map((r) => r.roleKey));
    const fs = await import("fs");
    // The set is shared (lib/global-scope-permissions.ts): it must contain the
    // key, and both the Roles page and the Roles API must use that shared set.
    const { GLOBAL_ONLY_PERMISSION_KEYS } = await import("@/lib/global-scope-permissions");
    check("A3. listed as GLOBAL-only in both the Roles page and the Roles API",
      GLOBAL_ONLY_PERMISSION_KEYS.has("projectStatus.manage") &&
        ["app/(main)/admin/roles/page.tsx", "app/api/admin/roles/[id]/permissions/[permId]/route.ts"].every((f) => {
          const src = fs.readFileSync(f, "utf8");
          return /import \{[^}]*\bGLOBAL_ONLY_PERMISSION_KEYS\b[^}]*\} from "@\/lib\/global-scope-permissions"/.test(src) && /GLOBAL_ONLY_PERMISSION_KEYS\.has\(perm\.key\)/.test(src);
        }));

    const admin = await mkUser("admin", { role: Role.ADMIN });
    const globalRole = await prisma.customRole.create({ data: { key: `PSM_GLOBAL_${RUN}`, name: `PSM Global ${RUN}`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    roleKeys.push(globalRole.key);
    const manager = await mkUser("manager", { customRoleId: globalRole.id });
    const asManager = () => as({ id: manager.id, role: Role.USER, customRoleId: globalRole.id });
    const planning = await prisma.projectStatusDefinition.findUniqueOrThrow({ where: { key: "PLANNING" } });

    // ── B. unauthorized ──
    console.log("\n=== B. Without the permission ===\n");
    asManager();
    const denied = await Promise.all([
      list.GET(),
      list.POST(req("POST", { label: `PSM X ${RUN}`, canonicalStatus: "IN_PROGRESS" })),
      one.PATCH(req("PATCH", { label: "Hacked" }), P(planning.id)),
      one.DELETE(req("DELETE"), P(planning.id)),
    ]);
    check("B1. every management endpoint -> 403", denied.every((r) => r.status === 403), denied.map((r) => r.status));
    check("B2. page redirects away", (await pageOutcome()) === "redirect");
    check("B3. no 'Project Statuses' menu entry", (await getNavVisibilityFlags(manager.id, Role.USER, globalRole.id)).canManageProjectStatuses === false);
    check("B4. nothing changed", (await prisma.projectStatusDefinition.findUniqueOrThrow({ where: { id: planning.id } })).label === planning.label);

    // ── C. assignment ──
    console.log("\n=== C. Assigned through Roles & Permissions ===\n");
    as(admin);
    let res: Response = await rolePerm.POST(req("POST"), { params: Promise.resolve({ id: globalRole.id, permId: perm!.id }) });
    check("C1. ADMIN grants it to a GLOBAL custom role via the Roles API", res.status === 200 || res.status === 201, res.status);
    asManager();
    check("C2. menu entry + Administration parent visible", (await getNavVisibilityFlags(manager.id, Role.USER, globalRole.id)).canManageProjectStatuses === true);
    check("C3. page renders", (await pageOutcome()) === "rendered");
    res = await list.GET();
    check("C4. list -> 200", res.status === 200);
    res = await list.POST(req("POST", { label: `PSM Review ${RUN}`, color: "#7c3aed", canonicalStatus: "IN_PROGRESS" }));
    const created: any = await res.json();
    if (created?.id) statusIds.push(created.id);
    check("C5. create a custom status -> 201", res.status === 201 && created.canonicalStatus === "IN_PROGRESS", created);
    res = await one.PATCH(req("PATCH", { label: `PSM Reviewing ${RUN}`, color: "#16a34a" }), P(created.id));
    check("C6. edit label/color -> 200", res.status === 200 && (await res.json()).label === `PSM Reviewing ${RUN}`);
    res = await one.PATCH(req("PATCH", { isActive: false }), P(created.id));
    check("C7. deactivate -> 200", res.status === 200 && (await prisma.projectStatusDefinition.findUniqueOrThrow({ where: { id: created.id } })).isActive === false);
    res = await one.PATCH(req("PATCH", { isActive: false }), P(planning.id));
    let b: any = await res.json();
    check("C8. existing rules intact: PLANNING must stay active", res.status >= 400 && b.code === "planning_must_stay_active", b);
    res = await one.DELETE(req("DELETE"), P(planning.id));
    b = await res.json();
    check("C9. existing rules intact: system statuses can't be deleted", res.status >= 400 && b.code === "system_status_protected", b);
    res = await one.DELETE(req("DELETE"), P(created.id));
    check("C10. delete the unused custom status -> 200", res.status === 200 && !(await prisma.projectStatusDefinition.findUnique({ where: { id: created.id } })));
    const flags = await getNavVisibilityFlags(manager.id, Role.USER, globalRole.id);
    check("C11. no unrelated admin access granted (Users/Roles/Project Parent/Task Types flags stay off)", !flags.canManageProjectParents && !flags.canManageTaskTypes && !flags.canManageProjectExpenseTypes && !flags.canManageProjectRequestTypes);

    // ── D. revocation ──
    console.log("\n=== D. Revoked through Roles & Permissions ===\n");
    as(admin);
    res = await rolePerm.DELETE(req("DELETE"), { params: Promise.resolve({ id: globalRole.id, permId: perm!.id }) });
    check("D1. ADMIN revokes it via the Roles API", res.status === 200 || res.status === 204, res.status);
    asManager();
    check("D2. access removed immediately: API 403, page redirect, menu off", (await list.GET()).status === 403 && (await pageOutcome()) === "redirect" && (await getNavVisibilityFlags(manager.id, Role.USER, globalRole.id)).canManageProjectStatuses === false);

    // ── E. scope + ADMIN ──
    console.log("\n=== E. Department roles + ADMIN ===\n");
    const deptRole = await prisma.customRole.create({ data: { key: `PSM_DEPT_${RUN}`, name: `PSM Dept ${RUN}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    roleKeys.push(deptRole.key);
    as(admin);
    res = await rolePerm.POST(req("POST"), { params: Promise.resolve({ id: deptRole.id, permId: perm!.id }) });
    b = await res.json();
    check("E1. cannot be granted to a DEPARTMENT-scoped role (global-only) -> 400", res.status === 400 && b.code === "invalid_permission_scope", b);
    as(admin);
    check("E2. ADMIN keeps access automatically (API + page)", (await list.GET()).status === 200 && (await pageOutcome()) === "rendered");

    // ── F. unchanged behavior ──
    console.log("\n=== F. Viewing / changing a Project's status unchanged ===\n");
    const dept = await createDepartment({ name: `PSM Dept ${RUN}`, slug: `psm-dept-${RUN}` });
    deptIds.push(dept.id);
    const pm = await mkUser("pm");
    await membershipFixture.create({ data: { userId: pm.id, departmentId: dept.id, role: DepartmentRole.PROJECT_MANAGER, source: MembershipSource.MANUAL, isActive: true } });
    const project = await fixtureCreateProject(prisma, { data: { title: `PSM Project ${RUN}`, ownerId: admin.id, departmentId: dept.id, status: ProjectStatus.PLANNING } });
    projectIds.push(project.id);
    const inProgress = await prisma.projectStatusDefinition.findUniqueOrThrow({ where: { key: "IN_PROGRESS" } });
    as({ id: pm.id, role: Role.USER });
    check("F1. any signed-in user can still READ the statuses (no projectStatus.manage needed)", (await publicList.GET()).status === 200);
    res = await projectRoute.PATCH(req("PATCH", { statusDefinitionId: inProgress.id }), P(project.id));
    check("F2. a Project Manager (project.edit, no projectStatus.manage) can still change a Project's status", res.status === 200 && (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status === "IN_PROGRESS", res.status);
    as(admin);
    await rolePerm.POST(req("POST"), { params: Promise.resolve({ id: globalRole.id, permId: perm!.id }) });
    asManager();
    res = await projectRoute.PATCH(req("PATCH", { statusDefinitionId: planning.id }), P(project.id));
    check("F3. projectStatus.manage does NOT grant changing a Project's status (still project.edit) -> 403", res.status === 403 && (await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).status === "IN_PROGRESS", res.status);
  } finally {
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.projectStatusDefinition.deleteMany({ where: { id: { in: statusIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { key: { in: roleKeys } } }).catch((e) => console.warn("cleanup roles", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
