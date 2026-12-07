/**
 * Project Feedback request email — CC recipients.
 *
 * Every Project Feedback request email keeps its To (the Feedback
 * recipient), subject, body and link, and CCs every CURRENT Project Owner
 * (primary + additional) who is active and has a valid email, plus
 * Aliki.Skrekou@saracakis.gr — deduplicated case-insensitively, never the
 * To address, never BCC — via Microsoft Graph's native `ccRecipients`.
 * Other application emails are unchanged (no ccRecipients).
 *
 * Microsoft Graph is never contacted: `fetch` is stubbed (token + sendMail),
 * and the real lib/microsoft-graph.ts sender builds the request bodies that
 * are asserted here. No real email is sent.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-feedback-request-cc.ts
 */
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const RUN_ID = Date.now();
const FIXED = "Aliki.Skrekou@saracakis.gr";

// Hermetic Graph: fake credentials + stubbed fetch. Every sendMail body is captured.
process.env.GRAPH_TENANT_ID = "00000000-0000-4000-8000-0000000000f1";
process.env.GRAPH_CLIENT_ID = "00000000-0000-4000-8000-0000000000f2";
process.env.GRAPH_CLIENT_SECRET = `hermetic-secret-${RUN_ID}`;
process.env.GRAPH_USER_EMAIL = "hermetic-mailbox@example.invalid";
type SentMail = { url: string; body: any };
const sent: SentMail[] = [];
const realFetch = globalThis.fetch;
(globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  if (url.startsWith("https://login.microsoftonline.com/")) {
    return new Response(JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: `fake-${RUN_ID}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.startsWith("https://graph.microsoft.com/")) {
    if (url.endsWith("/sendMail")) sent.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
    // 204 (empty) — the empty-response status lib/microsoft-graph.ts's
    // graphRequest accepts. (Real Graph documents 202 Accepted for sendMail;
    // see the report: graphRequest only treats 204 as empty.)
    return new Response(null, { status: 204 });
  }
  throw new Error(`Unexpected network call in a hermetic test: ${url}`);
}) as typeof fetch;
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { AuthProvider, Role } = await import("@prisma/client");
  const { notifyNewProjectFeedbackObligations, buildProjectFeedbackRequestCc, PROJECT_FEEDBACK_REQUEST_FIXED_CC } = await import("@/lib/services/project-feedback-service");
  const { microsoftGraph } = await import("@/lib/microsoft-graph");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { fixtureCreateProject } = await import("./workspace-test-fixture");

  const ids = { users: [] as string[], projects: [] as string[], depts: [] as string[] };
  const user = async (tag: string, extra: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({ data: { email: `pfcc-${tag}-${RUN_ID}@kinsen.gr`, name: `PFCC ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, ...extra } });
    ids.users.push(u.id);
    return u;
  };
  const ccOf = (m: SentMail) => ((m.body.message.ccRecipients ?? []) as { emailAddress: { address: string } }[]).map((r) => r.emailAddress.address.toLowerCase()).sort();
  const toOf = (m: SentMail) => (m.body.message.toRecipients as { emailAddress: { address: string } }[]).map((r) => r.emailAddress.address.toLowerCase());
  const mailTo = (address: string) => sent.find((m) => toOf(m).includes(address.toLowerCase()));
  const fixedLc = FIXED.toLowerCase();

  try {
    check("0. the fixed CC recipient is Aliki.Skrekou@saracakis.gr", PROJECT_FEEDBACK_REQUEST_FIXED_CC === FIXED);
    const dept = await createDepartment({ name: `PFCC Dept ${RUN_ID}`, slug: `pfcc-dept-${RUN_ID}` });
    ids.depts.push(dept.id);
    const recipient1 = await user("recipient1");
    const recipient2 = await user("recipient2");
    const ownerPrimary = await user("owner-primary");
    const ownerExtra = await user("owner-extra");
    const ownerInactive = await user("owner-inactive", { isActive: false });
    const ownerBadEmail = await prisma.user.create({ data: { email: `pfcc-bad-${RUN_ID}`, name: "PFCC bad email", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(ownerBadEmail.id);

    console.log("\n1. Single Owner");
    const p1 = await fixtureCreateProject(prisma, { data: { title: `PFCC One ${RUN_ID}`, departmentId: dept.id, ownerId: ownerPrimary.id, owners: { connect: [{ id: ownerPrimary.id }] } } });
    ids.projects.push(p1.id);
    sent.length = 0;
    await notifyNewProjectFeedbackObligations({ id: p1.id, title: p1.title }, [recipient1.id]);
    const m1 = mailTo(recipient1.email);
    check("1a. exactly one email, To = the Feedback recipient (unchanged)", sent.length === 1 && !!m1 && JSON.stringify(toOf(m1)) === JSON.stringify([recipient1.email.toLowerCase()]));
    check("1b. CC = the Owner + the fixed recipient", !!m1 && JSON.stringify(ccOf(m1)) === JSON.stringify([ownerPrimary.email.toLowerCase(), fixedLc].sort()), m1 ? JSON.stringify(ccOf(m1)) : "");
    check("1c. sent through Graph's native ccRecipients; no BCC field", !!m1 && Array.isArray(m1.body.message.ccRecipients) && !("bccRecipients" in m1.body.message));
    check("1d. subject, HTML body and feedback link unchanged", !!m1 && m1.body.message.subject === `Project Completed – Feedback Requested: ${p1.title}` && m1.body.message.body.contentType === "HTML" && String(m1.body.message.body.content).includes(`/projects/${p1.id}/feedback`));

    console.log("\n2. Multiple Owners, duplicates, Owner already in To, inactive / invalid Owners");
    // Primary owner also present in `owners` (the invariant) -> a duplicate;
    // recipient1 is ALSO an Owner; one inactive Owner; one Owner with an invalid address.
    const p2 = await fixtureCreateProject(prisma, {
      data: { title: `PFCC Many ${RUN_ID}`, departmentId: dept.id, ownerId: ownerPrimary.id, owners: { connect: [{ id: ownerPrimary.id }, { id: ownerExtra.id }, { id: recipient1.id }, { id: ownerInactive.id }, { id: ownerBadEmail.id }] } },
    });
    ids.projects.push(p2.id);
    sent.length = 0;
    await notifyNewProjectFeedbackObligations({ id: p2.id, title: p2.title }, [recipient1.id, recipient2.id]);
    const toR1 = mailTo(recipient1.email);
    const toR2 = mailTo(recipient2.email);
    check("2a. one email per Feedback recipient (unchanged recipient logic)", sent.length === 2 && !!toR1 && !!toR2);
    check("2b. recipient1's email: CC = primary + extra Owner + fixed — never recipient1 itself (already in To)", !!toR1 && JSON.stringify(ccOf(toR1)) === JSON.stringify([ownerPrimary.email, ownerExtra.email].map((e) => e.toLowerCase()).concat(fixedLc).sort()), toR1 ? JSON.stringify(ccOf(toR1)) : "");
    check("2c. recipient2's email: recipient1 IS CC'd there (an Owner, not that email's To)", !!toR2 && JSON.stringify(ccOf(toR2)) === JSON.stringify([ownerPrimary.email, ownerExtra.email, recipient1.email].map((e) => e.toLowerCase()).concat(fixedLc).sort()), toR2 ? JSON.stringify(ccOf(toR2)) : "");
    check("2d. the primary Owner appears once (deduplicated)", !!toR2 && ccOf(toR2).filter((a) => a === ownerPrimary.email.toLowerCase()).length === 1);
    check("2e. inactive Owner and invalid-address Owner excluded", sent.every((m) => !ccOf(m).includes(ownerInactive.email.toLowerCase()) && !ccOf(m).includes(ownerBadEmail.email.toLowerCase())));

    console.log("\n3. Ownership resolved at send time");
    await prisma.project.update({ where: { id: p1.id }, data: { owners: { connect: [{ id: ownerExtra.id }] } } });
    sent.length = 0;
    await notifyNewProjectFeedbackObligations({ id: p1.id, title: p1.title }, [recipient2.id]);
    check("3a. an Owner added after creation is CC'd on the next send", sent.length === 1 && ccOf(sent[0]).includes(ownerExtra.email.toLowerCase()));

    console.log("\n4. Case-insensitive deduplication (pure rule)");
    const cc = buildProjectFeedbackRequestCc(
      [
        { email: "Owner.One@Example.com", name: "One", isActive: true },
        { email: "owner.one@example.com", name: "One again", isActive: true },
        { email: "ALIKI.SKREKOU@SARACAKIS.GR", name: "Aliki (as Owner)", isActive: true },
        { email: "To.Person@Example.com", name: "To", isActive: true },
        { email: "  ", name: "blank", isActive: true },
        { email: null, name: "none", isActive: true },
      ],
      ["to.person@example.com"]
    ).map((r) => r.emailAddress.address.toLowerCase());
    check("4a. same address in different case -> once; an Owner equal to the fixed CC -> once; To address excluded; blank/missing skipped", JSON.stringify(cc) === JSON.stringify(["owner.one@example.com", "aliki.skrekou@saracakis.gr"]), JSON.stringify(cc));
    const onlyFixedIsTo = buildProjectFeedbackRequestCc([], [FIXED.toUpperCase()]);
    check("4b. if the fixed recipient is itself the To, CC is empty (the email then omits ccRecipients)", onlyFixedIsTo.length === 0);

    console.log("\n5. Other application emails unchanged");
    sent.length = 0;
    await microsoftGraph.sendTicketReply({ ticketNumber: 1, to: "someone@example.com", toName: "Someone", subject: "Ticket subject", htmlBody: "<p>hi</p>" });
    check("5a. a ticket reply carries no ccRecipients", sent.length === 1 && !("ccRecipients" in sent[0].body.message), JSON.stringify(Object.keys(sent[0]?.body?.message ?? {})));
    const fs = await import("node:fs");
    const callers = ["lib/ticket-notification-service.ts", "lib/microsoft-graph.ts"].map((f) => fs.readFileSync(f, "utf8"));
    check("5b. no other sendMail caller sets ccRecipients (only the optional type field exists in the sender)", !callers[0].includes("ccRecipients") && (callers[1].match(/ccRecipients/g) ?? []).length === 1);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = realFetch;
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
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
