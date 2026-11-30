/**
 * SQLGeneral "Synchronize Users" — one admin operation that
 *   (1) PROVISIONS missing users found in SQLGeneral (active, kinsen.gr /
 *       saracakis.gr, verified in Microsoft Entra), and
 *   (2) QUEUES every matched user (new and existing) for the EXISTING
 *       SQLGeneral placement worker (sqlgeneral-user-sync-service.ts).
 *
 * It is NOT a second sync engine:
 *  - Users are created with the SAME builder the Entra directory sync uses
 *    (buildDirectoryUserCreateData: microsoftUserId, MICROSOFT provider, no
 *    password, Default Global Role). First Microsoft login then links by
 *    oid/email — the existing mechanism.
 *  - Company/Department creation, mappings and (primary/secondary)
 *    placement stay entirely the worker's job, on the existing persistent
 *    queue (SqlGeneralUserSyncAttempt) and the existing cron — nothing here
 *    runs placement, and nothing runs after the HTTP response.
 *  - Entra stays the identity + manager authority (no name/manager writes
 *    here); SQLGeneral stays the placement authority (via the worker).
 *
 * Never: deletes/deactivates/reactivates users, Companies or Departments;
 * changes roles, permissions, memberships, Microsoft bindings or an
 * existing user's fields. Ambiguous or conflicting records are skipped and
 * reported, never guessed.
 *
 * Preview and Apply share ONE planner (planSqlGeneralUserSync), so Preview
 * shows exactly what Apply would do; Apply re-validates every row against
 * the database at write time. Network calls (SQLGeneral, Graph) happen
 * before the shared OrganizationSyncLock is taken; the lock is held only for
 * short write chunks, and contention never costs the worker a retry (see
 * deferClaimForLockContention there).
 */
import { OrganizationSyncStatus, OrganizationSyncType, Prisma, SqlGeneralUserSyncStatus } from "@prisma/client";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { normalizeEmail } from "@/lib/services/email-identity";
import { isAllowedOrganizationEmail } from "@/lib/allowed-email-domains";
import { isSqlGeneralSyncEnabled, listAllSqlGeneralUsers, type SqlGeneralUserRecord } from "@/lib/sqlgeneral-api-client";
import { buildDirectoryUserCreateData, fetchAllTenantUsers, validateDirectoryUser, type GraphDirectoryUser } from "@/lib/services/organization-directory-sync-service";
import { acquireOrganizationSyncLock, releaseOrganizationSyncLock } from "@/lib/services/organization-sync-orchestrator";

export type SyncAction = "provision" | "queue" | "unchanged" | "skipped" | "conflict";
export type SyncResultCategory = "provisioned" | "queued" | "unchanged" | "skipped" | "conflict" | "failed";

export type SyncReason =
  // skipped
  | "sqlgeneral_inactive"
  | "missing_mail"
  | "domain_not_eligible"
  | "not_in_entra"
  | "entra_account_disabled"
  | "local_user_inactive"
  // conflict
  | "duplicate_mail_in_sqlgeneral"
  | "duplicate_username_in_sqlgeneral"
  | "multiple_entra_accounts"
  | "entra_account_claimed_by_another_record"
  | "entra_username_mismatch"
  | "identity_split"
  | "email_linked_to_different_microsoft_user"
  | "duplicate_local_match"
  | "queued_username_conflict"
  // queue / unchanged
  | "new_user"
  | "queue_new"
  | "queue_recover"
  | "queue_refresh"
  | "queue_fill_username"
  | "already_queued"
  | "processing"
  // apply-time
  | "changed_since_preview"
  | "write_failed";

export const SYNC_REASON_LABELS: Record<SyncReason, string> = {
  sqlgeneral_inactive: "Inactive in SQLGeneral",
  missing_mail: "No email in SQLGeneral",
  domain_not_eligible: "Email domain is not kinsen.gr / saracakis.gr",
  not_in_entra: "No matching Microsoft Entra account — not provisioned",
  entra_account_disabled: "Microsoft Entra account is disabled — not provisioned",
  local_user_inactive: "Local user is inactive — left unchanged (never reactivated)",
  duplicate_mail_in_sqlgeneral: "Same email appears on more than one SQLGeneral record",
  duplicate_username_in_sqlgeneral: "Same username appears on more than one SQLGeneral record",
  multiple_entra_accounts: "More than one Microsoft Entra account matches this email",
  entra_account_claimed_by_another_record: "The matching Entra account also matches another SQLGeneral record",
  entra_username_mismatch: "Entra on-premises username differs from the SQLGeneral username",
  identity_split: "Email and Microsoft account point to two different local users",
  email_linked_to_different_microsoft_user: "Local user with this email is linked to a different Microsoft account",
  duplicate_local_match: "Another SQLGeneral record already matches this local user",
  queued_username_conflict: "A different SQLGeneral username is already recorded for this user",
  new_user: "Verified in Entra — will be created and queued for placement",
  queue_new: "Existing user — will be queued for placement",
  queue_recover: "Existing user — username recovered, will be queued for placement",
  queue_refresh: "Existing user — will be re-queued for placement",
  queue_fill_username: "Already queued — SQLGeneral username will be recorded",
  already_queued: "Already queued for placement",
  processing: "Placement currently in progress",
  changed_since_preview: "Changed since planning — re-run Synchronize Users",
  write_failed: "Write failed — see server logs",
};

export interface SyncPlanRow {
  username: string;
  mail: string | null;
  company: string | null;
  department: string | null;
  action: SyncAction;
  reason: SyncReason;
  localUserId: string | null;
  graphId: string | null;
  attemptStatus: SqlGeneralUserSyncStatus | null;
  /** Internal (not serialized to the client): the verified Entra record used for provisioning. */
  graphUser?: GraphDirectoryUser;
  /** Internal: normalized email used for provisioning. */
  email?: string;
}

export interface SyncPlanCounts {
  total: number;
  provision: number;
  queue: number;
  unchanged: number;
  skipped: number;
  conflict: number;
}

export type SyncPlanResult = { ok: true; rows: SyncPlanRow[]; counts: SyncPlanCounts } | { ok: false; code: "sqlgeneral_unavailable" | "entra_unavailable"; reason: string };

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

function countPlan(rows: SyncPlanRow[]): SyncPlanCounts {
  const c: SyncPlanCounts = { total: rows.length, provision: 0, queue: 0, unchanged: 0, skipped: 0, conflict: 0 };
  for (const r of rows) c[r.action]++;
  return c;
}

type LocalUser = { id: string; email: string; microsoftUserId: string | null; isActive: boolean };
type AttemptRow = { userId: string; status: SqlGeneralUserSyncStatus; sqlGeneralUsername: string | null };

/**
 * Pure attempt-row decision for an EXISTING, active local user — the same
 * per-status semantics as the existing manual refresh / login enqueue, plus
 * a hard rule: an already-recorded, DIFFERENT username is never overwritten.
 */
export function classifyAttempt(attempt: AttemptRow | null, username: string): { action: "queue" | "unchanged" | "conflict"; reason: SyncReason } {
  if (!attempt) return { action: "queue", reason: "queue_new" };
  const recorded = attempt.sqlGeneralUsername?.trim() || null;
  if (recorded && norm(recorded) !== norm(username)) return { action: "conflict", reason: "queued_username_conflict" };
  switch (attempt.status) {
    case SqlGeneralUserSyncStatus.PROCESSING:
      return { action: "unchanged", reason: "processing" };
    case SqlGeneralUserSyncStatus.PENDING:
      return recorded ? { action: "unchanged", reason: "already_queued" } : { action: "queue", reason: "queue_fill_username" };
    case SqlGeneralUserSyncStatus.SKIPPED_NO_USERNAME:
      return { action: "queue", reason: "queue_recover" };
    default: // SUCCEEDED / FAILED_PERMANENT
      return { action: "queue", reason: "queue_refresh" };
  }
}

/** Read-only planner — the single source of truth for Preview AND Apply. Never writes. */
export async function planSqlGeneralUserSync(): Promise<SyncPlanResult> {
  const sg = await listAllSqlGeneralUsers();
  if (!sg.ok) return { ok: false, code: "sqlgeneral_unavailable", reason: sg.reason };
  const graph = await fetchAllTenantUsers();
  if (!graph.ok) return { ok: false, code: "entra_unavailable", reason: graph.reason };

  // Entra index: only real, eligible member accounts (guest/service/other-domain excluded by the shared rule).
  const graphByKey = new Map<string, GraphDirectoryUser[]>();
  for (const g of graph.users) {
    if (!validateDirectoryUser(g).valid) continue;
    for (const key of new Set([norm(g.mail), norm(g.userPrincipalName)].filter(Boolean))) {
      const list = graphByKey.get(key) ?? [];
      list.push(g);
      graphByKey.set(key, list);
    }
  }

  const base = (r: SqlGeneralUserRecord) => ({ username: r.username, mail: r.mail, company: r.company, department: r.department, localUserId: null, graphId: null, attemptStatus: null });
  const rows: SyncPlanRow[] = [];
  const candidates: { rec: SqlGeneralUserRecord; email: string }[] = [];
  for (const rec of sg.users) {
    if (rec.active !== true) { rows.push({ ...base(rec), action: "skipped", reason: "sqlgeneral_inactive" }); continue; }
    if (!rec.mail?.trim()) { rows.push({ ...base(rec), action: "skipped", reason: "missing_mail" }); continue; }
    if (!isAllowedOrganizationEmail(rec.mail)) { rows.push({ ...base(rec), action: "skipped", reason: "domain_not_eligible" }); continue; }
    candidates.push({ rec, email: normalizeEmail(rec.mail) });
  }

  // Duplicates inside SQLGeneral (among eligible active records) are never guessed.
  const mailCount = new Map<string, number>();
  const userCount = new Map<string, number>();
  for (const c of candidates) {
    mailCount.set(c.email, (mailCount.get(c.email) ?? 0) + 1);
    userCount.set(norm(c.rec.username), (userCount.get(norm(c.rec.username)) ?? 0) + 1);
  }

  // Which Entra account does each candidate resolve to (for cross-record claims)?
  const graphMatches = new Map<SqlGeneralUserRecord, GraphDirectoryUser[]>();
  const graphClaims = new Map<string, number>();
  for (const c of candidates) {
    const uniq = Array.from(new Map((graphByKey.get(c.email) ?? []).map((g) => [g.id, g])).values());
    graphMatches.set(c.rec, uniq);
    if (uniq.length === 1) graphClaims.set(uniq[0].id, (graphClaims.get(uniq[0].id) ?? 0) + 1);
  }

  const emails = candidates.map((c) => c.email);
  const graphIds = Array.from(new Set(Array.from(graphMatches.values()).flat().map((g) => g.id)));
  const locals = await prisma.user.findMany({
    where: { OR: [{ email: { in: emails } }, ...(graphIds.length ? [{ microsoftUserId: { in: graphIds } }] : [])] },
    select: { id: true, email: true, microsoftUserId: true, isActive: true },
  });
  const localByEmail = new Map(locals.map((u) => [normalizeEmail(u.email), u]));
  const localByGraphId = new Map(locals.filter((u) => u.microsoftUserId).map((u) => [u.microsoftUserId as string, u]));
  const attempts = locals.length ? await prisma.sqlGeneralUserSyncAttempt.findMany({ where: { userId: { in: locals.map((u) => u.id) } }, select: { userId: true, status: true, sqlGeneralUsername: true } }) : [];
  const attemptByUser = new Map(attempts.map((a) => [a.userId, a]));

  const claimedLocal = new Set<string>();
  for (const { rec, email } of candidates) {
    const row = (action: SyncAction, reason: SyncReason, extra: Partial<SyncPlanRow> = {}) => rows.push({ ...base(rec), action, reason, ...extra });
    if ((mailCount.get(email) ?? 0) > 1) { row("conflict", "duplicate_mail_in_sqlgeneral"); continue; }
    if ((userCount.get(norm(rec.username)) ?? 0) > 1) { row("conflict", "duplicate_username_in_sqlgeneral"); continue; }

    const matches = graphMatches.get(rec) ?? [];
    if (matches.length > 1) { row("conflict", "multiple_entra_accounts"); continue; }
    const g = matches[0] ?? null;
    if (g && (graphClaims.get(g.id) ?? 0) > 1) { row("conflict", "entra_account_claimed_by_another_record", { graphId: g.id }); continue; }
    // A missing on-prem username is fine (cloud-only); a populated, different one is a conflict.
    if (g && g.onPremisesSamAccountName?.trim() && norm(g.onPremisesSamAccountName) !== norm(rec.username)) { row("conflict", "entra_username_mismatch", { graphId: g.id }); continue; }

    const byEmail = localByEmail.get(email) ?? null;
    const byGraph = g ? localByGraphId.get(g.id) ?? null : null;
    if (byEmail && byGraph && byEmail.id !== byGraph.id) { row("conflict", "identity_split", { graphId: g?.id ?? null }); continue; }
    if (byEmail && g && byEmail.microsoftUserId && byEmail.microsoftUserId !== g.id) { row("conflict", "email_linked_to_different_microsoft_user", { graphId: g.id, localUserId: byEmail.id }); continue; }
    const local: LocalUser | null = byGraph ?? byEmail;

    if (local) {
      if (claimedLocal.has(local.id)) { row("conflict", "duplicate_local_match", { localUserId: local.id }); continue; }
      claimedLocal.add(local.id);
      const attempt = attemptByUser.get(local.id) ?? null;
      if (!local.isActive) { row("skipped", "local_user_inactive", { localUserId: local.id, attemptStatus: attempt?.status ?? null }); continue; }
      const decision = classifyAttempt(attempt, rec.username);
      row(decision.action, decision.reason, { localUserId: local.id, graphId: g?.id ?? local.microsoftUserId, attemptStatus: attempt?.status ?? null });
      continue;
    }

    if (!g) { row("skipped", "not_in_entra"); continue; }
    if (g.accountEnabled === false) { row("skipped", "entra_account_disabled", { graphId: g.id }); continue; }
    row("provision", "new_user", { graphId: g.id, graphUser: g, email });
  }

  return { ok: true, rows, counts: countPlan(rows) };
}

/** Client-safe copy of a plan row (drops the internal Entra record). */
export function toPublicRow(r: SyncPlanRow) {
  const { graphUser: _g, email: _e, ...rest } = r;
  return { ...rest, reasonLabel: SYNC_REASON_LABELS[r.reason] };
}

// ─── Durable Apply job ───────────────────────────────────────────────────────
//
// Apply (HTTP) only PERSISTS the request: one OrganizationSyncRun row
// (type SQLGENERAL_USER_SYNC, status RUNNING, summary.phase "queued") and
// returns 202 + runId. The existing SQLGeneral worker route (Vercel cron /
// Docker sidecar) then drives it via processSqlGeneralUserSyncJob:
//
//   claim     — atomic ownership (claimToken + heartbeatAt). A live owner is
//               never displaced; a stale one (no heartbeat within the phase's
//               lease) is taken over by the next tick, with a new token, so
//               every write of the old owner is fenced off.
//   planning  — the existing planner (network calls, NO lock), result stored
//               once in run.plan (actionable rows only) + summary counts.
//   applying  — bounded chunks under the organization lock with a SHORT,
//               renewed lease. Each row's writes AND its progress checkpoint
//               (cursor, counts, user ids) commit in ONE transaction that is
//               fenced on both the lock owner and the job token — so a crash
//               at any point either committed the row and its progress, or
//               neither: resume never duplicates users, queue rows or counts.
//   finalize  — SUCCEEDED / PARTIAL, plan cleared, ownership released.
//
// Never RUNNING forever: too many takeovers, too old, abandoned (no
// heartbeat for JOB_ABANDON_MS, e.g. no worker running), or the sync flag
// turned off -> FAILED with a reason. Overlapping jobs are impossible: a
// partial unique index allows one RUNNING SQLGENERAL_USER_SYNC run.

export interface SyncRunSummary {
  version: 2;
  /** queued -> planning -> applying -> completed | failed */
  phase: "queued" | "planning" | "applying" | "completed" | "failed";
  counts: Record<SyncResultCategory, number> & { total: number };
  /** Next plan index to apply (== rows applied so far). */
  cursor: number;
  /** Actionable rows in the plan (provision + queue). */
  planned: number;
  /** Times a stale owner was taken over (bounded by MAX_TAKEOVERS). */
  takeovers: number;
  /** Users this run created (each also queued for placement). */
  provisionedUserIds: string[];
  /** Existing users this run queued / re-queued for placement. */
  queuedUserIds: string[];
  /** Matched users already queued or in progress — left as they were. */
  unchangedUserIds: string[];
  /** Skipped / conflict / failed records with their reason (bounded). */
  issues: { username: string; mail: string | null; category: SyncResultCategory; reason: SyncReason }[];
  issuesTruncated: boolean;
  primaryPlacementEnabled: boolean;
}

export type RequestSyncResult =
  | { ok: true; runId: string }
  | { ok: false; code: "sqlgeneral_sync_disabled"; reason: string }
  | { ok: false; code: "sync_already_running"; reason: string; runId: string | null };

/** Stored plan row (actionable only) — the minimal Entra fields the shared user builder needs. */
interface StoredPlanRow {
  u: string; // SQLGeneral username
  m: string | null; // SQLGeneral mail
  a: "provision" | "queue";
  r: SyncReason;
  uid: string | null; // local user (queue)
  e: string | null; // normalized email (provision)
  g: GraphDirectoryUser | null; // verified Entra record (provision)
}

export const JOB_TUNING = {
  /** Rows per lock hold (the lock is released between chunks so Entra / placement writes can interleave). */
  chunkSize: 25,
  /** Organization-lock lease for a chunk; renewed on every row. A crashed holder's lock expires after this. */
  lockLeaseMs: 60_000,
  /** No heartbeat for this long while APPLYING -> owner presumed dead, next tick takes over. */
  applyingLeaseMs: 2 * 60_000,
  /** Planning is one network-bound step (full SQLGeneral + Entra listing) -> longer lease. */
  planningLeaseMs: 15 * 60_000,
  /** Work budget per worker tick for the applying loop. */
  tickBudgetMs: Number(process.env.SQLGENERAL_USER_SYNC_JOB_BUDGET_MS) || 20_000,
  maxTakeovers: 5,
  /** Never RUNNING longer than this in total. */
  maxAgeMs: 6 * 60 * 60_000,
  /** No heartbeat / never claimed for this long (e.g. no worker running) -> FAILED. */
  abandonMs: 2 * 60 * 60_000,
};

const MAX_STORED_ISSUES = 2000;

class OwnershipLost extends Error {
  constructor(what: "lock" | "job") {
    super(`ownership_lost:${what}`);
  }
}

function emptySummary(): SyncRunSummary {
  return {
    version: 2,
    phase: "queued",
    counts: { total: 0, provisioned: 0, queued: 0, unchanged: 0, skipped: 0, conflict: 0, failed: 0 },
    cursor: 0,
    planned: 0,
    takeovers: 0,
    provisionedUserIds: [],
    queuedUserIds: [],
    unchangedUserIds: [],
    issues: [],
    issuesTruncated: false,
    primaryPlacementEnabled: process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED === "true",
  };
}

function addResult(s: SyncRunSummary, row: { u: string; m: string | null }, category: SyncResultCategory, reason: SyncReason, userId: string | null) {
  s.counts[category]++;
  if (category === "provisioned" && userId) s.provisionedUserIds.push(userId);
  else if (category === "queued" && userId) s.queuedUserIds.push(userId);
  else if (category === "unchanged" && userId) s.unchangedUserIds.push(userId);
  else if (category === "skipped" || category === "conflict" || category === "failed") {
    if (s.issues.length < MAX_STORED_ISSUES) s.issues.push({ username: row.u, mail: row.m, category, reason });
    else s.issuesTruncated = true;
  }
}

/**
 * POST .../apply: persists the request and returns immediately. Requires
 * SQLGENERAL_SYNC_ENABLED. One running job at a time (DB-enforced).
 */
export async function requestSqlGeneralUserSync(actorId: string): Promise<RequestSyncResult> {
  if (!isSqlGeneralSyncEnabled()) {
    return { ok: false, code: "sqlgeneral_sync_disabled", reason: "SQLGeneral synchronization is disabled (SQLGENERAL_SYNC_ENABLED). Users would be created without any placement, so Apply is not allowed." };
  }
  await expireAbandonedSqlGeneralUserSyncJobs();
  try {
    const run = await prisma.organizationSyncRun.create({
      data: { type: OrganizationSyncType.SQLGENERAL_USER_SYNC, status: OrganizationSyncStatus.RUNNING, triggeredById: actorId, summary: emptySummary() as unknown as Prisma.InputJsonValue },
      select: { id: true },
    });
    console.info(JSON.stringify({ event: "sqlgeneral_user_sync_requested", runId: run.id, actorId, at: new Date().toISOString() }));
    return { ok: true, runId: run.id };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const running = await prisma.organizationSyncRun.findFirst({ where: { type: OrganizationSyncType.SQLGENERAL_USER_SYNC, status: OrganizationSyncStatus.RUNNING }, select: { id: true } });
      return { ok: false, code: "sync_already_running", reason: "A Synchronize Users run is already in progress.", runId: running?.id ?? null };
    }
    throw e;
  }
}

/** Marks jobs nobody has worked on for JOB_TUNING.abandonMs (or older than maxAgeMs) as FAILED, so none stays RUNNING forever. */
export async function expireAbandonedSqlGeneralUserSyncJobs(now = new Date()): Promise<number> {
  const abandonBefore = new Date(now.getTime() - JOB_TUNING.abandonMs);
  const tooOld = new Date(now.getTime() - JOB_TUNING.maxAgeMs);
  const stale = await prisma.organizationSyncRun.findMany({
    where: {
      type: OrganizationSyncType.SQLGENERAL_USER_SYNC,
      status: OrganizationSyncStatus.RUNNING,
      OR: [{ startedAt: { lt: tooOld } }, { heartbeatAt: { lt: abandonBefore } }, { heartbeatAt: null, startedAt: { lt: abandonBefore } }],
    },
    select: { id: true, claimToken: true },
  });
  let n = 0;
  for (const r of stale) {
    if (await failJob(r.id, r.claimToken, "Abandoned: no worker progress within the allowed time. Re-run Synchronize Users to continue (already-applied users are kept).")) n++;
  }
  return n;
}

/** FAILED + cleanup, fenced on the token we last saw (null = never claimed). */
async function failJob(runId: string, token: string | null, reason: string): Promise<boolean> {
  const run = await prisma.organizationSyncRun.findUnique({ where: { id: runId }, select: { summary: true, claimToken: true, status: true } });
  if (!run || run.status !== OrganizationSyncStatus.RUNNING || run.claimToken !== token) return false;
  const s = (run.summary as unknown as SyncRunSummary) ?? emptySummary();
  s.phase = "failed";
  const r = await prisma.organizationSyncRun.updateMany({
    where: { id: runId, status: OrganizationSyncStatus.RUNNING, claimToken: token },
    data: {
      status: s.counts.provisioned + s.counts.queued > 0 ? OrganizationSyncStatus.PARTIAL : OrganizationSyncStatus.FAILED,
      completedAt: new Date(),
      lastError: reason,
      claimToken: null,
      plan: Prisma.DbNull,
      summary: s as unknown as Prisma.InputJsonValue,
      usersScanned: s.counts.total,
      usersUpdated: s.counts.provisioned + s.counts.queued,
      usersSkipped: s.counts.skipped + s.counts.conflict,
      errorCount: s.counts.failed,
    },
  });
  if (r.count === 1) console.warn(JSON.stringify({ event: "sqlgeneral_user_sync_failed", runId, reason, at: new Date().toISOString() }));
  return r.count === 1;
}

/** Applies ONE planned row inside the caller's transaction, re-validating against the current database. */
async function applyRowTx(tx: Prisma.TransactionClient, row: StoredPlanRow): Promise<{ category: SyncResultCategory; reason: SyncReason; userId: string | null }> {
  if (row.a === "provision") {
    const email = row.e!;
    const g = row.g!;
    const clash = await tx.user.findFirst({ where: { OR: [{ email }, { microsoftUserId: g.id }] }, select: { id: true } });
    if (clash) return { category: "conflict", reason: "changed_since_preview", userId: clash.id };
    // No Entra-derived company: SQLGeneral is the placement authority, applied by the worker from the queue row below.
    const created = await tx.user.create({ data: await buildDirectoryUserCreateData(g, email, null), select: { id: true } });
    await tx.sqlGeneralUserSyncAttempt.create({ data: { userId: created.id, sqlGeneralUsername: row.u.trim(), status: SqlGeneralUserSyncStatus.PENDING } });
    return { category: "provisioned", reason: "new_user", userId: created.id };
  }
  const userId = row.uid!;
  const user = await tx.user.findUnique({ where: { id: userId }, select: { isActive: true } });
  if (!user || !user.isActive) return { category: "skipped", reason: "changed_since_preview", userId };
  const attempt = await tx.sqlGeneralUserSyncAttempt.findUnique({ where: { userId }, select: { userId: true, status: true, sqlGeneralUsername: true } });
  const decision = classifyAttempt(attempt, row.u);
  if (decision.action === "conflict") return { category: "conflict", reason: decision.reason, userId };
  if (decision.action === "unchanged") return { category: "unchanged", reason: decision.reason, userId };
  const username = row.u.trim();
  if (!attempt) {
    await tx.sqlGeneralUserSyncAttempt.create({ data: { userId, sqlGeneralUsername: username, status: SqlGeneralUserSyncStatus.PENDING } });
  } else {
    const data = attempt.status === SqlGeneralUserSyncStatus.PENDING
      ? { sqlGeneralUsername: username }
      : { status: SqlGeneralUserSyncStatus.PENDING, sqlGeneralUsername: username, attemptCount: 0, lastError: null };
    const r = await tx.sqlGeneralUserSyncAttempt.updateMany({ where: { userId, status: attempt.status }, data });
    if (r.count !== 1) return { category: "unchanged", reason: "changed_since_preview", userId };
  }
  return { category: "queued", reason: decision.reason, userId };
}

/**
 * Fences + checkpoints inside the row's transaction:
 *  - the organization lock must still be ours (renewed here; the UPDATE also
 *    row-locks the singleton until commit, so nobody can take it over
 *    mid-row), and
 *  - the job must still be ours (same claimToken, still RUNNING).
 * Then advances cursor/counts/ids in the SAME transaction as the row writes.
 */
async function fenceAndCheckpoint(
  tx: Prisma.TransactionClient,
  job: JobOwnership,
  index: number,
  row: StoredPlanRow,
  res: { category: SyncResultCategory; reason: SyncReason; userId: string | null }
) {
  const lockOk = await tx.$executeRaw`
    UPDATE "OrganizationSyncLock" SET "expiresAt" = (now() AT TIME ZONE 'UTC') + make_interval(secs => ${job.lockLeaseMs / 1000})
    WHERE id = 'singleton' AND "isLocked" = true AND "runId" = ${job.lockId}`;
  if (lockOk !== 1) throw new OwnershipLost("lock");
  const runs = await tx.$queryRaw<{ summary: unknown }[]>`
    SELECT summary FROM "OrganizationSyncRun" WHERE id = ${job.runId} AND "claimToken" = ${job.token} AND status = 'RUNNING' FOR UPDATE`;
  if (runs.length !== 1) throw new OwnershipLost("job");
  const s = runs[0].summary as SyncRunSummary;
  if (s.cursor !== index) throw new OwnershipLost("job"); // someone else advanced it — never double-apply
  addResult(s, row, res.category, res.reason, res.userId);
  s.cursor = index + 1;
  await tx.organizationSyncRun.update({ where: { id: job.runId }, data: { summary: s as unknown as Prisma.InputJsonValue, heartbeatAt: new Date() } });
}

/** The tick's ownership of the job + the organization lock (and the lock lease it renews per row). */
type JobOwnership = { runId: string; token: string; lockId: string; lockLeaseMs: number };

async function processRow(job: JobOwnership, index: number, row: StoredPlanRow) {
  try {
    return await prisma.$transaction(async (tx) => {
      const res = await applyRowTx(tx, row);
      await fenceAndCheckpoint(tx, job, index, row, res);
      return res;
    });
  } catch (e) {
    if (e instanceof OwnershipLost) throw e;
    // The row's own writes rolled back (e.g. concurrent creation of the same identity). Record the outcome, still fenced.
    const res =
      e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
        ? { category: "conflict" as const, reason: "changed_since_preview" as const, userId: null }
        : { category: "failed" as const, reason: "write_failed" as const, userId: row.uid };
    if (res.category === "failed") console.error("[sqlgeneral-user-directory-sync] row failed", { runId: job.runId, index, username: row.u, reason: e instanceof Error ? e.message : String(e) });
    await prisma.$transaction((tx) => fenceAndCheckpoint(tx, job, index, row, res));
    return res;
  }
}

export interface JobTickResult {
  /** What this tick did. */
  outcome: "idle" | "busy_owner" | "planned" | "progress" | "lock_busy" | "completed" | "failed" | "ownership_lost";
  runId: string | null;
  applied: number;
}

/**
 * One bounded worker tick for the (single) running Synchronize Users job.
 * Safe to call concurrently and repeatedly — ownership is atomic and fenced.
 * `hooks` exist only for tests (simulating a crash mid-batch).
 */
export async function processSqlGeneralUserSyncJob(
  options: { now?: () => Date; tuning?: Partial<typeof JOB_TUNING>; hooks?: { afterRowCommitted?: (index: number) => Promise<void> } } = {}
): Promise<JobTickResult> {
  const T = { ...JOB_TUNING, ...options.tuning };
  const now = options.now ?? (() => new Date());
  await expireAbandonedSqlGeneralUserSyncJobs(now());

  const candidate = await prisma.organizationSyncRun.findFirst({
    where: { type: OrganizationSyncType.SQLGENERAL_USER_SYNC, status: OrganizationSyncStatus.RUNNING },
    select: { id: true, claimToken: true, heartbeatAt: true, summary: true, startedAt: true },
  });
  if (!candidate) return { outcome: "idle", runId: null, applied: 0 };
  const runId = candidate.id;

  if (!isSqlGeneralSyncEnabled()) {
    await failJob(runId, candidate.claimToken, "SQLGeneral synchronization was disabled (SQLGENERAL_SYNC_ENABLED) before the run finished.");
    return { outcome: "failed", runId, applied: 0 };
  }

  // ── claim (atomic; only a free or stale job) ──
  const phase = (candidate.summary as SyncRunSummary | null)?.phase ?? "queued";
  const leaseMs = phase === "planning" || phase === "queued" ? T.planningLeaseMs : T.applyingLeaseMs;
  const staleBefore = new Date(now().getTime() - leaseMs);
  const token = randomUUID();
  const claimed = await prisma.organizationSyncRun.updateMany({
    where: {
      id: runId,
      status: OrganizationSyncStatus.RUNNING,
      claimToken: candidate.claimToken, // compare-and-set against what we read
      OR: [{ claimToken: null }, { heartbeatAt: { lt: staleBefore } }],
    },
    data: { claimToken: token, heartbeatAt: now() },
  });
  if (claimed.count !== 1) return { outcome: "busy_owner", runId, applied: 0 };

  const read = async () => (await prisma.organizationSyncRun.findUniqueOrThrow({ where: { id: runId }, select: { summary: true, plan: true } }));
  let state = await read();
  let s = state.summary as unknown as SyncRunSummary;
  if (candidate.claimToken !== null) {
    // Took over a stale owner.
    s.takeovers = (s.takeovers ?? 0) + 1;
    if (s.takeovers > T.maxTakeovers) {
      await failJob(runId, token, `Stopped after ${T.maxTakeovers} interrupted attempts. Re-run Synchronize Users to continue (already-applied users are kept).`);
      return { outcome: "failed", runId, applied: 0 };
    }
    await prisma.organizationSyncRun.updateMany({ where: { id: runId, claimToken: token }, data: { summary: s as unknown as Prisma.InputJsonValue } });
    console.warn(JSON.stringify({ event: "sqlgeneral_user_sync_takeover", runId, takeovers: s.takeovers, phase: s.phase, cursor: s.cursor, at: now().toISOString() }));
  }

  // ── planning (network, no lock) ──
  if (s.phase === "queued" || s.phase === "planning" || state.plan === null) {
    s.phase = "planning";
    const marked = await prisma.organizationSyncRun.updateMany({ where: { id: runId, claimToken: token }, data: { summary: s as unknown as Prisma.InputJsonValue, heartbeatAt: now() } });
    if (marked.count !== 1) return { outcome: "ownership_lost", runId, applied: 0 };
    const plan = await planSqlGeneralUserSync();
    if (!plan.ok) {
      await failJob(runId, token, plan.code === "sqlgeneral_unavailable" ? `SQLGeneral could not be read: ${plan.reason}` : `Microsoft Entra could not be read: ${plan.reason}`);
      return { outcome: "failed", runId, applied: 0 };
    }
    const stored: StoredPlanRow[] = [];
    const fresh = emptySummary();
    fresh.takeovers = s.takeovers;
    fresh.counts.total = plan.rows.length;
    for (const r of plan.rows) {
      if (r.action === "provision" || r.action === "queue") {
        stored.push({ u: r.username, m: r.mail, a: r.action, r: r.reason, uid: r.localUserId, e: r.email ?? null, g: r.graphUser ?? null });
      } else {
        addResult(fresh, { u: r.username, m: r.mail }, r.action, r.reason, r.localUserId);
      }
    }
    fresh.phase = "applying";
    fresh.planned = stored.length;
    const saved = await prisma.organizationSyncRun.updateMany({
      where: { id: runId, claimToken: token, status: OrganizationSyncStatus.RUNNING },
      data: { plan: stored as unknown as Prisma.InputJsonValue, summary: fresh as unknown as Prisma.InputJsonValue, heartbeatAt: now(), usersScanned: plan.rows.length },
    });
    if (saved.count !== 1) return { outcome: "ownership_lost", runId, applied: 0 };
    state = await read();
    s = state.summary as unknown as SyncRunSummary;
    console.info(JSON.stringify({ event: "sqlgeneral_user_sync_planned", runId, planned: fresh.planned, counts: fresh.counts, at: now().toISOString() }));
  }

  // ── applying: bounded chunks, short renewed lock lease ──
  const rows = (state.plan as unknown as StoredPlanRow[]) ?? [];
  const lockId = `sqlgeneral-users:${runId}:${token}`;
  const job: JobOwnership = { runId, token, lockId, lockLeaseMs: T.lockLeaseMs };
  const deadline = Date.now() + T.tickBudgetMs;
  let applied = 0;
  let outcome: JobTickResult["outcome"] = "progress";
  try {
    while (s.cursor < rows.length && Date.now() < deadline) {
      if (!(await acquireOrganizationSyncLock(lockId, { leaseMs: T.lockLeaseMs }))) {
        outcome = "lock_busy"; // another valid owner — try again next tick (job stays ours until the lease lapses)
        break;
      }
      try {
        const end = Math.min(rows.length, s.cursor + T.chunkSize);
        for (let i = s.cursor; i < end; i++) {
          await processRow(job, i, rows[i]);
          applied++;
          s.cursor = i + 1;
          if (options.hooks?.afterRowCommitted) await options.hooks.afterRowCommitted(i);
        }
      } finally {
        await releaseOrganizationSyncLock(lockId);
      }
    }
  } catch (e) {
    if (e instanceof OwnershipLost) {
      console.warn(JSON.stringify({ event: "sqlgeneral_user_sync_ownership_lost", runId, what: e.message, at: new Date().toISOString() }));
      return { outcome: "ownership_lost", runId, applied };
    }
    throw e;
  }
  // Heartbeat at the end of the tick (also when lock_busy), fenced.
  await prisma.organizationSyncRun.updateMany({ where: { id: runId, claimToken: token, status: OrganizationSyncStatus.RUNNING }, data: { heartbeatAt: now() } });

  if (s.cursor >= rows.length) {
    const fin = (await read()).summary as unknown as SyncRunSummary;
    fin.phase = "completed";
    const done = await prisma.organizationSyncRun.updateMany({
      where: { id: runId, claimToken: token, status: OrganizationSyncStatus.RUNNING },
      data: {
        status: fin.counts.failed > 0 ? OrganizationSyncStatus.PARTIAL : OrganizationSyncStatus.SUCCEEDED,
        completedAt: new Date(),
        claimToken: null,
        plan: Prisma.DbNull,
        summary: fin as unknown as Prisma.InputJsonValue,
        usersScanned: fin.counts.total,
        usersUpdated: fin.counts.provisioned + fin.counts.queued,
        usersSkipped: fin.counts.skipped + fin.counts.conflict,
        errorCount: fin.counts.failed,
      },
    });
    if (done.count === 1) {
      console.info(JSON.stringify({ event: "sqlgeneral_user_sync_completed", runId, counts: fin.counts, at: new Date().toISOString() }));
      return { outcome: "completed", runId, applied };
    }
    return { outcome: "ownership_lost", runId, applied };
  }
  // Not finished: give up ownership so the next tick continues immediately (no lease wait).
  await prisma.organizationSyncRun.updateMany({ where: { id: runId, claimToken: token, status: OrganizationSyncStatus.RUNNING }, data: { claimToken: null } });
  return { outcome, runId, applied };
}

// ─── Run history + live placement status ────────────────────────────────────

export interface PlacementStatusCounts {
  /** Waiting for the worker (PENDING). */
  queued: number;
  /** Claimed by the worker right now (PROCESSING). */
  processing: number;
  /** Placement completed successfully AFTER this run started. */
  placed: number;
  /** Placement failed permanently (FAILED_PERMANENT). */
  failed: number;
  /** No username / other non-placed terminal state. */
  other: number;
}

export async function getPlacementStatus(userIds: string[], since: Date): Promise<{ counts: PlacementStatusCounts; byUser: Record<string, { status: SqlGeneralUserSyncStatus | null; lastError: string | null; lastSyncCompletedAt: Date | null }> }> {
  const counts: PlacementStatusCounts = { queued: 0, processing: 0, placed: 0, failed: 0, other: 0 };
  const byUser: Record<string, { status: SqlGeneralUserSyncStatus | null; lastError: string | null; lastSyncCompletedAt: Date | null }> = {};
  if (userIds.length === 0) return { counts, byUser };
  const rows = await prisma.sqlGeneralUserSyncAttempt.findMany({ where: { userId: { in: userIds } }, select: { userId: true, status: true, lastError: true, lastSyncCompletedAt: true } });
  const map = new Map(rows.map((r) => [r.userId, r]));
  for (const id of userIds) {
    const a = map.get(id);
    byUser[id] = { status: a?.status ?? null, lastError: a?.lastError ?? null, lastSyncCompletedAt: a?.lastSyncCompletedAt ?? null };
    if (!a) counts.other++;
    else if (a.status === "PENDING") counts.queued++;
    else if (a.status === "PROCESSING") counts.processing++;
    else if (a.status === "FAILED_PERMANENT") counts.failed++;
    else if (a.status === "SUCCEEDED" && a.lastSyncCompletedAt && a.lastSyncCompletedAt >= since) counts.placed++;
    else counts.other++;
  }
  return { counts, byUser };
}

/** Execution progress of a (possibly still running) job, for the existing status refresh. */
function progressOf(status: OrganizationSyncStatus, s: SyncRunSummary | null, heartbeatAt: Date | null) {
  if (!s) return null;
  return { phase: s.phase ?? (status === "RUNNING" ? "queued" : "completed"), applied: s.cursor ?? 0, planned: s.planned ?? 0, takeovers: s.takeovers ?? 0, lastHeartbeatAt: heartbeatAt };
}

export async function listSqlGeneralUserSyncRuns(take = 20) {
  const runs = await prisma.organizationSyncRun.findMany({
    where: { type: OrganizationSyncType.SQLGENERAL_USER_SYNC },
    orderBy: { startedAt: "desc" },
    take,
    select: { id: true, status: true, startedAt: true, completedAt: true, triggeredById: true, lastError: true, summary: true, heartbeatAt: true },
  });
  return Promise.all(
    runs.map(async (r) => {
      const s = r.summary as unknown as SyncRunSummary | null;
      const placement = s ? await getPlacementStatus([...s.provisionedUserIds, ...s.queuedUserIds], r.startedAt) : null;
      return { id: r.id, status: r.status, startedAt: r.startedAt, completedAt: r.completedAt, triggeredById: r.triggeredById, lastError: r.lastError, counts: s?.counts ?? null, placement: placement?.counts ?? null, progress: progressOf(r.status, s, r.heartbeatAt) };
    })
  );
}

export async function getSqlGeneralUserSyncRunDetail(runId: string) {
  const run = await prisma.organizationSyncRun.findFirst({ where: { id: runId, type: OrganizationSyncType.SQLGENERAL_USER_SYNC } });
  if (!run) return null;
  const s = run.summary as unknown as SyncRunSummary | null;
  const ids = s ? [...s.provisionedUserIds, ...s.queuedUserIds] : [];
  const placement = await getPlacementStatus(ids, run.startedAt);
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, name: true } }) : [];
  const userById = new Map(users.map((u) => [u.id, u]));
  const provisioned = new Set(s?.provisionedUserIds ?? []);
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    lastError: run.lastError,
    progress: progressOf(run.status, s, run.heartbeatAt),
    counts: s?.counts ?? null,
    primaryPlacementEnabled: s?.primaryPlacementEnabled ?? false,
    placement: placement.counts,
    users: ids.map((id) => ({ userId: id, email: userById.get(id)?.email ?? null, name: userById.get(id)?.name ?? null, provisioned: provisioned.has(id), ...placement.byUser[id] })),
    issues: (s?.issues ?? []).map((i) => ({ ...i, reasonLabel: SYNC_REASON_LABELS[i.reason] })),
    issuesTruncated: s?.issuesTruncated ?? false,
  };
}
