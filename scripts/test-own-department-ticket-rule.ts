/**
 * "Create Tickets to Own Department" (ticket.createOwnDepartment) —
 * integration tests against the real local database and the real
 * POST /api/tickets handler (auth + cookies mocked, notifications inert).
 *
 * Usage:
 *   node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *     --experimental-test-module-mocks --import tsx scripts/test-own-department-ticket-rule.ts
 */
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
let workspaceCookie: string | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === "active_department_id" && workspaceCookie ? { name, value: workspaceCookie } : undefined) }),
    headers: async () => new Headers(),
  },
});
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

const RUN = Date.now();
const T = `TOWN${RUN}`;

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, RoleScope } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { membershipFixture } = await import("./membership-test-fixture");
  const { microsoftGraph } = await import("@/lib/microsoft-graph");
  (microsoftGraph as any).sendMail = async () => {};
  const ticketsRoute = await import("@/app/api/tickets/route");
  const rule = await import("@/lib/services/own-department-ticket-rule");
  const { acceptPendingTicket } = await import("@/lib/services/pending-ticket-service");

  const ids = { users: [] as string[], depts: [] as string[], roles: [] as string[], tickets: [] as string[], pending: [] as string[] };
  const as = (u: { id: string; role: any; customRoleId?: string | null }) => { currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId ?? null } }; };
  const create = async (departmentId?: string) => {
    const r = await ticketsRoute.POST(new NextRequest("http://localhost/api/tickets", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: `${T} ticket`, description: `${T} description text`, ...(departmentId ? { departmentId } : {}) }),
    }));
    const body = (await r.json().catch(() => null)) as any;
    if (r.status === 201 || r.status === 200) { const id = body?.id ?? body?.ticket?.id; if (id) ids.tickets.push(id); }
    return { status: r.status, body };
  };
  const denied = (r: { status: number; body: any }) => r.status === 403 && r.body?.code === "own_department_ticket_creation_not_allowed";
  const ok = (r: { status: number }) => r.status === 201 || r.status === 200;

  try {
    const mkUser = async (key: string, role: any = Role.USER, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `town-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      ids.users.push(u.id);
      return u;
    };
    const mkRole = async (key: string, scope: any, perms: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `TOWN_${key}_${RUN}`, name: `${T} ${key}`, scope, isActive: true } });
      ids.roles.push(r.id);
      for (const k of perms) {
        const perm = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
        await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: perm.id } });
      }
      return r;
    };
    const IT = await createDepartment({ name: `${T} IT`, slug: `town-it-${RUN}` });
    const DA = await createDepartment({ name: `${T} Data Analytics`, slug: `town-da-${RUN}` });
    const FIN = await createDepartment({ name: `${T} Finance`, slug: `town-fin-${RUN}` });
    const OLD = await createDepartment({ name: `${T} Former`, slug: `town-old-${RUN}` });
    ids.depts.push(IT.id, DA.id, FIN.id, OLD.id);
    const member = (userId: string, departmentId: string, opts: { customRoleId?: string; isActive?: boolean } = {}) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.REQUESTER, customRoleId: opts.customRoleId ?? null, source: MembershipSource.MANUAL, isActive: opts.isActive ?? true } });

    const perm = await prisma.permission.findUnique({ where: { key: "ticket.createOwnDepartment" }, include: { roles: true } });
    console.log("\n=== 0. Permission catalog ===\n");
    check("0a. ticket.createOwnDepartment exists as 'Create Tickets to Own Department' in the tickets module", perm?.description === "Create Tickets to Own Department" && perm?.module === "tickets");
    const grantedKeys = (perm?.roles ?? []).map((r: any) => r.roleKey);
    check("0b. Not granted to any non-privileged built-in role by default (ADMIN only)", grantedKeys.every((k: string) => k === "ADMIN"), JSON.stringify(grantedKeys));

    // A plain requester who belongs to IT and Data Analytics; formerly Finance-adjacent "Former" (inactive membership).
    const u = await mkUser("plain");
    await member(u.id, IT.id);
    await member(u.id, DA.id);
    await member(u.id, OLD.id, { isActive: false });
    as(u);

    console.log("\n=== 1. Default restriction ===\n");
    check("1a. Ticket to own department (IT) → 403 own_department_ticket_creation_not_allowed", denied(await create(IT.id)));
    check("1b. Ticket to second own department (Data Analytics) → 403 (all active memberships count)", denied(await create(DA.id)));
    const fin = await create(FIN.id);
    check("1c. Ticket to a non-member department (Finance) → allowed", ok(fin), JSON.stringify(fin));
    check("1d. Inactive membership does not count (Former) → allowed", ok(await create(OLD.id)));
    const r1 = await create(IT.id);
    check("1e. Denial carries a clear message", typeof r1.body?.error === "string" && /own department/i.test(r1.body.error));
    check("1f. Denied attempts created no ticket", (await prisma.ticket.count({ where: { title: `${T} ticket`, departmentId: { in: [IT.id, DA.id] } } })) === 0);
    const restricted = await rule.getRestrictedOwnDepartmentIds(u.id, Role.USER, null);
    check("1g. getRestrictedOwnDepartmentIds → exactly IT and Data Analytics (used to filter the New Ticket list)", restricted.length === 2 && restricted.includes(IT.id) && restricted.includes(DA.id));

    console.log("\n=== 2. Workspace cookie / omitted destination cannot bypass ===\n");
    workspaceCookie = FIN.id;
    check("2a. Active workspace = Finance but body destination = IT → 403", denied(await create(IT.id)));
    workspaceCookie = IT.id;
    check("2b. No destination in body, workspace cookie = IT (resolved destination IT) → 403", denied(await create(undefined)));
    workspaceCookie = null;

    console.log("\n=== 3. Department-scoped grant stays department-scoped ===\n");
    const roleOwnIT = await mkRole("OWN_DEPT", RoleScope.DEPARTMENT, ["ticket.create", "ticket.view", "ticket.createOwnDepartment"]);
    const u2 = await mkUser("scoped");
    await member(u2.id, IT.id, { customRoleId: roleOwnIT.id });
    await member(u2.id, DA.id);
    as(u2);
    check("3a. Grant in IT → ticket to IT allowed", ok(await create(IT.id)));
    check("3b. Grant in IT does NOT unlock Data Analytics → 403", denied(await create(DA.id)));
    const rs2 = await rule.getRestrictedOwnDepartmentIds(u2.id, Role.USER, null);
    check("3c. Restricted list = Data Analytics only", rs2.length === 1 && rs2[0] === DA.id);

    console.log("\n=== 4. Global grant ===\n");
    const roleGlobal = await mkRole("OWN_GLOBAL", RoleScope.GLOBAL, ["ticket.create", "ticket.view", "ticket.createOwnDepartment"]);
    const u3 = await mkUser("global", Role.USER, roleGlobal.id);
    await member(u3.id, IT.id);
    await member(u3.id, DA.id);
    as(u3);
    check("4a. Global grant → own IT allowed", ok(await create(IT.id)));
    check("4b. Global grant → own Data Analytics allowed", ok(await create(DA.id)));

    console.log("\n=== 5. ADMIN / DIRECTOR bypass ===\n");
    const adm = await mkUser("admin", Role.ADMIN);
    await member(adm.id, IT.id);
    as(adm);
    check("5a. ADMIN member of IT → ticket to IT allowed", ok(await create(IT.id)));
    const dir = await mkUser("director", Role.DIRECTOR);
    await member(dir.id, IT.id);
    as(dir);
    check("5b. DIRECTOR member of IT → ticket to IT allowed", ok(await create(IT.id)));
    check("5c. Restricted list empty for ADMIN/DIRECTOR", (await rule.getRestrictedOwnDepartmentIds(adm.id, Role.ADMIN, null)).length === 0 && (await rule.getRestrictedOwnDepartmentIds(dir.id, Role.DIRECTOR, null)).length === 0);

    console.log("\n=== 6. Membership changes between page load and submission ===\n");
    const u4 = await mkUser("changing");
    await member(u4.id, IT.id);
    as(u4);
    const loadTimeRestricted = await rule.getRestrictedOwnDepartmentIds(u4.id, Role.USER, null);
    check("6a. At page load Finance is offered (not restricted)", !loadTimeRestricted.includes(FIN.id));
    const m = await member(u4.id, FIN.id);
    check("6b. User joins Finance before submitting → submission to Finance re-checked server-side → 403", denied(await create(FIN.id)));
    await membershipFixture.update({ where: { id: m.id }, data: { isActive: false } });
    check("6c. Membership deactivated → Finance allowed again", ok(await create(FIN.id)));
    await prisma.department.update({ where: { id: DA.id }, data: { isActive: true } });

    console.log("\n=== 7. Inbound email (PendingTicket accept) unaffected ===\n");
    const pending = await prisma.pendingTicket.create({ data: { emailMessageId: `town-${RUN}@test.local`, fromEmail: u.email, subject: `${T} email`, body: "<p>Body</p>", receivedAt: new Date(), departmentId: IT.id } });
    ids.pending.push(pending.id);
    const acc = await acceptPendingTicket(pending.id, u.id);
    if (acc.ok) ids.tickets.push(acc.ticket.id);
    check("7a. Email-originated ticket into the sender's own department (IT) is still accepted", acc.ok === true && (acc.ok ? (await prisma.ticket.findUnique({ where: { id: acc.ticket.id } }))?.departmentId === IT.id : false), JSON.stringify(acc));

    console.log("\n=== 8. Excluded entry points cannot be used by ordinary users to bypass the rule ===\n");
    // u: plain member of IT + Data Analytics (no createOwnDepartment, no pending.accept).
    as(u);
    const acceptRoute = await import("@/app/api/tickets/pending/[id]/accept/route");
    const pending2 = await prisma.pendingTicket.create({ data: { emailMessageId: `town-self-${RUN}@test.local`, fromEmail: u.email, subject: `${T} self email`, body: "<p>Body</p>", receivedAt: new Date(), departmentId: IT.id } });
    ids.pending.push(pending2.id);
    const accRes = await acceptRoute.POST(new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), { params: Promise.resolve({ id: pending2.id }) });
    check("8a. Ordinary member cannot accept their own emailed ticket into their own department (pending accept needs ticket.pending.accept) -> 403", accRes.status === 403 && (await prisma.pendingTicket.findUniqueOrThrow({ where: { id: pending2.id } })).status === "PENDING");
    const integrationRoute = await import("@/app/api/integrations/tickets/route");
    const intRes = await integrationRoute.POST(new NextRequest("http://localhost/api/integrations/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `${T} via integration`, description: "attempt", requesterEmail: u.email }) }));
    check("8b. API-key integration endpoint ignores the browser session: no bearer key -> 401, nothing created", intRes.status === 401 && (await prisma.ticket.count({ where: { title: `${T} via integration` } })) === 0, String(intRes.status));
    const fs = await import("node:fs");
    const path = await import("node:path");
    const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [path.join(dir, e.name)] : []));
    const importers = walk(path.join(process.cwd(), "app")).filter((f) => /legacy-migration\/ticket-import/.test(fs.readFileSync(f, "utf8")));
    check("8c. Legacy ticket import is not reachable over HTTP (no app route imports it — CLI script only)", importers.length === 0, importers.join(", "));
    const proj = await prisma.project.create({ data: { title: `${T} IT project`, ownerId: u.id, departmentId: IT.id, implementationWorkspaces: { create: [{ departmentId: IT.id }] } } as any });
    const viaProject = await ticketsRoute.POST(new NextRequest("http://localhost/api/tickets", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `${T} via project`, description: `${T} description text`, projectId: proj.id }) }));
    const viaProjectBody = (await viaProject.json().catch(() => null)) as any;
    check("8d. No departmentId but a projectId in the user's own department: destination inherited from the project, the own-department rule still applies (403 own_department_ticket_creation_not_allowed)", viaProject.status === 403 && viaProjectBody?.code === "own_department_ticket_creation_not_allowed" && (await prisma.ticket.count({ where: { title: `${T} via project` } })) === 0, `${viaProject.status} ${viaProjectBody?.code}`);
    await prisma.project.delete({ where: { id: proj.id } }).catch((e) => console.error("cleanup project", e.message));
  } finally {
    await prisma.pendingTicket.deleteMany({ where: { id: { in: ids.pending } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.emailNotificationLog.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.pushNotificationLog.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    const extra = await prisma.ticket.findMany({ where: { title: { startsWith: T } }, select: { id: true } });
    await prisma.ticket.deleteMany({ where: { id: { in: [...ids.tickets, ...extra.map((t) => t.id)] } } }).catch((e) => console.error("cleanup tickets", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.error("cleanup memberships", e.message));
    await prisma.user.updateMany({ where: { id: { in: ids.users } }, data: { customRoleId: null } }).catch(() => {});
    const roleKeys = (await prisma.customRole.findMany({ where: { id: { in: ids.roles } }, select: { key: true } })).map((r) => r.key);
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } }).catch((e) => console.error("cleanup roles", e.message));
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.ticket.count({ where: { title: { startsWith: T } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
