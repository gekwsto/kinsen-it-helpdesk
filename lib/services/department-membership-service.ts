import { prisma } from "@/lib/prisma";
import type { DepartmentMembership, Prisma, PlacementSource } from "@prisma/client";
import { DepartmentRole, MembershipSource, RoleScope } from "@prisma/client";
import {
  mutateMemberships,
  getMembershipState,
  type MembershipActor,
  type MembershipCommand,
  type GrantSpec,
} from "@/lib/services/membership/membership-service";
import type { DepartmentMembershipView, ResolvedMembership } from "@/types/department";

/** A plain PrismaClient or an in-flight $transaction callback client — lets a caller opt a write into its own transaction without every service function needing its own. */
type Db = typeof prisma | Prisma.TransactionClient;

const membershipInclude = {
  department: {
    select: { id: true, name: true, slug: true, description: true, isActive: true, businessUnitId: true },
  },
} as const;

type MembershipWithDepartment = DepartmentMembership & { department: DepartmentMembershipView["department"] };

function toView(m: MembershipWithDepartment): DepartmentMembershipView {
  return {
    id: m.id,
    userId: m.userId,
    departmentId: m.departmentId,
    role: m.role,
    customRoleId: m.customRoleId,
    source: m.source,
    isPrimary: m.isPrimary,
    isActive: m.isActive,
    department: m.department,
  };
}

/** Active memberships in active departments only — the set a user can actually act within. */
export async function getUserDepartmentMemberships(userId: string): Promise<DepartmentMembershipView[]> {
  const rows = await prisma.departmentMembership.findMany({
    where: { userId, isActive: true, department: { isActive: true } },
    include: membershipInclude,
    orderBy: { createdAt: "asc" },
  });
  return rows.map(toView);
}

const memberUserSelect = { id: true, name: true, email: true, image: true } as const;

export interface DepartmentMembershipAdminView {
  id: string;
  userId: string;
  departmentId: string;
  role: DepartmentRole;
  customRoleId: string | null;
  customRole: { id: string; key: string; name: string; isActive: boolean } | null;
  source: MembershipSource;
  isPrimary: boolean;
  isActive: boolean;
  user: { id: string; name: string | null; email: string; image: string | null };
}

/**
 * All memberships (active *and* inactive) for a department, with the member's
 * user info — an admin visibility view, not an authorization check, so
 * unlike getUserDepartmentMemberships this deliberately does NOT filter
 * isActive: an admin needs to see revoked rows to reactivate them.
 */
export async function getDepartmentMemberships(departmentId: string): Promise<DepartmentMembershipAdminView[]> {
  const rows = await prisma.departmentMembership.findMany({
    where: { departmentId },
    include: {
      user: { select: memberUserSelect },
      customRole: { select: { id: true, key: true, name: true, isActive: true } },
    },
    orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
  });
  return rows.map((m) => ({
    id: m.id,
    userId: m.userId,
    departmentId: m.departmentId,
    role: m.role,
    customRoleId: m.customRoleId,
    customRole: m.customRole,
    source: m.source,
    isPrimary: m.isPrimary,
    isActive: m.isActive,
    user: m.user,
  }));
}

export interface DepartmentMemberUserSummary {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
}

/**
 * Active users with an active DepartmentMembership in this department — the
 * canonical membership relation itself, with NO permission filtering
 * layered on top. Deliberately distinct from
 * getAssignableUsersForEntity("project", departmentId) in
 * lib/services/assignment-eligibility-service.ts, which additionally
 * requires `project.assignable` (a narrower, separate notion — "can be
 * assigned project WORK," e.g. deliberately withheld from AGENT_ASSIGNEE/
 * IT_AGENT by default, see that permission's own seed comment). This is the
 * eligibility source for a MANUAL Project's plain Members picker (see
 * GET /api/departments/[id]/members, components/projects/project-form.tsx)
 * — "who's in this workspace," full stop, not "who's allowed to be
 * assigned work."
 */
export async function getActiveDepartmentMemberUsers(departmentId: string): Promise<DepartmentMemberUserSummary[]> {
  return prisma.user.findMany({
    where: { isActive: true, departmentMemberships: { some: { departmentId, isActive: true } } },
    select: memberUserSelect,
    orderBy: { name: "asc" },
  });
}

/**
 * Active users with an active DepartmentMembership in ANY Department that
 * belongs to this BusinessUnit (Department.businessUnitId) — the dynamic,
 * hierarchy-aware definition of "who's in this Business Unit" used by the
 * Organizational Audience extension (see getEffectiveProjectAudienceUserIds/
 * hasProjectViewAccess in lib/services/project-access-service.ts).
 *
 * Deliberately NOT based on the separate, direct User.businessUnitId FK
 * (BusinessUnit.users) — that field is the same kind of legacy "home"
 * placement pointer as User.departmentId (see DepartmentMembership's own
 * schema doc comment on why that one is "decoupled" from live membership
 * truth); DepartmentMembership is this app's one canonical, live-updated
 * membership record everywhere else "who's actively in X right now" is
 * resolved, so Business Unit audience membership is defined the same way,
 * never a second, parallel membership model.
 */
export async function getActiveBusinessUnitMemberUsers(businessUnitId: string): Promise<DepartmentMemberUserSummary[]> {
  return prisma.user.findMany({
    where: { isActive: true, departmentMemberships: { some: { isActive: true, department: { businessUnitId } } } },
    select: memberUserSelect,
    orderBy: { name: "asc" },
  });
}

/**
 * Write-time counterpart to getActiveDepartmentMemberUsers above — never
 * trusts a client-submitted memberId list as-is. Dedupes/trims first, then
 * requires EVERY id to resolve to a real, currently-active User with an
 * active DepartmentMembership in `departmentId` specifically (an id valid
 * for some OTHER department is rejected same as a nonexistent one). Fails
 * closed: returns `null` if any id doesn't resolve, the deduplicated array
 * otherwise. Same "every id must be real" contract as
 * resolveSystemWideActiveUserIds in project-request-service.ts, just
 * scoped to one Department's membership instead of system-wide — used by
 * POST /api/projects when (and only when) the request declares
 * memberEligibilitySource: "workspaceMembership" (see
 * createProjectMemberEligibilitySchema in lib/validations.ts).
 */
export async function resolveActiveDepartmentMemberIds(departmentId: string, ids: string[]): Promise<string[] | null> {
  const deduped = Array.from(new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)));
  if (deduped.length === 0) return deduped;
  const activeCount = await prisma.user.count({
    where: { id: { in: deduped }, isActive: true, departmentMemberships: { some: { departmentId, isActive: true } } },
  });
  return activeCount === deduped.length ? deduped : null;
}

export async function getMembership(userId: string, departmentId: string, db: Db = prisma): Promise<DepartmentMembershipView | null> {
  // findFirst (not findUnique) because we need to additionally filter on the
  // related Department's isActive — findUnique only accepts the unique key
  // fields themselves, it can't filter on a relation.
  const row = await db.departmentMembership.findFirst({
    where: { userId, departmentId, isActive: true, department: { isActive: true } },
    include: membershipInclude,
  });
  if (!row) return null;
  return toView(row);
}

// ─── Writers — thin wrappers over the membership v2 service ───────────────
// Every function below delegates to lib/services/membership/membership-service.ts
// (mutateMemberships), the single transactional writer. Signatures are kept
// so existing callers keep compiling; semantics follow the approved
// placement / source-owned grant architecture.

/**
 * Microsoft secondary memberships: replaces the user's MICROSOFT_MAPPING
 * grants with `resolved` — never touches any other source's grant (MANUAL,
 * SQLGeneral HR, legacy) or the placement. `autoPromoteSoleActiveMembership`
 * is accepted for compatibility and ignored: only placement writers decide
 * a primary department.
 */
export async function syncDepartmentMemberships(
  userId: string,
  resolved: ResolvedMembership[],
  _options: { autoPromoteSoleActiveMembership?: boolean } = {},
  context: { actor?: MembershipActor; observedAt?: Date } = {}
): Promise<void> {
  await mutateMemberships(
    userId,
    context.actor ?? { type: "MICROSOFT_LOGIN" },
    [{ kind: "reconcileSourceGrants", source: "MICROSOFT_MAPPING", desired: resolvedToGrantSpecs(resolved) }],
    context.observedAt ? { observed: { source: "MICROSOFT", observedAt: context.observedAt } } : {}
  );
}

/** ResolvedMembership[] (MicrosoftDepartmentMapping matches) -> MICROSOFT_MAPPING grant specs. */
export function resolvedToGrantSpecs(resolved: ResolvedMembership[]): GrantSpec[] {
  return resolved.map((r) => ({ departmentId: r.departmentId, role: r.role, customRoleId: r.customRoleId ?? null, sourceDetail: r.source }));
}

export type DepartmentRoleSelection = { role: DepartmentRole; customRoleId?: null } | { role?: null; customRoleId: string };

// Thrown by grantManualMembership so callers (the members-add API, the
// admin user-edit modal's membership editor) can surface a specific,
// actionable error instead of a generic 500.
export class DepartmentRoleAssignmentError extends Error {
  constructor(
    public code: "ROLE_NOT_FOUND" | "ROLE_WRONG_SCOPE" | "ROLE_INACTIVE"
  ) {
    super(code);
    this.name = "DepartmentRoleAssignmentError";
  }
}

/**
 * Never trusts a submitted role selection at face value — mirrors
 * lib/services/microsoft-mapping-service.ts's
 * assertGlobalCustomRoleEligible/assertDepartmentCustomRoleEligible (same
 * reasoning, department-membership-scoped): a GLOBAL-scope custom role id
 * is rejected outright, and a role that is currently `isActive: false`
 * (whether built-in or custom) is rejected for a genuinely NEW assignment.
 *
 * "Genuinely new" is the key distinction: if `current` already holds this
 * EXACT role/customRoleId, the check is skipped entirely — reactivating a
 * revoked membership back to its own historical role, or re-saving a
 * membership without actually changing its role, must never be blocked
 * merely because that role was disabled sometime after the fact. This is
 * what lets an admin still read/manage a user already on a disabled role
 * without corrupting the existing assignment.
 *
 * A built-in role with no mirrored CustomRole row at all (should be
 * unreachable once every environment has run the
 * 20260812091426_backfill_builtin_department_roles migration) fails OPEN,
 * not closed — the DepartmentRole enum value itself remains the ultimate
 * identity for a genuinely built-in role; this only blocks a role that is
 * POSITIVELY KNOWN to be disabled, never one this lookup simply couldn't find.
 */
export async function assertDepartmentRoleAssignable(
  selection: DepartmentRoleSelection,
  current: { role: DepartmentRole; customRoleId: string | null } | null,
  db: Db
): Promise<void> {
  if (selection.customRoleId) {
    if (current?.customRoleId === selection.customRoleId) return; // unchanged — never blocked
    const role = await db.customRole.findUnique({ where: { id: selection.customRoleId } });
    if (!role) throw new DepartmentRoleAssignmentError("ROLE_NOT_FOUND");
    if (role.scope === RoleScope.GLOBAL) throw new DepartmentRoleAssignmentError("ROLE_WRONG_SCOPE");
    if (!role.isActive) throw new DepartmentRoleAssignmentError("ROLE_INACTIVE");
    return;
  }

  const targetRole = selection.role!;
  if (!current?.customRoleId && current?.role === targetRole) return; // unchanged — never blocked
  const role = await db.customRole.findUnique({ where: { key: targetRole } });
  if (role && !role.isActive) throw new DepartmentRoleAssignmentError("ROLE_INACTIVE");
}

const ADMIN_SYSTEM_ACTOR: MembershipActor = { type: "ADMIN" };

function txOf(db: Db): Prisma.TransactionClient | undefined {
  return db === prisma ? undefined : (db as Prisma.TransactionClient);
}

/**
 * Admin grant / restore / role change: the user's MANUAL grant in this
 * department (one per department, upsert). Never touches the placement or
 * any automatic grant; lifts an admin block on this department. When a custom
 * role is selected, `role` is the least-privilege placeholder VIEWER (never
 * read for permissions once customRoleId is set — see hasDepartmentPermission).
 * Returns the resulting effective DepartmentMembership row.
 */
export async function grantManualMembership(
  userId: string,
  departmentId: string,
  selection: DepartmentRoleSelection,
  db: Db = prisma,
  actor: MembershipActor = ADMIN_SYSTEM_ACTOR
): Promise<DepartmentMembership> {
  const existing = await db.departmentMembership.findUnique({
    where: { userId_departmentId: { userId, departmentId } },
    select: { role: true, customRoleId: true },
  });
  await assertDepartmentRoleAssignable(selection, existing, db);

  const role = selection.customRoleId ? DepartmentRole.VIEWER : selection.role!;
  const customRoleId = selection.customRoleId ?? null;
  await mutateMemberships(userId, actor, [{ kind: "setManualGrant", departmentId, role, customRoleId, reason: existing ? "admin_role_change" : "admin_grant" }], { tx: txOf(db) });
  return db.departmentMembership.findUniqueOrThrow({ where: { userId_departmentId: { userId, departmentId } } });
}

export class PrimaryMembershipRevokeError extends Error {
  constructor() {
    super("primary_department");
    this.name = "PrimaryMembershipRevokeError";
  }
}

/**
 * Compatibility "revoke" (make this membership inactive): removes the MANUAL
 * and legacy grants; if automatic grants would still keep the department
 * active, adds a persistent admin block so the revoke is not undone by the
 * next sync. The current placement department cannot be revoked (change the
 * primary department first). A later grantManualMembership lifts the block.
 */
export async function revokeMembership(id: string, actor: MembershipActor = ADMIN_SYSTEM_ACTOR, reason = "admin_revoke"): Promise<DepartmentMembership> {
  const row = await prisma.departmentMembership.findUniqueOrThrow({ where: { id } });
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await getMembershipState(row.userId);
    const dept = state.departments.find((d) => d.departmentId === row.departmentId);
    if (dept?.isPlacement) throw new PrimaryMembershipRevokeError();
    const stillAutomatic = !!dept && dept.grants.some((g) => g.source === "MICROSOFT_MAPPING" || g.source === "SQLGENERAL_HR");
    const commands: MembershipCommand[] = [
      { kind: "removeManualGrant", departmentId: row.departmentId, reason },
      { kind: "removeLegacyGrant", departmentId: row.departmentId, reason },
      ...(stillAutomatic ? [{ kind: "suppress" as const, departmentId: row.departmentId, reason }] : []),
    ];
    const result = await mutateMemberships(row.userId, actor, commands, { expectedVersion: state.version });
    if (result.status === "applied") break;
  }
  return prisma.departmentMembership.findUniqueOrThrow({ where: { id } });
}

/** Ensures an active membership exists (MANUAL grant when none is active). Kept for compatibility. */
export async function ensurePrimaryDepartmentMembership(
  userId: string,
  departmentId: string,
  desiredRole: DepartmentRole,
  db: Db = prisma
): Promise<DepartmentMembership> {
  const existing = await db.departmentMembership.findUnique({ where: { userId_departmentId: { userId, departmentId } } });
  // Pre-v2 semantics: no/inactive row -> MANUAL access; an active built-in
  // role that differs -> becomes a MANUAL grant with the desired role; an
  // active custom-role row or a matching role is left untouched.
  const needsGrant = !existing?.isActive || (!existing.customRoleId && existing.role !== desiredRole);
  if (needsGrant) {
    await mutateMemberships(userId, ADMIN_SYSTEM_ACTOR, [{ kind: "setManualGrant", departmentId, role: desiredRole, customRoleId: null, reason: "admin_grant" }], { tx: txOf(db) });
  }
  return db.departmentMembership.findUniqueOrThrow({ where: { userId_departmentId: { userId, departmentId } } });
}

export type SetPrimaryDepartmentMembershipOutcome = "unchanged" | "aligned" | "switched" | "blocked_primary_protected" | "stale_ignored";

export interface SetPrimaryDepartmentMembershipOptions {
  /** Role the placement carries in its department (used when no MANUAL grant outranks it). */
  role: DepartmentRole;
  customRoleId?: string | null;
  /** Accepted for compatibility; ignored. An automatic move never revokes another source's grant, and the previous placement's own access always ends with it. */
  deactivateObsoleteAutomaticPrimary?: boolean;
  /** MANUAL changes only: keep access to the previous primary department as a MANUAL grant (default true). */
  keepPreviousDepartmentAccess?: boolean;
  actor?: MembershipActor;
  /** External sync results: when the data was observed (out-of-order protection). */
  observedAt?: Date;
  tx?: Prisma.TransactionClient;
}

export interface SetPrimaryDepartmentMembershipResult {
  outcome: SetPrimaryDepartmentMembershipOutcome;
  /**
   * The effective row of the department that is (or remains) the placement.
   * If that department has never had an effective row (placement landed in an
   * admin-blocked department), an unsaved inactive placeholder (id "") is returned.
   */
  primaryMembership: DepartmentMembership;
  previousPrimaryDepartmentId: string | null;
}

const PLACEMENT_SOURCE_BY_MEMBERSHIP_SOURCE: Partial<Record<MembershipSource, PlacementSource>> = {
  MANUAL: "MANUAL",
  SQLGENERAL_DEPARTMENT: "SQLGENERAL",
  MICROSOFT_DEPARTMENT: "MICROSOFT",
};

/**
 * Organizational placement ("primary department") — delegates to the
 * placement command. Guards (unchanged from the previous model, now evaluated
 * on the placement itself, never on a grant): an explicit lock blocks every
 * automatic writer; Microsoft never overrides a MANUAL or SQLGeneral
 * placement; SQLGeneral may move an unlocked MANUAL/Microsoft/legacy
 * placement; MANUAL (admin) always proceeds. Moving the placement never
 * touches another source's grant.
 */
export async function setPrimaryDepartmentMembership(
  userId: string,
  departmentId: string,
  source: MembershipSource,
  options: SetPrimaryDepartmentMembershipOptions
): Promise<SetPrimaryDepartmentMembershipResult> {
  const placementSource = PLACEMENT_SOURCE_BY_MEMBERSHIP_SOURCE[source];
  if (!placementSource) throw new Error(`setPrimaryDepartmentMembership: unsupported placement source ${source}`);
  const actor: MembershipActor =
    options.actor ??
    (placementSource === "MANUAL" ? ADMIN_SYSTEM_ACTOR : placementSource === "SQLGENERAL" ? { type: "SQLGENERAL_WORKER" } : { type: "MICROSOFT_LOGIN" });
  const db = options.tx ?? prisma;
  const previous = await db.userDepartmentPlacement.findUnique({ where: { userId }, select: { departmentId: true } });
  const result = await mutateMemberships(
    userId,
    actor,
    [
      {
        kind: "setPlacement",
        departmentId,
        source: placementSource,
        role: options.role,
        customRoleId: options.customRoleId ?? null,
        keepPreviousDepartmentAccess: options.keepPreviousDepartmentAccess,
      },
    ],
    {
      tx: options.tx,
      ...(options.observedAt && placementSource !== "MANUAL"
        ? { observed: { source: placementSource === "SQLGENERAL" ? ("SQLGENERAL" as const) : ("MICROSOFT" as const), observedAt: options.observedAt } }
        : {}),
    }
  );
  const raw = result.status === "stale_ignored" ? "stale_ignored" : result.outcomes[0];
  const outcome: SetPrimaryDepartmentMembershipOutcome =
    raw === "blocked_primary_protected" || raw === "switched" || raw === "aligned" || raw === "stale_ignored" ? raw : "unchanged";
  const placementDept = result.state.placement?.departmentId ?? departmentId;
  const row = await db.departmentMembership.findUnique({ where: { userId_departmentId: { userId, departmentId: placementDept } } });
  const primaryMembership: DepartmentMembership = row ?? {
    id: "",
    userId,
    departmentId: placementDept,
    role: options.role,
    customRoleId: options.customRoleId ?? null,
    source,
    isPrimary: false,
    isActive: false,
    primaryLockedById: null,
    primaryLockedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  return { outcome, primaryMembership, previousPrimaryDepartmentId: previous?.departmentId ?? null };
}

export type SetPrimaryDepartmentLockResult = { ok: true; locked: boolean } | { ok: false; reason: "no_active_primary" };

/** Explicit admin lock of the user's placement against automatic writers (SQLGeneral, Microsoft). */
export async function setPrimaryDepartmentLock(
  userId: string,
  locked: boolean,
  lockedById: string,
  tx?: Prisma.TransactionClient
): Promise<SetPrimaryDepartmentLockResult> {
  const result = await mutateMemberships(userId, { type: "ADMIN", userId: lockedById }, [{ kind: "setPlacementLock", locked }], { tx });
  if (result.outcomes[0] === "no_placement") return { ok: false, reason: "no_active_primary" };
  return { ok: true, locked };
}

/**
 * True when SQLGeneral owns this user's organizational placement — the signal
 * both Microsoft sync entry points check so Microsoft never reclaims a
 * Company/placement SQLGeneral has become authoritative for.
 */
export async function isPrimaryCompanySqlGeneralAuthoritative(userId: string): Promise<boolean> {
  const placement = await prisma.userDepartmentPlacement.findUnique({ where: { userId }, select: { source: true } });
  return placement?.source === "SQLGENERAL";
}
