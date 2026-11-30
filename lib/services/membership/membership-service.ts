/**
 * Membership v2 — THE single writer of department access.
 *
 * Every change to a user's organizational placement, source-owned access
 * grants, admin suppressions, the effective DepartmentMembership rows and the
 * User.departmentId mirror goes through mutateMemberships(), which runs ONE
 * transaction per call that:
 *   1. marks itself as the authorized writer (app.membership_writer = 'v2';
 *      a database trigger rejects every other writer — see the
 *      20261207090000_membership_access_grants migration),
 *   2. locks the user's row (SELECT … FOR UPDATE) — every writer for the same
 *      user is serialized, and everything below is read fresh under the lock,
 *   3. rejects stale external results (per-source observation watermark) and
 *      stale admin views (expectedVersion), both checked under the lock,
 *   4. applies the commands to an in-memory copy, then writes only what
 *      actually changed: placement, grants, suppressions, effective rows
 *      (lib/services/membership/resolver.ts) and User.departmentId,
 *   5. writes the audit events for those changes in the same transaction.
 * An unchanged run (e.g. a repeated sync) writes nothing but the watermark
 * and produces no audit events.
 */
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import {
  Prisma,
  type DepartmentMembership,
  type AccessGrantSource,
  type PlacementSource,
  type MembershipSource,
  type MembershipSyncSource,
  type MembershipActorType,
  type MembershipAuditAction,
  type DepartmentRole,
} from "@prisma/client";
import { resolveEffectiveMembership, type EffectiveMembership, type GrantInput, type PlacementInput } from "@/lib/services/membership/resolver";

type Tx = Prisma.TransactionClient;

export interface MembershipActor {
  type: MembershipActorType;
  /** The acting admin (ADMIN actors); null for system actors. */
  userId?: string | null;
  /** Sync run / worker attempt / login / request id, recorded on every audit event. */
  correlationId?: string | null;
}

export interface GrantSpec {
  departmentId: string;
  role: DepartmentRole;
  customRoleId?: string | null;
  sourceDetail?: MembershipSource | null;
  sourceRef?: string | null;
}

export interface FixtureRow {
  role: DepartmentRole;
  customRoleId?: string | null;
  source: MembershipSource;
  isPrimary?: boolean;
  isActive?: boolean;
  primaryLockedById?: string | null;
  primaryLockedAt?: Date | null;
}

export type MembershipCommand =
  /** Admin: add / restore / change role. Lifts an existing block unless liftSuppression is false. */
  | { kind: "setManualGrant"; departmentId: string; role: DepartmentRole; customRoleId?: string | null; reason?: string; liftSuppression?: boolean }
  /** Admin: remove the manual grant only; automatically justified access remains. */
  | { kind: "removeManualGrant"; departmentId: string; reason?: string }
  /** Admin: persistent block (also removes the manual grant). Rejected for the current placement department. */
  | { kind: "suppress"; departmentId: string; reason: string }
  | { kind: "unsuppress"; departmentId: string; reason?: string }
  /** Admin: confirm migrated legacy access as a manual grant (optionally with a new role). */
  | { kind: "convertLegacyGrant"; departmentId: string; role?: DepartmentRole; customRoleId?: string | null; reason?: string }
  | { kind: "removeLegacyGrant"; departmentId: string; reason?: string }
  /** Placement writers (admin = MANUAL, SQLGeneral, Microsoft). */
  | { kind: "setPlacement"; departmentId: string; source: PlacementSource; role: DepartmentRole; customRoleId?: string | null; keepPreviousDepartmentAccess?: boolean; reason?: string }
  | { kind: "clearPlacement"; keepPreviousDepartmentAccess?: boolean; reason?: string }
  | { kind: "setPlacementLock"; locked: boolean; reason?: string }
  /** Sync writers: replace THIS source's grants for the user with `desired` (never touches other sources). */
  | { kind: "reconcileSourceGrants"; source: "MICROSOFT_MAPPING" | "SQLGENERAL_HR"; desired: GrantSpec[]; reason?: string }
  /** Test fixtures only — see materializeMembershipRowForTests. */
  | { kind: "fixtureMaterialize"; departmentId: string; row: FixtureRow };

export type CommandOutcome =
  | "applied"
  | "unchanged"
  | "switched"
  | "aligned"
  | "blocked_primary_protected"
  | "no_placement"
  | "rejected_suppress_primary"
  | "not_found";

export interface MutateOptions {
  /** Admin optimistic concurrency: the stateVersion the admin's view was built from. Checked under the user lock. */
  expectedVersion?: string;
  /** External sync results: when the external data was observed (fetch start). Older-than-applied results are ignored. */
  observed?: { source: MembershipSyncSource; observedAt: Date };
  /** Run inside the caller's transaction instead of opening one. */
  tx?: Tx;
}

export interface MutationResult {
  status: "applied" | "stale_ignored" | "version_conflict";
  outcomes: CommandOutcome[];
  /** Whether anything (other than the watermark) was written. */
  changed: boolean;
  state: MembershipState;
}

export class MembershipUserNotFoundError extends Error {
  constructor(userId: string) {
    super(`membership: user ${userId} not found`);
    this.name = "MembershipUserNotFoundError";
  }
}

// ─── In-memory model ──────────────────────────────────────────────────────

interface GrantState {
  id?: string;
  departmentId: string;
  source: AccessGrantSource;
  role: DepartmentRole;
  customRoleId: string | null;
  sourceDetail: MembershipSource | null;
  sourceRef: string | null;
  grantedById: string | null;
  reason: string | null;
}

interface PlacementState {
  departmentId: string;
  source: PlacementSource;
  sourceDetail: MembershipSource | null;
  role: DepartmentRole;
  customRoleId: string | null;
  placedById: string | null;
  placedAt: Date;
  lockedById: string | null;
  lockedAt: Date | null;
}

interface SuppressionState {
  departmentId: string;
  createdById: string;
  reason: string;
}

interface Model {
  placement: PlacementState | null;
  grants: Map<string, GrantState>;
  suppressions: Map<string, SuppressionState>;
}

const grantKey = (departmentId: string, source: AccessGrantSource) => `${departmentId}|${source}`;

function cloneModel(m: Model): Model {
  return {
    placement: m.placement ? { ...m.placement } : null,
    grants: new Map([...m.grants].map(([k, g]) => [k, { ...g }])),
    suppressions: new Map([...m.suppressions].map(([k, s]) => [k, { ...s }])),
  };
}

async function loadModel(db: Tx | typeof prisma, userId: string): Promise<Model> {
  const [placement, grants, suppressions] = await Promise.all([
    db.userDepartmentPlacement.findUnique({ where: { userId } }),
    db.departmentAccessGrant.findMany({ where: { userId } }),
    db.departmentAccessSuppression.findMany({ where: { userId } }),
  ]);
  return {
    placement: placement
      ? {
          departmentId: placement.departmentId,
          source: placement.source,
          sourceDetail: placement.sourceDetail,
          role: placement.role,
          customRoleId: placement.customRoleId,
          placedById: placement.placedById,
          placedAt: placement.placedAt,
          lockedById: placement.lockedById,
          lockedAt: placement.lockedAt,
        }
      : null,
    grants: new Map(
      grants.map((g) => [
        grantKey(g.departmentId, g.source),
        { id: g.id, departmentId: g.departmentId, source: g.source, role: g.role, customRoleId: g.customRoleId, sourceDetail: g.sourceDetail, sourceRef: g.sourceRef, grantedById: g.grantedById, reason: g.reason },
      ])
    ),
    suppressions: new Map(suppressions.map((s) => [s.departmentId, { departmentId: s.departmentId, createdById: s.createdById, reason: s.reason }])),
  };
}

/** Stable fingerprint of the user's source state — what an admin's view was built from. */
export function computeStateVersion(m: Model): string {
  const canonical = {
    p: m.placement ? [m.placement.departmentId, m.placement.source, m.placement.sourceDetail, m.placement.role, m.placement.customRoleId, m.placement.lockedById] : null,
    g: [...m.grants.values()].map((g) => [g.departmentId, g.source, g.role, g.customRoleId, g.sourceDetail]).sort((a, b) => String(a).localeCompare(String(b))),
    s: [...m.suppressions.keys()].sort(),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 32);
}

function effectiveFor(m: Model, departmentId: string): EffectiveMembership {
  const grants: GrantInput[] = [...m.grants.values()].filter((g) => g.departmentId === departmentId);
  const placement: PlacementInput | null = m.placement;
  return resolveEffectiveMembership(departmentId, grants, placement, m.suppressions.has(departmentId));
}

// ─── Public read model ────────────────────────────────────────────────────

export interface MembershipStateDepartment {
  departmentId: string;
  departmentName: string;
  departmentIsActive: boolean;
  effective: EffectiveMembership;
  /** The persisted effective row (DepartmentMembership), if one exists. */
  row: DepartmentMembership | null;
  grants: Array<GrantState & { customRoleName: string | null }>;
  isPlacement: boolean;
  suppression: SuppressionState | null;
}

export interface MembershipState {
  userId: string;
  version: string;
  placement: (PlacementState & { departmentName: string }) | null;
  /** The placement exists but its department is blocked — organizational primary without access. */
  placementSuppressed: boolean;
  departments: MembershipStateDepartment[];
}

async function buildState(db: Tx | typeof prisma, userId: string, model?: Model): Promise<MembershipState> {
  const m = model ?? (await loadModel(db, userId));
  const rows = await db.departmentMembership.findMany({ where: { userId } });
  const deptIds = new Set<string>(rows.map((r) => r.departmentId));
  for (const g of m.grants.values()) deptIds.add(g.departmentId);
  for (const s of m.suppressions.keys()) deptIds.add(s);
  if (m.placement) deptIds.add(m.placement.departmentId);
  const customRoleIds = [...m.grants.values()].map((g) => g.customRoleId).filter((x): x is string => !!x);
  const [departments, customRoles] = await Promise.all([
    db.department.findMany({ where: { id: { in: [...deptIds] } }, select: { id: true, name: true, isActive: true } }),
    customRoleIds.length ? db.customRole.findMany({ where: { id: { in: customRoleIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
  ]);
  const deptById = new Map(departments.map((d) => [d.id, d]));
  const roleName = new Map(customRoles.map((r) => [r.id, r.name]));
  const rowByDept = new Map(rows.map((r) => [r.departmentId, r]));
  const out: MembershipStateDepartment[] = [...deptIds].map((departmentId) => ({
    departmentId,
    departmentName: deptById.get(departmentId)?.name ?? departmentId,
    departmentIsActive: deptById.get(departmentId)?.isActive ?? false,
    effective: effectiveFor(m, departmentId),
    row: rowByDept.get(departmentId) ?? null,
    grants: [...m.grants.values()].filter((g) => g.departmentId === departmentId).map((g) => ({ ...g, customRoleName: g.customRoleId ? roleName.get(g.customRoleId) ?? null : null })),
    isPlacement: m.placement?.departmentId === departmentId,
    suppression: m.suppressions.get(departmentId) ?? null,
  }));
  out.sort((a, b) => Number(b.isPlacement) - Number(a.isPlacement) || a.departmentName.localeCompare(b.departmentName, "el"));
  return {
    userId,
    version: computeStateVersion(m),
    placement: m.placement ? { ...m.placement, departmentName: deptById.get(m.placement.departmentId)?.name ?? m.placement.departmentId } : null,
    placementSuppressed: !!m.placement && m.suppressions.has(m.placement.departmentId),
    departments: out,
  };
}

/** Read-only snapshot for admin screens (no lock). */
export async function getMembershipState(userId: string): Promise<MembershipState> {
  return buildState(prisma, userId);
}

/** The user's current placement (organizational primary), or null. */
export async function getUserPlacement(userId: string) {
  return prisma.userDepartmentPlacement.findUnique({ where: { userId } });
}

// ─── Command application (pure, on the in-memory model) ───────────────────

interface ApplyContext {
  actor: MembershipActor;
  now: Date;
  reasons: Map<string, string>; // entity key -> reason code
  forcedInactiveRows: Map<string, FixtureRow>;
}

const R = {
  grant: (dept: string, source: AccessGrantSource) => `grant:${dept}|${source}`,
  placement: "placement",
  lock: "lock",
  suppression: (dept: string) => `suppression:${dept}`,
};

function retainPreviousPlacementAccess(m: Model, prev: PlacementState, ctx: ApplyContext) {
  const key = grantKey(prev.departmentId, "MANUAL");
  if (m.grants.has(key) || m.suppressions.has(prev.departmentId)) return;
  m.grants.set(key, {
    departmentId: prev.departmentId,
    source: "MANUAL",
    role: prev.role,
    customRoleId: prev.customRoleId,
    sourceDetail: null,
    sourceRef: null,
    grantedById: ctx.actor.userId ?? null,
    reason: "retained_on_primary_change",
  });
  ctx.reasons.set(R.grant(prev.departmentId, "MANUAL"), "retained_on_primary_change");
}

function upsertGrant(m: Model, ctx: ApplyContext, spec: GrantState, reason: string): boolean {
  const key = grantKey(spec.departmentId, spec.source);
  const cur = m.grants.get(key);
  if (
    cur &&
    cur.role === spec.role &&
    cur.customRoleId === spec.customRoleId &&
    cur.sourceDetail === spec.sourceDetail &&
    cur.sourceRef === spec.sourceRef
  ) {
    return false;
  }
  m.grants.set(key, { ...spec, id: cur?.id });
  ctx.reasons.set(R.grant(spec.departmentId, spec.source), reason);
  return true;
}

function deleteGrant(m: Model, ctx: ApplyContext, departmentId: string, source: AccessGrantSource, reason: string): boolean {
  const key = grantKey(departmentId, source);
  if (!m.grants.has(key)) return false;
  m.grants.delete(key);
  ctx.reasons.set(R.grant(departmentId, source), reason);
  return true;
}

function fixtureGrantSource(source: MembershipSource): { source: AccessGrantSource; sourceDetail: MembershipSource | null } {
  if (source === "MANUAL") return { source: "MANUAL", sourceDetail: null };
  if (source === "SQLGENERAL_DEPARTMENT") return { source: "SQLGENERAL_HR", sourceDetail: null };
  return { source: "MICROSOFT_MAPPING", sourceDetail: source };
}

function fixturePlacementSource(source: MembershipSource): { source: PlacementSource; sourceDetail: MembershipSource | null } {
  if (source === "MANUAL") return { source: "MANUAL", sourceDetail: null };
  if (source === "SQLGENERAL_DEPARTMENT") return { source: "SQLGENERAL", sourceDetail: null };
  if (source === "MICROSOFT_DEPARTMENT") return { source: "MICROSOFT", sourceDetail: null };
  return { source: "LEGACY", sourceDetail: source };
}

function applyCommand(m: Model, cmd: MembershipCommand, ctx: ApplyContext): CommandOutcome {
  const actorId = ctx.actor.userId ?? null;
  switch (cmd.kind) {
    case "setManualGrant": {
      let changed = upsertGrant(
        m,
        ctx,
        { departmentId: cmd.departmentId, source: "MANUAL", role: cmd.role, customRoleId: cmd.customRoleId ?? null, sourceDetail: null, sourceRef: null, grantedById: actorId, reason: cmd.reason ?? "admin_grant" },
        cmd.reason ?? "admin_grant"
      );
      if ((cmd.liftSuppression ?? true) && m.suppressions.has(cmd.departmentId)) {
        m.suppressions.delete(cmd.departmentId);
        ctx.reasons.set(R.suppression(cmd.departmentId), cmd.reason ?? "admin_grant");
        changed = true;
      }
      return changed ? "applied" : "unchanged";
    }
    case "removeManualGrant":
      return deleteGrant(m, ctx, cmd.departmentId, "MANUAL", cmd.reason ?? "admin_remove_manual") ? "applied" : "unchanged";
    case "suppress": {
      if (m.placement?.departmentId === cmd.departmentId) return "rejected_suppress_primary";
      let changed = false;
      if (!m.suppressions.has(cmd.departmentId)) {
        m.suppressions.set(cmd.departmentId, { departmentId: cmd.departmentId, createdById: actorId ?? "system", reason: cmd.reason });
        ctx.reasons.set(R.suppression(cmd.departmentId), "admin_block");
        changed = true;
      }
      if (deleteGrant(m, ctx, cmd.departmentId, "MANUAL", "admin_block")) changed = true;
      return changed ? "applied" : "unchanged";
    }
    case "unsuppress": {
      if (!m.suppressions.has(cmd.departmentId)) return "unchanged";
      m.suppressions.delete(cmd.departmentId);
      ctx.reasons.set(R.suppression(cmd.departmentId), cmd.reason ?? "admin_unblock");
      return "applied";
    }
    case "convertLegacyGrant": {
      const legacy = m.grants.get(grantKey(cmd.departmentId, "LEGACY_UNVERIFIED"));
      if (!legacy) return "not_found";
      const role = cmd.role ?? legacy.role;
      const customRoleId = cmd.role !== undefined || cmd.customRoleId !== undefined ? cmd.customRoleId ?? null : legacy.customRoleId;
      upsertGrant(m, ctx, { departmentId: cmd.departmentId, source: "MANUAL", role, customRoleId, sourceDetail: null, sourceRef: null, grantedById: actorId, reason: "admin_confirm_legacy" }, cmd.reason ?? "admin_confirm_legacy");
      deleteGrant(m, ctx, cmd.departmentId, "LEGACY_UNVERIFIED", cmd.reason ?? "admin_confirm_legacy");
      return "applied";
    }
    case "removeLegacyGrant":
      return deleteGrant(m, ctx, cmd.departmentId, "LEGACY_UNVERIFIED", cmd.reason ?? "admin_remove_legacy") ? "applied" : "unchanged";
    case "setPlacement": {
      const cur = m.placement;
      const isManual = cmd.source === "MANUAL";
      if (
        cur &&
        !isManual &&
        cur.departmentId !== cmd.departmentId &&
        (cur.lockedById !== null ||
          (cur.source === "MANUAL" && cmd.source === "MICROSOFT") ||
          (cur.source === "SQLGENERAL" && cmd.source === "MICROSOFT"))
      ) {
        return "blocked_primary_protected";
      }
      if (cur && cur.departmentId === cmd.departmentId) {
        // Same department re-asserted — the pre-v2 primary-row rules, applied
        // to the placement: a MANUAL placement, or one carrying a custom role,
        // or one whose role already matches is left exactly as it is (no
        // provenance flip). Otherwise the placement takes the caller's role
        // and provenance — an automatic placement self-corrects to the
        // current default role. Admin role choices live in MANUAL grants,
        // so this never touches them. Reported as "unchanged" (same
        // department), exactly as before.
        if (cur.source === "MANUAL" || cur.customRoleId !== null || cur.role === cmd.role) return "unchanged";
        m.placement = { ...cur, source: cmd.source, sourceDetail: null, role: cmd.role, customRoleId: cmd.customRoleId ?? null, placedById: isManual ? actorId : cur.placedById };
        ctx.reasons.set(R.placement, cmd.reason ?? (isManual ? "admin_primary_change" : "placement_role_realigned"));
        return "unchanged";
      }
      m.placement = {
        departmentId: cmd.departmentId,
        source: cmd.source,
        sourceDetail: null,
        role: cmd.role,
        customRoleId: cmd.customRoleId ?? null,
        placedById: isManual ? actorId : null,
        placedAt: ctx.now,
        lockedById: null,
        lockedAt: null,
      };
      ctx.reasons.set(R.placement, cmd.reason ?? (isManual ? "admin_primary_change" : "placement_changed"));
      if (cur && isManual && (cmd.keepPreviousDepartmentAccess ?? true)) retainPreviousPlacementAccess(m, cur, ctx);
      return "switched";
    }
    case "clearPlacement": {
      const cur = m.placement;
      if (!cur) return "unchanged";
      m.placement = null;
      ctx.reasons.set(R.placement, cmd.reason ?? "admin_primary_cleared");
      if (cmd.keepPreviousDepartmentAccess ?? true) retainPreviousPlacementAccess(m, cur, ctx);
      return "applied";
    }
    case "setPlacementLock": {
      const cur = m.placement;
      if (!cur) return "no_placement";
      if ((cur.lockedById !== null) === cmd.locked) return "unchanged";
      m.placement = { ...cur, lockedById: cmd.locked ? actorId ?? "system" : null, lockedAt: cmd.locked ? ctx.now : null };
      ctx.reasons.set(R.lock, cmd.reason ?? (cmd.locked ? "admin_lock" : "admin_unlock"));
      return "applied";
    }
    case "reconcileSourceGrants": {
      const reason = cmd.reason ?? (cmd.source === "MICROSOFT_MAPPING" ? "microsoft_mapping_sync" : "sqlgeneral_hr_sync");
      const desired = new Map<string, GrantSpec>();
      for (const d of cmd.desired) if (!desired.has(d.departmentId)) desired.set(d.departmentId, d);
      let changed = false;
      for (const g of [...m.grants.values()]) {
        if (g.source === cmd.source && !desired.has(g.departmentId)) {
          deleteGrant(m, ctx, g.departmentId, g.source, cmd.source === "MICROSOFT_MAPPING" ? "mapping_no_longer_matches" : "hr_department_changed");
          changed = true;
        }
      }
      for (const d of desired.values()) {
        if (
          upsertGrant(
            m,
            ctx,
            { departmentId: d.departmentId, source: cmd.source, role: d.role, customRoleId: d.customRoleId ?? null, sourceDetail: d.sourceDetail ?? null, sourceRef: d.sourceRef ?? null, grantedById: null, reason },
            reason
          )
        ) {
          changed = true;
        }
      }
      return changed ? "applied" : "unchanged";
    }
    case "fixtureMaterialize": {
      const { departmentId, row } = cmd;
      for (const g of [...m.grants.values()]) if (g.departmentId === departmentId) deleteGrant(m, ctx, departmentId, g.source, "test_fixture");
      if (m.placement?.departmentId === departmentId && !(row.isActive !== false && row.isPrimary)) {
        m.placement = null;
        ctx.reasons.set(R.placement, "test_fixture");
      }
      if (row.isActive === false) {
        ctx.forcedInactiveRows.set(departmentId, row);
        return "applied";
      }
      if (m.suppressions.delete(departmentId)) ctx.reasons.set(R.suppression(departmentId), "test_fixture");
      if (row.isPrimary) {
        const ps = fixturePlacementSource(row.source);
        m.placement = {
          departmentId,
          source: ps.source,
          sourceDetail: ps.sourceDetail,
          role: row.role,
          customRoleId: row.customRoleId ?? null,
          placedById: null,
          placedAt: ctx.now,
          lockedById: row.primaryLockedById ?? null,
          lockedAt: row.primaryLockedById ? row.primaryLockedAt ?? ctx.now : null,
        };
        ctx.reasons.set(R.placement, "test_fixture");
        if (row.source === "MANUAL") {
          upsertGrant(m, ctx, { departmentId, source: "MANUAL", role: row.role, customRoleId: row.customRoleId ?? null, sourceDetail: null, sourceRef: null, grantedById: null, reason: "test_fixture" }, "test_fixture");
        }
      } else {
        const gs = fixtureGrantSource(row.source);
        upsertGrant(m, ctx, { departmentId, source: gs.source, role: row.role, customRoleId: row.customRoleId ?? null, sourceDetail: gs.sourceDetail, sourceRef: null, grantedById: null, reason: "test_fixture" }, "test_fixture");
      }
      return "applied";
    }
  }
}

// ─── Persistence ──────────────────────────────────────────────────────────

const grantJson = (g: GrantState | undefined) =>
  g ? { source: g.source, role: g.role, customRoleId: g.customRoleId, sourceDetail: g.sourceDetail, sourceRef: g.sourceRef } : null;
const placementJson = (p: PlacementState | null) =>
  p ? { departmentId: p.departmentId, source: p.source, sourceDetail: p.sourceDetail, role: p.role, customRoleId: p.customRoleId, locked: p.lockedById !== null } : null;
const effectiveJson = (r: { isActive: boolean; isPrimary: boolean; role: DepartmentRole | null; customRoleId: string | null; source: MembershipSource | null } | null) =>
  r ? { isActive: r.isActive, isPrimary: r.isPrimary, role: r.role, customRoleId: r.customRoleId, source: r.source } : null;

interface AuditDraft {
  departmentId: string | null;
  action: MembershipAuditAction;
  source: string | null;
  reason: string;
  before: unknown;
  after: unknown;
}

async function persist(
  tx: Tx,
  userId: string,
  userEmail: string,
  currentUserDepartmentId: string | null,
  before: Model,
  after: Model,
  ctx: ApplyContext
): Promise<boolean> {
  const audits: AuditDraft[] = [];
  const reasonFor = (key: string, fallback: string) => ctx.reasons.get(key) ?? fallback;
  const defaultReason = ctx.actor.type === "ADMIN" ? "admin_action" : "sync";

  // Placement
  const bp = before.placement;
  const ap = after.placement;
  const placementCoreChanged =
    (bp?.departmentId ?? null) !== (ap?.departmentId ?? null) ||
    bp?.source !== ap?.source ||
    bp?.sourceDetail !== ap?.sourceDetail ||
    bp?.role !== ap?.role ||
    bp?.customRoleId !== ap?.customRoleId;
  const lockChanged = (bp?.lockedById ?? null) !== (ap?.lockedById ?? null);
  if (!bp && ap) {
    await tx.userDepartmentPlacement.create({ data: { userId, ...ap } });
  } else if (bp && !ap) {
    await tx.userDepartmentPlacement.delete({ where: { userId } });
  } else if (bp && ap && (placementCoreChanged || lockChanged)) {
    await tx.userDepartmentPlacement.update({ where: { userId }, data: { ...ap } });
  }
  if (placementCoreChanged) {
    audits.push({
      departmentId: ap?.departmentId ?? bp?.departmentId ?? null,
      action: ap ? "PLACEMENT_SET" : "PLACEMENT_CLEARED",
      source: ap ? `PLACEMENT:${ap.source}` : `PLACEMENT:${bp!.source}`,
      reason: reasonFor(R.placement, defaultReason),
      before: placementJson(bp),
      after: placementJson(ap),
    });
  }
  if (lockChanged && ap && bp && bp.departmentId === ap.departmentId) {
    audits.push({
      departmentId: ap.departmentId,
      action: ap.lockedById ? "PLACEMENT_LOCKED" : "PLACEMENT_UNLOCKED",
      source: `PLACEMENT:${ap.source}`,
      reason: reasonFor(R.lock, defaultReason),
      before: { locked: !!bp.lockedById },
      after: { locked: !!ap.lockedById },
    });
  }

  // Grants
  const keys = new Set([...before.grants.keys(), ...after.grants.keys()]);
  for (const key of keys) {
    const b = before.grants.get(key);
    const a = after.grants.get(key);
    if (b && !a) {
      await tx.departmentAccessGrant.delete({ where: { id: b.id! } });
      audits.push({ departmentId: b.departmentId, action: "GRANT_REMOVED", source: b.source, reason: reasonFor(R.grant(b.departmentId, b.source), defaultReason), before: grantJson(b), after: null });
    } else if (!b && a) {
      await tx.departmentAccessGrant.create({
        data: { userId, departmentId: a.departmentId, source: a.source, role: a.role, customRoleId: a.customRoleId, sourceDetail: a.sourceDetail, sourceRef: a.sourceRef, grantedById: a.grantedById, reason: a.reason },
      });
      audits.push({ departmentId: a.departmentId, action: "GRANT_CREATED", source: a.source, reason: reasonFor(R.grant(a.departmentId, a.source), defaultReason), before: null, after: grantJson(a) });
    } else if (b && a && JSON.stringify(grantJson(b)) !== JSON.stringify(grantJson(a))) {
      await tx.departmentAccessGrant.update({
        where: { id: b.id! },
        data: { role: a.role, customRoleId: a.customRoleId, sourceDetail: a.sourceDetail, sourceRef: a.sourceRef, grantedById: a.grantedById, reason: a.reason },
      });
      audits.push({ departmentId: a.departmentId, action: "GRANT_UPDATED", source: a.source, reason: reasonFor(R.grant(a.departmentId, a.source), defaultReason), before: grantJson(b), after: grantJson(a) });
    }
  }

  // Suppressions
  const sKeys = new Set([...before.suppressions.keys(), ...after.suppressions.keys()]);
  for (const dept of sKeys) {
    const b = before.suppressions.get(dept);
    const a = after.suppressions.get(dept);
    if (b && !a) {
      await tx.departmentAccessSuppression.delete({ where: { userId_departmentId: { userId, departmentId: dept } } });
      audits.push({ departmentId: dept, action: "SUPPRESSION_REMOVED", source: null, reason: reasonFor(R.suppression(dept), defaultReason), before: { reason: b.reason }, after: null });
    } else if (!b && a) {
      await tx.departmentAccessSuppression.create({ data: { userId, departmentId: dept, createdById: a.createdById, reason: a.reason } });
      audits.push({ departmentId: dept, action: "SUPPRESSION_CREATED", source: null, reason: reasonFor(R.suppression(dept), defaultReason), before: null, after: { reason: a.reason } });
    }
  }

  // Effective rows (DepartmentMembership)
  const rows = await tx.departmentMembership.findMany({ where: { userId } });
  const rowByDept = new Map(rows.map((r) => [r.departmentId, r]));
  const depts = new Set<string>([...rowByDept.keys(), ...[...after.grants.values()].map((g) => g.departmentId), ...after.suppressions.keys(), ...before.suppressions.keys(), ...ctx.forcedInactiveRows.keys()]);
  if (after.placement) depts.add(after.placement.departmentId);
  if (before.placement) depts.add(before.placement.departmentId);
  let placementDeptActiveBefore = false;
  let placementDeptActiveAfter = false;
  for (const dept of depts) {
    const row = rowByDept.get(dept) ?? null;
    const forced = ctx.forcedInactiveRows.get(dept);
    const eff = effectiveFor(after, dept);
    if (after.placement?.departmentId === dept) placementDeptActiveAfter = eff.isActive;
    if (before.placement?.departmentId === dept) placementDeptActiveBefore = !!row?.isActive;
    if (forced && !eff.isActive) {
      const data = {
        isActive: false,
        isPrimary: forced.isPrimary ?? false,
        role: forced.role,
        customRoleId: forced.customRoleId ?? null,
        source: forced.source,
        primaryLockedById: forced.primaryLockedById ?? null,
        primaryLockedAt: forced.primaryLockedAt ?? null,
      };
      if (row) await tx.departmentMembership.update({ where: { id: row.id }, data });
      else await tx.departmentMembership.create({ data: { userId, departmentId: dept, ...data } });
      continue;
    }
    if (eff.isActive) {
      const data = {
        isActive: true,
        isPrimary: eff.isPrimary,
        role: eff.role!,
        customRoleId: eff.customRoleId,
        source: eff.source!,
        primaryLockedById: eff.primaryLockedById,
        primaryLockedAt: eff.primaryLockedAt,
      };
      if (!row) {
        await tx.departmentMembership.create({ data: { userId, departmentId: dept, ...data } });
        audits.push({ departmentId: dept, action: "EFFECTIVE_CHANGED", source: eff.winner, reason: "effective_recomputed", before: null, after: effectiveJson(data) });
      } else if (
        !row.isActive ||
        row.isPrimary !== data.isPrimary ||
        row.role !== data.role ||
        row.customRoleId !== data.customRoleId ||
        row.source !== data.source ||
        row.primaryLockedById !== data.primaryLockedById ||
        (row.primaryLockedAt?.getTime() ?? null) !== (data.primaryLockedAt?.getTime() ?? null)
      ) {
        await tx.departmentMembership.update({ where: { id: row.id }, data });
        audits.push({ departmentId: dept, action: "EFFECTIVE_CHANGED", source: eff.winner, reason: "effective_recomputed", before: effectiveJson(row), after: effectiveJson(data) });
      }
    } else if (row && row.isActive) {
      const data = { isActive: false, isPrimary: false, primaryLockedById: null, primaryLockedAt: null };
      await tx.departmentMembership.update({ where: { id: row.id }, data });
      audits.push({
        departmentId: dept,
        action: "EFFECTIVE_CHANGED",
        source: null,
        reason: eff.suppressed ? "suppressed" : "no_remaining_justification",
        before: effectiveJson(row),
        after: effectiveJson({ ...row, ...data }),
      });
    }
  }

  // User.departmentId mirror — written only when the placement department or
  // its effective accessibility changed (a pre-existing mismatch is otherwise
  // preserved untouched). A blocked placement department never becomes it.
  const placementDeptChanged = (before.placement?.departmentId ?? null) !== (after.placement?.departmentId ?? null);
  if (placementDeptChanged || placementDeptActiveBefore !== placementDeptActiveAfter) {
    const desired = after.placement && placementDeptActiveAfter ? after.placement.departmentId : null;
    if (desired !== currentUserDepartmentId) {
      await tx.user.update({ where: { id: userId }, data: { departmentId: desired } });
    }
  }

  if (audits.length > 0) {
    const deptIds = [...new Set(audits.map((a) => a.departmentId).filter((x): x is string => !!x))];
    const names = new Map((await tx.department.findMany({ where: { id: { in: deptIds } }, select: { id: true, name: true } })).map((d) => [d.id, d.name]));
    await tx.membershipAuditEvent.createMany({
      data: audits.map((a) => ({
        userId,
        userEmail,
        departmentId: a.departmentId,
        departmentName: a.departmentId ? names.get(a.departmentId) ?? null : null,
        action: a.action,
        actorType: ctx.actor.type,
        actorUserId: ctx.actor.userId ?? null,
        source: a.source,
        correlationId: ctx.actor.correlationId ?? null,
        reason: a.reason,
        before: (a.before ?? Prisma.JsonNull) as Prisma.InputJsonValue,
        after: (a.after ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      })),
    });
  }
  return audits.length > 0;
}

// ─── The single mutation entry point ──────────────────────────────────────

async function mutateInTx(tx: Tx, userId: string, actor: MembershipActor, commands: MembershipCommand[], options: MutateOptions): Promise<MutationResult> {
  await tx.$executeRawUnsafe(`SELECT set_config('app.membership_writer', 'v2', true)`);
  const locked = await tx.$queryRawUnsafe<{ id: string; email: string; departmentId: string | null }[]>(
    `SELECT "id", "email", "departmentId" FROM "User" WHERE "id" = $1 FOR UPDATE`,
    userId
  );
  if (locked.length === 0) throw new MembershipUserNotFoundError(userId);
  const user = locked[0];

  const before = await loadModel(tx, userId);

  if (options.observed) {
    const wm = await tx.membershipSyncWatermark.findUnique({ where: { userId_source: { userId, source: options.observed.source } } });
    if (wm && options.observed.observedAt.getTime() < wm.lastObservedAt.getTime()) {
      return { status: "stale_ignored", outcomes: commands.map(() => "unchanged"), changed: false, state: await buildState(tx, userId, before) };
    }
  }
  if (options.expectedVersion !== undefined && options.expectedVersion !== computeStateVersion(before)) {
    return { status: "version_conflict", outcomes: commands.map(() => "unchanged"), changed: false, state: await buildState(tx, userId, before) };
  }

  const after = cloneModel(before);
  const ctx: ApplyContext = { actor, now: new Date(), reasons: new Map(), forcedInactiveRows: new Map() };
  const outcomes = commands.map((c) => applyCommand(after, c, ctx));
  const changed = await persist(tx, userId, user.email, user.departmentId, before, after, ctx);

  if (options.observed) {
    await tx.membershipSyncWatermark.upsert({
      where: { userId_source: { userId, source: options.observed.source } },
      create: { userId, source: options.observed.source, lastObservedAt: options.observed.observedAt },
      update: { lastObservedAt: options.observed.observedAt },
    });
  }
  return { status: "applied", outcomes, changed, state: await buildState(tx, userId, after) };
}

export async function mutateMemberships(
  userId: string,
  actor: MembershipActor,
  commands: MembershipCommand[],
  options: MutateOptions = {}
): Promise<MutationResult> {
  if (options.tx) return mutateInTx(options.tx, userId, actor, commands, options);
  return prisma.$transaction((tx) => mutateInTx(tx, userId, actor, commands, options), { timeout: 20000, maxWait: 15000 });
}

/**
 * Test fixtures only: makes (userId, departmentId)'s effective row equal
 * `row` by rewriting that department's grants / the placement through the
 * normal mutation path (so every invariant and the writer guard hold).
 */
export async function materializeMembershipRowForTests(userId: string, departmentId: string, row: FixtureRow, tx?: Tx): Promise<DepartmentMembership> {
  await mutateMemberships(userId, { type: "SYSTEM", correlationId: "test-fixture" }, [{ kind: "fixtureMaterialize", departmentId, row }], { tx });
  const db = tx ?? prisma;
  return db.departmentMembership.findUniqueOrThrow({ where: { userId_departmentId: { userId, departmentId } } });
}
