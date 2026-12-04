/**
 * Regression — a custom Global Role assigned by an administrator must
 * survive the user's next Microsoft sign-in (Global Project Management:
 * "the user was assigned the new Global Project Management role but still
 * sees only their own Departments' Projects").
 *
 * Root cause: PATCH /api/admin/users/[id] marked the Global Role as an
 * admin decision (globalRoleSource = MANUAL — the flag Microsoft login sync
 * respects, shouldSyncGlobalRole) only when the base `role` enum changed.
 * The Admin UI assigns a custom Global Role as { role: USER, customRoleId },
 * so for a regular USER the base role never changes: the assignment stayed
 * sync-eligible and the next Microsoft sign-in (syncMicrosoftUserDepartment)
 * replaced customRoleId with the mapping's role. The same gap existed on
 * POST /api/admin/users (create with a custom role).
 *
 * Real admin route handlers, the real Microsoft sync service and real rows;
 * only the admin's session (@/lib/auth) and the Graph /me HTTP response are
 * stubbed.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-global-role-assignment-sync-persistence.ts
 */
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, GlobalRoleSource, MicrosoftMappingSourceType, Role, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const RUN_ID = Date.now();

function mockGraphMe(department: string, oid: string) {
  (global as unknown as { fetch: typeof fetch }).fetch = (async () =>
    new Response(JSON.stringify({ id: oid, displayName: "GRS user", mail: null, userPrincipalName: null, department, jobTitle: null }), { status: 200 })) as typeof fetch;
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  const userRoute = await import("@/app/api/admin/users/[id]/route");
  const usersRoute = await import("@/app/api/admin/users/route");
  const { syncMicrosoftUserDepartment } = await import("@/lib/services/microsoft-department-sync-service");
  const { holdsGlobalScope } = await import("@/lib/services/global-scope-service");
  const { buildProjectListWhere } = await import("@/lib/services/department-scope-service");
  const { runOrganizationDirectorySync } = await import("@/lib/services/organization-directory-sync-service");

  const userIds: string[] = [];
  const roleIds: string[] = [];
  const roleKeys: string[] = [];
  const deptIds: string[] = [];
  const mappingIds: string[] = [];
  const companyIds: string[] = [];
  const req = (method: string, body: unknown) => new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const idp = (id: string) => ({ params: Promise.resolve({ id }) });

  try {
    const dept = await createDepartment({ name: `GRS Dept ${RUN_ID}`, slug: `grs-dept-${RUN_ID}` });
    deptIds.push(dept.id);
    const gpm = await prisma.customRole.create({ data: { key: `GRS_GPM_${RUN_ID}`, name: `GRS GPM ${RUN_ID}`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    roleIds.push(gpm.id); roleKeys.push(gpm.key);
    for (const key of ["project.scope.all", "project.view"]) {
      await prisma.rolePermission.create({ data: { roleKey: gpm.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key } })).id } });
    }
    // A Microsoft department mapping that grants the plain built-in USER role.
    const msValue = `GRS Microsoft Dept ${RUN_ID}`;
    const mapping = await prisma.microsoftDepartmentMapping.create({
      data: { sourceType: MicrosoftMappingSourceType.PROFILE_DEPARTMENT, microsoftValue: msValue, domain: "", normalizedMicrosoftValue: msValue, departmentId: dept.id, role: Role.USER, globalCustomRoleId: null, departmentRole: DepartmentRole.REQUESTER },
    });
    mappingIds.push(mapping.id);
    const admin = await prisma.user.create({ data: { email: `grs-admin-${RUN_ID}@kinsen.gr`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(admin.id);
    const mkMsUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `grs-${tag}-${RUN_ID}@kinsen.gr`, name: `GRS ${tag}`, role: Role.USER, authProvider: AuthProvider.MICROSOFT, isActive: true, globalRoleSource: GlobalRoleSource.MICROSOFT_DEPARTMENT } });
      userIds.push(u.id);
      return u;
    };
    const signInViaMicrosoft = async (userId: string, email: string) => {
      mockGraphMe(msValue, `oid-${userId}`);
      await syncMicrosoftUserDepartment({ accessToken: "fake-token", userId, oid: `oid-${userId}`, email, name: "GRS user" });
      return prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true, customRoleId: true, globalRoleSource: true } });
    };

    console.log("\n1. Mechanism: a sync-eligible custom Global Role is replaced at the next Microsoft sign-in");
    const legacy = await mkMsUser("legacy");
    await prisma.user.update({ where: { id: legacy.id }, data: { customRoleId: gpm.id } }); // what the old PATCH persisted: source left MICROSOFT_DEPARTMENT
    const legacyAfter = await signInViaMicrosoft(legacy.id, legacy.email);
    check("1a. (pre-fix state) customRoleId set but source MICROSOFT_DEPARTMENT -> the sign-in sync clears it", legacyAfter.customRoleId === null, JSON.stringify(legacyAfter));

    console.log("\n2. PATCH /api/admin/users/[id] assigning a custom Global Role to a regular USER");
    const user = await mkMsUser("assignee");
    currentSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    const patch = await userRoute.PATCH(req("PATCH", { role: Role.USER, customRoleId: gpm.id }), idp(user.id));
    const afterPatch = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { role: true, customRoleId: true, globalRoleSource: true } });
    check("2a. -> 200; persisted { role: USER, customRoleId: GPM }", patch.status === 200 && afterPatch.role === Role.USER && afterPatch.customRoleId === gpm.id, `status ${patch.status}`);
    check("2b. the assignment is marked as an admin decision (globalRoleSource MANUAL) although the base role did not change", afterPatch.globalRoleSource === GlobalRoleSource.MANUAL, afterPatch.globalRoleSource);
    const afterSignIn = await signInViaMicrosoft(user.id, user.email);
    check("2c. the next Microsoft sign-in keeps the custom Global Role", afterSignIn.customRoleId === gpm.id && afterSignIn.globalRoleSource === GlobalRoleSource.MANUAL, JSON.stringify(afterSignIn));
    check("2d. ...so organization-wide Project scope still resolves (holdsGlobalScope + unrestricted Project list)",
      (await holdsGlobalScope(user.id, Role.USER, "project.view")) && Object.keys(await buildProjectListWhere(user.id, Role.USER)).length === 0);

    console.log("\n3. Existing semantics preserved");
    const untouched = await mkMsUser("untouched");
    const resave = await userRoute.PATCH(req("PATCH", { role: Role.USER, customRoleId: null }), idp(untouched.id));
    const untouchedAfter = await prisma.user.findUniqueOrThrow({ where: { id: untouched.id }, select: { globalRoleSource: true } });
    check("3a. re-saving the SAME Global Role (USER, no custom role) does not lock out Microsoft sync", resave.status === 200 && untouchedAfter.globalRoleSource === GlobalRoleSource.MICROSOFT_DEPARTMENT, untouchedAfter.globalRoleSource);
    const removal = await userRoute.PATCH(req("PATCH", { role: Role.USER, customRoleId: null }), idp(user.id));
    const removedAfter = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { customRoleId: true, globalRoleSource: true } });
    check("3b. removing the custom Global Role is also an admin decision (customRoleId null, MANUAL)", removal.status === 200 && removedAfter.customRoleId === null && removedAfter.globalRoleSource === GlobalRoleSource.MANUAL);
    check("3c. ...and organization-wide scope is gone", !(await holdsGlobalScope(user.id, Role.USER, "project.view")));

    console.log("\n4. POST /api/admin/users creating a user with a custom Global Role");
    const email = `grs-created-${RUN_ID}@kinsen.gr`;
    const created = await usersRoute.POST(req("POST", { name: "GRS created", email, password: "GrsCreated123!", role: Role.USER, customRoleId: gpm.id }));
    const createdRow = await prisma.user.findUnique({ where: { email }, select: { id: true, customRoleId: true, globalRoleSource: true } });
    if (createdRow) userIds.push(createdRow.id);
    check("4a. -> 201 with the custom role marked MANUAL", created.status === 201 && createdRow?.customRoleId === gpm.id && createdRow.globalRoleSource === GlobalRoleSource.MANUAL, `status ${created.status} ${JSON.stringify(createdRow)}`);
    const plainEmail = `grs-created-plain-${RUN_ID}@kinsen.gr`;
    await usersRoute.POST(req("POST", { name: "GRS plain", email: plainEmail, password: "GrsCreated123!", role: Role.USER }));
    const plainRow = await prisma.user.findUnique({ where: { email: plainEmail }, select: { id: true, globalRoleSource: true } });
    if (plainRow) userIds.push(plainRow.id);
    check("4b. creating without a custom role keeps the default (sync-eligible) source", plainRow?.globalRoleSource === GlobalRoleSource.SYSTEM, plainRow?.globalRoleSource);

    console.log("\n5. Repairing an EXISTING unprotected custom Global Role without changing it");
    const legacy2 = await mkMsUser("legacy-repair");
    // Disclosed legacy-state setup: the row the pre-fix route left behind.
    await prisma.user.update({ where: { id: legacy2.id }, data: { customRoleId: gpm.id, globalRoleSource: GlobalRoleSource.SYSTEM } });
    const unrelated = await userRoute.PATCH(req("PATCH", { role: Role.USER, customRoleId: gpm.id, email: `grs-legacy-repair-renamed-${RUN_ID}@kinsen.gr` }), idp(legacy2.id));
    const afterUnrelated = await prisma.user.findUniqueOrThrow({ where: { id: legacy2.id }, select: { customRoleId: true, globalRoleSource: true, email: true } });
    check("5a. saving an unrelated field (email) with the role unchanged does NOT mark it MANUAL", unrelated.status === 200 && afterUnrelated.globalRoleSource === GlobalRoleSource.SYSTEM && afterUnrelated.customRoleId === gpm.id, `${unrelated.status} ${afterUnrelated.globalRoleSource}`);
    const repaired = await userRoute.PATCH(req("PATCH", { role: Role.USER, customRoleId: gpm.id, protectGlobalRole: true }), idp(legacy2.id));
    const afterRepair = await prisma.user.findUniqueOrThrow({ where: { id: legacy2.id }, select: { customRoleId: true, globalRoleSource: true } });
    check("5b. explicit \"Keep this Global Role\" (protectGlobalRole) -> MANUAL with the SAME customRoleId", repaired.status === 200 && afterRepair.customRoleId === gpm.id && afterRepair.globalRoleSource === GlobalRoleSource.MANUAL, `${repaired.status} ${JSON.stringify(afterRepair)}`);
    const afterRepairSignIn = await signInViaMicrosoft(legacy2.id, afterUnrelated.email);
    check("5c. ...and the next Microsoft sign-in keeps it", afterRepairSignIn.customRoleId === gpm.id && afterRepairSignIn.globalRoleSource === GlobalRoleSource.MANUAL, JSON.stringify(afterRepairSignIn));
    const autoOnly = await mkMsUser("auto-email-edit");
    await userRoute.PATCH(req("PATCH", { role: Role.USER, customRoleId: null, email: `grs-auto-renamed-${RUN_ID}@kinsen.gr` }), idp(autoOnly.id));
    check("5d. an automatically synchronized user (no custom role) stays sync-managed after an unrelated edit", (await prisma.user.findUniqueOrThrow({ where: { id: autoOnly.id }, select: { globalRoleSource: true } })).globalRoleSource === GlobalRoleSource.MICROSOFT_DEPARTMENT);

    console.log("\n6. Automatic Microsoft role sync still works for eligible users");
    const mappedRole = await prisma.customRole.create({ data: { key: `GRS_MAPPED_${RUN_ID}`, name: `GRS Mapped ${RUN_ID}`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    roleIds.push(mappedRole.id); roleKeys.push(mappedRole.key);
    await prisma.microsoftDepartmentMapping.update({ where: { id: mapping.id }, data: { globalCustomRoleId: mappedRole.id } });
    const eligible = await mkMsUser("eligible");
    const eligibleAfter = await signInViaMicrosoft(eligible.id, eligible.email);
    check("6a. a sync-managed user receives the mapping's custom Global Role at sign-in", eligibleAfter.customRoleId === mappedRole.id && eligibleAfter.globalRoleSource === GlobalRoleSource.MICROSOFT_DEPARTMENT, JSON.stringify(eligibleAfter));
    const protectedAgain = await signInViaMicrosoft(legacy2.id, afterUnrelated.email);
    check("6b. ...while the manually protected user keeps their own role under the same mapping", protectedAgain.customRoleId === gpm.id, JSON.stringify(protectedAgain));

    console.log("\n7. Organization (directory) sync preserves a manually assigned custom Global Role");
    const dirUser = await prisma.user.findUniqueOrThrow({ where: { id: legacy2.id }, select: { id: true, email: true } });
    const oid = `oid-dir-${RUN_ID}`;
    await prisma.user.update({ where: { id: dirUser.id }, data: { microsoftUserId: oid } });
    const saved = { GRAPH_TENANT_ID: process.env.GRAPH_TENANT_ID, GRAPH_CLIENT_ID: process.env.GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET: process.env.GRAPH_CLIENT_SECRET };
    process.env.GRAPH_TENANT_ID = "00000000-0000-4000-8000-0000000000a1";
    process.env.GRAPH_CLIENT_ID = "00000000-0000-4000-8000-0000000000a2";
    process.env.GRAPH_CLIENT_SECRET = `hermetic-secret-${RUN_ID}`;
    (global as unknown as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
      if (url.startsWith("https://login.microsoftonline.com/")) return new Response(JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: `fake-app-token-${RUN_ID}` }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.startsWith("https://graph.microsoft.com/v1.0/users")) {
        return new Response(JSON.stringify({ value: [{ id: oid, displayName: "GRS dir", givenName: null, surname: null, userPrincipalName: null, mail: dirUser.email, accountEnabled: true, userType: "Member", department: msValue, jobTitle: null, companyName: `GRS Company ${RUN_ID}`, officeLocation: null, employeeId: null, employeeType: null }] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      throw new Error(`unexpected URL ${url}`);
    }) as typeof fetch;
    let dirOk = false;
    try { dirOk = (await runOrganizationDirectorySync()).ok === true; } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k as keyof typeof saved]; else process.env[k as keyof typeof saved] = v; }
    }
    const afterDir = await prisma.user.findUniqueOrThrow({ where: { id: dirUser.id }, select: { role: true, customRoleId: true, globalRoleSource: true, companyId: true } });
    if (afterDir.companyId) companyIds.push(afterDir.companyId);
    check("7a. directory sync ran and left the manual custom Global Role and its source untouched", dirOk && afterDir.customRoleId === gpm.id && afterDir.globalRoleSource === GlobalRoleSource.MANUAL && afterDir.role === Role.USER, JSON.stringify({ dirOk, ...afterDir }));
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["membershipAudit", () => (prisma as any).departmentMembershipAuditEvent?.deleteMany?.({ where: { userId: { in: userIds } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: userIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["mappings", () => prisma.microsoftDepartmentMapping.deleteMany({ where: { id: { in: mappingIds } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: roleIds } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
      ["directory-sync departments", async () => { const d = await prisma.department.findMany({ where: { companyId: { in: companyIds } }, select: { id: true } }); const dIds = d.map((x) => x.id); await prisma.departmentMembership.deleteMany({ where: { departmentId: { in: dIds } } }); await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: dIds } } }); await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: dIds } } }); await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: dIds } } }); await prisma.department.deleteMany({ where: { id: { in: dIds } } }); }],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: companyIds } } })],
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
