/**
 * Ticket Merge — integration tests against the real local database and the
 * real route handlers (auth mocked, Graph sendMail stubbed — no real email,
 * no Web Push subscriptions involved). Covers input validation,
 * authorization, every merge business rule, transactional rollback,
 * concurrency, database integrity backstops, the system-managed Merged
 * status, read-only enforcement across every mutation route, parent
 * lifecycle propagation, notification content/deduplication/privacy and the
 * reporting changes.
 *
 * Usage:
 *   node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *     --experimental-test-module-mocks --import tsx scripts/test-ticket-merge.ts
 */
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null; name?: string; email?: string } } | null = null;
const afterCallbacks: Array<() => unknown> = [];
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
// Web Push is mocked at the provider boundary: every attempted push is
// recorded (as if the user had one subscribed device) — no real push is sent.
const pushCalls: Array<{ userId: string; payload: any }> = [];
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async (userId: string, payload: any) => { pushCalls.push({ userId, payload }); return { subscriptionCount: 1, sentCount: 1, failedCount: 0 }; } } });

const RUN = Date.now();
const T = `TMRG${RUN}`;

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (cb: () => unknown) => { afterCallbacks.push(cb); } } });
  const runAfter = async () => { const cbs = afterCallbacks.splice(0); for (const cb of cbs) await cb(); return cbs.length; };

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, RoleScope } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { membershipFixture } = await import("./membership-test-fixture");
  const { microsoftGraph } = await import("@/lib/microsoft-graph");
  const sent: Array<{ to: string; subject: string; html: string }> = [];
  let failMail = false;
  (microsoftGraph as any).sendMail = async (payload: any) => {
    if (failMail) throw new Error("Simulated Graph outage");
    sent.push({ to: payload.message.toRecipients[0].emailAddress.address, subject: payload.message.subject, html: payload.message.body.content });
  };

  const mergeRoute = await import("@/app/api/tickets/merge/route");
  const ticketRoute = await import("@/app/api/tickets/[id]/route");
  const statusRoute = await import("@/app/api/tickets/[id]/status/route");
  const assignRoute = await import("@/app/api/tickets/[id]/assign/route");
  const replyRoute = await import("@/app/api/tickets/[id]/reply/route");
  const cancelRoute = await import("@/app/api/tickets/[id]/cancel/route");
  const deptRoute = await import("@/app/api/tickets/[id]/department/route");
  const rtRoute = await import("@/app/api/tickets/[id]/resolution-time/route");
  const attRoute = await import("@/app/api/tickets/[id]/attachments/route");
  const adminStatusRoute = await import("@/app/api/admin/statuses/route");
  const mergeSvc = await import("@/lib/services/ticket-merge-service");
  const { ensureMergedStatusForDepartment, MERGED_STATUS_SYSTEM_KEY } = await import("@/lib/services/ticket-merge-status");
  const { buildTicketStatusGroupCondition } = await import("@/lib/services/ticket-status-groups");
  const notif = await import("@/lib/services/ticket-merge-notification-service");
  const { formatTicketNumber } = await import("@/lib/utils");

  const json = (body: unknown, method = "POST", url = "http://localhost/x") =>
    new NextRequest(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = async (r: Response) => ({ status: r.status, body: (await r.json().catch(() => null)) as any });
  const as = (u: { id: string; role: any; customRoleId?: string | null; name?: string | null; email?: string } | null) => {
    currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId ?? null, name: u.name ?? undefined, email: u.email } } : null;
  };
  const merge = async (parentTicketId: string, childTicketIds: string[]) => res(await mergeRoute.POST(json({ parentTicketId, childTicketIds })));
  const p = (id: string) => ({ params: Promise.resolve({ id }) });

  const ids = { users: [] as string[], depts: [] as string[], roles: [] as string[], tickets: [] as string[] };
  try {
    // ── Fixtures ──────────────────────────────────────────────────────────
    const mkUser = async (key: string, role: any = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `tmrg-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      ids.users.push(u.id);
      return u;
    };
    const mkRole = async (key: string, perms: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `TMRG_${key}_${RUN}`, name: `${T} ${key}`, scope: RoleScope.DEPARTMENT, isActive: true } });
      ids.roles.push(r.id);
      for (const k of perms) {
        const perm = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
        await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: perm.id } });
      }
      return r;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const director = await mkUser("director", Role.DIRECTOR);
    const agent = await mkUser("agent");
    const agentNoMerge = await mkUser("agent-nomerge");
    const mergeNoStatus = await mkUser("merge-nostatus");
    const r1 = await mkUser("req1");
    const r2 = await mkUser("req2");
    const r3 = await mkUser("req3");
    const D1 = await createDepartment({ name: `${T} D1`, slug: `tmrg-d1-${RUN}` });
    const D2 = await createDepartment({ name: `${T} D2`, slug: `tmrg-d2-${RUN}` });
    ids.depts.push(D1.id, D2.id);
    const roleMerge = await mkRole("MERGE", ["ticket.view", "ticket.view.all", "ticket.changeStatus", "ticket.merge", "ticket.reply", "ticket.assign", "ticket.department.change"]);
    const roleNoMerge = await mkRole("NOMERGE", ["ticket.view", "ticket.view.all", "ticket.changeStatus"]);
    const roleMergeNoStatus = await mkRole("MERGE_NOSTATUS", ["ticket.view", "ticket.view.all", "ticket.merge"]);
    const member = (userId: string, departmentId: string, customRoleId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isActive: true } });
    await member(agent.id, D1.id, roleMerge.id);
    await member(agent.id, D2.id, roleNoMerge.id);
    await member(agentNoMerge.id, D1.id, roleNoMerge.id);
    await member(mergeNoStatus.id, D1.id, roleMergeNoStatus.id);

    const statusIn = async (deptId: string, name: string) => prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: deptId, name, systemKey: null } });
    const open1 = await statusIn(D1.id, "Open");
    const resolved1 = await statusIn(D1.id, "Resolved");
    const closed1 = await statusIn(D1.id, "Closed");
    const inProgress1 = await statusIn(D1.id, "In Progress");
    const open2 = await statusIn(D2.id, "Open");
    const prios = await prisma.ticketPriority.findMany({ where: { departmentId: D1.id }, orderBy: { level: "desc" } });
    const cats = await prisma.ticketCategory.findMany({ where: { departmentId: D1.id }, orderBy: { name: "asc" } });
    const cancelReason = await prisma.ticketCancelReason.findFirst({ where: { isActive: true } });

    const mkTicket = async (key: string, requesterId: string, opts: { deptId?: string; statusId?: string; prio?: number; cat?: number; cancelled?: boolean } = {}) => {
      const t = await prisma.ticket.create({
        data: {
          title: `${T} ${key}`, description: `${T} ${key} description`, requesterId,
          departmentId: opts.deptId ?? D1.id, statusId: opts.statusId ?? open1.id,
          priorityId: prios[opts.prio ?? 0]?.id, categoryId: cats[opts.cat ?? 0]?.id,
          assignedAgentId: agent.id,
          ...(opts.cancelled && cancelReason ? { cancelReasonId: cancelReason.id, closedAt: new Date() } : {}),
        },
      });
      ids.tickets.push(t.id);
      return t;
    };
    const T1 = await mkTicket("T1 parent", r1.id, { prio: 0, cat: 0 });
    const T2 = await mkTicket("T2", r2.id, { prio: 1, cat: 1 });
    const T3 = await mkTicket("T3", r3.id, { prio: 2, cat: 2 });
    const T4 = await mkTicket("T4", r1.id);
    const T5 = await mkTicket("T5", r2.id);
    const T6 = await mkTicket("T6 resolved", r3.id, { statusId: resolved1.id });
    const T7 = await mkTicket("T7 closed", r3.id, { statusId: closed1.id });
    const T8 = await mkTicket("T8 cancelled", r3.id, { cancelled: true });
    const T9 = await mkTicket("T9 other dept", r3.id, { deptId: D2.id, statusId: open2.id });
    const T10 = await mkTicket("T10", r3.id);
    const T11 = await mkTicket("T11", r2.id);
    const T12 = await mkTicket("T12", r2.id);
    const T13 = await mkTicket("T13", r3.id);
    const T14 = await mkTicket("T14", r3.id);
    // Original records on T2 that must survive untouched.
    const original = await prisma.ticketMessage.create({ data: { ticketId: T2.id, authorId: r2.id, body: `${T} original comment`, direction: "INBOUND" } });
    await prisma.ticketAttachment.create({ data: { ticketId: T2.id, uploadedById: r2.id, filename: "a.txt", originalName: "a.txt", mimeType: "text/plain", size: 1, path: `${T}/a.txt` } });
    await prisma.ticketHistory.create({ data: { ticketId: T2.id, changedById: r2.id, type: "CREATED", description: "Ticket created" } });

    console.log("\n=== 1. Merged status provisioning ===\n");
    const deptsWithout = await prisma.department.count({ where: { statuses: { none: { systemKey: MERGED_STATUS_SYSTEM_KEY } } } });
    check("1a. Every existing department has a system Merged status (migration backfill + createDepartment)", deptsWithout === 0, `${deptsWithout} without`);
    const m1 = await prisma.ticketStatus.findMany({ where: { departmentId: D1.id, systemKey: MERGED_STATUS_SYSTEM_KEY } });
    check("1b. New department: exactly one Merged status, #8B5CF6, closed, active, non-default", m1.length === 1 && m1[0].name === "Merged" && m1[0].color === "#8B5CF6" && m1[0].isClosed && m1[0].isActive && !m1[0].isDefault);
    const bare = await prisma.department.create({ data: { name: `${T} Bare`, slug: `tmrg-bare-${RUN}` } });
    ids.depts.push(bare.id);
    const custom = await prisma.ticketStatus.create({ data: { name: "Merged", color: "#000000", departmentId: bare.id, order: 3 } });
    const sys = await ensureMergedStatusForDepartment(prisma, bare.id);
    const customAfter = await prisma.ticketStatus.findUniqueOrThrow({ where: { id: custom.id } });
    check("1c. Existing custom 'Merged' status is never repurposed — system one is 'Merged (System)'", sys.name === "Merged (System)" && sys.systemKey === "MERGED" && customAfter.systemKey === null && customAfter.color === "#000000");
    const again = await ensureMergedStatusForDepartment(prisma, bare.id);
    check("1d. Provisioning is idempotent", again.id === sys.id && (await prisma.ticketStatus.count({ where: { departmentId: bare.id, systemKey: "MERGED" } })) === 1);

    console.log("\n=== 2. Input validation ===\n");
    as(admin);
    check("2a. Missing payload → 400 invalid_payload", (await res(await mergeRoute.POST(json({})))).body?.code === "invalid_payload");
    const r2a = await merge(T1.id, []);
    check("2b. Fewer than two tickets → 400 minimum_two_tickets", r2a.status === 400 && r2a.body.code === "minimum_two_tickets");
    const r2c = await merge(T1.id, [T2.id, T2.id]);
    check("2c. Duplicate ids → 400 duplicate_ticket_ids", r2c.status === 400 && r2c.body.code === "duplicate_ticket_ids");
    const r2d = await merge(T1.id, [T1.id]);
    check("2d. Self-merge → 400 self_merge", r2d.status === 400 && r2d.body.code === "self_merge");
    const r2e = await merge(T1.id, ["does-not-exist"]);
    check("2e. Nonexistent ticket → 404 ticket_not_found", r2e.status === 404 && r2e.body.code === "ticket_not_found");
    const r2f = await res(await mergeRoute.POST(new NextRequest("http://localhost/x", { method: "POST", body: "{not json" })));
    check("2f. Malformed JSON → 400", r2f.status === 400);

    console.log("\n=== 3. Authorization ===\n");
    as(null);
    check("3a. Unauthenticated → 401", (await merge(T1.id, [T2.id])).status === 401);
    as(agentNoMerge);
    const r3b = await merge(T1.id, [T2.id]);
    check("3b. Without ticket.merge → 403 merge_permission_denied", r3b.status === 403 && r3b.body.code === "merge_permission_denied");
    as(mergeNoStatus);
    const r3c = await merge(T1.id, [T2.id]);
    check("3c. ticket.merge without the existing modification permission (ticket.changeStatus) → 403", r3c.status === 403 && r3c.body.code === "merge_permission_denied");
    as(r1);
    const r3d = await merge(T1.id, [T2.id]);
    check("3d. Requester who can't access one selected ticket → 403 ticket_access_denied (no ticket numbers leaked)", r3d.status === 403 && r3d.body.code === "ticket_access_denied" && r3d.body.ticketNumbers.length === 0);
    as(agent);
    const r3e = await merge(T1.id, [T9.id]);
    check("3e. ticket.merge granted in D1 only does not extend to a D2 ticket → 403", r3e.status === 403);
    // Owner decision: ADMIN and DIRECTOR are exempt from needing an explicit
    // ticket.merge grant. ONLY that key is exempted — visibility and the
    // existing modification permission (ticket.changeStatus) still apply,
    // and every merge invariant applies to them like anyone else.
    check("3f. Administrator holds ticket.merge in any department", await mergeSvc.hasMergePermissionInDepartment({ userId: admin.id, role: Role.ADMIN, customRoleId: null }, D1.id) && await mergeSvc.hasMergePermissionInDepartment({ userId: admin.id, role: Role.ADMIN, customRoleId: null }, D2.id));
    check("3g2. Director WITHOUT an explicit ticket.merge grant holds it in every department (exemption)", (await mergeSvc.hasMergePermissionInDepartment({ userId: director.id, role: Role.DIRECTOR, customRoleId: null }, D1.id)) && (await mergeSvc.hasMergePermissionInDepartment({ userId: director.id, role: Role.DIRECTOR, customRoleId: null }, D2.id)));
    as(director);
    const r3f = await merge(T1.id, [T2.id]);
    check("3g3. ...but a Director WITHOUT the existing ticket.changeStatus permission is still refused (403 merge_permission_denied — exemption covers ticket.merge only)", r3f.status === 403 && r3f.body.code === "merge_permission_denied");
    // A Director holding ticket.changeStatus (but NOT ticket.merge) can merge end-to-end.
    const dirStatusRole = await prisma.customRole.create({ data: { key: `TMRG_DIRSTATUS_${RUN}`, name: `${T} director status`, scope: RoleScope.GLOBAL, isActive: true } });
    ids.roles.push(dirStatusRole.id);
    for (const k of ["ticket.view", "ticket.view.all", "ticket.changeStatus"]) {
      const pm = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
      await prisma.rolePermission.create({ data: { roleKey: dirStatusRole.key, permissionId: pm.id } });
    }
    const directorS = await mkUser("director-status", Role.DIRECTOR);
    await prisma.user.update({ where: { id: directorS.id }, data: { customRoleId: dirStatusRole.id } });
    const dReq1 = await mkUser("dir-req1"); // own requesters: later checks count r1/r2's notifications exactly
    const dReq2 = await mkUser("dir-req2");
    const DP = await mkTicket("dir-parent", dReq1.id);
    const DC = await mkTicket("dir-child", dReq2.id);
    const DX = await mkTicket("dir-other-dept", dReq2.id, { deptId: D2.id, statusId: open2.id });
    as(directorS);
    const r3g6 = await merge(DP.id, [DX.id]);
    check("3g6. Exempt Director: cross-department merge still refused (409 cross_department_merge)", r3g6.status === 409 && r3g6.body.code === "cross_department_merge");
    const r3g7 = await merge(DP.id, [DC.id]);
    check("3g7. Exempt Director with ticket.changeStatus (no ticket.merge grant) merges via the API → 200", r3g7.status === 200 && r3g7.body.children?.[0]?.id === DC.id, JSON.stringify(r3g7.body));
    check("3g8. Exempt Director: the merged child cannot be merged again (409 ticket_already_merged) nor become a parent (409 parent_is_merged)",
      (await merge(DP.id, [DC.id])).body.code === "ticket_already_merged" && (await merge(DC.id, [DP.id])).body.code === "parent_is_merged");
    await runAfter(); // deliver this merge's notifications now, so they never leak into section 5's capture
    sent.length = 0;
    const dirMergeRole = await prisma.customRole.create({ data: { key: `TMRG_DIRMERGE_${RUN}`, name: `${T} director merge`, scope: RoleScope.GLOBAL, isActive: true } });
    ids.roles.push(dirMergeRole.id);
    for (const k of ["ticket.view", "ticket.view.all", "ticket.changeStatus", "ticket.merge"]) {
      const pm = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
      await prisma.rolePermission.create({ data: { roleKey: dirMergeRole.key, permissionId: pm.id } });
    }
    const director2 = await mkUser("director-granted", Role.DIRECTOR);
    await prisma.user.update({ where: { id: director2.id }, data: { customRoleId: dirMergeRole.id } });
    check("3g4. Director WITH a (global) ticket.merge grant holds it in every department", (await mergeSvc.hasMergePermissionInDepartment({ userId: director2.id, role: Role.DIRECTOR, customRoleId: dirMergeRole.id }, D1.id)) && (await mergeSvc.hasMergePermissionInDepartment({ userId: director2.id, role: Role.DIRECTOR, customRoleId: dirMergeRole.id }, D2.id)));
    check("3g5. A department-scoped ticket.merge grant (D1) never leaks to D2", (await mergeSvc.hasMergePermissionInDepartment({ userId: agent.id, role: Role.USER, customRoleId: null }, D1.id)) && !(await mergeSvc.hasMergePermissionInDepartment({ userId: agent.id, role: Role.USER, customRoleId: null }, D2.id)));
    as(agent);
    check("3g. A plain user without the grant does not hold it", !(await mergeSvc.hasMergePermissionInDepartment({ userId: r1.id, role: Role.USER, customRoleId: null }, D1.id)));
    const untouched = await prisma.ticket.count({ where: { id: { in: [T1.id, T2.id, T9.id] }, mergedIntoId: { not: null } } });
    check("3h. Denied attempts modified nothing", untouched === 0);

    console.log("\n=== 4. Business rules (Administrator) ===\n");
    as(admin);
    const r4a = await merge(T1.id, [T9.id]);
    check("4a. Cross-department merge denied even for Administrator → 409 cross_department_merge", r4a.status === 409 && r4a.body.code === "cross_department_merge" && r4a.body.ticketNumbers.includes(T9.ticketNumber));
    check("4b. Resolved parent → 409 parent_not_active", (await merge(T6.id, [T10.id])).body.code === "parent_not_active");
    check("4c. Closed parent → 409 parent_not_active", (await merge(T7.id, [T10.id])).body.code === "parent_not_active");
    if (cancelReason) check("4d. Cancelled parent → 409 parent_not_active", (await merge(T8.id, [T10.id])).body.code === "parent_not_active");
    const r4e = await merge(T10.id, [T11.id, T7.id]);
    check("4e. Ineligible (closed) child → 409 child_not_active; no ticket modified", r4e.body.code === "child_not_active" && (await prisma.ticket.count({ where: { id: { in: [T10.id, T11.id, T7.id] }, mergedIntoId: { not: null } } })) === 0);
    check("4f. Resolved child → 409 child_not_active", (await merge(T10.id, [T6.id])).body.code === "child_not_active");

    console.log("\n=== 5. Authorized two-ticket merge (different requesters, priorities, categories) ===\n");
    as(agent);
    const before1 = await prisma.ticket.findUniqueOrThrow({ where: { id: T1.id } });
    sent.length = 0;
    const r5 = await merge(T1.id, [T2.id]);
    check("5a. Merge by an operator with ticket.merge + changeStatus → 200", r5.status === 200 && r5.body.parent.id === T1.id && r5.body.children[0].id === T2.id, JSON.stringify(r5.body));
    const c2 = await prisma.ticket.findUniqueOrThrow({ where: { id: T2.id }, include: { status: true } });
    check("5b. Child: mergedIntoId/mergedAt/mergedById set, Merged system status, closedAt NOT fabricated", c2.mergedIntoId === T1.id && !!c2.mergedAt && c2.mergedById === agent.id && c2.status.systemKey === "MERGED" && c2.closedAt === null);
    const after1 = await prisma.ticket.findUniqueOrThrow({ where: { id: T1.id } });
    check("5c. Parent status/priority/category/assignee/requester/links unchanged", JSON.stringify([after1.statusId, after1.priorityId, after1.categoryId, after1.assignedAgentId, after1.requesterId, after1.projectId, after1.activityId]) === JSON.stringify([before1.statusId, before1.priorityId, before1.categoryId, before1.assignedAgentId, before1.requesterId, before1.projectId, before1.activityId]));
    const c2msgs = await prisma.ticketMessage.findMany({ where: { ticketId: T2.id }, orderBy: { createdAt: "asc" } });
    const sysComment = c2msgs.filter((m) => m.body.startsWith("This ticket has been merged into ticket"));
    check("5d. Exactly one public system comment on the child, exact wording, not internal, no author", sysComment.length === 1 && sysComment[0].body === `This ticket has been merged into ticket ${formatTicketNumber(T1.ticketNumber)}. Further updates regarding this issue will be managed through the parent ticket. You will be notified when the issue is resolved.` && !sysComment[0].isInternal && sysComment[0].authorId === null);
    check("5e. Original comment, attachment and history preserved on the child (not moved/copied)", c2msgs.some((m) => m.id === original.id) && (await prisma.ticketAttachment.count({ where: { ticketId: T2.id } })) === 1 && (await prisma.ticketHistory.count({ where: { ticketId: T2.id, type: "CREATED" } })) === 1 && (await prisma.ticketMessage.count({ where: { ticketId: T1.id } })) === 0 && (await prisma.ticketAttachment.count({ where: { ticketId: T1.id } })) === 0);
    const h2 = await prisma.ticketHistory.findMany({ where: { ticketId: T2.id, type: "TICKET_MERGED" } });
    const h1 = await prisma.ticketHistory.findMany({ where: { ticketId: T1.id, type: "TICKETS_MERGED_IN" } });
    check("5f. Audit: child TICKET_MERGED + parent TICKETS_MERGED_IN, operator recorded", h2.length === 1 && h2[0].changedById === agent.id && h1.length === 1 && h1[0].changedById === agent.id && h1[0].newValue === formatTicketNumber(T2.ticketNumber));
    check("5g. Ticket ids/numbers preserved", c2.id === T2.id && c2.ticketNumber === T2.ticketNumber);
    check("5h. No notification before commit callbacks run", sent.length === 0);
    await runAfter();
    const toR1 = sent.filter((m) => m.to === r1.email);
    const toR2 = sent.filter((m) => m.to === r2.email);
    check("5i. Parent requester and child requester each get one merge email", toR1.length === 1 && toR2.length === 1, JSON.stringify(sent.map((s) => [s.to, s.subject])));
    check("5j. Child email: required subject + wording, links to the child's OWN ticket", toR2[0]?.subject === `Ticket ${formatTicketNumber(T2.ticketNumber)} — Your ticket has been merged` && toR2[0]?.html.includes(`has been merged with ticket ${formatTicketNumber(T1.ticketNumber)} because the reported issues are being handled together`) && toR2[0]?.html.includes(`/tickets/${T2.id}`) && !toR2[0]?.html.includes(`/tickets/${T1.id}"`));
    check("5k. No other requester's identity in either email", !toR2[0]?.html.includes(r1.name!) && !toR1[0]?.html.includes(r2.name!));
    const inapp = await prisma.notification.findMany({ where: { userId: { in: [r1.id, r2.id] } } });
    check("5l. In-app notifications created for both requesters, each linking to their own ticket", inapp.length === 2 && inapp.some((n) => n.userId === r2.id && n.link === `/tickets/${T2.id}`) && inapp.some((n) => n.userId === r1.id && n.link === `/tickets/${T1.id}`));

    console.log("\n=== 6. Repeated submission and idempotency ===\n");
    const r6 = await merge(T1.id, [T2.id]);
    check("6a. Repeating the same merge → 409 ticket_already_merged", r6.status === 409 && r6.body.code === "ticket_already_merged");
    check("6b. No duplicate comment/history after the repeat", (await prisma.ticketMessage.count({ where: { ticketId: T2.id, authorId: null } })) === 1 && (await prisma.ticketHistory.count({ where: { ticketId: T2.id, type: "TICKET_MERGED" } })) === 1);
    check("6c. A re-dispatched notification for the same event is deduplicated (eventKey)", await (async () => { const n = sent.length; await notif.notifyMergeCompleted({ parentId: T1.id, childIds: [T2.id], mergedAt: c2.mergedAt!, actorId: agent.id }); return sent.length === n && (await prisma.notification.count({ where: { userId: r2.id } })) === 1; })());

    console.log("\n=== 7. Adding children to an existing parent; dedup by recipient ===\n");
    sent.length = 0;
    const r7 = await merge(T1.id, [T3.id, T4.id]);
    check("7a. Existing parent accepts additional eligible children (multi-ticket merge) → 200", r7.status === 200 && (await prisma.ticket.count({ where: { mergedIntoId: T1.id } })) === 3);
    await runAfter();
    const r1mails = sent.filter((m) => m.to === r1.email);
    check("7b. Requester owning the parent AND a child gets ONE notification naming their child ticket", r1mails.length === 1 && r1mails[0].html.includes(formatTicketNumber(T4.ticketNumber)), JSON.stringify(sent.map((s) => s.to)));
    check("7c. Already-notified child requester (r2) is not re-notified for the new children", sent.filter((m) => m.to === r2.email).length === 0 && sent.filter((m) => m.to === r3.email).length === 1);

    console.log("\n=== 8. Chain / cycle prevention ===\n");
    as(admin);
    check("8a. Merged child cannot become a parent → 409 parent_is_merged", (await merge(T2.id, [T5.id])).body.code === "parent_is_merged");
    check("8b. Merged child cannot be merged again → 409 ticket_already_merged", (await merge(T5.id, [T2.id])).body.code === "ticket_already_merged");
    check("8c. A ticket with children cannot become a child (two parents can't be consolidated) → 409 child_has_merged_tickets", (await merge(T5.id, [T1.id])).body.code === "child_has_merged_tickets");

    console.log("\n=== 9. Concurrency ===\n");
    const [ca, cb] = await Promise.all([merge(T10.id, [T11.id]), merge(T11.id, [T10.id])]);
    const okCount = [ca, cb].filter((x) => x.status === 200).length;
    check("9a. Opposite concurrent merges (A→B, B→A): exactly one succeeds, the other 409", okCount === 1 && [ca, cb].some((x) => x.status === 409), JSON.stringify([ca.status, ca.body?.code, cb.status, cb.body?.code]));
    const t10 = await prisma.ticket.findUniqueOrThrow({ where: { id: T10.id } });
    const t11 = await prisma.ticket.findUniqueOrThrow({ where: { id: T11.id } });
    check("9b. No circular relationship persisted", !(t10.mergedIntoId === T11.id && t11.mergedIntoId === T10.id) && (t10.mergedIntoId === null || t11.mergedIntoId === null));
    const [d1, d2] = await Promise.all([merge(T12.id, [T13.id]), merge(T12.id, [T13.id])]);
    check("9c. Identical concurrent submissions: one 200, one 409", [d1, d2].filter((x) => x.status === 200).length === 1 && [d1, d2].filter((x) => x.status === 409).length === 1, JSON.stringify([d1.status, d2.status]));
    check("9d. Exactly one system comment and one history entry despite the race", (await prisma.ticketMessage.count({ where: { ticketId: T13.id, authorId: null } })) === 1 && (await prisma.ticketHistory.count({ where: { ticketId: T13.id, type: "TICKET_MERGED" } })) === 1);
    afterCallbacks.splice(0);

    console.log("\n=== 10. Full transactional rollback ===\n");
    const RB1 = await mkTicket("RB parent", r1.id);
    const RB2 = await mkTicket("RB child ok", r2.id);
    const RB3 = await mkTicket("RB child failing", r3.id);
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "tmrg_fail_${RUN}"() RETURNS trigger AS $$ BEGIN IF NEW."ticketId" = '${RB3.id}' AND NEW."type" = 'TICKET_MERGED' THEN RAISE EXCEPTION 'tmrg injected failure'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER "tmrg_fail_${RUN}" BEFORE INSERT ON "TicketHistory" FOR EACH ROW EXECUTE FUNCTION "tmrg_fail_${RUN}"()`);
    try {
      sent.length = 0;
      const r10 = await merge(RB1.id, [RB2.id, RB3.id]);
      check("10a. Mid-transaction failure on the 2nd child → error response", r10.status === 500);
      const rb2 = await prisma.ticket.findUniqueOrThrow({ where: { id: RB2.id } });
      check("10b. First child fully rolled back (no relationship, status, comment or history)", rb2.mergedIntoId === null && rb2.statusId === open1.id && (await prisma.ticketMessage.count({ where: { ticketId: RB2.id } })) === 0 && (await prisma.ticketHistory.count({ where: { ticketId: { in: [RB1.id, RB2.id] } } })) === 0);
      check("10c. No notification scheduled or sent for the rolled-back merge", afterCallbacks.length === 0 && sent.length === 0);
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "tmrg_fail_${RUN}" ON "TicketHistory"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "tmrg_fail_${RUN}"()`);
    }

    console.log("\n=== 11. Database integrity backstops ===\n");
    const merged1 = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D1.id, systemKey: "MERGED" } });
    const rejects = async (fn: () => Promise<unknown>) => { try { await fn(); return false; } catch (e: any) { return /ticket_merge_integrity|ticket_status_system_guard|Foreign key|violates/i.test(String(e?.message)); } };
    check("11a. DB refuses the Merged status on an unmerged ticket", await rejects(() => prisma.ticket.update({ where: { id: T5.id }, data: { statusId: merged1.id } })));
    check("11b. DB refuses unmerging a child", await rejects(() => prisma.ticket.update({ where: { id: T2.id }, data: { mergedIntoId: null, mergedAt: null } })));
    check("11c. DB refuses moving a parent with children to another department", await rejects(() => prisma.ticket.update({ where: { id: T1.id }, data: { departmentId: D2.id, statusId: open2.id } })));
    check("11d. DB refuses changing a merged child's status", await rejects(() => prisma.ticket.update({ where: { id: T2.id }, data: { statusId: open1.id } })));
    check("11e. DB refuses deleting a parent with children (FK RESTRICT)", await rejects(() => prisma.ticket.delete({ where: { id: T1.id } })));
    check("11f. DB refuses a nested chain (child of a child)", await rejects(() => prisma.ticket.update({ where: { id: T5.id }, data: { mergedIntoId: T2.id, mergedAt: new Date(), statusId: merged1.id } })));
    check("11g. DB refuses deactivating / un-closing the system status", (await rejects(() => prisma.ticketStatus.update({ where: { id: merged1.id }, data: { isActive: false } }))) && (await rejects(() => prisma.ticketStatus.update({ where: { id: merged1.id }, data: { isClosed: false } }))));
    check("11h. DB refuses turning a custom status into a system one", await rejects(() => prisma.ticketStatus.update({ where: { id: open1.id }, data: { systemKey: "MERGED" } })));

    // Direct SQL (no Prisma model layer, no service): the database alone.
    const rawRejects = async (q: string, ...params: unknown[]) => { try { await prisma.$executeRawUnsafe(q, ...params); return false; } catch (e: any) { return /ticket_merge_integrity|ticket_status_system_guard|foreign key|violates/i.test(String(e?.message)); } };
    check("11i. Raw INSERT of a system status that is open/inactive/default is refused (insert-path guard)", await rawRejects(`INSERT INTO "TicketStatus" ("id","name","color","departmentId","isClosed","isActive","isDefault","order","systemKey","createdAt","updatedAt") VALUES ($1,'Rogue','#000000',$2,false,true,false,999,'ROGUE',now(),now())`, `tmrg-rogue-${RUN}`, D2.id));
    check("11j. Raw DELETE of a Merged status still used by merged children is refused (Ticket_statusId_fkey RESTRICT)", await rawRejects(`DELETE FROM "TicketStatus" WHERE "id" = $1`, merged1.id) && (await prisma.ticketStatus.count({ where: { id: merged1.id } })) === 1);
    check("11k. Raw UPDATE removing the system key is refused", await rawRejects(`UPDATE "TicketStatus" SET "systemKey" = NULL WHERE "id" = $1`, merged1.id));
    check("11l. Raw UPDATE moving a child to another parent (re-parenting) is refused", await rawRejects(`UPDATE "Ticket" SET "mergedIntoId" = $1 WHERE "id" = $2`, T5.id, T2.id));
    // Unused Merged status deleted by direct SQL: nothing references it; the
    // next merge re-provisions it atomically inside its own transaction.
    const merged2 = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D2.id, systemKey: "MERGED" } });
    await prisma.$executeRawUnsafe(`DELETE FROM "TicketStatus" WHERE "id" = $1`, merged2.id);
    const open2b = await statusIn(D2.id, "Open");
    const R1 = await mkTicket("D2 reprovision parent", r1.id, { deptId: D2.id, statusId: open2b.id });
    const R2 = await mkTicket("D2 reprovision child", r2.id, { deptId: D2.id, statusId: open2b.id });
    const rr = await merge(R1.id, [R2.id]);
    const reprov = await prisma.ticketStatus.findMany({ where: { departmentId: D2.id, systemKey: "MERGED" } });
    check("11m. After an unused Merged status was deleted by SQL, the next merge re-provisions exactly one inside its transaction and succeeds", rr.status === 200 && reprov.length === 1 && reprov[0].isClosed && (await prisma.ticket.findUniqueOrThrow({ where: { id: R2.id } })).statusId === reprov[0].id, JSON.stringify(rr.body));
    afterCallbacks.splice(0);
    // Concurrent direct-SQL writers A→B and B→A on separate connections,
    // overlapping in time: exactly one may commit (no cycle).
    const X1 = await mkTicket("race X1", r1.id);
    const X2 = await mkTicket("race X2", r2.id);
    const pause = (ms: number) => new Promise((res) => setTimeout(res, ms));
    const rawMerge = (child: string, parent: string, delayBefore: number) => (async () => {
      await pause(delayBefore);
      return prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`UPDATE "Ticket" SET "mergedIntoId" = $1, "mergedAt" = now(), "statusId" = $2 WHERE "id" = $3`, parent, merged1.id, child);
        await pause(400);
      }, { timeout: 15000 });
    })().then(() => "committed", (e) => (/ticket_merge_integrity|deadlock/i.test(String(e?.message)) ? "rejected" : `error: ${String(e?.message).slice(0, 120)}`));
    const race = await Promise.all([rawMerge(X1.id, X2.id, 0), rawMerge(X2.id, X1.id, 100)]);
    const x1 = await prisma.ticket.findUniqueOrThrow({ where: { id: X1.id } });
    const x2 = await prisma.ticket.findUniqueOrThrow({ where: { id: X2.id } });
    check("11n. Concurrent raw-SQL A→B / B→A: exactly one commits, the other is rejected; no cycle persisted", race.filter((r) => r === "committed").length === 1 && race.filter((r) => r === "rejected").length === 1 && !(x1.mergedIntoId === X2.id && x2.mergedIntoId === X1.id), JSON.stringify(race));

    // ── System Merged status absent / recreated (owner item 5) ──
    const adminActor = { userId: admin.id, role: Role.ADMIN, customRoleId: null };
    const freshDept = async (key: string) => { const d = await createDepartment({ name: `${T} ${key}`, slug: `tmrg-${key.toLowerCase()}-${RUN}` }); ids.depts.push(d.id); return d; };
    const D3 = await freshDept("D3");
    const sys3 = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D3.id, systemKey: "MERGED" } });
    await prisma.$executeRawUnsafe(`DELETE FROM "TicketStatus" WHERE "id" = $1`, sys3.id); // unused → deletable
    const open3 = await statusIn(D3.id, "Open");
    // Admin Status Management and filtering keep working while it is absent.
    as(admin);
    const a11p = await res(await adminStatusRoute.GET(new NextRequest(`http://localhost/api/admin/statuses?departmentId=${D3.id}`)));
    const { getTicketFilterOptions } = await import("@/lib/services/ticket-filter-options-service");
    const fo = await getTicketFilterOptions(D3.id, admin.id, Role.ADMIN);
    const newStatus = await res(await adminStatusRoute.POST(json({ name: `Waiting ${RUN}`, color: "#123456", departmentId: D3.id })));
    check("11p. While the unused system status is absent: Admin Status Management lists/creates statuses and filter options still load",
      a11p.status === 200 && Array.isArray(a11p.body) && a11p.body.length > 0 && !a11p.body.some((x: any) => x.systemKey === "MERGED")
      && fo.statuses.length > 0 && newStatus.status === 201, `${a11p.status}/${newStatus.status}/${fo.statuses.length}`);
    // Concurrent recreation: three first merges at once in the same department.
    const pairs = [];
    for (let i = 0; i < 3; i++) pairs.push([await mkTicket(`D3 race parent ${i}`, r1.id, { deptId: D3.id, statusId: open3.id }), await mkTicket(`D3 race child ${i}`, r2.id, { deptId: D3.id, statusId: open3.id })]);
    const raced = await Promise.allSettled(pairs.map(([pp, cc]) => mergeSvc.mergeTickets(adminActor, { parentTicketId: pp.id, childTicketIds: [cc.id] })));
    await runAfter(); sent.length = 0;
    const sys3After = await prisma.ticketStatus.findMany({ where: { departmentId: D3.id, systemKey: "MERGED" } });
    const childStatuses = new Set((await prisma.ticket.findMany({ where: { id: { in: pairs.map(([, cc]) => cc.id) } }, select: { statusId: true, mergedIntoId: true } })).map((t) => `${t.statusId}:${!!t.mergedIntoId}`));
    check("11o. Three concurrent first merges in a department whose system status was deleted: all succeed, exactly ONE system status recreated, all children use it",
      raced.every((r) => r.status === "fulfilled") && sys3After.length === 1 && childStatuses.size === 1 && childStatuses.has(`${sys3After[0]?.id}:true`),
      JSON.stringify(raced.map((r) => r.status === "fulfilled" ? "ok" : String((r as any).reason?.code ?? (r as any).reason?.message).slice(0, 80))) + ` sys=${sys3After.length}`);
    // A custom "Merged" created while the system status is absent is never repurposed.
    const D4 = await freshDept("D4");
    const sys4 = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D4.id, systemKey: "MERGED" } });
    await prisma.$executeRawUnsafe(`DELETE FROM "TicketStatus" WHERE "id" = $1`, sys4.id);
    const d4CustomMerged = await res(await adminStatusRoute.POST(json({ name: "Merged", color: "#abcdef", isClosed: false, order: 3, departmentId: D4.id })));
    const open4 = await statusIn(D4.id, "Open");
    const onCustom = await mkTicket("D4 on custom Merged", r3.id, { deptId: D4.id, statusId: d4CustomMerged.body?.id });
    const d4CustomBefore = await prisma.ticketStatus.findUniqueOrThrow({ where: { id: d4CustomMerged.body.id } });
    const M1 = await mkTicket("D4 parent", r1.id, { deptId: D4.id, statusId: open4.id });
    const M2 = await mkTicket("D4 child", r2.id, { deptId: D4.id, statusId: open4.id });
    await mergeSvc.mergeTickets(adminActor, { parentTicketId: M1.id, childTicketIds: [M2.id] });
    await runAfter(); sent.length = 0;
    const sys4After = await prisma.ticketStatus.findMany({ where: { departmentId: D4.id, systemKey: "MERGED" } });
    const d4CustomAfter = await prisma.ticketStatus.findUniqueOrThrow({ where: { id: d4CustomMerged.body.id } });
    check("11q. Recreated next to a custom \"Merged\": system status is \"Merged (System)\"; the merged child uses it",
      d4CustomMerged.status === 201 && sys4After.length === 1 && sys4After[0].name === "Merged (System)" && (await prisma.ticket.findUniqueOrThrow({ where: { id: M2.id } })).statusId === sys4After[0].id);
    check("11r. The custom \"Merged\" status and its ticket are untouched (same row, still open, not system, ticket unmerged)",
      JSON.stringify(d4CustomAfter) === JSON.stringify(d4CustomBefore) && d4CustomAfter.systemKey === null && d4CustomAfter.isClosed === false
      && (await prisma.ticket.findUniqueOrThrow({ where: { id: onCustom.id } })).statusId === d4CustomAfter.id && (await prisma.ticket.findUniqueOrThrow({ where: { id: onCustom.id } })).mergedIntoId === null);

    console.log("\n=== 12. Read-only merged child across every mutation route (Administrator) ===\n");
    as(admin);
    const ro = (r: { status: number; body: any }) => r.status === 409 && r.body?.code === "ticket_merged_read_only";
    check("12a. PATCH /api/tickets/[id] (priority) → 409", ro(await res(await ticketRoute.PATCH(json({ priorityId: prios[2]?.id }, "PATCH"), p(T2.id)))));
    check("12b. PATCH status (reopen) → 409", ro(await res(await statusRoute.PATCH(json({ statusId: open1.id }, "PATCH"), p(T2.id)))));
    check("12c. PATCH assign → 409", ro(await res(await assignRoute.PATCH(json({ assignedAgentId: null }, "PATCH"), p(T2.id)))));
    check("12d. POST reply → 409", ro(await res(await replyRoute.POST(json({ body: "hello" }), p(T2.id)))));
    check("12e. POST internal note → 409", ro(await res(await replyRoute.POST(json({ body: "note", isInternal: true, direction: "INTERNAL_NOTE" }), p(T2.id)))));
    if (cancelReason) check("12f. POST cancel → 409", ro(await res(await cancelRoute.POST(json({ cancelReasonId: cancelReason.id }), p(T2.id)))));
    check("12g. PATCH department → 409", ro(await res(await deptRoute.PATCH(json({ departmentId: D2.id }, "PATCH"), p(T2.id)))));
    check("12h. PATCH resolution-time → 409", ro(await res(await rtRoute.PATCH(json({ resolutionTimeMinutes: 30 }, "PATCH"), p(T2.id)))));
    const fd = new FormData();
    fd.append("file", new File(["x"], "x.txt", { type: "text/plain" }));
    check("12i. POST attachment → 409", ro(await res(await attRoute.POST(new NextRequest("http://localhost/x", { method: "POST", body: fd }), p(T2.id)))));
    as(r2);
    check("12j. The child's own requester cannot reply either → 409", ro(await res(await replyRoute.POST(json({ body: "hello" }), p(T2.id)))));
    as(admin);
    const del1 = await res(await ticketRoute.DELETE(json(undefined, "DELETE"), p(T2.id)));
    const del2 = await res(await ticketRoute.DELETE(json(undefined, "DELETE"), p(T1.id)));
    check("12k. DELETE a merged child or a parent → 409 merge_relationship_protected", del1.status === 409 && del1.body.code === "merge_relationship_protected" && del2.status === 409 && del2.body.code === "merge_relationship_protected");
    const mv = await res(await deptRoute.PATCH(json({ departmentId: D2.id }, "PATCH"), p(T1.id)));
    check("12l. Department transfer of a parent with children → 409 merge_relationship_protected", mv.status === 409 && mv.body.code === "merge_relationship_protected");
    check("12m. Child still intact after every attempt", (await prisma.ticket.findUniqueOrThrow({ where: { id: T2.id } })).statusId === merged1.id && (await prisma.ticketMessage.count({ where: { ticketId: T2.id } })) === 2);

    console.log("\n=== 13. Merged status cannot be applied manually / administered unsafely ===\n");
    const s13a = await res(await statusRoute.PATCH(json({ statusId: merged1.id }, "PATCH"), p(T5.id)));
    check("13a. Status route with the Merged status → 400 system_status_not_assignable", s13a.status === 400 && s13a.body.code === "system_status_not_assignable");
    const s13b = await res(await ticketRoute.PATCH(json({ statusId: merged1.id }, "PATCH"), p(T5.id)));
    check("13b. Generic PATCH with the Merged status → 400", s13b.status === 400 && s13b.body.code === "system_status_not_assignable");
    const a13c = await res(await adminStatusRoute.PATCH(json({ id: merged1.id, isActive: false }, "PATCH")));
    check("13c. Admin API: deactivate system status → 409 system_item_locked", a13c.status === 409 && a13c.body.code === "system_item_locked");
    const a13d = await res(await adminStatusRoute.PATCH(json({ id: merged1.id, isClosed: false }, "PATCH")));
    check("13d. Admin API: un-close system status → 409", a13d.status === 409);
    const a13e = await adminStatusRoute.DELETE(new NextRequest(`http://localhost/api/admin/statuses?id=${merged1.id}`, { method: "DELETE" }));
    check("13e. Admin API: delete system status → 409", a13e.status === 409);
    const a13f = await res(await adminStatusRoute.PATCH(json({ id: merged1.id, color: "#7C3AED" }, "PATCH")));
    await prisma.ticketStatus.update({ where: { id: merged1.id }, data: { color: "#8B5CF6" } });
    check("13f. Admin API: cosmetic edit (colour) still allowed", a13f.status === 200);

    console.log("\n=== 14. Parent lifecycle propagation ===\n");
    sent.length = 0;
    const l1 = await res(await statusRoute.PATCH(json({ statusId: inProgress1.id }, "PATCH"), p(T1.id)));
    check("14a. Parent → In Progress → 200", l1.status === 200);
    await runAfter();
    check("14b. In Progress: child requesters (r2, r3) and the parent requester (r1) notified once each", sent.filter((m) => m.to === r2.email).length === 1 && sent.filter((m) => m.to === r3.email).length === 1 && sent.filter((m) => m.to === r1.email).length === 1, JSON.stringify(sent.map((s) => [s.to, s.subject])));
    check("14c. No child comment for In Progress (notification only)", (await prisma.ticketMessage.count({ where: { ticketId: T3.id, authorId: null } })) === 1);
    sent.length = 0;
    const l2 = await res(await statusRoute.PATCH(json({ statusId: resolved1.id }, "PATCH"), p(T1.id)));
    await runAfter();
    const c3 = await prisma.ticket.findUniqueOrThrow({ where: { id: T3.id }, include: { status: true } });
    check("14d. Parent resolved: children stay Merged, no closedAt fabricated", l2.status === 200 && c3.status.systemKey === "MERGED" && c3.closedAt === null);
    const c3msgs = await prisma.ticketMessage.findMany({ where: { ticketId: T3.id, authorId: null }, orderBy: { createdAt: "asc" } });
    check("14e. Each child got one public system update + PARENT_LIFECYCLE_UPDATE history", c3msgs.length === 2 && !c3msgs[1].isInternal && /has now been resolved/.test(c3msgs[1].body) && (await prisma.ticketHistory.count({ where: { ticketId: T3.id, type: "PARENT_LIFECYCLE_UPDATE" } })) === 1);
    const res3 = sent.find((m) => m.to === r3.email);
    check("14f. Resolution email: required subject + wording", res3?.subject === `Ticket ${formatTicketNumber(T3.ticketNumber)} — Your issue has been resolved` && !!res3?.html.includes(`was previously merged with ticket ${formatTicketNumber(T1.ticketNumber)}. We are pleased to inform you that the related issue has now been resolved.`), res3?.subject);
    sent.length = 0;
    const l3 = await res(await statusRoute.PATCH(json({ statusId: closed1.id }, "PATCH"), p(T1.id)));
    await runAfter();
    const closedToR1 = sent.filter((m) => m.to === r1.email);
    check("14g. Parent closed: children notified; parent requester gets ONLY the existing close email (no duplicate)", l3.status === 200 && sent.some((m) => m.to === r3.email && /has been closed/.test(m.subject)) && closedToR1.length === 1 && /Ticket closed/.test(closedToR1[0].subject), JSON.stringify(sent.map((s) => [s.to, s.subject])));
    sent.length = 0;
    const l4 = await res(await statusRoute.PATCH(json({ statusId: open1.id }, "PATCH"), p(T1.id)));
    await runAfter();
    check("14h. Parent reopened: child requesters notified, children still Merged", l4.status === 200 && sent.some((m) => m.to === r2.email && /reopened/.test(m.subject)) && (await prisma.ticket.findUniqueOrThrow({ where: { id: T2.id } })).statusId === merged1.id);
    if (cancelReason) {
      sent.length = 0;
      const PC = await mkTicket("Cancel parent", r1.id);
      const PCc = await mkTicket("Cancel child", r3.id);
      await merge(PC.id, [PCc.id]);
      await runAfter();
      sent.length = 0;
      as(r1);
      const l5 = await res(await cancelRoute.POST(json({ cancelReasonId: cancelReason.id }), p(PC.id)));
      await runAfter();
      check("14i. Parent cancelled by its requester: child requester notified + child system update", l5.status === 200 && sent.some((m) => m.to === r3.email && /cancelled/.test(m.subject)) && (await prisma.ticketHistory.count({ where: { ticketId: PCc.id, type: "PARENT_LIFECYCLE_UPDATE" } })) === 1, JSON.stringify(sent.map((s) => [s.to, s.subject])));
      as(admin);
    }

    console.log("\n=== 15. Public replies, internal notes and privacy ===\n");
    const beforeR2 = await prisma.notification.count({ where: { userId: r2.id } });
    const beforeR3 = await prisma.notification.count({ where: { userId: r3.id } });
    as(agent);
    await res(await replyRoute.POST(json({ body: `${T} SECRET internal detail`, isInternal: true, direction: "INTERNAL_NOTE" }), p(T1.id)));
    await runAfter();
    check("15a. Internal note on the parent never notifies child requesters", (await prisma.notification.count({ where: { userId: r2.id } })) === beforeR2 && (await prisma.notification.count({ where: { userId: r3.id } })) === beforeR3);
    await res(await replyRoute.POST(json({ body: `${T} confidential public reply text` }), p(T1.id)));
    await runAfter();
    const n2 = await prisma.notification.findFirst({ where: { userId: r2.id }, orderBy: { createdAt: "desc" } });
    check("15b. Public reply: child requester gets a SAFE generic update (no reply content), linked to their own ticket", !!n2 && /New update/.test(n2.title) && !(n2.body ?? "").includes("confidential") && n2.link === `/tickets/${T2.id}`);
    const viewR1 = await mergeSvc.getVisibleMergedChildren({ userId: r1.id, role: Role.USER }, T1.id);
    check("15c. Parent requester sees only their OWN merged child (T4), never other requesters' tickets", viewR1.length === 1 && viewR1[0].id === T4.id);
    const viewAgent = await mergeSvc.getVisibleMergedChildren({ userId: agent.id, role: Role.USER }, T1.id);
    check("15d. Department agent sees all merged children", viewAgent.length === 3);
    const parentForR2 = await mergeSvc.getMergedParentSummary({ userId: r2.id, role: Role.USER }, T1.id);
    check("15e. Child requester without parent access: number + status only, no subject/link", !!parentForR2 && parentForR2.canAccess === false && parentForR2.id === null && parentForR2.title === null && parentForR2.ticketNumber === T1.ticketNumber && !!parentForR2.status.name);

    console.log("\n=== 16. Delivery failure handling ===\n");
    as(admin);
    failMail = true;
    const r16 = await merge(T14.id, [T5.id]);
    await runAfter();
    failMail = false;
    const failedLogs = await prisma.emailNotificationLog.count({ where: { ticketId: { in: [T14.id, T5.id] }, type: "MERGE_UPDATE", status: "FAILED" } });
    check("16a. Graph outage: merge still 200 and committed; email logged FAILED; in-app still delivered", r16.status === 200 && (await prisma.ticket.findUniqueOrThrow({ where: { id: T5.id } })).mergedIntoId === T14.id && failedLogs >= 1 && (await prisma.notification.count({ where: { userId: r2.id, link: `/tickets/${T5.id}` } })) === 1);

    console.log("\n=== 17. Reporting ===\n");
    const closedKpi = await prisma.ticket.count({ where: { AND: [{ id: { in: ids.tickets } }, buildTicketStatusGroupCondition("closed")!] } });
    const closedOrCancelled = await prisma.ticket.count({ where: { id: { in: ids.tickets }, OR: [{ status: { isClosed: true } }, { cancelReasonId: { not: null } }] } });
    const mergedCount = await prisma.ticket.count({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } });
    check("17a. Closed KPI = closed-or-cancelled minus merged children (not independently closed)", closedKpi === closedOrCancelled - mergedCount && mergedCount > 0, `${closedKpi} vs ${closedOrCancelled}-${mergedCount}`);
    // Dashboard card vs destination list: render the real pages (Admin, D1).
    as(admin);
    const { default: ClosedTicketsPage } = await import("@/app/(main)/tickets/closed/page");
    const { default: AllTicketsPage } = await import("@/app/(main)/tickets/page");
    const { TicketTable } = await import("@/components/tickets/ticket-table");
    const { TicketFilters } = await import("@/components/tickets/ticket-filters");
    const findByType = (node: any, type: any, out: any[] = []): any[] => {
      if (node == null || typeof node !== "object") return out;
      if (node.type === type) out.push(node);
      const ch = node.props?.children;
      if (Array.isArray(ch)) for (const c of ch) findByType(c, type, out);
      else if (ch) findByType(ch, type, out);
      return out;
    };
    const renderList = async (Page: any, params: Record<string, string>) => {
      const el = await Page({ searchParams: Promise.resolve({ departmentId: D1.id, search: T, pageSize: "100", ...params }) });
      const [table] = findByType(el, TicketTable);
      const [filters] = findByType(el, TicketFilters);
      return { ids: new Set<string>((table?.props.tickets ?? []).map((t: any) => t.id)), total: table?.props.pagination?.totalCount as number, statusNames: (filters?.props.options?.statuses ?? []).map((o: any) => o.name) as string[] };
    };
    const closedPage = await renderList(ClosedTicketsPage, {});
    const kpiD1 = await prisma.ticket.findMany({ where: { AND: [{ id: { in: ids.tickets }, departmentId: D1.id }, buildTicketStatusGroupCondition("closed")!] }, select: { id: true } });
    check("17e. Dashboard Closed card population == /tickets/closed population (same tickets, same count)", closedPage.total === kpiD1.length && kpiD1.every((t) => closedPage.ids.has(t.id)), `page=${closedPage.total} kpi=${kpiD1.length}`);
    check("17f. /tickets/closed lists no merged child and does not offer the Merged status filter", ![T2.id, T3.id, T4.id].some((id) => closedPage.ids.has(id)) && !closedPage.statusNames.includes("Merged"), JSON.stringify(closedPage.statusNames));
    const allStatuses = await renderList(AllTicketsPage, { status: "all", statusId: merged1.id });
    check("17g. Merged children remain reachable: All Tickets, All statuses + Merged status filter lists them", [T2.id, T3.id, T4.id].every((id) => allStatuses.ids.has(id)) && allStatuses.statusNames.includes("Merged"), JSON.stringify(allStatuses.statusNames));
    check("17h. A cancelled ticket whose status stayed non-closed is consistently in BOTH the Closed card and the Closed page", kpiD1.some((t) => t.id === T8.id) && closedPage.ids.has(T8.id));
    as(agent);
    const activeQueue = await prisma.ticket.count({ where: { id: { in: ids.tickets }, cancelReasonId: null, status: { isClosed: false }, mergedIntoId: { not: null } } });
    check("17b. Merged children are excluded from the active queue condition (isClosed status)", activeQueue === 0);
    const mergedFilter = await prisma.ticket.count({ where: { id: { in: ids.tickets }, statusId: merged1.id } });
    check("17c. Merged is a real per-department status usable as a filter", mergedFilter === (await prisma.ticket.count({ where: { id: { in: ids.tickets }, departmentId: D1.id, mergedIntoId: { not: null } } })));
    check("17d. Merged children keep their requester (My Tickets) — no closedAt / resolution time written", (await prisma.ticket.count({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null }, OR: [{ closedAt: { not: null } }, { resolutionTimeMinutes: { not: null } }] } })) === 0);

    console.log("\n=== 18. Lifecycle classification (pure) ===\n");
    const S = (name: string, isClosed = false) => ({ name, isClosed });
    check("18a. Classification follows existing lifecycle semantics", notif.classifyParentLifecycle(S("Open"), S("In Progress")) === "IN_PROGRESS" && notif.classifyParentLifecycle(S("Open"), S("On Hold")) === "ON_HOLD" && notif.classifyParentLifecycle(S("In Progress"), S("Resolved")) === "RESOLVED" && notif.classifyParentLifecycle(S("Resolved"), S("Closed", true)) === "CLOSED" && notif.classifyParentLifecycle(S("Closed", true), S("Open")) === "REOPENED" && notif.classifyParentLifecycle(S("Open"), S("Cancelled", true)) === "CANCELLED" && notif.classifyParentLifecycle(S("Open"), S("Pending User")) === null);

    console.log("\n=== 19. Notification event/channel matrix (email · in-app · push, per recipient) ===\n");
    // Recipients: A owns the parent AND one child; B owns one child; N owns
    // one child but has a non-notifiable (no-reply) address; the operator is
    // the actor. Every event goes through the real routes.
    const nA = await mkUser("mx-a");
    const nB = await mkUser("mx-b");
    const nN = await prisma.user.create({ data: { email: `noreply@tmrg-${RUN}.test`, name: `${T} mx-noreply`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(nN.id);
    const onHold1 = await prisma.ticketStatus.create({ data: { name: `${T} On Hold`, color: "#999999", departmentId: D1.id, order: 50 } });
    const MP = await mkTicket("MX parent", nA.id);
    const MC1 = await mkTicket("MX child B", nB.id);
    const MC2 = await mkTicket("MX child A", nA.id);
    const MC3 = await mkTicket("MX child N", nN.id);
    const who: Record<string, string> = { [nA.id]: "A (parent+child)", [nB.id]: "B (child)", [nN.id]: "N (child, no-reply email)", [agent.id]: "operator" };
    const recipients = [nA, nB, nN, agent];
    const matrix: Array<{ event: string; row: Record<string, string> }> = [];
    const capture = async (event: string, act: () => Promise<unknown>) => {
      await runAfter();
      sent.length = 0;
      pushCalls.length = 0;
      const since = new Date();
      await act();
      await runAfter();
      const result: Record<string, { email: number; inapp: number; push: number; links: string[]; bodies: string[]; subjects: string[] }> = {};
      for (const u of recipients) {
        const notes = await prisma.notification.findMany({ where: { userId: u.id, createdAt: { gte: since } } });
        result[u.id] = {
          email: sent.filter((m) => m.to === u.email).length,
          subjects: sent.filter((m) => m.to === u.email).map((m) => m.subject),
          inapp: notes.length,
          push: pushCalls.filter((c) => c.userId === u.id).length,
          links: notes.map((n) => n.link ?? ""),
          bodies: [...notes.map((n) => `${n.title} ${n.body}`), ...sent.filter((m) => m.to === u.email).map((m) => m.html)],
        };
      }
      matrix.push({ event, row: Object.fromEntries(recipients.map((u) => [who[u.id], `${result[u.id].email}·${result[u.id].inapp}·${result[u.id].push}`])) });
      return result;
    };
    const st = (id: string, statusId: string) => statusRoute.PATCH(json({ statusId }, "PATCH"), p(id));
    as(agent);

    const mMerge = await capture("Merge completed", () => merge(MP.id, [MC1.id, MC2.id, MC3.id]));
    check("19a. Merge: A one email+in-app+push (combined, names their child, links the parent); B email+in-app+push linking their own child; N in-app+push only (no-reply email SKIPPED); operator nothing",
      mMerge[nA.id].email === 1 && mMerge[nA.id].inapp === 1 && mMerge[nA.id].push === 1 && mMerge[nA.id].links[0] === `/tickets/${MP.id}` && mMerge[nA.id].bodies.some((b) => b.includes(formatTicketNumber(MC2.ticketNumber))) &&
      mMerge[nB.id].email === 1 && mMerge[nB.id].inapp === 1 && mMerge[nB.id].push === 1 && mMerge[nB.id].links[0] === `/tickets/${MC1.id}` &&
      mMerge[nN.id].email === 0 && mMerge[nN.id].inapp === 1 && mMerge[nN.id].push === 1 && mMerge[nN.id].links[0] === `/tickets/${MC3.id}` &&
      mMerge[agent.id].email + mMerge[agent.id].inapp + mMerge[agent.id].push === 0, JSON.stringify(matrix[matrix.length - 1]));
    check("19b. No-reply address: email claim recorded SKIPPED (existing isNotifiableEmail guard)", (await prisma.emailNotificationLog.count({ where: { recipientEmail: nN.email, type: "MERGE_UPDATE", status: "SKIPPED" } })) === 1);

    const lifecycleAllThree = (r: Awaited<ReturnType<typeof capture>>) =>
      r[nA.id].email === 1 && r[nA.id].inapp === 1 && r[nA.id].push === 1 && r[nA.id].links[0] === `/tickets/${MP.id}` &&
      r[nB.id].email === 1 && r[nB.id].inapp === 1 && r[nB.id].push === 1 && r[nB.id].links[0] === `/tickets/${MC1.id}` &&
      r[nN.id].email === 0 && r[nN.id].inapp === 1 && r[nN.id].push === 1 &&
      r[agent.id].email + r[agent.id].inapp + r[agent.id].push === 0;
    const mIP = await capture("Parent → In Progress", () => st(MP.id, inProgress1.id));
    check("19c. In Progress: A (once), B, N notified on every applicable channel; operator nothing", lifecycleAllThree(mIP), JSON.stringify(matrix[matrix.length - 1]));
    const mOH = await capture("Parent → On Hold", () => st(MP.id, onHold1.id));
    check("19d. On Hold: same channels", lifecycleAllThree(mOH), JSON.stringify(matrix[matrix.length - 1]));
    const mRes = await capture("Parent → Resolved", () => st(MP.id, resolved1.id));
    check("19e. Resolved: same channels; B's email uses the resolution wording", lifecycleAllThree(mRes) && mRes[nB.id].subjects[0]?.includes("Your issue has been resolved"), JSON.stringify(matrix[matrix.length - 1]));
    const mRe1 = await capture("Parent Resolved → Open (reopened)", () => st(MP.id, open1.id));
    check("19f. Reopened (from Resolved): same channels", lifecycleAllThree(mRe1), JSON.stringify(matrix[matrix.length - 1]));

    const REPLY_SECRET = `${T}-public-reply-content`;
    const NOTE_SECRET = `${T}-internal-note-content`;
    const mReply = await capture("Public reply on parent", () => replyRoute.POST(json({ body: REPLY_SECRET }), p(MP.id)));
    check("19g. Public reply: B and N get a generic in-app+push update (no email), linking their own child; A gets only the EXISTING reply notification (no extra merge one)",
      mReply[nB.id].email === 0 && mReply[nB.id].inapp === 1 && mReply[nB.id].push === 1 && mReply[nB.id].links[0] === `/tickets/${MC1.id}` &&
      mReply[nN.id].email === 0 && mReply[nN.id].inapp === 1 && mReply[nN.id].push === 1 &&
      mReply[nA.id].inapp === 1 && (await prisma.pushNotificationLog.count({ where: { userId: nA.id, type: "MERGE_UPDATE", eventKey: { startsWith: "ticket-merge-reply:" } } })) === 0,
      JSON.stringify(matrix[matrix.length - 1]));
    check("19h. Public reply content never reaches child requesters", ![...mReply[nB.id].bodies, ...mReply[nN.id].bodies].some((b) => b.includes(REPLY_SECRET)));
    const mNote = await capture("Internal note on parent", () => replyRoute.POST(json({ body: NOTE_SECRET, isInternal: true, direction: "INTERNAL_NOTE" }), p(MP.id)));
    check("19i. Internal note: nobody is notified on any channel; content never leaks", recipients.every((u) => mNote[u.id].email + mNote[u.id].inapp + mNote[u.id].push === 0) && !Object.values(mNote).some((r) => r.bodies.some((b) => b.includes(NOTE_SECRET))));

    const mClosed = await capture("Parent → Closed", () => st(MP.id, closed1.id));
    check("19j. Closed: B and N via the merge lifecycle channels; A gets exactly ONE email + ONE in-app (the existing close notifications — not duplicated)",
      mClosed[nA.id].email === 1 && mClosed[nA.id].inapp === 1 && /closed/i.test(mClosed[nA.id].subjects[0] ?? "") && !(mClosed[nA.id].subjects[0] ?? "").includes("Your issue has been closed") &&
      mClosed[nB.id].email === 1 && mClosed[nB.id].inapp === 1 && mClosed[nB.id].push === 1 && mClosed[nB.id].subjects[0]?.includes("Your issue has been closed") &&
      mClosed[nN.id].email === 0 && mClosed[nN.id].inapp === 1 && mClosed[nN.id].push === 1, JSON.stringify(matrix[matrix.length - 1]));
    const mRe2 = await capture("Parent Closed → Open (reopened)", () => st(MP.id, open1.id));
    check("19k. Reopened (from Closed): A, B, N notified", lifecycleAllThree(mRe2), JSON.stringify(matrix[matrix.length - 1]));
    if (cancelReason) {
      as(admin); // cancel is Admin-or-requester only (existing rule); Admin is not a recipient here
      const mCan = await capture("Parent cancelled", () => cancelRoute.POST(json({ cancelReasonId: cancelReason.id }), p(MP.id)));
      as(agent);
      check("19l. Cancelled: B and N via merge lifecycle channels; A exactly one email + one in-app (existing close/cancel notifications)",
        mCan[nA.id].email === 1 && mCan[nA.id].inapp === 1 &&
        mCan[nB.id].email === 1 && mCan[nB.id].inapp === 1 && mCan[nB.id].push === 1 && mCan[nB.id].subjects[0]?.includes("cancelled") &&
        mCan[nN.id].email === 0 && mCan[nN.id].inapp === 1 && mCan[nN.id].push === 1, JSON.stringify(matrix[matrix.length - 1]));
    }
    // Actor exclusion: the requester of the parent AND a child closes the
    // parent themselves. Existing convention (close notifications): the actor
    // still gets the close email, never their own in-app/push; other
    // recipients are unaffected; one notification per logical event/channel.
    const AP = await mkTicket("MX actor parent", nA.id);
    const AC1 = await mkTicket("MX actor child B", nB.id);
    const AC2 = await mkTicket("MX actor child A", nA.id);
    as(agent);
    await capture("Merge (actor group)", () => merge(AP.id, [AC1.id, AC2.id]));
    as(nA);
    const mSelf = await capture("Parent → Closed BY its requester A", () => st(AP.id, closed1.id));
    as(agent);
    check("19m. Requester A (parent+child) closes the parent: A gets exactly ONE email and NO in-app/push (actor exclusion); B email+in-app+push once",
      mSelf[nA.id].email === 1 && mSelf[nA.id].inapp === 0 && mSelf[nA.id].push === 0 &&
      mSelf[nB.id].email === 1 && mSelf[nB.id].inapp === 1 && mSelf[nB.id].push === 1, JSON.stringify(matrix[matrix.length - 1]));
    console.log("\n  Observed matrix (email·in-app·push):");
    for (const m of matrix) console.log(`    ${m.event.padEnd(34)} ${Object.entries(m.row).map(([k, v]) => `${k}=${v}`).join("  ")}`);

    console.log("\n=== 20. Notification recovery and deduplication ===\n");
    // Re-dispatching an already-delivered event never re-sends.
    const redo = await capture("Re-dispatch of a delivered event", async () => {
      await notif.notifyMergeCompleted({ parentId: MP.id, childIds: [MC1.id, MC2.id, MC3.id], mergedAt: (await prisma.ticket.findUniqueOrThrow({ where: { id: MC1.id } })).mergedAt!, actorId: agent.id });
    });
    check("20a. Re-dispatching the merge notification delivers nothing new (eventKey claims)", recipients.every((u) => redo[u.id].email + redo[u.id].inapp + redo[u.id].push === 0));
    // In-app write failure for B (injected by a temporary trigger): the claim
    // is released, a later retry of the SAME event delivers it exactly once,
    // and the email (already sent) is never duplicated.
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION "tmrg_nfail_${RUN}"() RETURNS trigger AS $$ BEGIN IF NEW."userId" = '${nB.id}' THEN RAISE EXCEPTION 'tmrg injected in-app failure'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER "tmrg_nfail_${RUN}" BEFORE INSERT ON "Notification" FOR EACH ROW EXECUTE FUNCTION "tmrg_nfail_${RUN}"()`);
    let first: Awaited<ReturnType<typeof capture>>;
    try {
      first = await capture("Lifecycle with B's in-app write failing", () => notif.notifyParentLifecycle({ parentId: MP.id, event: "IN_PROGRESS", instanceKey: `recovery-${RUN}`, actorId: agent.id }));
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "tmrg_nfail_${RUN}" ON "Notification"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "tmrg_nfail_${RUN}"()`);
    }
    const bKey = `ticket-merge-lifecycle:${MP.id}:IN_PROGRESS:recovery-${RUN}:${nB.id}`;
    check("20b. In-app failure: B gets no in-app, its claim is released (retryable); B's email still sent; others unaffected", first[nB.id].inapp === 0 && first[nB.id].email === 1 && (await prisma.pushNotificationLog.count({ where: { eventKey: `${bKey}:inapp` } })) === 0 && first[nA.id].inapp === 1);
    const retry = await capture("Retry of the same event", () => notif.notifyParentLifecycle({ parentId: MP.id, event: "IN_PROGRESS", instanceKey: `recovery-${RUN}`, actorId: agent.id }));
    check("20c. Retry delivers B's in-app exactly once; no email re-sent to anyone; A not re-notified", retry[nB.id].inapp === 1 && retry[nB.id].email === 0 && retry[nA.id].inapp === 0 && retry[nA.id].email === 0);
    const failedEmail = await prisma.emailNotificationLog.count({ where: { type: "MERGE_UPDATE", status: "FAILED" } });
    check("20d. Email failures stay durably recorded FAILED with the error (existing infrastructure has no automatic email retry)", failedEmail >= 1);
    afterCallbacks.splice(0);
  } finally {
    afterCallbacks.splice(0);
    // Children first (FK RESTRICT on the parent).
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.emailNotificationLog.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.pushNotificationLog.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.error("cleanup children", e.message));
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } }).catch((e) => console.error("cleanup tickets", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    const roleKeys = (await prisma.customRole.findMany({ where: { id: { in: ids.roles } }, select: { key: true } })).map((r) => r.key);
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } }).catch((e) => console.error("cleanup roles", e.message));
    for (const t of ["ticketCategory", "slaPolicy", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      if (t === "slaPolicy") { await (prisma as any).slaPolicy?.deleteMany({ where: { priority: { departmentId: { in: ids.depts } } } }).catch(() => {}); continue; }
      await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.ticket.count({ where: { id: { in: ids.tickets } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.customRole.count({ where: { id: { in: ids.roles } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
