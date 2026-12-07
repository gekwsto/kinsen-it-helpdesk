/**
 * Microsoft Graph response handling — regression for sendMail's documented
 * "202 Accepted, empty body".
 *
 * Bug: graphRequest treated only 204 as an empty success; every other 2xx
 * was parsed as JSON, so sendMail (202, empty body) threw AFTER Graph had
 * already accepted the email — callers logged a false "failed to send" or
 * aborted their flow.
 *
 * Fix: graphRequest takes an explicit response expectation. "json" (default,
 * the read endpoints) is unchanged: 204 -> undefined, everything else must
 * be valid JSON — an empty/malformed body still throws. "noContent"
 * (sendMail) additionally accepts 202 with an EMPTY body; a body that is
 * present must still be valid JSON.
 *
 * Only mocked HTTP: `fetch` is stubbed (token endpoint + Graph). No real
 * Graph call, no real email. Request counts prove there are no retries /
 * duplicate sends.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-microsoft-graph-response-handling.ts
 */
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const RUN_ID = Date.now();
process.env.GRAPH_TENANT_ID = "00000000-0000-4000-8000-0000000000e1";
process.env.GRAPH_CLIENT_ID = "00000000-0000-4000-8000-0000000000e2";
process.env.GRAPH_CLIENT_SECRET = `hermetic-secret-${RUN_ID}`;
process.env.GRAPH_USER_EMAIL = "hermetic-mailbox@example.invalid";

// ── Mocked HTTP ────────────────────────────────────────────────────────────
type Canned = { status: number; body?: string; contentType?: string };
let nextGraphResponse: Canned = { status: 204 };
const graphCalls: { url: string; method: string; body: any }[] = [];
const realFetch = globalThis.fetch;
(globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
  if (url.startsWith("https://login.microsoftonline.com/")) {
    return new Response(JSON.stringify({ token_type: "Bearer", expires_in: 3600, access_token: `fake-${RUN_ID}` }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.startsWith("https://graph.microsoft.com/")) {
    graphCalls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const r = nextGraphResponse;
    return new Response(r.body ?? null, { status: r.status, headers: r.contentType ? { "content-type": r.contentType } : {} });
  }
  throw new Error(`Unexpected network call in a hermetic test: ${url}`);
}) as typeof fetch;
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

async function outcome<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function main() {
  const { graphRequest, microsoftGraph } = await import("@/lib/microsoft-graph");
  const json = (status: number, body: unknown): Canned => ({ status, body: JSON.stringify(body), contentType: "application/json; charset=utf-8" });
  const run = async (canned: Canned, expect?: "json" | "noContent") => {
    nextGraphResponse = canned;
    graphCalls.length = 0;
    const r = await outcome(() => graphRequest<any>("/test/endpoint", { method: "POST", body: "{}" }, expect));
    return { ...r, calls: graphCalls.length };
  };

  console.log("\n1. Successful responses");
  let r = await run({ status: 202 }, "noContent");
  check("1a. 202 Accepted + EMPTY body, no-content endpoint -> resolves undefined (one request)", r.ok && r.value === undefined && r.calls === 1, JSON.stringify(r));
  r = await run(json(202, { id: "op-1" }), "noContent");
  check("1b. 202 Accepted + valid JSON body, no-content endpoint -> parsed JSON", r.ok && r.value?.id === "op-1", JSON.stringify(r));
  r = await run(json(202, { id: "op-2" }), "json");
  check("1c. 202 Accepted + valid JSON body, JSON endpoint -> parsed JSON", r.ok && r.value?.id === "op-2", JSON.stringify(r));
  r = await run({ status: 204 }, "json");
  check("1d. 204 No Content, JSON endpoint -> undefined (existing behaviour)", r.ok && r.value === undefined, JSON.stringify(r));
  r = await run({ status: 204 }, "noContent");
  check("1e. 204 No Content, no-content endpoint -> undefined", r.ok && r.value === undefined, JSON.stringify(r));
  r = await run(json(200, { value: [1, 2] }));
  check("1f. 200 + valid JSON (default expectation) -> parsed", r.ok && JSON.stringify(r.value) === JSON.stringify({ value: [1, 2] }), JSON.stringify(r));
  r = await run(json(201, { id: "created" }));
  check("1g. 201 + valid JSON -> parsed", r.ok && r.value?.id === "created", JSON.stringify(r));

  console.log("\n2. Unexpected empty / malformed bodies are NOT silently accepted");
  r = await run({ status: 202 }, "json");
  check("2a. 202 + EMPTY body on a JSON endpoint -> throws (never resolves with nothing)", !r.ok && /Expected a JSON response/.test(r.error), JSON.stringify(r));
  r = await run({ status: 200 }, "json");
  check("2b. 200 + EMPTY body on a JSON endpoint -> throws", !r.ok && /Expected a JSON response/.test(r.error), JSON.stringify(r));
  r = await run({ status: 200 }, "noContent");
  check("2c. 200 + EMPTY body even on a no-content endpoint -> throws (only 202/204 may be empty)", !r.ok && /Expected a JSON response/.test(r.error), JSON.stringify(r));
  r = await run({ status: 200, body: "{bad json", contentType: "application/json" }, "json");
  check("2d. 200 + malformed JSON -> throws ('unparseable content claiming to be JSON')", !r.ok && /unparseable content claiming to be JSON/.test(r.error), JSON.stringify(r));
  r = await run({ status: 202, body: "{bad json", contentType: "application/json" }, "noContent");
  check("2e. 202 + malformed JSON on a no-content endpoint -> throws", !r.ok && /unparseable content claiming to be JSON/.test(r.error), JSON.stringify(r));
  r = await run({ status: 202, body: "<html>proxy</html>", contentType: "text/html" }, "noContent");
  check("2f. 202 + a non-JSON body (e.g. a proxy page) on a no-content endpoint -> throws", !r.ok && /non-JSON response/.test(r.error), JSON.stringify(r));

  console.log("\n3. HTTP errors unchanged (one request each, no retry)");
  r = await run(json(401, { error: { code: "InvalidAuthenticationToken", message: "Access token is empty." } }), "noContent");
  check("3a. 401 -> throws 'Graph API error 401' with the JSON error detail", !r.ok && /Graph API error 401/.test(r.error) && /InvalidAuthenticationToken/.test(r.error) && r.calls === 1, JSON.stringify(r));
  r = await run(json(429, { error: { code: "TooManyRequests" } }), "noContent");
  check("3b. 429 -> throws 'Graph API error 429', not retried (one request)", !r.ok && /Graph API error 429/.test(r.error) && r.calls === 1, JSON.stringify(r));
  r = await run({ status: 503, body: "<html>  Service   Unavailable  </html>", contentType: "text/html" }, "json");
  check("3c. 503 + HTML -> throws with a whitespace-collapsed preview", !r.ok && /Graph API error 503/.test(r.error) && /Service Unavailable/.test(r.error), JSON.stringify(r));
  check("3d. the Authorization token never appears in an error message", !r.ok && !r.error.includes(`fake-${RUN_ID}`));

  console.log("\n4. Real callers");
  const payload = (cc: boolean) => ({
    message: {
      subject: "Hermetic subject",
      body: { contentType: "HTML" as const, content: "<p>x</p>" },
      toRecipients: [{ emailAddress: { address: "to@example.invalid" } }],
      ...(cc ? { ccRecipients: [{ emailAddress: { address: "cc@example.invalid" } }] } : {}),
    },
  });
  nextGraphResponse = { status: 202 };
  graphCalls.length = 0;
  let s = await outcome(() => microsoftGraph.sendMail(payload(false)));
  check("4a. sendMail WITHOUT CC, Graph 202 empty -> resolves; exactly one POST to /sendMail; no ccRecipients", s.ok && graphCalls.length === 1 && graphCalls[0].method === "POST" && graphCalls[0].url.endsWith("/sendMail") && !("ccRecipients" in graphCalls[0].body.message) && graphCalls[0].body.saveToSentItems === true, JSON.stringify(s));
  graphCalls.length = 0;
  s = await outcome(() => microsoftGraph.sendMail(payload(true)));
  check("4b. sendMail WITH CC, Graph 202 empty -> resolves; one POST; ccRecipients carried natively", s.ok && graphCalls.length === 1 && graphCalls[0].body.message.ccRecipients?.[0]?.emailAddress?.address === "cc@example.invalid", JSON.stringify(s));
  nextGraphResponse = json(403, { error: { code: "ErrorAccessDenied" } });
  graphCalls.length = 0;
  s = await outcome(() => microsoftGraph.sendMail(payload(true)));
  check("4c. sendMail on a Graph 403 -> still throws; one POST (no retry, no duplicate send)", !s.ok && /Graph API error 403/.test(s.error) && graphCalls.length === 1, JSON.stringify(s));
  nextGraphResponse = { status: 202 };
  graphCalls.length = 0;
  s = await outcome(() => microsoftGraph.sendTicketReply({ ticketNumber: 7, to: "requester@example.invalid", subject: "Hello", htmlBody: "<p>hi</p>" }));
  check("4d. sendTicketReply (via sendMail), Graph 202 empty -> resolves", s.ok && graphCalls.length === 1, JSON.stringify(s));
  nextGraphResponse = json(200, { value: [{ id: "m1", subject: "s" }] });
  const msgs = await outcome(() => microsoftGraph.getMessagesSince("box@example.invalid", "2026-12-01T00:00:00Z"));
  check("4e. getMessagesSince (JSON endpoint) 200 JSON -> messages returned", msgs.ok && Array.isArray(msgs.value) && msgs.value[0]?.id === "m1", JSON.stringify(msgs));
  nextGraphResponse = { status: 202 };
  const msgsEmpty = await outcome(() => microsoftGraph.getMessagesSince("box@example.invalid", "2026-12-01T00:00:00Z"));
  check("4f. getMessagesSince with an unexpected 202 EMPTY body -> throws (JSON endpoint, never silently empty)", !msgsEmpty.ok, JSON.stringify(msgsEmpty));

  console.log("\n5. Project Feedback request email no longer logs a false failure");
  const { prisma } = await import("@/lib/prisma");
  const { AuthProvider, Role } = await import("@prisma/client");
  const { notifyNewProjectFeedbackObligations } = await import("@/lib/services/project-feedback-service");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { fixtureCreateProject } = await import("./workspace-test-fixture");
  const ids = { users: [] as string[], projects: [] as string[], depts: [] as string[] };
  const errors: string[] = [];
  const realConsoleError = console.error;
  try {
    const dept = await createDepartment({ name: `MGRH Dept ${RUN_ID}`, slug: `mgrh-dept-${RUN_ID}` });
    ids.depts.push(dept.id);
    const owner = await prisma.user.create({ data: { email: `mgrh-owner-${RUN_ID}@kinsen.gr`, name: "MGRH Owner", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    const recipient = await prisma.user.create({ data: { email: `mgrh-recipient-${RUN_ID}@kinsen.gr`, name: "MGRH Recipient", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(owner.id, recipient.id);
    const project = await fixtureCreateProject(prisma, { data: { title: `MGRH Project ${RUN_ID}`, departmentId: dept.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] } } });
    ids.projects.push(project.id);
    nextGraphResponse = { status: 202 };
    graphCalls.length = 0;
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
    await notifyNewProjectFeedbackObligations({ id: project.id, title: project.title }, [recipient.id]);
    console.error = realConsoleError;
    check("5a. Graph 202 empty: the email is sent once and NO 'Failed to send' error is logged", graphCalls.length === 1 && !errors.some((e) => /Failed to send completion email/.test(e)), JSON.stringify(errors));
  } finally {
    console.error = realConsoleError;
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: ids.projects } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"] as const) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch(() => {});
    await prisma.$disconnect();
  }

  (globalThis as unknown as { fetch: typeof fetch }).fetch = realFetch;
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error("Crashed:", err); process.exit(1); });
