/**
 * Ticket visibility tier consistency: the list scope (buildTicketListWhere),
 * the single-ticket gate (canViewTicket — detail page, GET /api/tickets/[id],
 * attachments, mentions, merge) and the merge read paths must agree, per
 * ticket, for every persona.
 *
 * Regression for the reported defect: canViewTicket decided full-view vs
 * own-only by the DepartmentRole ENUM only (role !== REQUESTER) while the
 * list decides it by the EFFECTIVE permission ticket.view.all (custom role
 * authoritative — splitTicketViewScope). A REQUESTER-enum member whose
 * custom role holds ticket.view.all therefore saw tickets in the list but
 * got 403 on the detail, and a non-REQUESTER (e.g. VIEWER) member whose
 * custom role lacks ticket.view.all was listed own-only but could open any
 * department ticket by URL.
 *
 * OWNER DECISION (Option B, list-based access): the list rules are
 * authoritative for read access — ticket.view.all on the effective role
 * decides the tier, never the base DepartmentRole enum.
 *
 * Usage:
 *   node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *     --experimental-test-module-mocks --import tsx scripts/test-ticket-view-tier-consistency.ts
 */
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

const RUN = Date.now();
const T = `TVTC${RUN}`;

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, RoleScope } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { membershipFixture } = await import("./membership-test-fixture");
  const { buildTicketListWhere, canViewTicket } = await import("@/lib/services/department-scope-service");
  const detailRoute = await import("@/app/api/tickets/[id]/route");
  const mergeSvc = await import("@/lib/services/ticket-merge-service");

  const ids = { users: [] as string[], depts: [] as string[], roles: [] as string[], tickets: [] as string[] };
  try {
    const mkUser = async (key: string) => {
      const u = await prisma.user.create({ data: { email: `tvtc-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      ids.users.push(u.id);
      return u;
    };
    const mkRole = async (key: string, perms: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `TVTC_${key}_${RUN}`, name: `${T} ${key}`, scope: RoleScope.DEPARTMENT, isActive: true } });
      ids.roles.push(r.id);
      for (const k of perms) {
        const p = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
        await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: p.id } });
      }
      return r;
    };
    const D = await createDepartment({ name: `${T} Dept`, slug: `tvtc-${RUN}` });
    ids.depts.push(D.id);
    const roleViewAll = await mkRole("VIEWALL", ["ticket.view", "ticket.view.all", "ticket.create", "ticket.reply", "ticket.changeStatus", "ticket.merge"]);
    const roleViewOwn = await mkRole("VIEWOWN", ["ticket.view", "ticket.create", "ticket.reply"]);

    const member = (userId: string, role: any, customRoleId: string | null) =>
      membershipFixture.create({ data: { userId, departmentId: D.id, role, customRoleId, source: MembershipSource.MANUAL, isActive: true } });
    const reqViewAll = await mkUser("requester-enum-viewall");
    await member(reqViewAll.id, DepartmentRole.REQUESTER, roleViewAll.id);
    const viewerOwn = await mkUser("viewer-enum-viewown");
    await member(viewerOwn.id, DepartmentRole.VIEWER, roleViewOwn.id);
    const plainReq = await mkUser("builtin-requester");
    await member(plainReq.id, DepartmentRole.REQUESTER, null);
    const plainViewer = await mkUser("builtin-viewer");
    await member(plainViewer.id, DepartmentRole.VIEWER, null);
    const other = await mkUser("other-requester");

    const open = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D.id, name: "Open", systemKey: null } });
    const mk = async (title: string, requesterId: string, extra: Record<string, unknown> = {}) => {
      const t = await prisma.ticket.create({ data: { title: `${T} ${title}`, description: "fixture", departmentId: D.id, statusId: open.id, requesterId, ...extra } });
      ids.tickets.push(t.id);
      return t;
    };
    const tOther = await mk("someone else's", other.id);
    const tShared = await mk("someone else's, shared with department", other.id, { shareWithDepartment: true });
    const tOwnViewerOwn = await mk("viewer-own's own", viewerOwn.id);
    const tOwnPlainReq = await mk("plain requester's own", plainReq.id);
    const tOwnReqViewAll = await mk("requester-viewall's own", reqViewAll.id);
    const tickets = [tOther, tShared, tOwnViewerOwn, tOwnPlainReq, tOwnReqViewAll];

    const listed = async (userId: string) => {
      const scope = await buildTicketListWhere(userId, Role.USER, D.id);
      if ("denied" in scope) return new Set<string>();
      return new Set((await prisma.ticket.findMany({ where: { AND: [scope, { id: { in: ids.tickets } }] }, select: { id: true } })).map((t) => t.id));
    };
    const detailStatus = async (userId: string, ticketId: string) => {
      currentSession = { user: { id: userId, role: Role.USER, customRoleId: null } };
      const r = await detailRoute.GET(new NextRequest(`http://localhost/api/tickets/${ticketId}`), { params: Promise.resolve({ id: ticketId }) });
      return r.status;
    };

    const personas = [
      { label: "REQUESTER enum + custom role WITH ticket.view.all", user: reqViewAll, expectAll: true },
      { label: "VIEWER enum + custom role WITHOUT ticket.view.all", user: viewerOwn, expectAll: false },
      { label: "built-in REQUESTER (own-only)", user: plainReq, expectAll: false },
      { label: "built-in VIEWER (full view)", user: plainViewer, expectAll: true },
    ];

    console.log("\n=== 1. List scope = canViewTicket = GET /api/tickets/[id], per ticket ===\n");
    for (const p of personas) {
      const inList = await listed(p.user.id);
      const mismatches: string[] = [];
      for (const t of tickets) {
        const gate = await canViewTicket(p.user.id, Role.USER, t);
        const status = await detailStatus(p.user.id, t.id);
        const l = inList.has(t.id);
        if (!(l === gate && gate === (status === 200))) mismatches.push(`${t.title}: list=${l} gate=${gate} GET=${status}`);
      }
      check(`1. ${p.label}: list, detail gate and API agree on every ticket`, mismatches.length === 0, mismatches.join(" | "));
      const seesOthers = inList.has(tOther.id);
      check(`   …and the tier is the expected one (${p.expectAll ? "full view" : "own-only + shared"})`, seesOthers === p.expectAll && inList.has(tShared.id));
    }

    console.log("\n=== 2. Specific regressions ===\n");
    check("2a. REQUESTER-enum member whose custom role holds ticket.view.all can open a colleague's ticket (was 403)", (await detailStatus(reqViewAll.id, tOther.id)) === 200);
    check("2b. VIEWER-enum member whose custom role lacks ticket.view.all can NOT open a colleague's ticket by URL (was 200)", (await detailStatus(viewerOwn.id, tOther.id)) === 403);
    check("2c. …but still opens their own ticket and a department-shared ticket", (await detailStatus(viewerOwn.id, tOwnViewerOwn.id)) === 200 && (await detailStatus(viewerOwn.id, tShared.id)) === 200);
    check("2d. Built-in REQUESTER unchanged: own + shared yes, colleague's no", (await detailStatus(plainReq.id, tOwnPlainReq.id)) === 200 && (await detailStatus(plainReq.id, tShared.id)) === 200 && (await detailStatus(plainReq.id, tOther.id)) === 403);
    check("2e. Built-in VIEWER unchanged: full department view", (await detailStatus(plainViewer.id, tOther.id)) === 200);

    console.log("\n=== 3. Merge relationships add no inconsistency ===\n");
    const P = await mk("merge parent", other.id);
    const C1 = await mk("merge child (other)", other.id);
    const C2 = await mk("merge child (viewer-own's)", viewerOwn.id);
    const actor = { userId: reqViewAll.id, role: Role.USER, customRoleId: null };
    const merged = await mergeSvc.mergeTickets(actor, { parentTicketId: P.id, childTicketIds: [C1.id, C2.id] }).then(() => true).catch((e) => String(e?.code ?? e));
    check("3a. REQUESTER-enum member with custom view.all + merge + changeStatus can merge (merge uses the same gate)", merged === true, String(merged));
    for (const p of personas) {
      const visible = new Set((await mergeSvc.getVisibleMergedChildren({ userId: p.user.id, role: Role.USER }, P.id)).map((c) => c.id));
      const scope = await buildTicketListWhere(p.user.id, Role.USER, D.id);
      const listedChildren = "denied" in scope ? new Set<string>() : new Set((await prisma.ticket.findMany({ where: { AND: [scope, { mergedIntoId: P.id }] }, select: { id: true } })).map((t) => t.id));
      const summary = await mergeSvc.getMergedParentSummary({ userId: p.user.id, role: Role.USER }, P.id);
      const same = visible.size === listedChildren.size && [...visible].every((v) => listedChildren.has(v));
      const parentListed = (await listed(p.user.id)).has(P.id);
      check(`3b. ${p.label}: Merged Tickets section shows exactly the children the list scope shows; parent link iff parent is listable`, same && summary?.canAccess === parentListed, `visible=${visible.size} listed=${listedChildren.size} canAccess=${summary?.canAccess} parentListed=${parentListed}`);
    }
    const denied = await mergeSvc.mergeTickets({ userId: plainReq.id, role: Role.USER, customRoleId: null }, { parentTicketId: tOther.id, childTicketIds: [tOwnPlainReq.id] }).then(() => "ok").catch((e) => e?.code);
    check("3c. Own-only member cannot reach a colleague's ticket through merge (403 ticket_access_denied)", denied === "ticket_access_denied", String(denied));

    console.log("\n=== 4. Alternative entry points follow the same read policy ===\n");
    const streamRoute = await import("@/app/api/tickets/[id]/stream/route");
    const replyRoute = await import("@/app/api/tickets/[id]/reply/route");
    const attachmentGetRoute = await import("@/app/api/tickets/[id]/attachments/[attachmentId]/route");
    const uploadRoute = await import("@/app/api/tickets/[id]/attachments/route");
    const statusRoute = await import("@/app/api/tickets/[id]/status/route");
    const assignRoute = await import("@/app/api/tickets/[id]/assign/route");
    const deptRoute = await import("@/app/api/tickets/[id]/department/route");
    const paletteRoute = await import("@/app/api/command-palette/search/route");
    const { notifyDepartmentOfNewTicket } = await import("@/lib/ticket-notification-service");
    const as = (id: string, role: any = Role.USER, customRoleId: string | null = null) => { currentSession = { user: { id, role, customRoleId } }; };
    const p1 = (id: string) => ({ params: Promise.resolve({ id }) });
    const jsonReq = (url: string, method: string, body: unknown) => new NextRequest(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // Own-only actor: department ACTION permissions but no ticket.view.all;
    // global ticket.reply + ticket.internalNote.
    const roleOwnActor = await mkRole("OWNACTOR", ["ticket.view", "ticket.changeStatus", "ticket.assign", "ticket.department.change"]);
    const globalReply = await prisma.customRole.create({ data: { key: `TVTC_GREPLY_${RUN}`, name: `${T} global reply`, scope: RoleScope.GLOBAL, isActive: true } });
    ids.roles.push(globalReply.id);
    for (const k of ["ticket.reply", "ticket.internalNote"]) {
      const pm = await prisma.permission.findUniqueOrThrow({ where: { key: k } });
      await prisma.rolePermission.create({ data: { roleKey: globalReply.key, permissionId: pm.id } });
    }
    const ownActor = await mkUser("own-actor");
    await prisma.user.update({ where: { id: ownActor.id }, data: { customRoleId: globalReply.id } });
    await member(ownActor.id, DepartmentRole.VIEWER, roleOwnActor.id);
    const tOwnActor = await mk("own-actor's own", ownActor.id);
    // A global IT_AGENT with NO membership in this department.
    const itAgent = await prisma.user.create({ data: { email: `tvtc-itagent-${RUN}@kinsen.gr`, name: `${T} itagent`, role: Role.IT_AGENT, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(itAgent.id);

    const streamStatus = async (userId: string, role: any, ticketId: string) => {
      as(userId, role);
      const r = await streamRoute.GET(new NextRequest(`http://localhost/api/tickets/${ticketId}/stream`), p1(ticketId));
      await r.body?.cancel().catch(() => {});
      return r.status;
    };
    check("4a. Realtime stream: own-only member refused a colleague's ticket (403)", (await streamStatus(ownActor.id, Role.USER, tOther.id)) === 403);
    check("4b. Realtime stream: global IT_AGENT with no membership refused (403; was allowed by the old global-role check)", (await streamStatus(itAgent.id, Role.IT_AGENT, tOther.id)) === 403);
    check("4c. Realtime stream: own ticket and a full-view member still connect (200)", (await streamStatus(ownActor.id, Role.USER, tOwnActor.id)) === 200 && (await streamStatus(reqViewAll.id, Role.USER, tOther.id)) === 200);

    as(ownActor.id, Role.USER, globalReply.id);
    const msgsBefore = await prisma.ticketMessage.count({ where: { ticketId: tOther.id } });
    const rReply = await replyRoute.POST(jsonReq(`http://localhost/api/tickets/${tOther.id}/reply`, "POST", { body: "probe", isInternal: false }), p1(tOther.id));
    const rNote = await replyRoute.POST(jsonReq(`http://localhost/api/tickets/${tOther.id}/reply`, "POST", { body: "probe", isInternal: true, direction: "INTERNAL_NOTE" }), p1(tOther.id));
    check("4d. Comments/internal notes: own-only member WITH ticket.reply/internalNote refused on a colleague's ticket (403), nothing written", rReply.status === 403 && rNote.status === 403 && (await prisma.ticketMessage.count({ where: { ticketId: tOther.id } })) === msgsBefore);
    const rOwnReply = await replyRoute.POST(jsonReq(`http://localhost/api/tickets/${tOwnActor.id}/reply`, "POST", { body: "own reply", isInternal: false }), p1(tOwnActor.id));
    check("4e. ...but can still comment on their own ticket (201)", rOwnReply.status === 201, String(rOwnReply.status));

    const att = await prisma.ticketAttachment.create({ data: { ticketId: tOther.id, filename: "probe.txt", originalName: "probe.txt", mimeType: "text/plain", size: 1, path: "tvtc-nonexistent/probe.txt" } });
    as(ownActor.id);
    const rAtt = await attachmentGetRoute.GET(new NextRequest(`http://localhost/api/tickets/${tOther.id}/attachments/${att.id}`), { params: Promise.resolve({ id: tOther.id, attachmentId: att.id }) });
    check("4f. Attachment download: own-only member refused a colleague's ticket attachment (403)", rAtt.status === 403, String(rAtt.status));
    as(itAgent.id, Role.IT_AGENT);
    const rUp = await uploadRoute.POST(new NextRequest(`http://localhost/api/tickets/${tOther.id}/attachments`, { method: "POST" }), p1(tOther.id));
    check("4g. Attachment upload: global IT_AGENT with no membership refused (403; was allowed by the old global-role check)", rUp.status === 403, String(rUp.status));

    as(ownActor.id);
    const inProgress = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D.id, name: "In Progress", systemKey: null } });
    const rStatus = await statusRoute.PATCH(jsonReq(`http://localhost/api/tickets/${tOther.id}/status`, "PATCH", { statusId: inProgress.id }), p1(tOther.id));
    const rAssign = await assignRoute.PATCH(jsonReq(`http://localhost/api/tickets/${tOther.id}/assign`, "PATCH", { assignedAgentId: ownActor.id }), p1(tOther.id));
    const rDept = await deptRoute.PATCH(jsonReq(`http://localhost/api/tickets/${tOther.id}/department`, "PATCH", { departmentId: D.id }), p1(tOther.id));
    const after = await prisma.ticket.findUniqueOrThrow({ where: { id: tOther.id } });
    check("4h. Status / assign / department change: own-only member WITH those action permissions refused on a colleague's ticket (403 each), ticket unchanged",
      rStatus.status === 403 && rAssign.status === 403 && rDept.status === 403 && after.statusId === tOther.statusId && after.assignedAgentId === tOther.assignedAgentId, `${rStatus.status}/${rAssign.status}/${rDept.status}`);
    const rOwnStatus = await statusRoute.PATCH(jsonReq(`http://localhost/api/tickets/${tOwnActor.id}/status`, "PATCH", { statusId: inProgress.id }), p1(tOwnActor.id));
    check("4i. ...visibility does not replace the action permission, and their own ticket remains actionable (200)", rOwnStatus.status === 200, String(rOwnStatus.status));

    const rPal = await paletteRoute.GET(new NextRequest(`http://localhost/api/command-palette/search?q=${encodeURIComponent(T)}`));
    const pal = await rPal.json();
    const palIds = new Set((pal.tickets ?? []).map((t: any) => t.id));
    check("4j. Search (command palette): own-only member gets own + shared tickets, never a colleague's", rPal.status === 200 && palIds.has(tOwnActor.id) && palIds.has(tShared.id) && !palIds.has(tOther.id), JSON.stringify([...palIds].length));

    const optIn = [reqViewAll.id, viewerOwn.id, plainReq.id, plainViewer.id, ownActor.id];
    await prisma.user.updateMany({ where: { id: { in: optIn } }, data: { newDepartmentTicketsEnabled: true } });
    const tNew = await mk("new department ticket", other.id);
    await notifyDepartmentOfNewTicket({ ticketId: tNew.id });
    const got = async (userId: string) => prisma.notification.count({ where: { userId, link: `/tickets/${tNew.id}` } });
    check("4k. New-ticket department notification: full-view members (custom view.all, built-in VIEWER) notified once each",
      (await got(reqViewAll.id)) === 1 && (await got(plainViewer.id)) === 1);
    check("4l. ...own-only members (custom view-own, built-in REQUESTER, action-only role) are NOT sent another person's ticket",
      (await got(viewerOwn.id)) === 0 && (await got(plainReq.id)) === 0 && (await got(ownActor.id)) === 0);
  } finally {
    currentSession = null;
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.pushNotificationLog.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.ticketAttachment.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.ticketMessage.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ids.tickets } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.error("cleanup children", e.message));
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } }).catch((e) => console.error("cleanup tickets", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch((e) => console.error("cleanup memberships", e.message));
    const roleKeys = (await prisma.customRole.findMany({ where: { id: { in: ids.roles } }, select: { key: true } })).map((r) => r.key);
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } }).catch((e) => console.error("cleanup roles", e.message));
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.ticket.count({ where: { id: { in: ids.tickets } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
