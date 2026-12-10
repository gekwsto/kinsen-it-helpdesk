/**
 * Inbound email reply to a MERGED child ticket — runs the real poller
 * (processInboundEmails) with Microsoft Graph mocked at the fetch boundary
 * (no real mailbox is read, no email is sent). The central mailbox is a
 * fixture address for this run only; every other configured mailbox gets an
 * empty inbox, so no existing poll cursor moves.
 *
 * Proves: a reply addressed to a merged child goes to Pending Review (a
 * PendingTicket in the child's department) — it is never appended to the
 * read-only child, never forwarded into the parent, and triggers no
 * outgoing email. A control reply to an ordinary ticket in the same run is
 * still appended as before.
 *
 * Usage:
 *   node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *     --experimental-test-module-mocks --import tsx scripts/test-merged-child-inbound-email.ts
 */
const RUN = Date.now();
process.env.GRAPH_TENANT_ID = "aaaaaaaa-1111-2222-3333-444444444444";
process.env.GRAPH_CLIENT_ID = "bbbbbbbb-1111-2222-3333-444444444444";
process.env.GRAPH_CLIENT_SECRET = "mock-graph-client-secret-1234567890";
process.env.GRAPH_USER_EMAIL = `tmie-central-${RUN}@kinsen.gr`;

import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => null, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0, failedCount: 0 }) } });

const CENTRAL = process.env.GRAPH_USER_EMAIL!;
const T = `TMIE${RUN}`;
const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  const { prisma } = await import("@/lib/prisma");
  const { Role, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { mergeTickets } = await import("@/lib/services/ticket-merge-service");
  const { processInboundEmails } = await import("@/lib/ticket-email-service");

  const outgoing: string[] = [];
  const inbox: any[] = [];
  const originalFetch = global.fetch;
  global.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("login.microsoftonline.com")) return jsonResponse(200, { access_token: "mock-app-token" });
    if (/sendMail|\/reply|\/forward/i.test(url)) { outgoing.push(`${method} ${url}`); return jsonResponse(202, {}); }
    const m = url.match(/\/users\/([^/]+)\//);
    const mailbox = m ? decodeURIComponent(m[1]).toLowerCase() : "";
    if (url.includes("/mailFolders/Inbox/messages") && method === "GET") return jsonResponse(200, { value: mailbox === CENTRAL.toLowerCase() ? inbox : [] });
    if (url.includes("/attachments")) return jsonResponse(200, { value: [] });
    return jsonResponse(200, {});
  }) as typeof fetch;

  const ids = { users: [] as string[], depts: [] as string[], tickets: [] as string[] };
  try {
    const mkUser = async (key: string, role: any = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `tmie-${key}-${RUN}@kinsen.gr`, name: `${T} ${key}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      ids.users.push(u.id);
      return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const parentReq = await mkUser("parent-req");
    const childReq = await mkUser("child-req");
    const D = await createDepartment({ name: `${T} Dept`, slug: `tmie-${RUN}` });
    ids.depts.push(D.id);
    const open = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: D.id, name: "Open", systemKey: null } });
    const mk = async (title: string, requesterId: string) => {
      const t = await prisma.ticket.create({ data: { title: `${T} ${title}`, description: "fixture", departmentId: D.id, statusId: open.id, requesterId } });
      ids.tickets.push(t.id);
      return t;
    };
    const P = await mk("parent", parentReq.id);
    const C = await mk("child", childReq.id);
    const N = await mk("ordinary (control)", childReq.id);
    await mergeTickets({ userId: admin.id, role: Role.ADMIN, customRoleId: null }, { parentTicketId: P.id, childTicketIds: [C.id] });
    const before = {
      child: await prisma.ticketMessage.count({ where: { ticketId: C.id } }),
      parent: await prisma.ticketMessage.count({ where: { ticketId: P.id } }),
      control: await prisma.ticketMessage.count({ where: { ticketId: N.id } }),
    };
    const msg = (id: string, ticketNumber: number, text: string) => ({
      id: `${id}-${RUN}`,
      subject: `RE: [KIN-${ticketNumber}] ${T} ${id}`,
      bodyPreview: text,
      body: { contentType: "text", content: text },
      from: { emailAddress: { name: "Child Requester", address: childReq.email } },
      toRecipients: [{ emailAddress: { address: CENTRAL } }],
      internetMessageId: `<${id}-${RUN}@test.local>`,
      conversationId: `conv-${id}-${RUN}`,
      receivedDateTime: new Date().toISOString(),
      hasAttachments: false,
      isRead: false,
      internetMessageHeaders: [],
    });
    const CHILD_SECRET = `${T} reply to merged child`;
    inbox.push(msg("child-reply", C.ticketNumber, CHILD_SECRET), msg("control-reply", N.ticketNumber, `${T} reply to ordinary ticket`));

    console.log("\n=== Inbound reply to a merged child ===\n");
    await processInboundEmails();

    const pending = await prisma.pendingTicket.findMany({ where: { emailMessageId: `<child-reply-${RUN}@test.local>` } });
    check("1. Reply to the merged child created exactly one PendingTicket (Pending Review) in the child's department", pending.length === 1 && pending[0].departmentId === D.id && pending[0].status === "PENDING", JSON.stringify(pending.map((p) => ({ d: p.departmentId, s: p.status }))));
    check("2. The read-only child received no new message", (await prisma.ticketMessage.count({ where: { ticketId: C.id } })) === before.child);
    check("3. Nothing was forwarded into the parent (no new parent message; reply text nowhere on the parent)", (await prisma.ticketMessage.count({ where: { ticketId: P.id } })) === before.parent && (await prisma.ticketMessage.count({ where: { ticketId: P.id, body: { contains: CHILD_SECRET } } })) === 0);
    check("4. No outgoing email (no auto-reply, no forward)", outgoing.length === 0, outgoing.join(" | "));
    const log = await prisma.emailProcessingLog.findFirst({ where: { messageId: `<child-reply-${RUN}@test.local>` } }) ?? await prisma.emailProcessingLog.findFirst({ where: { subject: { contains: `${T} child-reply` } } });
    check("5. Processing log records CREATED_TICKET pointing at the PendingTicket", log?.action === "CREATED_TICKET" && log?.ticketId === pending[0]?.id, JSON.stringify(log));
    check("6. Control: a reply to an ordinary ticket in the same run is still appended", (await prisma.ticketMessage.count({ where: { ticketId: N.id } })) === before.control + 1);
    const pendingIds = (await prisma.pendingTicket.findMany({ where: { emailMessageId: { contains: `${RUN}@test.local` } }, select: { id: true } })).map((p) => p.id);
    (globalThis as any).__tmiePending = pendingIds;
  } finally {
    global.fetch = originalFetch;
    const pendingIds: string[] = (globalThis as any).__tmiePending ?? (await prisma.pendingTicket.findMany({ where: { emailMessageId: { contains: `${RUN}@test.local` } }, select: { id: true } })).map((p) => p.id);
    await prisma.pendingTicketAttachment.deleteMany({ where: { pendingTicketId: { in: pendingIds } } }).catch(() => {});
    await prisma.pendingTicket.deleteMany({ where: { id: { in: pendingIds } } }).catch((e) => console.error("cleanup pending", e.message));
    const logs = await prisma.emailProcessingLog.findMany({ where: { OR: [{ fromEmail: { contains: `${RUN}` } }, { subject: { contains: T } }] }, select: { runId: true } });
    const runIds = [...new Set(logs.map((l) => l.runId))];
    await prisma.emailProcessingLog.deleteMany({ where: { runId: { in: runIds } } }).catch((e) => console.error("cleanup logs", e.message));
    await (prisma as any).emailPollRun.deleteMany({ where: { id: { in: runIds } } }).catch((e: any) => console.error("cleanup runs", e.message));
    await prisma.mailboxPollCursor.deleteMany({ where: { mailbox: { contains: `${RUN}` } } }).catch(() => {});
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } }).catch((e) => console.error("cleanup children", e.message));
    await prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } }).catch((e) => console.error("cleanup tickets", e.message));
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.error("cleanup depts", e.message));
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.error("cleanup users", e.message));
    const left = (await prisma.ticket.count({ where: { id: { in: ids.tickets } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.pendingTicket.count({ where: { id: { in: pendingIds } } })) + (await prisma.emailProcessingLog.count({ where: { runId: { in: runIds } } })) + (await prisma.mailboxPollCursor.count({ where: { mailbox: { contains: `${RUN}` } } }));
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
