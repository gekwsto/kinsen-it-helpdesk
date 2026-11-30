/**
 * Membership v2 release readiness — writer guard scoping + lifecycle under the guard.
 *
 *  P. The guard flag is transaction-local (set_config(..., true)): it never
 *     survives COMMIT/ROLLBACK, never leaks to the next user of a pooled
 *     connection (proved on a single-connection pool), and concurrent direct
 *     writes are rejected while service transactions run. No database/role
 *     level default exists that would bypass it.
 *  L. Legitimate lifecycle still works: user create (route + direct), user
 *     delete (route; every v2 row cascades, audit retained), department
 *     delete (FK cascade + User.departmentId SET NULL, and the delete route
 *     refuses while v2 rows exist), custom-role management (deactivate,
 *     in-use protection incl. grants/placements, FK SET NULL on delete).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-membership-v2-guard-lifecycle.ts
 */
import { mock } from "node:test";
import { NextRequest } from "next/server";

let adminSession: any = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => adminSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const RUN = Date.now();

async function main() {
  const { PrismaClient, Role, AuthProvider, DepartmentRole, RoleScope } = await import("@prisma/client");
  const { prisma } = await import("@/lib/prisma");
  const svc = await import("@/lib/services/membership/membership-service");
  const usersRoute = await import("@/app/api/admin/users/route");
  const userRoute = await import("@/app/api/admin/users/[id]/route");
  const deptRoute = await import("@/app/api/admin/departments/[id]/route");
  const roleRoute = await import("@/app/api/admin/roles/[id]/route");

  const userIds: string[] = [];
  const deptIds: string[] = [];
  const roleIds: string[] = [];
  const admin = await prisma.user.create({ data: { email: `mv2g-admin-${RUN}@kinsen.gr`, name: "MV2G Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  userIds.push(admin.id);
  adminSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null, isActive: true } };
  const mkDept = async (n: string) => { const d = await prisma.department.create({ data: { name: `MV2G ${n} ${RUN}`, slug: `mv2g-${n}-${RUN}` } }); deptIds.push(d.id); return d; };
  const mkUser = async (t: string) => { const u = await prisma.user.create({ data: { email: `mv2g-${t}-${RUN}@kinsen.gr`, name: `MV2G ${t}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); userIds.push(u.id); return u; };
  const d1 = await mkDept("one"), d2 = await mkDept("two");
  const isGuardError = (e: unknown) => String((e as Error)?.message ?? e).includes("membership_v2_writer_guard");

  try {
    console.log("\n=== P. Guard scoping and connection pooling ===\n");
    const u = await mkUser("pool");
    await svc.mutateMemberships(u.id, { type: "ADMIN", userId: admin.id }, [{ kind: "setManualGrant", departmentId: d1.id, role: DepartmentRole.VIEWER }]);
    const row = await prisma.departmentMembership.findUniqueOrThrow({ where: { userId_departmentId: { userId: u.id, departmentId: d1.id } } });

    // Single-connection pool: the SAME physical connection runs the authorized
    // transaction and then the unauthorized writes.
    const url = new URL(process.env.DATABASE_URL!);
    url.searchParams.set("connection_limit", "1");
    const single = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    try {
      const pids = new Set<number>();
      await single.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.membership_writer', 'v2', true)`);
        pids.add(Number((await tx.$queryRawUnsafe<{ p: number }[]>(`SELECT pg_backend_pid() AS p`))[0].p));
        await tx.$executeRawUnsafe(`UPDATE "DepartmentMembership" SET "updatedAt" = "updatedAt" WHERE id = $1`, row.id);
      });
      pids.add(Number((await single.$queryRawUnsafe<{ p: number }[]>(`SELECT pg_backend_pid() AS p`))[0].p));
      const setting = (await single.$queryRawUnsafe<{ v: string | null }[]>(`SELECT current_setting('app.membership_writer', true) AS v`))[0].v;
      check("P1. same pooled connection after COMMIT: flag is gone (current_setting empty)", pids.size === 1 && (setting === "" || setting === null), { pids: [...pids], setting });
      const afterCommit = await single.departmentMembership.update({ where: { id: row.id }, data: { role: DepartmentRole.DEPARTMENT_MANAGER } }).then(() => "written").catch((e) => (isGuardError(e) ? "rejected" : String(e)));
      check("P2. same pooled connection after COMMIT: a direct write is rejected (no authorization leak)", afterCommit === "rejected", afterCommit);
      await single.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT set_config('app.membership_writer', 'v2', true)`);
        throw new Error("abort");
      }).catch(() => {});
      const afterRollback = await single.departmentMembership.update({ where: { id: row.id }, data: { role: DepartmentRole.DEPARTMENT_MANAGER } }).then(() => "written").catch((e) => (isGuardError(e) ? "rejected" : String(e)));
      check("P3. same pooled connection after ROLLBACK: a direct write is rejected", afterRollback === "rejected", afterRollback);
    } finally {
      await single.$disconnect();
    }

    // Concurrency on the normal pool: service transactions and direct writes interleaved.
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        i % 2 === 0
          ? svc.mutateMemberships(u.id, { type: "ADMIN", userId: admin.id }, [{ kind: "setManualGrant", departmentId: i % 4 === 0 ? d1.id : d2.id, role: i % 3 === 0 ? DepartmentRole.VIEWER : DepartmentRole.AGENT_ASSIGNEE }]).then(() => "service-ok")
          : prisma.departmentMembership.update({ where: { id: row.id }, data: { role: DepartmentRole.DEPARTMENT_ADMIN } }).then(() => "direct-written")
      )
    );
    const service = results.filter((r, i) => i % 2 === 0);
    const directWrites = results.filter((r, i) => i % 2 === 1);
    check("P4. 15 concurrent service mutations all succeed", service.every((r) => r.status === "fulfilled" && r.value === "service-ok"));
    check("P5. 15 concurrent direct writes on the same pool all rejected by the guard", directWrites.every((r) => r.status === "rejected" && isGuardError((r as PromiseRejectedResult).reason)));
    const probes = await Promise.all(Array.from({ length: 40 }, () => prisma.$queryRawUnsafe<{ v: string | null }[]>(`SELECT current_setting('app.membership_writer', true) AS v`)));
    check("P6. 40 pooled connections probed afterwards: none carries the flag", probes.every((p) => !p[0].v));
    const dbDefaults = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM pg_db_role_setting, unnest(setconfig) c WHERE c LIKE 'app.membership_writer%'`);
    check("P7. no database- or role-level default for app.membership_writer", Number(dbDefaults[0].n) === 0);

    console.log("\n=== L. Lifecycle under the guard ===\n");
    const json = (method: string, urlStr: string, body?: unknown) => new NextRequest(urlStr, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const createRes = await usersRoute.POST(json("POST", "http://x/api/admin/users", {
      name: "MV2G Created", email: `mv2g-created-${RUN}@kinsen.gr`, password: "Abcdef12345!", role: "USER", isActive: true,
      primaryDepartmentId: d1.id, departmentMemberships: [{ departmentId: d2.id, role: "VIEWER" }],
    }));
    const created = await createRes.json();
    if (created?.id) userIds.push(created.id);
    const createdPlacement = created?.id ? await prisma.userDepartmentPlacement.findUnique({ where: { userId: created.id } }) : null;
    const createdUser = created?.id ? await prisma.user.findUnique({ where: { id: created.id } }) : null;
    check("L1. admin create-user route: 201, placement + grant written atomically, User.departmentId mirrored", createRes.status === 201 && createdPlacement?.departmentId === d1.id && createdUser?.departmentId === d1.id && (await prisma.departmentAccessGrant.count({ where: { userId: created.id } })) >= 1, { status: createRes.status, created: created?.error });
    const direct = await prisma.user.create({ data: { email: `mv2g-direct-${RUN}@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.MICROSOFT } }).then((x) => { userIds.push(x.id); return "ok"; }).catch((e) => String(e));
    check("L2. plain user creation (login adapter / directory sync style) is unaffected", direct === "ok");

    const victim = await mkUser("victim");
    await svc.mutateMemberships(victim.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "setPlacement", departmentId: d1.id, source: "SQLGENERAL", role: DepartmentRole.REQUESTER }, { kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [] }], { observed: { source: "SQLGENERAL", observedAt: new Date() } });
    await svc.mutateMemberships(victim.id, { type: "ADMIN", userId: admin.id }, [{ kind: "setManualGrant", departmentId: d2.id, role: DepartmentRole.VIEWER }]);
    const auditBefore = await prisma.membershipAuditEvent.count({ where: { userId: victim.id } });
    const delRes = await userRoute.DELETE(new NextRequest(`http://x/api/admin/users/${victim.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: victim.id }) } as any);
    const leftovers = await Promise.all([
      prisma.departmentMembership.count({ where: { userId: victim.id } }),
      prisma.departmentAccessGrant.count({ where: { userId: victim.id } }),
      prisma.userDepartmentPlacement.count({ where: { userId: victim.id } }),
      prisma.membershipSyncWatermark.count({ where: { userId: victim.id } }),
    ]);
    check("L3. delete-user route: 204; memberships, grants, placement and watermark cascade away", delRes.status === 204 && leftovers.every((n) => n === 0), { status: delRes.status, leftovers });
    check("L4. the audit trail for the deleted user is retained (append-only, no FK)", auditBefore > 0 && (await prisma.membershipAuditEvent.count({ where: { userId: victim.id } })) === auditBefore);

    const d3 = await mkDept("three");
    const placed = await mkUser("placed");
    await svc.mutateMemberships(placed.id, { type: "ADMIN", userId: admin.id }, [{ kind: "setPlacement", departmentId: d3.id, source: "MANUAL", role: DepartmentRole.VIEWER, keepPreviousDepartmentAccess: false }]);
    const routeRefuses = await deptRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${d3.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: d3.id }) } as any);
    check("L5. department delete route refuses while a placement / membership references it (409)", routeRefuses.status === 409);
    const d4 = await mkDept("four");
    const blockedOnly = await mkUser("blocked-only");
    await svc.mutateMemberships(blockedOnly.id, { type: "ADMIN", userId: admin.id }, [{ kind: "suppress", departmentId: d4.id, reason: "test" }]);
    const routeRefusesBlock = await deptRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${d4.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: d4.id }) } as any);
    check("L6. ...also while only an admin block references it (no silent cascade of the block)", routeRefusesBlock.status === 409);
    const fkDelete = await prisma.department.delete({ where: { id: d3.id } }).then(() => "ok").catch((e) => String(e).slice(0, 200));
    deptIds.splice(deptIds.indexOf(d3.id), 1);
    const placedAfter = await prisma.user.findUniqueOrThrow({ where: { id: placed.id } });
    check("L7. a forced department delete still works: placement/membership cascade, User.departmentId SET NULL by the FK (guard allows FK actions)",
      fkDelete === "ok" && placedAfter.departmentId === null && (await prisma.userDepartmentPlacement.count({ where: { userId: placed.id } })) === 0, fkDelete);
    const emptyDept = await mkDept("empty");
    const emptyDel = await deptRoute.DELETE(new NextRequest(`http://x/api/admin/departments/${emptyDept.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: emptyDept.id }) } as any);
    if (emptyDel.status === 204) deptIds.splice(deptIds.indexOf(emptyDept.id), 1);
    check("L8. deleting an unreferenced department through the route still works (204)", emptyDel.status === 204);

    const cr = await prisma.customRole.create({ data: { key: `MV2G_${RUN}`, name: `MV2G role ${RUN}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    roleIds.push(cr.id);
    const holder = await mkUser("role-holder");
    await svc.mutateMemberships(holder.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "setPlacement", departmentId: d1.id, source: "SQLGENERAL", role: DepartmentRole.VIEWER, customRoleId: cr.id }]);
    const inUse = await roleRoute.DELETE(new NextRequest(`http://x/api/admin/roles/${cr.id}`, { method: "DELETE" }), { params: Promise.resolve({ id: cr.id }) } as any);
    check("L9. custom role used by a placement can't be deleted (in-use protection counts v2 rows)", inUse.status >= 400 && !!(await prisma.customRole.findUnique({ where: { id: cr.id } })));
    const deactivate = await prisma.customRole.update({ where: { id: cr.id }, data: { isActive: false } }).then(() => "ok").catch((e) => String(e));
    check("L10. deactivating a custom role is unaffected by the guard", deactivate === "ok");
    const forced = await prisma.customRole.delete({ where: { id: cr.id } }).then(() => "ok").catch((e) => String(e).slice(0, 200));
    if (forced === "ok") roleIds.splice(roleIds.indexOf(cr.id), 1);
    const holderPlacement = await prisma.userDepartmentPlacement.findUnique({ where: { userId: holder.id } });
    const holderRow = await prisma.departmentMembership.findUnique({ where: { userId_departmentId: { userId: holder.id, departmentId: d1.id } } });
    check("L11. a forced role delete applies FK SET NULL on placement and membership rows (guard allows FK actions)", forced === "ok" && holderPlacement?.customRoleId === null && holderRow?.customRoleId === null, forced);
  } finally {
    await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.customRole.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
