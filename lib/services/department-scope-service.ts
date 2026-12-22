import { DepartmentRole, Role } from "@prisma/client";
import { cache } from "react";
import { prisma } from "@/lib/prisma";
import { getUserDepartmentMemberships, getMembership } from "@/lib/services/department-membership-service";
import { getDefaultLegacyDepartmentId, listDepartments, toDepartmentSummary } from "@/lib/services/department-service";
import { getUserSubDepartmentIds, getSubDepartmentMembership } from "@/lib/services/sub-department-membership-service";
import { resolveActiveWorkspace } from "@/lib/services/workspace-service";
import { holdsGlobalScope } from "@/lib/services/global-scope-service";
import { scopeAllKeyFor } from "@/lib/global-scope-permissions";
import { hasDepartmentPermission, hasPermission, canViewAllDepartments, type PermissionDb } from "@/lib/permissions";
import { canViewFullOrganizationTree } from "@/lib/services/organization-scope-service";
import { buildRecordLevelProjectReadWhere } from "@/lib/services/project-audience-service";
import type { DepartmentSummary } from "@/types/department";

/**
 * Phase 2A: the single place list/read/write department scoping is computed,
 * consumed identically by API route handlers and Server Component pages
 * (several of which query Prisma directly, bypassing the API routes
 * entirely — see the Phase 2A plan). Every function here is a pure
 * data/authorization computation; callers own turning a `denied` result
 * into a 403 JSON response or an inline access-denied UI state.
 *
 * "No explicit departmentId" resolves to the union of a user's accessible
 * departments for reads (there's no workspace-selector UI yet to force a
 * single choice — see Phase 1's resolveActiveWorkspace). An *explicit*
 * departmentId is always validated against real membership; it is never
 * trusted as-is. Writes (resolveDepartmentForCreate) are stricter: a create
 * always needs exactly one resolved department, never a union.
 */

export type ScopeDenial = { denied: "invalid_department" };
export type CreateDenial = { denied: "invalid_department" | "workspace_required" | "pending_setup" | "department_inactive" };

/** Consistent, human-readable message for a CreateDenial reason — used by every route so the client sees the same wording. */
export function departmentDenialMessage(reason: CreateDenial["denied"]): string {
  switch (reason) {
    case "invalid_department":
      return "You don't have access to this department.";
    case "workspace_required":
      return "You belong to multiple departments — specify which one this belongs to.";
    case "pending_setup":
      return "Your account isn't assigned to a department yet. Contact an administrator.";
    case "department_inactive":
      return "This department is inactive and is not accepting new tickets, projects, or activities. Existing items remain accessible.";
  }
}

/** Matching HTTP status for a CreateDenial reason — kept alongside the message so every route stays consistent. */
export function departmentDenialStatus(reason: CreateDenial["denied"]): number {
  switch (reason) {
    case "invalid_department":
      return 403;
    case "workspace_required":
      return 400;
    case "pending_setup":
      return 403;
    case "department_inactive":
      return 409;
  }
}

/**
 * The single, shared answer to "is this department currently open to new
 * work being created in it" — Department.isActive is deliberately reused
 * for both "hidden from selection dropdowns" (listDepartments already
 * defaults to isActive: true) and "closed to new ticket/project/activity
 * intake" (this function), rather than introducing a second field: no
 * documented business need has ever called for a department that's hidden
 * from selection but still silently open to intake, or vice versa — both
 * meanings point the same direction (inactive = not operating), so one
 * field correctly represents one concept. Existing items already created
 * in a since-deactivated department are never affected by this check —
 * only NEW-item creation consults it, and only at the exact moment of
 * creation (never cached), so reactivating a department restores creation
 * immediately with no other change needed (no integration key rotation, no
 * membership changes).
 */
export async function isDepartmentAcceptingTickets(departmentId: string): Promise<boolean> {
  const department = await prisma.department.findUnique({ where: { id: departmentId }, select: { isActive: true } });
  return department?.isActive === true;
}

const NO_MATCH_WHERE = { id: { in: [] as string[] } };

async function getDepartmentIdsWithPermission(userId: string, permissionKey: string): Promise<string[]> {
  const memberships = await getUserDepartmentMemberships(userId);
  const ids: string[] = [];
  for (const m of memberships) {
    if (await hasDepartmentPermission(m.role, permissionKey, m.customRoleId)) ids.push(m.departmentId);
  }
  return ids;
}

/**
 * The canonical MODULE/PAGE-VISIBILITY union rule — the same one
 * getNavVisibilityFlags below already applies to its own four *.view/
 * *.create keys (there, inlined as a private `moduleGrant` closure).
 * Extracted here, exported, so any OTHER "can this user use this feature
 * at all" page-level gate can reuse the identical rule for an arbitrary
 * permission key, instead of a page re-implementing it ad hoc — or, worse,
 * approximating it with a raw `role === Role.ADMIN`/`isAdmin(role)` check,
 * which silently excludes a user whose ONLY grant is department-scoped.
 *
 * Global-role/custom-role permissions (hasPermission) and DepartmentMembership
 * permissions (getDepartmentIdsWithPermission, i.e. at least one qualifying
 * ACTIVE membership) are independent sources — neither overrides the other,
 * this is a plain OR. hasPermission already resolves Role.ADMIN to "every
 * permission" on its own (see lib/permissions.ts), so no separate
 * canViewAllDepartments bypass is needed or added here: adding one would
 * over-grant a role like DIRECTOR (full cross-department VIEW visibility,
 * per canViewAllDepartments) permissions it was never actually seeded with
 * (e.g. project.edit/activity.edit/project.delete/activity.delete — see
 * prisma/seed.ts's DIRECTOR list), which is exactly the "global role
 * overrides department role" anti-pattern this rule must never introduce.
 */
export async function hasEffectiveModulePermission(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  permissionKey: string
): Promise<boolean> {
  const [deptIds, global] = await Promise.all([
    getDepartmentIdsWithPermission(userId, permissionKey),
    hasPermission(role, permissionKey, customRoleId),
  ]);
  return deptIds.length > 0 || global;
}

/**
 * Department rows (not just ids) for a filter dropdown or creation-form
 * picker — ADMIN sees every active department, everyone else only the ones
 * where their DepartmentRole grants the given permission. Shared by any
 * page that needs to show a "which department" choice without ever
 * rendering one the backend would reject anyway (Phase 2B §6/§7).
 */
// cache()-wrapped: called with the SAME (userId, role, permissionKey) more
// than once in a single render in several places — e.g. app/(main)/tickets/page.tsx
// calls this directly for the Department filter dropdown, and (in "All
// Workspaces" mode) getTicketFilterOptions internally calls it again with
// the identical "ticket.view" key. Pure read, no side effects — safe to
// memoize for the request's lifetime only.
export const getAccessibleDepartmentSummaries = cache(async (
  userId: string,
  role: Role,
  permissionKey: string
): Promise<DepartmentSummary[]> => {
  // Every department where the key applies organization-wide: a view-all
  // role (read keys, or an actual grant) or a global scope key — see
  // coversAllDepartments.
  if (await coversAllDepartments(userId, role, permissionKey)) {
    return (await listDepartments()).map(toDepartmentSummary);
  }
  const memberships = await getUserDepartmentMemberships(userId);
  const result: DepartmentSummary[] = [];
  for (const m of memberships) {
    if (await hasDepartmentPermission(m.role, permissionKey, m.customRoleId)) result.push(m.department);
  }
  return result;
});

/**
 * Picker options for the SAME set getAccessibleDepartmentSummaries returns
 * (the departments a create would be authorized in — resolveDepartmentForCreate
 * applies the identical canViewAllDepartments / membership-permission rule),
 * each with its Company name so the shared WorkspaceCombobox /
 * WorkspaceMultiSelect can disambiguate same-named Departments
 * ("Name · Company"). Grants nothing by itself — every create/edit
 * re-authorizes server-side. Used by GET /api/departments?permission=… and
 * the New Activity page.
 */
export async function getCreatableDepartmentOptions(
  userId: string,
  role: Role,
  permissionKey: string
): Promise<{ id: string; name: string; companyName: string | null }[]> {
  const summaries = await getAccessibleDepartmentSummaries(userId, role, permissionKey);
  if (summaries.length === 0) return [];
  const rows = await prisma.department.findMany({
    where: { id: { in: summaries.map((d) => d.id) } },
    select: { id: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } },
  });
  const companyById = new Map(rows.map((r) => [r.id, r.company?.name ?? r.businessUnit?.company?.name ?? null]));
  return summaries.map((d) => ({ id: d.id, name: d.name, companyName: companyById.get(d.id) ?? null }));
}

/**
 * SubDepartment ids where `userId` has an active SubDepartmentMembership AND
 * the parent department is in `ownOnlyDepartmentIds` — the exact set the
 * ticket-sharing OR-clauses below widen visibility for. Deliberately never
 * computed for full-view departments: a full-view member already sees every
 * ticket in the department regardless of share flags, so it would be a
 * no-op there.
 */
async function getUserShareEligibleSubDepartmentIds(userId: string, ownOnlyDepartmentIds: string[]): Promise<string[]> {
  if (ownOnlyDepartmentIds.length === 0) return [];
  const rows = await prisma.subDepartmentMembership.findMany({
    where: { userId, isActive: true, departmentId: { in: ownOnlyDepartmentIds }, subDepartment: { isActive: true } },
    select: { subDepartmentId: true },
  });
  return rows.map((r) => r.subDepartmentId);
}

/**
 * Splits a user's ticket-viewable departments into "sees everyone's
 * tickets" (ticket.view.all) vs "own tickets only" (ticket.view without
 * ticket.view.all). Permission-key-driven, not role-name-driven — a
 * membership's *effective* role for this decision is whichever the
 * customRoleId-authoritative invariant says it is (see
 * hasDepartmentPermission): a custom role must explicitly hold
 * ticket.view.all to get full-department visibility, regardless of what
 * its required-but-unused `role` enum placeholder happens to be. Built-in
 * REQUESTER is the one seeded role that has ticket.view but not
 * ticket.view.all (see prisma/seed.ts) — every other built-in ticket-
 * viewing role keeps its previous full-view behavior via an explicit grant,
 * not by falling through an enum comparison.
 */
async function splitTicketViewScope(userId: string): Promise<{ fullView: string[]; ownOnly: string[] }> {
  const memberships = await getUserDepartmentMemberships(userId);
  const fullView: string[] = [];
  const ownOnly: string[] = [];
  for (const m of memberships) {
    const allowed = await hasDepartmentPermission(m.role, "ticket.view", m.customRoleId);
    if (!allowed) continue;
    const seesAll = await hasDepartmentPermission(m.role, "ticket.view.all", m.customRoleId);
    if (seesAll) fullView.push(m.departmentId);
    else ownOnly.push(m.departmentId);
  }
  return { fullView, ownOnly };
}

/**
 * Category visibility: strictly the given department's own — there is no
 * more global/shared category (each department has its own independent
 * set; see the 20260727_retire_global_config migration).
 */
export function buildCategoryWhere(departmentId: string): Record<string, unknown> {
  return { departmentId };
}

/** Priority visibility — strictly that department's own, same shape as buildCategoryWhere. */
export function buildPriorityWhere(departmentId: string): Record<string, unknown> {
  return { departmentId };
}

/** Status visibility — strictly that department's own, same shape as buildCategoryWhere. */
export function buildStatusWhere(departmentId: string): Record<string, unknown> {
  return { departmentId };
}

/** Cancel reason visibility — same global-plus-own shape as buildCategoryWhere. */
export function buildCancelReasonWhere(departmentId: string | null): Record<string, unknown> {
  return departmentId ? { OR: [{ departmentId: null }, { departmentId }] } : { departmentId: null };
}

/**
 * The default TicketStatus for a new ticket in `departmentId` — that
 * department's own active isDefault status. Used by both ticket creation
 * (app/api/tickets/route.ts) and the pending-ticket accept flow
 * (lib/services/pending-ticket-service.ts) so the two paths can never
 * disagree on which status a fresh ticket starts in. Returns null only if
 * the department has no active default status configured — callers treat
 * that as a genuine configuration error, not a silent fallback.
 */
export async function resolveDefaultStatusId(departmentId: string): Promise<string | null> {
  const departmentDefault = await prisma.ticketStatus.findFirst({
    where: { departmentId, isDefault: true, isActive: true },
    // Deterministic tie-break if more than one row ever qualifies (should
    // never happen by design, but a `findFirst` with no order is not
    // guaranteed stable across calls) — oldest wins, matching the dedupe
    // script's canonical-selection convention.
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  return departmentDefault?.id ?? null;
}

/**
 * Deterministic, name-based lookup of a department's own equivalent of a
 * TicketStatus/TicketPriority/TicketCategory row — used ONLY for the
 * department-transfer remap (PATCH /api/tickets/[id]/department) and the
 * one-time repair script for pre-existing corrupted data (scripts/repair-
 * ticket-config-department-mismatch.ts). Never used for ticket FILTERING
 * itself (see validateTicketConfigOwnership below, and buildTicketListWhere
 * — both stay strictly canonical-ID based).
 *
 * Every department in this app is seeded with the same starter Status/
 * Priority/Category name set (see config-starter-data.ts), so an exact,
 * case-sensitive name match against an ACTIVE row in the target department
 * is expected to resolve cleanly; a department with no same-named row
 * returns null (never a guessed/fallback substitution — callers decide
 * what "no equivalent" means for their own field, e.g. clearing vs. a
 * required-field default).
 */
export async function findEquivalentDepartmentConfig(
  model: "ticketStatus" | "ticketPriority" | "ticketCategory",
  departmentId: string,
  name: string
): Promise<{ id: string } | null> {
  return (prisma[model] as any).findFirst({
    where: { departmentId, name, isActive: true },
    select: { id: true },
  });
}

/**
 * True if `id` is currently the only active default status in its own
 * department — removing/un-defaulting/deactivating/deleting it would leave
 * ticket creation and the pending-ticket accept flow with no default status
 * to resolve to for that department (see resolveDefaultStatusId above).
 * Every department is protected this way now, not just what used to be the
 * one shared global default.
 */
export async function isLastActiveDefaultStatusInDepartment(id: string, departmentId: string): Promise<boolean> {
  const otherActiveDefaults = await prisma.ticketStatus.count({
    where: { departmentId, isDefault: true, isActive: true, NOT: { id } },
  });
  return otherActiveDefaults === 0;
}

/**
 * The default TicketPriority for a new ticket in `departmentId` — priorities
 * have no isDefault flag (unlike TicketStatus), so "default" here means the
 * lowest-`level` active priority in this department (least urgent — a safe,
 * non-escalating default for tickets created without explicit priority
 * input, e.g. the pending-ticket accept flow). Returns null if the
 * department has no active priority of its own.
 */
export async function resolveDefaultPriorityId(departmentId: string): Promise<string | null> {
  const priority = await prisma.ticketPriority.findFirst({
    where: { AND: [{ isActive: true }, buildPriorityWhere(departmentId)] },
    // createdAt as a secondary key breaks ties deterministically when two
    // priorities share the same level (should never happen by design, but
    // `findFirst` with only a partial order is not guaranteed stable).
    orderBy: [{ level: "asc" }, { createdAt: "asc" }],
  });
  return priority?.id ?? null;
}

/**
 * True if the user sees the full ticket list in at least one department
 * (not just their own tickets) — the gate for the "All Tickets" page vs.
 * "My Tickets" (an all-REQUESTER user, or one with zero memberships, only
 * ever sees their own). ADMIN always qualifies.
 */
export async function hasAnyFullTicketView(userId: string, role: Role): Promise<boolean> {
  if (canViewAllDepartments(role)) return true;
  const { fullView } = await splitTicketViewScope(userId);
  return fullView.length > 0;
}

/**
 * Ticket list scoping. ADMIN sees everything (optionally narrowed by an
 * explicit departmentId). Everyone else: full-view departments contribute
 * every ticket, own-only (REQUESTER) departments contribute only tickets
 * they requested themselves. Legacy departmentId:null rows are folded into
 * whichever bucket the default legacy department falls into, if accessible.
 */
export async function buildTicketListWhere(
  userId: string,
  role: Role,
  requestedDepartmentId?: string | null
): Promise<Record<string, unknown> | ScopeDenial> {
  if (canViewAllDepartments(role)) {
    return requestedDepartmentId ? { departmentId: requestedDepartmentId } : {};
  }

  const { fullView, ownOnly } = await splitTicketViewScope(userId);
  const legacyId = await getDefaultLegacyDepartmentId();

  if (requestedDepartmentId) {
    const isFull = fullView.includes(requestedDepartmentId);
    const isOwn = !isFull && ownOnly.includes(requestedDepartmentId);
    if (!isFull && !isOwn) return { denied: "invalid_department" };

    let base: Record<string, unknown>;
    if (isFull) {
      base = { departmentId: requestedDepartmentId };
    } else {
      // Own-only (REQUESTER-tier): normally just their own tickets, widened
      // by whichever sharing flags the ticket itself opted into.
      const shareSubDeptIds = await getUserShareEligibleSubDepartmentIds(userId, [requestedDepartmentId]);
      base = {
        OR: [
          { departmentId: requestedDepartmentId, requesterId: userId },
          // Historical destination-department share (sharedWithDepartmentId NULL) — unchanged rule.
          { departmentId: requestedDepartmentId, shareWithDepartment: true, sharedWithDepartmentId: null },
          ...(shareSubDeptIds.length > 0
            ? [{ subDepartmentId: { in: shareSubDeptIds }, shareWithSubDepartment: true }]
            : []),
        ],
      };
    }
    // Requester-department shares of tickets addressed to this department,
    // shared with a department the user is an eligible member of. The
    // explicit department filter stays a DESTINATION filter; it never widens.
    const shareSourceIds = [...fullView, ...ownOnly];
    if (!isFull && shareSourceIds.length > 0) {
      base = { OR: [base, { departmentId: requestedDepartmentId, shareWithDepartment: true, sharedWithDepartmentId: { in: shareSourceIds } }] };
    }
    if (legacyId !== requestedDepartmentId) return base;

    // Legacy (departmentId: null) rows predate department scoping entirely —
    // sharing doesn't apply to them, own-only still means own-only here.
    const legacyBase = isFull ? { departmentId: null } : { departmentId: null, requesterId: userId };
    return { OR: [base, legacyBase] };
  }

  const orClauses: Record<string, unknown>[] = [];
  if (fullView.length > 0) {
    orClauses.push({ departmentId: { in: fullView } });
    if (legacyId && fullView.includes(legacyId)) orClauses.push({ departmentId: null });
  }
  if (ownOnly.length > 0) {
    orClauses.push({ departmentId: { in: ownOnly }, requesterId: userId });
    // Historical destination-department share (sharedWithDepartmentId NULL) — unchanged rule.
    orClauses.push({ departmentId: { in: ownOnly }, shareWithDepartment: true, sharedWithDepartmentId: null });
    const shareSubDeptIds = await getUserShareEligibleSubDepartmentIds(userId, ownOnly);
    if (shareSubDeptIds.length > 0) {
      orClauses.push({ subDepartmentId: { in: shareSubDeptIds }, shareWithSubDepartment: true });
    }
    if (legacyId && ownOnly.includes(legacyId)) orClauses.push({ departmentId: null, requesterId: userId });
  }

  // "Share with my department": tickets (addressed to ANY department) that
  // their requester shared with a department in which this user holds an
  // active membership granting ticket.view — the same rule canViewTicket
  // step 3 applies.
  const shareSourceIds = [...fullView, ...ownOnly];
  if (shareSourceIds.length > 0) {
    orClauses.push({ shareWithDepartment: true, sharedWithDepartmentId: { in: shareSourceIds } });
  }

  if (orClauses.length === 0) return NO_MATCH_WHERE;
  return orClauses.length === 1 ? orClauses[0] : { OR: orClauses };
}

/**
 * Departments whose explicitly shared tickets (`shareWithDepartment`) the
 * personal "Shared Tickets" list shows — the union of the user's ACTIVE
 * memberships in ACTIVE departments (getUserDepartmentMemberships), never the
 * header's active workspace. A membership qualifies when its effective role
 * (custom role authoritative) grants ticket.view — exactly the membership
 * canViewTicket step 3 requires before step 4's shareWithDepartment widening,
 * so every ticket listed is one the detail page lets the user open.
 *
 * ADMIN/DIRECTOR are deliberately scoped to their own memberships here too
 * (owner decision: this is a personal "shared with MY departments" view);
 * their unrestricted All Tickets access is untouched. They can already open
 * any ticket (canViewTicket step 1), so membership alone qualifies.
 */
export async function getSharedTicketDepartmentIds(userId: string, role: Role): Promise<string[]> {
  const memberships = await getUserDepartmentMemberships(userId);
  const ids = new Set<string>();
  for (const m of memberships) {
    if (canViewAllDepartments(role) || (await hasDepartmentPermission(m.role, "ticket.view", m.customRoleId))) ids.add(m.departmentId);
  }
  return Array.from(ids);
}

/**
 * Base where-clause for /tickets/shared: real Ticket rows (never
 * PendingTicket) with shareWithDepartment = true in one of
 * getSharedTicketDepartmentIds — any status, no open/closed exclusion.
 * Department-level sharing only: a ticket shared solely via
 * shareWithSubDepartment is not included. Legacy rows (departmentId null)
 * never match. An explicit `requestedDepartmentId` can only NARROW the scope:
 * one outside it yields no rows, never a wider set.
 */
export async function buildSharedTicketsWhere(
  userId: string,
  role: Role,
  requestedDepartmentId?: string | null
): Promise<Record<string, unknown>> {
  const eligible = await getSharedTicketDepartmentIds(userId, role);
  const scoped = requestedDepartmentId ? eligible.filter((id) => id === requestedDepartmentId) : eligible;
  if (scoped.length === 0) return NO_MATCH_WHERE;
  // "Shared with department D" means: the requester shared it with D
  // (sharedWithDepartmentId = D), or — historical rows only — it was shared
  // under the original rule and addressed to D. The Department filter
  // narrows by that SHARING department.
  return {
    shareWithDepartment: true,
    OR: [
      { sharedWithDepartmentId: { in: scoped } },
      { sharedWithDepartmentId: null, departmentId: { in: scoped } },
    ],
  };
}

/**
 * Ticket-specific view gate for a single already-fetched ticket (GET
 * /api/tickets/[id], the ticket detail page) — mirrors buildTicketListWhere's
 * full-view/own-only split (see splitTicketViewScope) so a direct URL/API
 * call can never see a ticket the All Tickets list itself would hide.
 *
 * Deliberately does NOT delegate its department-membership check to
 * canActOnEntity(..., "ticket.view", ...): that helper is a generic
 * "does this permission key apply anywhere in this department" check with no
 * concept of REQUESTER-tier own-only scoping, and DepartmentRole.REQUESTER
 * IS seeded with ticket.view (so a requester can view/create/reply to their
 * own tickets) — using it here would grant a requester-tier department
 * member visibility into every other ticket in the department, not just
 * their own. Order matters: system-wide, then direct relationship
 * (owner/assignee), then department-wide permission (full-view tier only),
 * then sharing for own-only tier — never let department membership alone
 * return true.
 */
export async function canViewTicket(
  userId: string,
  role: Role,
  ticket: {
    departmentId: string | null;
    subDepartmentId: string | null;
    requesterId: string;
    assignedAgentId?: string | null;
    shareWithDepartment: boolean;
    shareWithSubDepartment: boolean;
    /** Required (not optional) so every caller must select it: a missing value would be read as a historical share. */
    sharedWithDepartmentId: string | null;
  }
): Promise<boolean> {
  // 1. System-wide (Admin/Director).
  if (canViewAllDepartments(role)) return true;

  // 2. Direct relationship — requester or assigned agent, regardless of
  // department standing (an agent reassigned out of a department mid-ticket
  // should still see their own assignment history).
  if (ticket.requesterId === userId) return true;
  if (ticket.assignedAgentId && ticket.assignedAgentId === userId) return true;

  // 2b. "Share with my department" — the requester shared the ticket with
  // their own Department (sharedWithDepartmentId), independent of where the
  // ticket is addressed. Requires an active membership in that active
  // Department whose effective role grants ticket.view. Read access only.
  if (ticket.shareWithDepartment && ticket.sharedWithDepartmentId) {
    const shareMembership = await getMembership(userId, ticket.sharedWithDepartmentId);
    if (shareMembership && (await hasDepartmentPermission(shareMembership.role, "ticket.view", shareMembership.customRoleId))) return true;
  }

  // 3. Department-wide permission — full-view tier only. Legacy
  // (departmentId: null) rows fall back to the default legacy department,
  // matching buildTicketListWhere's own legacy handling.
  const effectiveDeptId = ticket.departmentId ?? (await getDefaultLegacyDepartmentId());
  if (!effectiveDeptId) return false;

  const membership = await getMembership(userId, effectiveDeptId);
  if (!membership) return false;
  const hasView = await hasDepartmentPermission(membership.role, "ticket.view", membership.customRoleId);
  if (!hasView) return false;

  // Full-view tier — LIST-BASED (owner decision, Option B): decided by
  // ticket.view.all on the membership's EFFECTIVE role (custom role
  // authoritative), exactly as splitTicketViewScope/buildTicketListWhere
  // decide it, never by the DepartmentRole enum. Without ticket.view.all a
  // member of any base role sees only their own / assigned tickets plus
  // tickets explicitly shared below — the same set the list shows.
  if (await hasDepartmentPermission(membership.role, "ticket.view.all", membership.customRoleId)) return true;

  // 4. Sharing — own-only (REQUESTER) tier only, and only for a real
  // (non-legacy) department ticket: sharing doesn't apply to legacy rows,
  // own-only still means own-only there (see buildTicketListWhere).
  if (!ticket.departmentId) return false;

  // Historical share (made before sharedWithDepartmentId existed): original
  // destination-department rule, unchanged.
  if (ticket.shareWithDepartment && !ticket.sharedWithDepartmentId) return true;
  if (ticket.shareWithSubDepartment && ticket.subDepartmentId) {
    const subMembership = await getSubDepartmentMembership(userId, ticket.subDepartmentId);
    if (subMembership) return true;
  }
  return false;
}

/**
 * Nav-visibility flags for the sidebar (app/(main)/layout.tsx) — computed
 * server-side, mirroring the existing canCreateTicket pattern. Sidebar
 * hiding is UX only; every route below still enforces its own permission
 * regardless of these flags.
 */
export interface NavVisibilityFlags {
  canViewAdminSubDepartments: boolean;
  canViewMyDepartments: boolean;
  canViewMySubDepartments: boolean;
  /** Gates the "Pending Tickets" sidebar entry — mirrors ticket.pending.view, department-scoped or global. */
  canViewPendingTickets: boolean;
  /** Gates the "Organization Chart" admin nav entry — the page itself is reachable by any authenticated user (own-slice view), but only full-tree-access roles get a nav shortcut into it, matching every other Administration entry's role-gated visibility. */
  canViewOrganizationChart: boolean;
  /**
   * Top-level module nav visibility (Tickets/Projects/Activities/Goals) —
   * the union of the effective ticket.view/project.view/activity.view/
   * goal.view permission across BOTH global scope (built-in Role enum OR a
   * global CustomRole) and department scope (any active DepartmentMembership
   * whose built-in DepartmentRole OR department CustomRole grants the key),
   * exactly mirroring canViewPendingTickets's own union above. Deliberately
   * NOT derived from canManageProjects/any Role[] check — a custom role
   * (global or department-scoped) that grants only "view" must be enough to
   * see these entries, with zero special-casing per role/key. See
   * components/layout/sidebar.tsx, which used to gate Projects/Activities/
   * Goals (and app/(main)/activities/page.tsx + .../gantt/page.tsx, which
   * used to gate the whole page) on canManageProjects(role) alone — a
   * hardcoded ADMIN/IT_AGENT/DEPARTMENT_MANAGER/DIRECTOR enum check with no
   * knowledge of custom roles or department-scoped grants at all, so a user
   * whose ONLY project.view/activity.view grant came from a custom role
   * (global or department) was silently denied both the nav entry and the
   * page itself, even though the effective-permission resolver already
   * correctly said `true`.
   */
  canViewTickets: boolean;
  canViewProjects: boolean;
  /**
   * All Projects / My Projects (pages, sidebar entries, prefetch, export):
   * canViewProjects OR personal record-level Project access (Audience,
   * Responsible People, request-origin Owner — buildRecordLevelProjectReadWhere),
   * so such a user is not sent to "no workspace" without a Department
   * membership. Deliberately a SEPARATE flag: canViewProjects still gates the
   * Project Gantt and every other surface exactly as before.
   */
  canViewProjectLists: boolean;
  canViewActivities: boolean;
  /**
   * All Activities / My Activities (pages, sidebar entries, prefetch):
   * canViewActivities OR read-only ownership of a manual Activity
   * (owner-approved 2026-12-22). Separate flag: canViewActivities still gates
   * the Activity Gantt and every other surface exactly as before.
   */
  canViewActivityLists: boolean;
  canViewGoals: boolean;
  /**
   * Gates the "Project Gantt"/"Activity Gantt" sidebar entries specifically
   * — Project Gantt access = effective gantt.view AND effective
   * project.view; Activity Gantt access = effective gantt.view AND
   * effective activity.view (see app/(main)/projects/gantt/page.tsx and
   * app/(main)/activities/gantt/page.tsx, which independently re-check the
   * exact same pair — this is only a UI hint). gantt.view is a genuinely
   * independent, revocable permission (unlike, say, organization.tree.view
   * above, which is cosmetic-only for canViewAllDepartments roles because
   * the code-level bypass grants it unconditionally regardless of the
   * RolePermission row) — so, deliberately UNLIKE every other flag in the
   * canViewAllDepartments early-return branch below, this one is still
   * computed from a real permission check even for ADMIN/DIRECTOR: ADMIN
   * unconditionally bypasses hasPermission() anyway (see lib/permissions.ts),
   * but DIRECTOR does not, so an admin revoking gantt.view from DIRECTOR via
   * /admin/roles must actually take effect.
   */
  canViewProjectGantt: boolean;
  canViewActivityGantt: boolean;
  /**
   * Gates the "Resource Planning" navigation entry — exactly the check
   * app/(main)/projects/resource-planning/page.tsx itself enforces:
   * effective resourcePlanning.view (hasEffectiveModulePermission: global
   * grant OR a qualifying active department-scoped grant, suppressions
   * honoured). Computed from the real permission in BOTH branches below,
   * including ADMIN/DIRECTOR (ADMIN's hasPermission bypass still applies;
   * DIRECTOR gets no new exemption). Department Visibility Grants never
   * set this on their own — they only widen which boards an already
   * authorized user sees. Previously this entry reused canViewProjects, so
   * it showed for every Project viewer (including grant-only viewers)
   * while the page redirected them to the dashboard.
   */
  canViewResourcePlanning: boolean;
  /**
   * CREATE capability, computed the exact same union way as the canView*
   * flags above but from the module's OWN *.create permission key — never
   * inferred from the matching canView* flag. VIEW and CREATE are
   * independent capabilities (see prisma/seed.ts's PERMISSIONS catalogue:
   * "ticket.view"/"ticket.create" etc. are separate rows, separately
   * grantable per role); a role/CustomRole that grants only *.view must
   * never see or reach *.create-gated UI. Fixes the sibling bug to the
   * canView* one above: after canView* started correctly returning true for
   * a view-only custom role, components/layout/sidebar.tsx's "New Project"/
   * "New Activity" child links (which had no gate of their own at all —
   * they only inherited the newly-true parent's visibility) and
   * app/(main)/projects/page.tsx's unconditional "New Project" button
   * became reachable for a user with project.view but NOT project.create.
   */
  canCreateTickets: boolean;
  canCreateProjects: boolean;
  canCreateActivities: boolean;
  canCreateGoals: boolean;
  /**
   * Gates the "All Tickets" sidebar entry — reuses hasAnyFullTicketView
   * (the SAME resolver app/(main)/tickets/page.tsx already uses to decide
   * whether to redirect to /tickets/created-by-me), not a separate re-
   * implementation. Previously this link was gated by
   * canManageProjects(role) — a hardcoded ADMIN/IT_AGENT/DEPARTMENT_MANAGER/
   * DIRECTOR enum check, completely disconnected from what the page itself
   * actually required (ticket.view.all in at least one department, or the
   * ADMIN/DIRECTOR canViewAllDepartments bypass) — so the link could show
   * for a role with zero eligible departments (redirecting immediately) or
   * hide for a custom role that genuinely had full ticket visibility.
   */
  canViewAllTickets: boolean;
  /** Gates the "Closed Tickets" sidebar entry and app/(main)/tickets/closed's own page-level check — ticket.closed.view, department-scoped or global, same union shape as every other canView* flag. Previously hardcoded to isAdmin(role)/roles:["ADMIN"]. */
  canViewClosedTickets: boolean;
  /**
   * Gates the "Feedback" Administration sidebar entry AND
   * app/(main)/admin/project-feedback's own page-level check —
   * projectFeedback.view, a plain GLOBAL-only permission (see
   * GLOBAL_ONLY_PERMISSION_KEYS), never department-scoped and never a
   * `roles: ["ADMIN"]` hardcode. Computed via a real hasPermission() check
   * even in the canViewAllDepartments branch below — same deliberate
   * exception as canViewGantt above, since this permission is genuinely
   * independently revocable (an admin can take it away from a DIRECTOR via
   * /admin/roles and that must actually take effect), unlike every other
   * flag in that branch, which is safely hardcoded true.
   */
  canViewProjectFeedback: boolean;
  /**
   * Gates the "Project Request Types"/"Project Expense Types"/"Task Types"
   * Administration sidebar entries AND each resource's own admin page-level
   * check — projectRequestType.manage/projectExpenseType.manage/
   * taskType.manage, plain GLOBAL-only permissions (see
   * GLOBAL_ONLY_PERMISSION_KEYS), never department-scoped and never a
   * `roles: ["ADMIN"]` hardcode. Computed via a real hasPermission() check
   * even in the canViewAllDepartments branch below, same deliberate
   * exception as canViewProjectFeedback above, since each is genuinely
   * independently revocable.
   */
  canManageProjectRequestTypes: boolean;
  canManageProjectExpenseTypes: boolean;
  canManageTaskTypes: boolean;
  /** Administration -> Project Parent — projectParent.manage, GLOBAL-only, same rationale as the three above. */
  canManageProjectParents: boolean;
  /** Administration -> Project Statuses — projectStatus.manage, GLOBAL-only (one global status set). */
  canManageProjectStatuses: boolean;
}

// cache()-wrapped: app/(main)/layout.tsx computes this once for Sidebar,
// and app/(main)/tickets/pending/page.tsx (and any other page gated by a
// navFlags.* check) independently calls it again with the identical
// (userId, role, customRoleId) in the very same render — request-scoped
// memoization only, removes the duplicate membership/permission queries.
export const getNavVisibilityFlags = cache(async (
  userId: string,
  role: Role,
  customRoleId?: string | null
): Promise<NavVisibilityFlags> => {
  if (canViewAllDepartments(role)) {
    // gantt.view is a real, independently-revocable permission (see its
    // own doc comment above) — computed via the genuine hasPermission
    // check even here, unlike every other flag in this branch, which is
    // safely hardcoded true because they are VIEW flags the
    // canViewAllDepartments visibility already covers (create flags below
    // are real permission checks).
    // Same effective (global OR department-scoped) check the Gantt pages
    // themselves enforce (hasEffectiveModulePermission) — a plain global
    // hasPermission here hid the entry from a DIRECTOR whose gantt.view
    // comes only from a department grant, although the page admits them.
    const canViewGantt = await hasEffectiveModulePermission(userId, role, customRoleId, "gantt.view");
    const canViewResourcePlanning = await hasEffectiveModulePermission(userId, role, customRoleId, "resourcePlanning.view");
    const canViewFeedback = await hasPermission(role, "projectFeedback.view", customRoleId);
    const canManageProjectRequestTypes = await hasPermission(role, "projectRequestType.manage", customRoleId);
    const canManageProjectExpenseTypes = await hasPermission(role, "projectExpenseType.manage", customRoleId);
    const canManageTaskTypes = await hasPermission(role, "taskType.manage", customRoleId);
    const canManageProjectParents = await hasPermission(role, "projectParent.manage", customRoleId);
    const canManageProjectStatuses = await hasPermission(role, "projectStatus.manage", customRoleId);
    // Create actions are permissions, not visibility: resolved exactly like
    // the non-view-all branch below (and like the servers that enforce
    // them — resolveDepartmentForCreate / POST /api/goals). Ticket
    // submission stays true: the intentional ADMIN/DIRECTOR requester-side
    // business-rule exception documented on resolveTicketDestinationDepartment
    // (submission only — never ticket management).
    const [canCreateProjects, canCreateActivities, canCreateGoals] = await Promise.all([
      hasEffectiveModulePermission(userId, role, customRoleId, "project.create"),
      hasEffectiveModulePermission(userId, role, customRoleId, "activity.create"),
      hasEffectiveModulePermission(userId, role, customRoleId, "goal.create"),
    ]);
    return {
      canViewAdminSubDepartments: true,
      canViewMyDepartments: true,
      canViewMySubDepartments: true,
      canViewPendingTickets: true,
      canViewOrganizationChart: true,
      canViewTickets: true,
      canViewProjects: true,
      canViewProjectLists: true,
      canViewActivities: true,
      canViewActivityLists: true,
      canViewGoals: true,
      canViewProjectGantt: canViewGantt,
      canViewActivityGantt: canViewGantt,
      canViewResourcePlanning,
      canCreateTickets: true,
      canCreateProjects,
      canCreateActivities,
      canCreateGoals,
      canViewAllTickets: true,
      canViewClosedTickets: true,
      canViewProjectFeedback: canViewFeedback,
      canManageProjectRequestTypes,
      canManageProjectExpenseTypes,
      canManageTaskTypes,
      canManageProjectParents,
      canManageProjectStatuses,
    };
  }

  // Same "department-scoped OR global" union shape as canViewPendingTickets
  // below, applied to any module permission key — one shared helper so the
  // union logic exists exactly once, not re-implemented per key. Used for
  // both the four *.view keys and the four *.create keys; each call is
  // independent (a *.create key is never derived from its *.view sibling).
  // Same rule as hasEffectiveModulePermission above, just bound to this
  // call's (userId, role, customRoleId) once instead of re-passing them for
  // every one of the keys below.
  const moduleGrant = (key: string) => hasEffectiveModulePermission(userId, role, customRoleId, key);

  const [
    accessibleSubDeptDepartments,
    memberships,
    subDeptIds,
    pendingTicketDepartmentIds,
    globalPendingView,
    canViewOrgChart,
    canViewTickets,
    canViewProjects,
    canViewActivities,
    canViewGoals,
    canViewGantt,
    canViewResourcePlanning,
    canCreateTickets,
    canCreateProjects,
    canCreateActivities,
    canCreateGoals,
    canViewAllTickets,
    canViewClosedTickets,
    canViewProjectFeedback,
    canManageProjectRequestTypes,
    canManageProjectExpenseTypes,
    canManageTaskTypes,
    canManageProjectParents,
    canManageProjectStatuses,
  ] = await Promise.all([
    getAccessibleDepartmentSummaries(userId, role, "subdepartment.view"),
    getUserDepartmentMemberships(userId),
    getUserSubDepartmentIds(userId),
    getDepartmentIdsWithPermission(userId, "ticket.pending.view"),
    // A global-role grant (e.g. IT_AGENT) is independent of any department
    // membership — checked in addition to, not instead of, the
    // membership-based check above (which covers AGENT_ASSIGNEE etc.).
    hasPermission(role, "ticket.pending.view", customRoleId),
    canViewFullOrganizationTree(role, customRoleId),
    moduleGrant("ticket.view"),
    moduleGrant("project.view"),
    moduleGrant("activity.view"),
    moduleGrant("goal.view"),
    moduleGrant("gantt.view"),
    moduleGrant("resourcePlanning.view"),
    moduleGrant("ticket.create"),
    moduleGrant("project.create"),
    moduleGrant("activity.create"),
    moduleGrant("goal.create"),
    hasAnyFullTicketView(userId, role),
    moduleGrant("ticket.closed.view"),
    // Plain hasPermission, NOT moduleGrant — projectFeedback.view is
    // GLOBAL-only (see GLOBAL_ONLY_PERMISSION_KEYS), never grantable to a
    // department-scoped custom role via /admin/roles, so the
    // department-membership half of moduleGrant's union would always be
    // empty anyway; this skips that wasted query.
    hasPermission(role, "projectFeedback.view", customRoleId),
    // Same GLOBAL-only, plain hasPermission rationale as projectFeedback.view
    // immediately above — none of these three is ever grantable to a
    // department-scoped custom role, so the moduleGrant union would always
    // be empty on that side anyway.
    hasPermission(role, "projectRequestType.manage", customRoleId),
    hasPermission(role, "projectExpenseType.manage", customRoleId),
    hasPermission(role, "taskType.manage", customRoleId),
    hasPermission(role, "projectParent.manage", customRoleId),
    hasPermission(role, "projectStatus.manage", customRoleId),
  ]);

  // Read-only Project Management visibility grants (pm-visibility-service)
  // open the Projects / Activities READ surfaces — never a create flag.
  // Dynamic import: pm-visibility-service itself imports this module.
  const { getEffectivePmVisibility, hasAnyProjectVisibility, hasAnyActivityVisibility, ownsAnyManualProject, ownsAnyManualActivity } = await import("@/lib/services/pm-visibility-service");
  const pmVisibility = await getEffectivePmVisibility(userId, role);
  const canViewProjectsEffective = canViewProjects || hasAnyProjectVisibility(pmVisibility);
  const canViewActivitiesEffective = canViewActivities || hasAnyActivityVisibility(pmVisibility);
  // Personal record-level access — only queried when module access is absent.
  // Read-only ownership of a manual Project counts too (owner-approved
  // 2026-12-22) — list access only, never canViewProjects (Gantt etc.).
  const canViewProjectLists =
    canViewProjectsEffective ||
    !!(await prisma.project.findFirst({ where: buildRecordLevelProjectReadWhere(userId), select: { id: true } })) ||
    (await ownsAnyManualProject(userId));
  // All / My Activities: module access OR read-only ownership of a manual
  // Activity. canViewActivities (Activity Gantt etc.) is never widened by it.
  const canViewActivityLists = canViewActivitiesEffective || (await ownsAnyManualActivity(userId));

  return {
    canViewAdminSubDepartments: accessibleSubDeptDepartments.length > 0,
    canViewMyDepartments: memberships.length > 0,
    canViewMySubDepartments: accessibleSubDeptDepartments.length > 0 || subDeptIds.length > 0,
    canViewPendingTickets: pendingTicketDepartmentIds.length > 0 || globalPendingView,
    canViewOrganizationChart: canViewOrgChart,
    canViewTickets,
    canViewProjects: canViewProjectsEffective,
    canViewProjectLists,
    canViewActivities: canViewActivitiesEffective,
    canViewActivityLists,
    canViewGoals,
    canViewProjectGantt: canViewGantt && canViewProjectsEffective,
    canViewActivityGantt: canViewGantt && canViewActivitiesEffective,
    // Module permission only — never widened by pmVisibility grants.
    canViewResourcePlanning,
    canCreateTickets,
    canCreateProjects,
    canCreateActivities,
    canCreateGoals,
    canViewAllTickets,
    canViewClosedTickets,
    canViewProjectFeedback,
    canManageProjectRequestTypes,
    canManageProjectExpenseTypes,
    canManageTaskTypes,
    canManageProjectParents,
    canManageProjectStatuses,
  };
});

/** Shared shape for Project/Activity list scoping — accessible department + permission key, no own/all split. */
async function buildEntityListWhere(
  userId: string,
  role: Role,
  permissionKey: string,
  requestedDepartmentId?: string | null
): Promise<Record<string, unknown> | ScopeDenial> {
  if (canViewAllDepartments(role) || (await holdsGlobalScope(userId, role, permissionKey))) {
    return requestedDepartmentId ? { departmentId: requestedDepartmentId } : {};
  }

  const accessible = await getDepartmentIdsWithPermission(userId, permissionKey);
  const legacyId = await getDefaultLegacyDepartmentId();
  const includeLegacy = legacyId != null && accessible.includes(legacyId);

  if (requestedDepartmentId) {
    if (!accessible.includes(requestedDepartmentId)) return { denied: "invalid_department" };
    if (legacyId !== requestedDepartmentId) return { departmentId: requestedDepartmentId };
    return { OR: [{ departmentId: requestedDepartmentId }, { departmentId: null }] };
  }

  if (accessible.length === 0) return NO_MATCH_WHERE;
  return includeLegacy
    ? { OR: [{ departmentId: { in: accessible } }, { departmentId: null }] }
    : { departmentId: { in: accessible } };
}

/**
 * "Assigned to Me" / "Created by Me" ticket scoping — no permission check,
 * seeing your own assigned/created tickets needs no department membership
 * (same "isOwner" philosophy as canActOnEntity above). An optional department
 * id just narrows an already-personal result set further; it never grants
 * cross-department visibility on its own.
 */
export function buildAssignedToMeWhere(userId: string, requestedDepartmentId?: string | null) {
  return requestedDepartmentId
    ? { assignedAgentId: userId, departmentId: requestedDepartmentId }
    : { assignedAgentId: userId };
}

export function buildCreatedByMeWhere(userId: string, requestedDepartmentId?: string | null) {
  return requestedDepartmentId
    ? { requesterId: userId, departmentId: requestedDepartmentId }
    : { requesterId: userId };
}

/**
 * Project list/search/Gantt/dashboard scoping — department-authorization
 * (buildEntityListWhere, same as Activity/Ticket.pending/Resource Planning)
 * OR'd, Phase 1.1 onward, with Audience-derived visibility
 * (buildProjectAudienceWhere in project-audience-service.ts — the SAME
 * predicate hasProjectViewAccess uses at record level, so a list can never
 * disagree with the detail page about which Projects a user can see).
 * Every consumer of this function (the All Projects list, its Excel
 * export, the Projects Dashboard's counts/aggregations, the Gantt view,
 * and the command-palette's global search) gets this automatically,
 * without each having to know Audience exists — this is deliberately the
 * ONLY place that OR is added, never duplicated per-caller.
 *
 * The OR is added ONLY for the unscoped "all accessible" view
 * (requestedDepartmentId omitted — e.g. the "All Workspaces" selector,
 * command-palette search) or for a canViewAllDepartments role (where it
 * would be a no-op anyway, so skipped). An EXPLICIT single-department
 * filter (?departmentId=/a chosen single workspace) is left completely
 * unchanged, including its existing denial when the caller holds no
 * Department-level access there — Audience grants visibility to the
 * specific Project(s) it actually covers, never general browsing access to
 * their owning Department (see this feature's own spec: "Audience must not
 * grant general access to the owning Department"). An Audience-only
 * Project outside the caller's accessible Departments therefore surfaces
 * in the unscoped list/search, exactly satisfying "discoverable through
 * the appropriate application views, not only through a direct URL" —
 * filtering down to one specific, otherwise-inaccessible Department is a
 * separate, narrower ask this function does not attempt.
 */
export async function buildProjectListWhere(userId: string, role: Role, requestedDepartmentId?: string | null) {
  const scoped = await buildWorkspaceAwareListWhere(userId, role, "project.view", requestedDepartmentId);
  // An unrestricted scope (`{}` — a view-all role or project.scope.all) is
  // returned as-is: it already covers every Project, and an empty `{}` inside
  // a Prisma OR would be ignored rather than mean "everything".
  if (requestedDepartmentId || "denied" in scoped || Object.keys(scoped).length === 0) return scoped;
  // Owners of a Request-origin Project (the canonical Project.owners
  // relation, co-owners included) — the SAME rule hasProjectViewAccess
  // already applies at record level, so the list never hides a Project its
  // owner can open. Grants nothing beyond that existing record-level access.
  return { OR: [scoped, ...(buildRecordLevelProjectReadWhere(userId).OR as Record<string, unknown>[])] };
}

export async function buildActivityListWhere(userId: string, role: Role, requestedDepartmentId?: string | null) {
  return buildWorkspaceAwareListWhere(userId, role, "activity.view", requestedDepartmentId);
}

// ─── Multi-Workspace scoping (Projects & Activities) ────────────────────────
// A Project/Activity has ONE business Department ("Department Belongs to",
// record.departmentId) and one or more IMPLEMENTATION Workspaces
// (implementationWorkspaces). "Workspace" everywhere means implementation.

/** The Departments a user may scope to with `permissionKey`: every Department (view-all roles, or a global scope key covering it — holdsGlobalScope), the requested one, or their accessible set. */
export async function resolveWorkspaceScopeDepartments(
  userId: string,
  role: Role,
  permissionKey: string,
  requestedDepartmentId?: string | null
): Promise<{ all: true } | { ids: string[] } | ScopeDenial> {
  if (canViewAllDepartments(role) || (await holdsGlobalScope(userId, role, permissionKey))) {
    return requestedDepartmentId ? { ids: [requestedDepartmentId] } : { all: true };
  }
  const accessible = await getDepartmentIdsWithPermission(userId, permissionKey);
  if (requestedDepartmentId) return accessible.includes(requestedDepartmentId) ? { ids: [requestedDepartmentId] } : { denied: "invalid_department" };
  return { ids: accessible };
}

/**
 * List scoping for Projects/Activities: an explicitly selected Workspace means
 * records IMPLEMENTED by it; the unscoped view is the union of records the
 * user can reach through their business Department OR any implementation
 * Workspace — one EXISTS predicate, so a multi-Workspace record appears once.
 */
async function buildWorkspaceAwareListWhere(userId: string, role: Role, permissionKey: string, requestedDepartmentId?: string | null): Promise<Record<string, unknown> | ScopeDenial> {
  const scope = await resolveWorkspaceScopeDepartments(userId, role, permissionKey, requestedDepartmentId);
  if ("denied" in scope) return scope;
  if ("all" in scope) return {};
  if (requestedDepartmentId) return { implementationWorkspaces: { some: { departmentId: requestedDepartmentId } } };
  if (scope.ids.length === 0) return NO_MATCH_WHERE;
  return { OR: [{ departmentId: { in: scope.ids } }, { implementationWorkspaces: { some: { departmentId: { in: scope.ids } } } }] };
}

/**
 * IMPLEMENTATION-only scope (Project Gantt, Resource Planning, Activity Gantt):
 * records whose implementation Workspaces intersect the scope. Business
 * Department, audience and ownership never put a record into a Workspace view.
 */
export async function buildImplementationScopeWhere(userId: string, role: Role, permissionKey: string, requestedDepartmentId?: string | null): Promise<Record<string, unknown> | ScopeDenial> {
  const scope = await resolveWorkspaceScopeDepartments(userId, role, permissionKey, requestedDepartmentId);
  if ("denied" in scope) return scope;
  if ("all" in scope) return {};
  if (scope.ids.length === 0) return NO_MATCH_WHERE;
  return { implementationWorkspaces: { some: { departmentId: { in: scope.ids } } } };
}

/**
 * PendingTicket list scoping — same shape as buildProjectListWhere, gated by
 * ticket.pending.view. ADMIN/Director's branch already returns `{}` (no
 * filter), which includes departmentId: null rows for free — exactly the
 * "unmatched pending tickets are Admin/Director-only" rule the plan calls
 * for, with no special-casing needed here.
 */
export async function buildPendingTicketListWhere(userId: string, role: Role, requestedDepartmentId?: string | null) {
  return buildEntityListWhere(userId, role, "ticket.pending.view", requestedDepartmentId);
}

/**
 * Resource Planning scoping — same shape as buildProjectListWhere/
 * buildActivityListWhere, gated by resourcePlanning.view. The resulting
 * {departmentId: ...} where is applied directly to ProjectActivity queries.
 */
export async function buildResourcePlanningWhere(userId: string, role: Role, requestedDepartmentId?: string | null) {
  return buildEntityListWhere(userId, role, "resourcePlanning.view", requestedDepartmentId);
}

/**
 * Gate for acting on a single already-fetched entity (ticket/project/activity
 * detail GET, PATCH, assign, status-change). `isOwner` (e.g. ticket
 * requester) short-circuits true before any department lookup — the
 * existing self-service bypass, preserved exactly as it worked pre-Phase-2A.
 * A null entityDepartmentId (legacy row) falls back to the default legacy
 * department; if that isn't configured either, access is denied rather than
 * guessed at.
 */
export async function canActOnEntity(
  userId: string,
  role: Role,
  entityDepartmentId: string | null,
  permissionKey: string,
  isOwner: boolean = false,
  /** Optional transaction client: every authorization read goes through it, uncached (see PermissionDb). */
  db?: PermissionDb
): Promise<boolean> {
  if (isOwner) return true;
  // Global Department visibility is SCOPE, not action permission: the
  // view-all shortcut covers read keys, and any other key only when the
  // role is actually granted it; a global scope key lifts only action keys
  // the same global role holds (coversAllDepartments). Otherwise the user
  // falls through to their real membership in the entity's department.
  if (await coversAllDepartments(userId, role, permissionKey, undefined, db)) return true;

  const effectiveDeptId = entityDepartmentId ?? (await getDefaultLegacyDepartmentId());
  if (!effectiveDeptId) return false;

  const membership = await getMembership(userId, effectiveDeptId, db);
  if (!membership) return false;

  return hasDepartmentPermission(membership.role, permissionKey, membership.customRoleId, db);
}

/**
 * Whether a plain GLOBAL grant of `permissionKey` (hasPermission on the
 * user's own role / global CustomRole) authorizes it on a record in ANY
 * Department. False for every key an organization-wide scope key covers
 * (lib/global-scope-permissions.ts: Project, Activity, Resource Planning
 * and Project Request approval keys): for those, cross-Department record
 * access requires coversAllDepartments — a view-all role (ADMIN/DIRECTOR,
 * unchanged) or the scope key together with the action key — exactly the
 * rule every list already applies. Same rule for built-in and custom roles.
 * Every other key (Tickets, configuration, eligibility…) keeps the
 * pre-existing union below unchanged.
 */
export function plainGlobalGrantCoversEveryDepartment(permissionKey: string): boolean {
  return scopeAllKeyFor(permissionKey) === null;
}

/**
 * Entity-scoped counterpart to hasEffectiveModulePermission above: the
 * union of (a) the user's GLOBAL role/custom-role permission (hasPermission
 * — this is what already covers Role.ADMIN, and any built-in Role or
 * global CustomRole a permission has been granted to directly) and (b)
 * canActOnEntity's own department-scoped resolution (its ADMIN/DIRECTOR-
 * style canViewAllDepartments bypass, or the caller's actual active
 * DepartmentMembership/custom Department role) for ONE SPECIFIC entity's
 * department.
 *
 * Deliberately NOT hasEffectiveModulePermission (which unions across EVERY
 * department the user happens to have the permission in) — that would let a
 * grant scoped to Department A leak into authorizing an action on a
 * Department B entity, which is exactly the cross-department escalation
 * this helper must prevent. `entityDepartmentId` must always come from the
 * entity itself (e.g. `ticket.departmentId`), never a client-supplied value
 * or the caller's active workspace — canActOnEntity already enforces that
 * discipline; this just adds the missing global-permission side of the
 * union on top of it, without re-implementing either resolver.
 */
export async function hasEffectiveEntityPermission(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  entityDepartmentId: string | null,
  permissionKey: string,
  /** Optional transaction client: every authorization read goes through it, uncached (see PermissionDb). */
  db?: PermissionDb
): Promise<boolean> {
  // Scope-covered keys (Projects, Activities, Project Request approval):
  // canActOnEntity alone — organization-wide via coversAllDepartments,
  // otherwise the user's real membership in the entity's Department. A
  // plain global action grant no longer stands in for either.
  if (!plainGlobalGrantCoversEveryDepartment(permissionKey)) {
    return canActOnEntity(userId, role, entityDepartmentId, permissionKey, false, db);
  }
  if (db) {
    // One transaction connection: sequential, same union.
    return (await hasPermission(role, permissionKey, customRoleId, db)) || (await canActOnEntity(userId, role, entityDepartmentId, permissionKey, false, db));
  }
  const [global, departmental] = await Promise.all([
    hasPermission(role, permissionKey, customRoleId),
    canActOnEntity(userId, role, entityDepartmentId, permissionKey),
  ]);
  return global || departmental;
}

/**
 * hasEffectiveEntityPermission for a PROJECT or PROJECT REQUEST record.
 * Identical when the record has a department. When it has NONE, the legacy
 * default-department fallback is NOT applied: only a global grant or a
 * view-all role authorizes. Since the multi-workspace migration (which
 * refused to finish while any Project had a NULL departmentId), a null
 * department on these records only ever means "historical import, Department
 * Belongs to unknown" — and a missing assignment must never grant the
 * legacy department's members access.
 *
 * Without a department, the canViewAllDepartments (ADMIN/DIRECTOR) shortcut
 * covers READ keys only (isViewPermissionKey): cross-department visibility
 * never implies edit/delete/approve or any other mutation. Every other key
 * resolves through the canonical global RBAC check (hasPermission — which
 * still grants Role.ADMIN everything, and any role/CustomRole exactly what
 * it was actually granted). A DIRECTOR therefore keeps project.view on such
 * a Project but never gains project.edit/project.delete from the missing
 * department.
 */
export async function hasEffectiveProjectPermission(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  recordDepartmentId: string | null,
  permissionKey: string
): Promise<boolean> {
  if (recordDepartmentId) return hasEffectiveEntityPermission(userId, role, customRoleId, recordDepartmentId, permissionKey);
  if (await coversAllDepartments(userId, role, permissionKey, customRoleId)) return true;
  // A record with no Department is outside every Department: for a
  // scope-covered key only organization-wide authority (above) reaches it.
  if (!plainGlobalGrantCoversEveryDepartment(permissionKey)) return false;
  return hasPermission(role, permissionKey, customRoleId);
}

/** A read-only permission key (`project.view`, `ticket.view.all`, `organization.tree.view`, …) — the only kind global department visibility may imply. */
export function isViewPermissionKey(permissionKey: string): boolean {
  return permissionKey.split(".").includes("view");
}

/**
 * Whether a canViewAllDepartments role (ADMIN/DIRECTOR) holds
 * `permissionKey` in EVERY department without any DepartmentMembership.
 * Global Department visibility defines scope, not action permissions:
 *  - read keys (isViewPermissionKey): yes — that is what the visibility is;
 *  - any other key: only when the user's own role / global CustomRole is
 *    actually granted it (hasPermission — the canonical RBAC check, which
 *    also keeps Role.ADMIN's full authority). A DIRECTOR granted e.g.
 *    project.edit exercises it everywhere; one without it does not.
 * Never true for any other role (they act through memberships/grants).
 * `customRoleId` is read from the user row when the caller doesn't have it.
 */
export async function viewAllRoleCovers(
  userId: string,
  role: Role,
  permissionKey: string,
  customRoleId?: string | null,
  db?: PermissionDb
): Promise<boolean> {
  if (!canViewAllDepartments(role)) return false;
  if (isViewPermissionKey(permissionKey)) return true;
  const resolvedCustomRoleId =
    customRoleId !== undefined
      ? customRoleId
      : ((await (db ?? prisma).user.findUnique({ where: { id: userId }, select: { customRoleId: true } }))?.customRoleId ?? null);
  return hasPermission(role, permissionKey, resolvedCustomRoleId, db);
}

/**
 * Whether `permissionKey` applies to the user in EVERY Department without a
 * DepartmentMembership. The one organization-wide rule every list, picker,
 * create and record-level check in this file goes through:
 *  - a canViewAllDepartments role, exactly as before (viewAllRoleCovers);
 *  - any other user whose GLOBAL role holds both the covering scope key and
 *    `permissionKey` itself (holdsGlobalScope — e.g. a custom "Global
 *    Project Manager" with project.scope.all + project.edit).
 * Scope never grants an action the role lacks, and DepartmentMembership
 * roles are never consulted, so a department-scoped assignment can't widen
 * anything here.
 */
export async function coversAllDepartments(
  userId: string,
  role: Role,
  permissionKey: string,
  customRoleId?: string | null,
  db?: PermissionDb
): Promise<boolean> {
  if (await viewAllRoleCovers(userId, role, permissionKey, customRoleId, db)) return true;
  return holdsGlobalScope(userId, role, permissionKey, customRoleId, db);
}

/**
 * Resolves the single department a new Ticket/Project/Activity should be
 * created in. An explicit requestedDepartmentId is validated against real
 * membership + the given permission key (ADMIN bypasses). Omitted -> falls
 * back to the active workspace (Phase 1's resolveActiveWorkspace); ADMIN
 * omitting it is treated as ambiguous on purpose (an admin isn't a member of
 * any one department to default to) rather than guessed at.
 */
export async function resolveDepartmentForCreate(
  userId: string,
  role: Role,
  requestedDepartmentId: string | null | undefined,
  permissionKey: string
): Promise<{ departmentId: string } | CreateDenial> {
  let resolvedDepartmentId: string;

  if (requestedDepartmentId) {
    if (!(await coversAllDepartments(userId, role, permissionKey))) {
      const membership = await getMembership(userId, requestedDepartmentId);
      if (!membership) return { denied: "invalid_department" };
      const allowed = await hasDepartmentPermission(membership.role, permissionKey, membership.customRoleId);
      if (!allowed) return { denied: "invalid_department" };
    }
    resolvedDepartmentId = requestedDepartmentId;
  } else {
    if (canViewAllDepartments(role)) return { denied: "workspace_required" };
    // Organization-wide scope users must name the Department, same as a
    // view-all role, unless their own membership workspace already allows it.
    const orgWide = await holdsGlobalScope(userId, role, permissionKey);

    const workspace = await resolveActiveWorkspace(userId, role);
    if (!workspace.departmentId) {
      if (orgWide) return { denied: "workspace_required" };
      return { denied: workspace.departments.length === 0 ? "pending_setup" : "workspace_required" };
    }

    const membership = await getMembership(userId, workspace.departmentId);
    if (!membership) return { denied: orgWide ? "workspace_required" : "pending_setup" };
    const allowed = await hasDepartmentPermission(membership.role, permissionKey, membership.customRoleId);
    if (!allowed) return { denied: orgWide ? "workspace_required" : "invalid_department" };
    resolvedDepartmentId = workspace.departmentId;
  }

  // Checked last, after every access/permission branch above, so an
  // inactive department reports the SAME "not accepting new work" reason
  // regardless of how the caller reached it (ADMIN with an explicit id,
  // or a regular member's own workspace) — one shared gate, not one per
  // branch.
  if (!(await isDepartmentAcceptingTickets(resolvedDepartmentId))) {
    return { denied: "department_inactive" };
  }

  return { departmentId: resolvedDepartmentId };
}

/**
 * Every ACTIVE department in the organization — the full set of valid
 * ticket DESTINATIONS. A ticket's destination department is who it's being
 * SENT TO, not a department the requester must already operate inside of
 * (see resolveTicketDestinationDepartment below) — e.g. a Finance user must
 * be able to address a ticket to IT without ever holding a DepartmentMembership
 * row in IT. Reuses the SAME listDepartments() source of truth
 * getAccessibleDepartmentSummaries already falls back to for its
 * canViewAllDepartments(role) branch — there is no separate "which
 * departments may receive tickets" configuration anywhere in this schema
 * beyond Department.isActive (see isDepartmentAcceptingTickets, the same
 * flag this list is implicitly filtered by via listDepartments' default).
 * Deliberately NOT membership/permission-scoped like
 * getAccessibleDepartmentSummaries is for project.create/activity.create,
 * where operating inside the department genuinely is required. This list
 * only answers "which department can a ticket be addressed to" — it says
 * nothing about whether the CALLER may create a ticket at all; that's a
 * separate, requester-side check (canCreateTicketsAnywhere below /
 * getNavVisibilityFlags(...).canCreateTickets), never derived from this list.
 */
export async function getTicketDestinationDepartments(): Promise<DepartmentSummary[]> {
  return (await listDepartments()).map(toDepartmentSummary);
}

/** The broad "may this user submit a ticket AT ALL" ability — department-scoped ticket.create in ANY department, or a global ticket.create grant. The exact same union getNavVisibilityFlags(...).canCreateTickets computes (see its moduleGrant helper); pulled out as its own small primitive here so ticket-creation authorization doesn't need to fetch getNavVisibilityFlags' other, unrelated flags (sub-department/pending-ticket/organization-chart/etc.) just to answer this one question. This is a property of the REQUESTER only — independent of which destination department they go on to pick. */
async function canCreateTicketsAnywhere(userId: string, role: Role, customRoleId: string | null | undefined): Promise<boolean> {
  const [deptIds, global] = await Promise.all([
    getDepartmentIdsWithPermission(userId, "ticket.create"),
    hasPermission(role, "ticket.create", customRoleId),
  ]);
  return deptIds.length > 0 || global;
}

/**
 * Resolves a ticket's DESTINATION department — deliberately separate from
 * resolveDepartmentForCreate above, which Project/Activity creation still
 * uses unchanged (and correctly still requires the caller to hold
 * DepartmentMembership in the department they're creating into — operating
 * inside a department is a real precondition for a Project/Activity, but
 * NOT for addressing a ticket to it).
 *
 * Authorization is split into exactly two independent checks, matching the
 * two independent concepts:
 *   1. Can this user submit a ticket AT ALL (canCreateTicketsAnywhere /
 *      the canViewAllDepartments(role) bypass) — a REQUESTER-side property,
 *      never dependent on the chosen destination.
 *   2. Is the requested department a real, active department currently
 *      accepting new tickets (isDepartmentAcceptingTickets) — a
 *      DESTINATION-side property, never dependent on the requester's
 *      membership there.
 * Neither check requires DepartmentMembership in the destination
 * department — an explicit requestedDepartmentId is validated ONLY against
 * #2 (it is never checked against the caller's own memberships/permissions
 * in that specific department). Omitted -> falls back to the caller's
 * active workspace department (Phase 1's resolveActiveWorkspace), exactly
 * like resolveDepartmentForCreate's own fallback, for any caller that
 * doesn't explicitly submit one (e.g. a legacy/external caller of this same
 * route) — the New Ticket page's Department field is always rendered and
 * required, so the web form itself always submits an explicit choice.
 *
 * REQUESTER-SIDE BUSINESS-RULE EXCEPTION (intentional, confirmed): a
 * canViewAllDepartments role (ADMIN/DIRECTOR) may SUBMIT a ticket even
 * without ticket.create — the one place global Department visibility
 * stands in for an action permission (everywhere else it is scope only;
 * see viewAllRoleCovers). It covers submission as a requester and nothing
 * else: assignment, status changes, department moves, resolution time,
 * linking and every other ticket-management action still require their
 * own configured permission (canActOnEntity / hasEffectiveEntityPermission),
 * and the submitter gains only the ordinary requester rights on their own
 * ticket. getNavVisibilityFlags' canCreateTickets mirrors this exception.
 * Verified by scripts/test-view-all-action-permission-separation.ts.
 */
export async function resolveTicketDestinationDepartment(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  requestedDepartmentId: string | null | undefined
): Promise<{ departmentId: string } | CreateDenial> {
  // canViewAllDepartments(role): the documented requester-side exception above.
  const canSubmitTickets = canViewAllDepartments(role) || (await canCreateTicketsAnywhere(userId, role, customRoleId));
  if (!canSubmitTickets) return { denied: "invalid_department" };

  let resolvedDepartmentId: string;
  if (requestedDepartmentId) {
    resolvedDepartmentId = requestedDepartmentId;
  } else {
    if (canViewAllDepartments(role)) return { denied: "workspace_required" };

    const workspace = await resolveActiveWorkspace(userId, role);
    if (!workspace.departmentId) {
      return { denied: workspace.departments.length === 0 ? "pending_setup" : "workspace_required" };
    }
    resolvedDepartmentId = workspace.departmentId;
  }

  // Checked last — a nonexistent or inactive destination is rejected
  // regardless of how the caller reached it, same shared gate
  // resolveDepartmentForCreate uses.
  if (!(await isDepartmentAcceptingTickets(resolvedDepartmentId))) {
    return { denied: "department_inactive" };
  }

  return { departmentId: resolvedDepartmentId };
}

export type TicketLinkValidation =
  | { ok: true }
  | {
      ok: false;
      code: "project_not_found" | "activity_not_found" | "invalid_project_scope" | "invalid_activity_scope" | "invalid_project_activity_pair";
      message: string;
    };

/**
 * Validates a ticket's (final, already-resolved — not partial/undefined)
 * projectId/activityId pair against the ticket's own department — shared by
 * ticket creation (POST /api/tickets) and editing (PATCH /api/tickets/[id])
 * so the two paths can never disagree on what's a valid link. Mirrors the
 * activity-scope-checking pattern already used for an activity's OWN project
 * link in app/api/activities/[id]/route.ts.
 *
 * - A project must exist and belong to this department.
 * - An activity must exist; a null activity.departmentId (legacy/unscoped)
 *   is treated as compatible with any department, same leniency
 *   TicketDepartmentEditor's stillValid check already applies to category/
 *   priority/cancelReason.
 * - If the activity itself belongs to a specific project, the ticket's
 *   resolved projectId must match it exactly (never silently auto-filled —
 *   Create Ticket's form doesn't do that either, so validation matches
 *   existing behavior rather than inventing new leniency).
 */
export async function validateTicketProjectActivityLink(
  departmentId: string,
  projectId: string | null,
  activityId: string | null
): Promise<TicketLinkValidation> {
  if (projectId) {
    // Multi-Workspace (justified, minimal): a Ticket's single Department may
    // link to a Project it either owns ("Department Belongs to") or
    // implements (any implementation Workspace) — Tickets stay
    // single-Department; for single-Workspace Projects this is the previous
    // same-Department rule exactly.
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { departmentId: true, implementationWorkspaces: { select: { departmentId: true } } } });
    if (!project) return { ok: false, code: "project_not_found", message: "Project not found." };
    if (project.departmentId !== departmentId && !project.implementationWorkspaces.some((w) => w.departmentId === departmentId)) {
      return { ok: false, code: "invalid_project_scope", message: "The selected project belongs to a different department." };
    }
  }

  if (activityId) {
    const activity = await prisma.projectActivity.findUnique({ where: { id: activityId }, select: { departmentId: true, projectId: true, implementationWorkspaces: { select: { departmentId: true } } } });
    if (!activity) return { ok: false, code: "activity_not_found", message: "Activity not found." };
    if (activity.departmentId && activity.departmentId !== departmentId && !activity.implementationWorkspaces.some((w) => w.departmentId === departmentId)) {
      return { ok: false, code: "invalid_activity_scope", message: "The selected activity belongs to a different department." };
    }
    if (activity.projectId && activity.projectId !== projectId) {
      return { ok: false, code: "invalid_project_activity_pair", message: "The selected activity does not belong to the selected project." };
    }
  }

  return { ok: true };
}

export type TicketConfigOwnershipField = "status" | "priority" | "category";

export type TicketConfigOwnershipValidation =
  | { ok: true }
  | { ok: false; field: TicketConfigOwnershipField; message: string };

/**
 * Enforces the department-scoped-configuration-ownership invariant every
 * ticket must satisfy: Ticket.status.departmentId === Ticket.departmentId
 * (same for priority/category) — TicketStatus/TicketPriority/TicketCategory
 * are each owned by exactly one department (`@@unique([departmentId,
 * name])`), so a ticket can never legitimately reference a config row
 * belonging to a DIFFERENT department than the ticket itself. A real
 * corruption of this invariant was found and repaired (see
 * scripts/repair-ticket-config-department-mismatch.ts) — this function is
 * the single, shared guard that stops it from being written again through
 * any client-facing route (ticket creation, the generic PATCH route, and
 * the dedicated status-change route all call this before accepting a
 * caller-submitted statusId/priorityId/categoryId).
 *
 * Deliberately REJECTS rather than silently clears/nulls an invalid id —
 * unlike the department-TRANSFER route (PATCH /api/tickets/[id]/department),
 * which legitimately degrades a ticket's PRE-EXISTING config values to
 * null/a new department default when the department itself changes out
 * from under them. This function instead guards a caller's freshly
 * SUBMITTED id against the ticket's CURRENT (unchanged) department — a
 * request that tries to attach a foreign department's config row must
 * fail outright, never be quietly corrected.
 *
 * Only the fields actually present in `fields` are checked — a caller
 * updating just `priorityId` should not be forced to also pass
 * `statusId`/`categoryId`. `null`/`undefined` on an individual field is
 * always valid (means "not being set" for priority/category, which are
 * nullable; status is required by the schema, so callers must always pass
 * a real value for it in a context where statusId is being written).
 */
export async function validateTicketConfigOwnership(
  departmentId: string,
  fields: { statusId?: string | null; priorityId?: string | null; categoryId?: string | null }
): Promise<TicketConfigOwnershipValidation> {
  const [status, priority, category] = await Promise.all([
    fields.statusId ? prisma.ticketStatus.findUnique({ where: { id: fields.statusId }, select: { departmentId: true } }) : Promise.resolve(undefined),
    fields.priorityId ? prisma.ticketPriority.findUnique({ where: { id: fields.priorityId }, select: { departmentId: true } }) : Promise.resolve(undefined),
    fields.categoryId ? prisma.ticketCategory.findUnique({ where: { id: fields.categoryId }, select: { departmentId: true } }) : Promise.resolve(undefined),
  ]);

  if (fields.statusId && (!status || status.departmentId !== departmentId)) {
    return { ok: false, field: "status", message: "The selected status does not belong to this department." };
  }
  if (fields.priorityId && (!priority || priority.departmentId !== departmentId)) {
    return { ok: false, field: "priority", message: "The selected priority does not belong to this department." };
  }
  if (fields.categoryId && (!category || category.departmentId !== departmentId)) {
    return { ok: false, field: "category", message: "The selected category does not belong to this department." };
  }

  return { ok: true };
}
