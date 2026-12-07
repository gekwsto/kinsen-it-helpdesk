/**
 * Microsoft Graph API client for email integration.
 * Uses client credentials flow (app-only auth) to access the support mailbox.
 *
 * Required Azure App permissions (Application, not Delegated):
 *   - Mail.Read
 *   - Mail.Send
 *   - Mail.ReadWrite
 */

interface GraphMailMessage {
  id: string;
  subject: string;
  bodyPreview: string;
  body: {
    contentType: "html" | "text";
    content: string;
  };
  from: {
    emailAddress: { name: string; address: string };
  };
  toRecipients: Array<{ emailAddress: { name: string; address: string } }>;
  internetMessageId: string;
  conversationId: string;
  receivedDateTime: string;
  hasAttachments: boolean;
  attachments?: GraphAttachment[];
  isRead: boolean;
  internetMessageHeaders?: Array<{ name: string; value: string }>;
}

interface GraphAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  contentBytes?: string; // base64 encoded
  // Graph's own Content-Disposition-derived signal for a `cid:`-referenced
  // inline resource (signature logo, embedded image) as opposed to a real
  // user-facing attachment — see lib/email-ticket-parser.ts's
  // ParsedAttachment.isInline doc comment for how this is used. Both fields
  // are already present on Graph's fileAttachment JSON payload today (this
  // interface previously just didn't declare them) — no query/$select
  // change is needed to start reading them.
  isInline?: boolean;
  contentId?: string | null;
}

interface SendMailPayload {
  message: {
    subject: string;
    body: { contentType: "HTML" | "Text"; content: string };
    toRecipients: Array<{ emailAddress: { address: string; name?: string } }>;
    /** Optional, Microsoft Graph's native field; omitted (as before) by every caller that doesn't set it. */
    ccRecipients?: Array<{ emailAddress: { address: string; name?: string } }>;
    replyTo?: Array<{ emailAddress: { address: string; name?: string } }>;
    internetMessageHeaders?: Array<{ name: string; value: string }>;
  };
  saveToSentItems?: boolean;
}

/**
 * Exported so other app-only (client-credentials) Graph consumers — e.g.
 * lib/services/microsoft-directory-service.ts — can reuse this exact token
 * flow instead of duplicating it. Still the same app registration/tenant as
 * the mailbox polling below (GRAPH_TENANT_ID / GRAPH_CLIENT_ID /
 * GRAPH_CLIENT_SECRET); callers needing directory-wide reads (e.g.
 * `GET /users`, used by microsoft-directory-service.ts to discover company-
 * wide department values) require that same registration to additionally
 * have the `Directory.Read.All` Application permission, admin-consented in
 * Azure — see docs/microsoft-graph-directory-sync.md, which documents both
 * as the two Graph operations of one Microsoft Directory Sync module. This
 * is a *different* permission/token type than the delegated `User.Read`
 * used by the signed-in user's own `/me` call at login
 * (lib/services/microsoft-graph-profile-service.ts) — granting or missing
 * one has no effect on the other. This function itself doesn't request or
 * know about scopes beyond `.default` (whatever's been consented in Azure is
 * what's usable), so a missing permission surfaces as a 403 from Graph on
 * the actual call, not here.
 */
export async function getAppOnlyGraphAccessToken(): Promise<string> {
  return getAccessToken();
}

// ── Config preflight ────────────────────────────────────────────────────────
// Catches an obviously-wrong GRAPH_TENANT_ID/GRAPH_CLIENT_ID/GRAPH_CLIENT_SECRET
// BEFORE a network call is ever made, with a clear configuration error —
// instead of the previous failure mode, where a placeholder/template value
// like "<Microsoft Entra Directory Tenant ID>" got embedded straight into
// the token URL, got percent-encoded into a nonsense path segment, and
// Microsoft's login endpoint responded 200 OK with its generic interactive
// sign-in HTML page (not a JSON AADSTS error) — which then blew up as an
// opaque "Unexpected token '<'... is not valid JSON" deep inside
// response.json(), with no indication that the actual problem was upstream
// configuration, not the parsing code itself.

const OBVIOUS_PLACEHOLDER_PATTERNS = [
  /^dummy$/i,
  /^test$/i,
  /^changeme$/i,
  /^change[-_]me$/i,
  /^your[-_].*$/i,
  /^xxx+$/i,
  /^placeholder$/i,
  /^example$/i,
  /^tbd$/i,
  /^n\/?a$/i,
  /^<.*>$/, // e.g. "<Microsoft Entra Directory Tenant ID>" — a template/doc placeholder, never a real value
  /^\{.*\}$/, // e.g. "{tenant-id}"
];

function isObviousPlaceholder(value: string): boolean {
  return OBVIOUS_PLACEHOLDER_PATTERNS.some((re) => re.test(value));
}

/**
 * Distinct from a generic Error (or a genuine network/HTTP failure) so
 * callers — e.g. fetchAllGraphUserDirectoryValues in
 * microsoft-directory-service.ts — can classify "this server isn't
 * configured for Graph at all" apart from "Graph was reachable but the
 * call failed," and report each as its own controlled, correctly-labeled
 * result instead of lumping both under a generic "network_error".
 */
export class GraphConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GraphConfigurationError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A verified Azure AD tenant domain (e.g. "kinsen.gr", "contoso.onmicrosoft.com") is
// just as valid as a tenant UUID for this endpoint — deliberately NOT requiring UUID-only.
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

interface GraphCredentials {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

/**
 * Reads + trims + validates GRAPH_TENANT_ID/GRAPH_CLIENT_ID/GRAPH_CLIENT_SECRET.
 * Throws a specific, actionable configuration error (never a generic parse
 * failure) the moment something is missing, an obvious placeholder, or in a
 * format that can never be a real tenant/client id (a full URL, a value
 * containing internal whitespace, etc.) — never logs the secret value itself.
 */
function readAndValidateGraphCredentials(): GraphCredentials {
  const rawTenantId = process.env.GRAPH_TENANT_ID;
  const rawClientId = process.env.GRAPH_CLIENT_ID;
  const rawClientSecret = process.env.GRAPH_CLIENT_SECRET;

  if (!rawTenantId?.trim()) throw new GraphConfigurationError("Microsoft Graph is not configured: GRAPH_TENANT_ID is empty or unset.");
  if (!rawClientId?.trim()) throw new GraphConfigurationError("Microsoft Graph is not configured: GRAPH_CLIENT_ID is empty or unset.");
  if (!rawClientSecret?.trim()) throw new GraphConfigurationError("Microsoft Graph is not configured: GRAPH_CLIENT_SECRET is empty or unset.");

  const tenantId = rawTenantId.trim();
  const clientId = rawClientId.trim();
  const clientSecret = rawClientSecret.trim();

  if (isObviousPlaceholder(tenantId)) {
    throw new GraphConfigurationError(`GRAPH_TENANT_ID looks like a placeholder value ("${tenantId}"), not a real Azure AD tenant ID or domain — set it to your actual tenant UUID or verified domain.`);
  }
  if (isObviousPlaceholder(clientId)) {
    throw new GraphConfigurationError(`GRAPH_CLIENT_ID looks like a placeholder value ("${clientId}"), not a real Azure AD application (client) ID.`);
  }
  if (isObviousPlaceholder(clientSecret)) {
    throw new GraphConfigurationError(`GRAPH_CLIENT_SECRET looks like a placeholder value, not a real client secret.`);
  }

  if (/^https?:\/\//i.test(tenantId)) {
    throw new GraphConfigurationError(`GRAPH_TENANT_ID looks like a full URL (e.g. an Azure Portal link), not a tenant ID or domain — it must be just the tenant UUID or verified domain, e.g. "contoso.onmicrosoft.com" or "72f988bf-...".`);
  }
  if (/\s/.test(tenantId)) {
    throw new GraphConfigurationError(`GRAPH_TENANT_ID contains whitespace ("${tenantId}") — it must be a single tenant UUID or verified domain with no spaces.`);
  }
  if (!UUID_RE.test(tenantId) && !DOMAIN_RE.test(tenantId)) {
    throw new GraphConfigurationError(`GRAPH_TENANT_ID ("${tenantId}") is not a valid tenant UUID or domain format — check it isn't an application/client ID, object ID, or display name pasted into the wrong field.`);
  }

  // Application (client) IDs in Azure AD are always GUIDs — unlike the
  // tenant field above, there's no "domain" alternative form here, so this
  // one legitimately can be validated strictly.
  if (!UUID_RE.test(clientId)) {
    throw new GraphConfigurationError(`GRAPH_CLIENT_ID ("${clientId}") is not a valid GUID — Azure AD application (client) IDs are always UUIDs; check this isn't a tenant ID, object ID, or secret value pasted into the wrong field.`);
  }

  return { tenantId, clientId, clientSecret };
}

/**
 * Reads a fetch Response body exactly once as text, then decides how to
 * interpret it — never an unconditional response.json() (which throws an
 * opaque "Unexpected token '<'..." with no context when the body turns out
 * to be HTML, e.g. a login page, a proxy/captive-portal interstitial, or any
 * other non-API response sharing the same 200 status a real JSON success
 * would have). On anything other than a genuine JSON body, throws a
 * sanitized error carrying exactly the diagnostic fields needed to tell
 * apart a bad tenant/endpoint value, a redirect, or a proxy — HTTP status,
 * content-type, the requested URL, the final (possibly redirected)
 * response.url, response.redirected, and a short, whitespace-collapsed
 * preview of the body (never the full page, never a token or secret).
 */
async function readJsonResponse<T>(response: Response, requestedUrl: string): Promise<T> {
  return parseJsonBody<T>(await response.text(), response, requestedUrl);
}

/** readJsonResponse's parsing, for a body that was already read. */
function parseJsonBody<T>(text: string, response: Response, requestedUrl: string): T {
  const contentType = response.headers.get("content-type") ?? "(none)";
  const looksLikeJson = contentType.toLowerCase().includes("application/json");

  if (looksLikeJson) {
    try {
      return JSON.parse(text) as T;
    } catch {
      // Content-Type claimed JSON but the body didn't actually parse — still
      // report this as a non-JSON response rather than letting a raw
      // SyntaxError with no context surface further up the call stack.
    }
  }

  const preview = text.replace(/\s+/g, " ").trim().slice(0, 200);
  throw new Error(
    `Expected a JSON response but got ${looksLikeJson ? "unparseable content claiming to be JSON" : "a non-JSON response"} ` +
      `(status=${response.status} ${response.statusText}, content-type="${contentType}", ` +
      `requestedUrl=${requestedUrl}, finalUrl=${response.url}, redirected=${response.redirected}). ` +
      `Body preview: "${preview}"`
  );
}

async function getAccessToken(): Promise<string> {
  const { tenantId, clientId, clientSecret } = readAndValidateGraphCredentials();

  // encodeURIComponent defensively, even though a value that reaches this
  // point has already passed the format validation above (a real UUID/
  // domain has no characters that would ever need encoding) — belt and
  // braces against embedding anything unexpected into the URL path.
  const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`;

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    scope: "https://graph.microsoft.com/.default",
  });

  const response = await fetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!response.ok) {
    // Azure AD's token-endpoint JSON error body (error/error_description/
    // error_codes/correlation_id) never echoes back the client secret or any
    // credential value — it's the actual diagnostic reason (e.g. AADSTS900023
    // "tenant identifier is not a valid DNS name", AADSTS7000215 "invalid
    // client secret", AADSTS700016 "application not found in directory") and
    // is safe to surface in full. When the error body ISN'T JSON (the
    // "Sign in to your account" HTML page case), readJsonResponse's own
    // sanitized error below is used instead — never a raw JSON.parse crash.
    const bodyText = await response.text().catch(() => "");
    const contentType = response.headers.get("content-type") ?? "(none)";
    if (contentType.toLowerCase().includes("application/json")) {
      let detail = bodyText;
      try {
        const parsed = JSON.parse(bodyText) as { error?: string; error_description?: string; correlation_id?: string };
        if (parsed.error) {
          detail = `${parsed.error}: ${(parsed.error_description ?? "").split("\n")[0]}${parsed.correlation_id ? ` (correlation_id: ${parsed.correlation_id})` : ""}`;
        }
      } catch {
        // Claimed JSON but didn't parse — fall through to the raw (already non-secret) body text.
      }
      throw new Error(`Failed to get access token: ${response.status} ${response.statusText} — ${detail}`);
    }
    const preview = bodyText.replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(
      `Failed to get access token: non-JSON response ` +
        `(status=${response.status} ${response.statusText}, content-type="${contentType}", ` +
        `requestedUrl=${tokenUrl}, finalUrl=${response.url}, redirected=${response.redirected}). ` +
        `Body preview: "${preview}"`
    );
  }

  const data = await readJsonResponse<{ access_token: string }>(response, tokenUrl);
  return data.access_token;
}

/**
 * What a successful Graph response is expected to contain:
 *  - "json" (default): a JSON body. 204 No Content returns undefined (as
 *    before); any other empty or malformed body throws — an endpoint that
 *    must return data never silently resolves with nothing.
 *  - "noContent": an action endpoint with no response body, e.g. sendMail,
 *    which Graph v1.0 answers with 202 Accepted and an EMPTY body. 202 or 204
 *    with an empty body returns undefined; a body that is present must still
 *    be valid JSON (and is returned parsed).
 */
export type GraphResponseExpectation = "json" | "noContent";

/** Exported for the regression tests (scripts/test-microsoft-graph-response-handling.ts); app code uses `microsoftGraph`. */
export async function graphRequest<T>(
  path: string,
  options: RequestInit = {},
  expect: GraphResponseExpectation = "json"
): Promise<T> {
  const token = await getAccessToken();
  const baseUrl = "https://graph.microsoft.com/v1.0";
  const requestUrl = `${baseUrl}${path}`;

  const response = await fetch(requestUrl, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    // Sanitized: status/content-type/preview only, never the Authorization
    // header or any part of the token — a 401/403 body from Graph is JSON
    // (error.code/error.message) and safe to include in full; anything else
    // (e.g. an HTML error page from a gateway in front of Graph) is
    // truncated to a short preview instead of dumped whole.
    const bodyText = await response.text().catch(() => "");
    const contentType = response.headers.get("content-type") ?? "(none)";
    const detail = contentType.toLowerCase().includes("application/json")
      ? bodyText
      : bodyText.replace(/\s+/g, " ").trim().slice(0, 200);
    throw new Error(
      `Graph API error ${response.status} ${response.statusText} (content-type="${contentType}", url=${requestUrl}, finalUrl=${response.url}, redirected=${response.redirected}): ${detail}`
    );
  }

  if (response.status === 204) return undefined as T;
  if (expect === "noContent" && response.status === 202) {
    const text = await response.text();
    if (text.trim() === "") return undefined as T;
    return parseJsonBody<T>(text, response, requestUrl);
  }
  return readJsonResponse<T>(response, requestUrl);
}

// The central/support mailbox — used for OUTBOUND sending (sendMail/
// sendTicketReply) unconditionally, and as the default INBOUND mailbox for
// callers that don't have a more specific one (e.g. testConnection's
// backward-compatible central-only check). A FUNCTION, not a top-level
// const — deliberately, matching readAndValidateGraphCredentials' own
// lazy-read convention above: process.env.GRAPH_USER_EMAIL must be read at
// CALL time, not at module-import time, since ES module imports are
// hoisted before any of a caller's own top-level `process.env.X = ...`
// lines run (this bit a test script directly: setting GRAPH_USER_EMAIL
// before its `import` statements textually had no effect on a top-level
// const, since the import already ran first). Exported so other modules
// that need to know "which mailbox is the central one"
// (inbound-mailbox-service.ts, the admin diagnostics UI) read the exact
// same value instead of re-deriving it from process.env themselves.
export function getCentralMailbox(): string {
  return process.env.GRAPH_USER_EMAIL || "kinsenitsupport@kinsen.gr";
}

export const microsoftGraph = {
  /**
   * Fetch messages received on/after `sinceIso` from a specific mailbox's
   * Inbox, oldest first — regardless of their Outlook read/unread state.
   * `mailbox` is always an explicit, caller-supplied address now — never an
   * implicit global (see docs/roadmap-handoff-register.md's inbound-email
   * multi-mailbox fix): the central support mailbox and every configured
   * Department.inboundEmail are all genuinely pollable mailboxes, not just
   * the one hardcoded address this used to be limited to.
   *
   * Deliberately NOT filtered by `isRead` (that was this function's
   * original design, replaced for a real reason — see
   * lib/ticket-email-service.ts's processInboundEmails and
   * MailboxPollCursor for the full rationale): some users only have
   * Outlook access to these shared mailboxes, never this app, so this app
   * must never mark anything read or move anything out of the Inbox on
   * their behalf — Outlook's own read/unread state is no longer used as
   * this app's "have we already looked at this" signal at all. `sinceIso`
   * is each mailbox's own persisted MailboxPollCursor instead.
   *
   * `ge` (inclusive), not `gt` — the cursor is set to the LAST message's
   * own receivedDateTime after a successful batch, so an exclusive `gt`
   * would silently skip any OTHER message that happens to share that exact
   * same timestamp. The resulting "refetch the boundary message again next
   * time" is harmless: it's always caught by the existing messageId-based
   * dedup in processInboundEmails, never creates a duplicate Ticket/
   * PendingTicket.
   */
  async getMessagesSince(mailbox: string, sinceIso: string, top = 50): Promise<GraphMailMessage[]> {
    const select = [
      "id", "subject", "bodyPreview", "body", "from", "toRecipients",
      "internetMessageId", "conversationId", "receivedDateTime",
      "hasAttachments", "isRead", "internetMessageHeaders",
    ].join(",");
    const data = await graphRequest<{ value: GraphMailMessage[] }>(
      `/users/${encodeURIComponent(mailbox)}/mailFolders/Inbox/messages?$filter=receivedDateTime ge ${sinceIso}&$top=${top}&$orderby=receivedDateTime asc&$select=${select}&$expand=attachments`
    );
    return data.value;
  },

  /**
   * Looks up ONE message in a specific mailbox by its RFC 5322
   * internetMessageId (the same value stored as PendingTicket.emailMessageId
   * / Ticket.emailMessageId / TicketMessage.emailMessageId) — read-only,
   * never marks it read or moves it. Searches the whole mailbox (Graph's
   * `internetMessageId` filter isn't folder-scoped), so it finds a message
   * regardless of which folder it currently sits in (e.g. "Processed").
   * Built for narrowly-scoped historical-body recovery (see
   * scripts/repair-flattened-table-layout-bodies.ts) — NOT used by the
   * normal inbound-polling path above (getMessagesSince). Returns null (not a thrown error) when no message with this
   * ID exists in this mailbox — a genuinely unexceptional "not found," e.g.
   * the message was permanently deleted or purged by mailbox retention.
   */
  async getMessageByInternetMessageId(mailbox: string, internetMessageId: string): Promise<GraphMailMessage | null> {
    const select = [
      "id", "subject", "bodyPreview", "body", "from", "toRecipients",
      "internetMessageId", "conversationId", "receivedDateTime",
      "hasAttachments", "isRead", "internetMessageHeaders",
    ].join(",");
    // internetMessageId values are angle-bracket-wrapped and can contain
    // characters ($filter's own single-quote escaping is the only concern
    // here — Graph's OData filter, not a URL) — a literal `'` inside the ID
    // is escaped by doubling it, the standard OData string-literal rule.
    const escaped = internetMessageId.replace(/'/g, "''");
    const data = await graphRequest<{ value: GraphMailMessage[] }>(
      `/users/${encodeURIComponent(mailbox)}/messages?$filter=${encodeURIComponent(`internetMessageId eq '${escaped}'`)}&$top=1&$select=${select}&$expand=attachments`
    );
    return data.value[0] ?? null;
  },

  /**
   * Send an email from the central support mailbox. Deliberately NOT
   * mailbox-parameterized — outbound replies/notifications always come from
   * getCentralMailbox() regardless of which mailbox a thread's inbound messages
   * were polled from, so a reply never appears to come from a department's
   * or an individual's personal mailbox.
   */
  async sendMail(payload: SendMailPayload): Promise<void> {
    // Graph v1.0 sendMail answers 202 Accepted with an EMPTY body (one
    // request, no retry — a send is never repeated here).
    await graphRequest(
      `/users/${encodeURIComponent(getCentralMailbox())}/sendMail`,
      {
        method: "POST",
        body: JSON.stringify({ ...payload, saveToSentItems: true }),
      },
      "noContent"
    );
  },

  /**
   * Validate Microsoft Graph credentials and access to ONE mailbox — the
   * shared implementation behind both testConnection (central mailbox,
   * backward-compatible response shape) and the admin diagnostics route's
   * per-department-mailbox checks (app/api/admin/email/test-connection/route.ts).
   * Never throws — every failure is a typed result.
   */
  async testMailboxAccess(mailbox: string): Promise<{
    ok: boolean;
    mailboxEmail?: string;
    unreadCount?: number;
    error?: string;
    details?: string;
  }> {
    let token: string;
    try {
      token = await getAccessToken();
    } catch (err) {
      return {
        ok: false,
        error: "Failed to acquire access token — check GRAPH_TENANT_ID, GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET",
        details: err instanceof Error ? err.message : String(err),
      };
    }

    try {
      const base = "https://graph.microsoft.com/v1.0";
      const hdrs = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const encoded = encodeURIComponent(mailbox);
      const [profileRes, inboxRes] = await Promise.all([
        fetch(`${base}/users/${encoded}?$select=mail,userPrincipalName`, { headers: hdrs }),
        fetch(
          `${base}/users/${encoded}/mailFolders/Inbox/messages?$filter=isRead eq false&$top=1&$select=id`,
          { headers: hdrs }
        ),
      ]);

      if (!profileRes.ok) {
        const errText = await profileRes.text().catch(() => "");
        const errContentType = profileRes.headers.get("content-type") ?? "(none)";
        const details = errContentType.toLowerCase().includes("application/json")
          ? errText
          : `non-JSON response (content-type="${errContentType}", finalUrl=${profileRes.url}, redirected=${profileRes.redirected}): ${errText.replace(/\s+/g, " ").trim().slice(0, 200)}`;
        return {
          ok: false,
          error: `Mailbox access failed (HTTP ${profileRes.status}) — Graph can't reach this mailbox (wrong address, not a real mailbox — e.g. a distribution-only address, or missing Mail.Read permission)`,
          details,
        };
      }

      const profile = await readJsonResponse<{ mail?: string; userPrincipalName?: string }>(profileRes, profileRes.url);
      const inbox = inboxRes.ok
        ? await readJsonResponse<{ value: unknown[] }>(inboxRes, inboxRes.url)
        : { value: [] };

      return {
        ok: true,
        mailboxEmail: profile.mail ?? profile.userPrincipalName ?? mailbox,
        unreadCount: inbox.value.length,
      };
    } catch (err) {
      return {
        ok: false,
        error: "Mailbox connectivity error",
        details: err instanceof Error ? err.message : String(err),
      };
    }
  },

  /**
   * Validate Microsoft Graph credentials and CENTRAL mailbox access.
   * Returns structured result for the admin diagnostics panel — response
   * shape kept exactly as before (tokenOk/mailboxOk/mailboxEmail/
   * unreadCount/error/details) for backward compatibility; per-department-
   * mailbox diagnostics are a separate, additive concern (see
   * app/api/admin/email/test-connection/route.ts, which calls
   * testMailboxAccess above once per configured department mailbox too).
   */
  async testConnection(): Promise<{
    tokenOk: boolean;
    mailboxOk: boolean;
    mailboxEmail?: string;
    unreadCount?: number;
    error?: string;
    details?: string;
  }> {
    const result = await microsoftGraph.testMailboxAccess(getCentralMailbox());
    // tokenOk was historically distinguishable from mailboxOk (a bad token
    // fails before any mailbox call) — testMailboxAccess's `error` message
    // for that case already starts with "Failed to acquire access token",
    // so token-vs-mailbox failure is still distinguishable by an admin
    // reading the error text, without needing two separate booleans here.
    const tokenFailed = !result.ok && result.error?.startsWith("Failed to acquire access token");
    return {
      tokenOk: !tokenFailed,
      mailboxOk: result.ok,
      mailboxEmail: result.mailboxEmail,
      unreadCount: result.unreadCount,
      error: result.error,
      details: result.details,
    };
  },

  /**
   * Send a ticket reply notification email.
   */
  async sendTicketReply(params: {
    to: string;
    toName?: string;
    subject: string;
    htmlBody: string;
    ticketNumber: number;
  }): Promise<void> {
    const { formatTicketNumber } = await import("@/lib/utils");
    const ref = formatTicketNumber(params.ticketNumber);

    await microsoftGraph.sendMail({
      message: {
        subject: params.subject.includes(ref) ? params.subject : `Re: [${ref}] ${params.subject}`,
        body: { contentType: "HTML", content: params.htmlBody },
        toRecipients: [
          {
            emailAddress: {
              address: params.to,
              name: params.toName,
            },
          },
        ],
        internetMessageHeaders: [
          { name: "X-Ticket-Number", value: ref },
          { name: "X-Ticket-ID", value: String(params.ticketNumber) },
        ],
      },
    });
  },
};

export type { GraphMailMessage, GraphAttachment };
