/**
 * Department-scoped Project Management VISIBILITY (owner-approved) — the
 * single place the new read-only grants are resolved and turned into
 * record-level checks and Prisma predicates.
 *
 * A relationship is effective for Department D only when ALL hold:
 *   - the user is ACTIVE;
 *   - an explicit ProjectManagementDepartmentGrant (user, D) enables it;
 *   - D is an ACTIVE Department (same rule as memberships: an inactive
 *     Department grants nothing — historical visibility is unchanged);
 *   - the user holds the matching permission through the existing role
 *     system (hasEffectiveModulePermission: global/custom role — inactive
 *     custom roles fall back to the base role — or an active membership in
 *     an active Department):
 *        projectBelongsTo       ← project.view.belongsTo
 *        projectImplementedBy   ← project.view.implementedBy
 *        activityBelongsTo      ← activity.view.belongsTo
 *        activityImplementedBy  ← activity.view.implementedBy
 * A permission without a grant adds nothing; a grant without its permission
 * adds nothing; nothing here ever means "every Department".
 *
 * READ-ONLY: these relationships are used only by the *Read* helpers below
 * (and the read list predicates). The existing operational helpers —
 * hasProjectViewAccess, canViewProjectByDepartment, canViewActivity,
 * buildProjectListWhere, buildActivityListWhere, every *.edit/create/delete
 * gate, canCreateActivityInProject, Ticket linking, mentions — are
 * deliberately NOT extended, so no mutation, creation, assignment, Ticket or
 * Project Request path can ever be authorized through a visibility grant.
 *
 * Resolved from the database on every request (React `cache` dedupes within
 * one request only), so adding/removing a grant or revoking the permission
 * takes effect on the very next request — there is no longer-lived cache to
 * invalidate.
 */
import { cache } from "react";
import type { Prisma, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canViewAllDepartments } from "@/lib/permissions";
import { buildActivityListWhere, buildProjectListWhere, hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { hasProjectViewAccess } from "@/lib/services/project-access-service";
import { buildManualProjectOwnerReadWhere } from "@/lib/services/project-audience-service";
import { canViewActivity, getActivityWorkspaceIds, getProjectWorkspaceIds, type Actor } from "@/lib/services/workspace-authorization-service";

export type PmVisibilityKind = "projectBelongsTo" | "projectImplementedBy" | "activityBelongsTo" | "activityImplementedBy";

export const PM_VISIBILITY_PERMISSION: Readonly<Record<PmVisibilityKind, string>> = {
  projectBelongsTo: "project.view.belongsTo",
  projectImplementedBy: "project.view.implementedBy",
  activityBelongsTo: "activity.view.belongsTo",
  activityImplementedBy: "activity.view.implementedBy",
};

export const PM_VISIBILITY_FLAG: Readonly<Record<PmVisibilityKind, "viewProjectsBelongsTo" | "viewProjectsImplementedBy" | "viewActivitiesBelongsTo" | "viewActivitiesImplementedBy">> = {
  projectBelongsTo: "viewProjectsBelongsTo",
  projectImplementedBy: "viewProjectsImplementedBy",
  activityBelongsTo: "viewActivitiesBelongsTo",
  activityImplementedBy: "viewActivitiesImplementedBy",
};

export const PM_VISIBILITY_KINDS: readonly PmVisibilityKind[] = ["projectBelongsTo", "projectImplementedBy", "activityBelongsTo", "activityImplementedBy"];

/** Effective Department ids per relationship. */
export type PmVisibility = Record<PmVisibilityKind, string[]>;

const EMPTY: PmVisibility = { projectBelongsTo: [], projectImplementedBy: [], activityBelongsTo: [], activityImplementedBy: [] };
const NO_MATCH = { id: { in: [] as string[] } };

/** Which of the four permissions the user effectively holds (independent of grants). */
export async function getPmVisibilityPermissions(userId: string, role: Role, customRoleId: string | null): Promise<Record<PmVisibilityKind, boolean>> {
  const held = await Promise.all(PM_VISIBILITY_KINDS.map((k) => hasEffectiveModulePermission(userId, role, customRoleId, PM_VISIBILITY_PERMISSION[k])));
  return Object.fromEntries(PM_VISIBILITY_KINDS.map((k, i) => [k, held[i]])) as Record<PmVisibilityKind, boolean>;
}

/**
 * The user's EFFECTIVE visibility grants. Empty for view-all roles
 * (ADMIN/DIRECTOR already see everything — nothing to add) and for inactive
 * users. One grant query + four permission checks per request.
 */
export const getEffectivePmVisibility = cache(async (userId: string, role: Role): Promise<PmVisibility> => {
  if (canViewAllDepartments(role)) return EMPTY;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, customRoleId: true } });
  if (!user?.isActive) return EMPTY;
  const grants = await prisma.projectManagementDepartmentGrant.findMany({
    where: { userId, department: { isActive: true } },
    select: { departmentId: true, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true },
  });
  if (grants.length === 0) return EMPTY;
  const perms = await getPmVisibilityPermissions(userId, role, user.customRoleId);
  const out: PmVisibility = { projectBelongsTo: [], projectImplementedBy: [], activityBelongsTo: [], activityImplementedBy: [] };
  for (const g of grants) for (const k of PM_VISIBILITY_KINDS) if (perms[k] && g[PM_VISIBILITY_FLAG[k]]) out[k].push(g.departmentId);
  return out;
});

// ─── Activity Creator visibility (owner-approved, Phase D) ─────────────────
/**
 * The recorded Creator (ProjectActivity.createdById, set server-side at
 * creation) may READ that specific Activity when they hold an effective
 * `activity.view` anywhere: a global/custom role, or an active membership in
 * an active Department (hasEffectiveModulePermission — inactive memberships
 * and Departments never count). Not required in the Activity's own
 * Department. Read-only, like the visibility grants: never consulted by any
 * operational helper (edit/delete/assign/status/notes/attachments/Ticket
 * linking/creation). Empty for view-all roles and inactive users. Historical
 * Activities with a null createdById simply never match.
 */
export const getCreatorViewEffective = cache(async (userId: string, role: Role): Promise<boolean> => {
  if (canViewAllDepartments(role)) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, customRoleId: true } });
  if (!user?.isActive) return false;
  return hasEffectiveModulePermission(userId, role, user.customRoleId, "activity.view");
});

/** Creator predicate, narrowed by an explicit Department filter (owning or implementing Department). */
function creatorWhere(userId: string, departmentId?: string | null): Prisma.ProjectActivityWhereInput {
  const mine: Prisma.ProjectActivityWhereInput = { createdById: userId };
  if (!departmentId) return mine;
  return { AND: [mine, { OR: [{ departmentId }, { implementationWorkspaces: { some: { departmentId } } }] }] };
}

/**
 * READ-ONLY ownership of a MANUAL Activity (owner-approved 2026-12-22): the
 * stored ProjectActivity.ownerId of a standalone Activity or of an Activity in
 * a Project that did not originate from a Project Request may READ that one
 * Activity — with no module/Department permission required. Never consulted
 * by any operational helper (edit/delete/assign/status/notes/attachments/
 * Ticket linking/creation) and never part of the Gantt / Resource Planning
 * scopes (activityExtraReadWhere). It grants nothing on the parent Project.
 */
export function manualActivityOwnerWhere(userId: string): Prisma.ProjectActivityWhereInput {
  return { ownerId: userId, OR: [{ projectId: null }, { project: { projectRequestId: null } }] };
}

/** Owner predicate, narrowed by an explicit/effective Department scope (owning or implementing Department). */
function activityOwnerWhere(userId: string, departmentId?: string | null): Prisma.ProjectActivityWhereInput {
  const mine = manualActivityOwnerWhere(userId);
  if (!departmentId) return mine;
  return { AND: [mine, { OR: [{ departmentId }, { implementationWorkspaces: { some: { departmentId } } }] }] };
}

/** Does the user currently own at least one manual Activity (read-only ownership)? One indexed query. */
export const ownsAnyManualActivity = cache(async (userId: string): Promise<boolean> => {
  return !!(await prisma.projectActivity.findFirst({ where: manualActivityOwnerWhere(userId), select: { id: true } }));
});

/** Does the user currently own at least one manual Project (read-only ownership)? One query. */
export const ownsAnyManualProject = cache(async (userId: string): Promise<boolean> => {
  return !!(await prisma.project.findFirst({ where: buildManualProjectOwnerReadWhere(userId), select: { id: true } }));
});

/** Is the user a stored Owner of this MANUAL Project? (read-only ownership; always read from the database) */
export async function projectVisibleByManualOwnership(userId: string, projectId: string): Promise<boolean> {
  return !!(await prisma.project.findFirst({ where: { id: projectId, ...buildManualProjectOwnerReadWhere(userId) }, select: { id: true } }));
}

/** Is the user the stored Owner of this MANUAL Activity? (read-only ownership; always read from the database) */
export async function activityVisibleByManualOwnership(userId: string, activityId: string): Promise<boolean> {
  return !!(await prisma.projectActivity.findFirst({ where: { id: activityId, ...manualActivityOwnerWhere(userId) }, select: { id: true } }));
}

/**
 * Every ADDITIONAL (non-operational) Activity READ relationship as one Prisma
 * predicate: effective Activity visibility grants ∪ the Creator relationship.
 * null when the user has neither. Used wherever Activity read scope is built.
 */
/**
 * Extra READ relationships for Activity lists: visibility grants ∪ the
 * Creator relationship. The two halves are narrowed independently:
 *  - `departmentId` narrows the GRANT half (callers pass only an EXPLICIT
 *    Department filter — the header can never select a grant-only Department);
 *  - `creatorDepartmentId` narrows the CREATOR half and SHOULD be the
 *    effective scope including the header workspace: a user's own Activities
 *    follow the header like their operational ones (workspace scoping stays
 *    intact); under "All Workspaces" / no workspace it is unnarrowed.
 *    Defaults to `departmentId` when omitted.
 */
export async function activityExtraReadWhere(userId: string, role: Role, departmentId?: string | null, creatorDepartmentId: string | null | undefined = departmentId): Promise<Prisma.ProjectActivityWhereInput | null> {
  const [v, creator] = await Promise.all([getEffectivePmVisibility(userId, role), getCreatorViewEffective(userId, role)]);
  const parts = [activityGrantWhere(v, departmentId), creator ? creatorWhere(userId, creatorDepartmentId) : null].filter((w): w is Prisma.ProjectActivityWhereInput => !!w);
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : { OR: parts };
}

/** True when the user has any additional Activity read relationship (grants or effective Creator visibility). */
export async function hasAnyActivityExtraRead(userId: string, role: Role): Promise<boolean> {
  const [v, creator] = await Promise.all([getEffectivePmVisibility(userId, role), getCreatorViewEffective(userId, role)]);
  return hasAnyActivityVisibility(v) || creator;
}

export function hasAnyProjectVisibility(v: PmVisibility): boolean {
  return v.projectBelongsTo.length > 0 || v.projectImplementedBy.length > 0;
}
export function hasAnyActivityVisibility(v: PmVisibility): boolean {
  return v.activityBelongsTo.length > 0 || v.activityImplementedBy.length > 0;
}
/** Departments where the grant gives Project / Activity visibility (either relationship) — filter options. */
export function projectVisibilityDepartmentIds(v: PmVisibility): string[] {
  return [...new Set([...v.projectBelongsTo, ...v.projectImplementedBy])];
}
export function activityVisibilityDepartmentIds(v: PmVisibility): string[] {
  return [...new Set([...v.activityBelongsTo, ...v.activityImplementedBy])];
}

// ─── Predicates ─────────────────────────────────────────────────────────────

type Rel = { belongsTo: string[]; implementedBy: string[] };

/**
 * Grant predicate for one entity. `departmentId` (an explicit Department
 * filter) narrows each relationship to that Department; null when nothing
 * can match (no grant, or the filter is outside every granted Department).
 */
function grantWhere(r: Rel, departmentId?: string | null): Record<string, unknown> | null {
  const bt = departmentId ? r.belongsTo.filter((d) => d === departmentId) : r.belongsTo;
  const ib = departmentId ? r.implementedBy.filter((d) => d === departmentId) : r.implementedBy;
  const parts: Record<string, unknown>[] = [];
  if (bt.length) parts.push({ departmentId: { in: bt } });
  if (ib.length) parts.push({ implementationWorkspaces: { some: { departmentId: { in: ib } } } });
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0] : { OR: parts };
}

export function projectGrantWhere(v: PmVisibility, departmentId?: string | null): Prisma.ProjectWhereInput | null {
  return grantWhere({ belongsTo: v.projectBelongsTo, implementedBy: v.projectImplementedBy }, departmentId) as Prisma.ProjectWhereInput | null;
}
export function activityGrantWhere(v: PmVisibility, departmentId?: string | null): Prisma.ProjectActivityWhereInput | null {
  return grantWhere({ belongsTo: v.activityBelongsTo, implementedBy: v.activityImplementedBy }, departmentId) as Prisma.ProjectActivityWhereInput | null;
}

type ScopeResult = Record<string, unknown> | { denied: string };

/** Union of an existing (operational) list scope with a grant predicate. `{}` = unrestricted stays unrestricted. */
function unionScope(base: ScopeResult, grant: Record<string, unknown> | null): ScopeResult {
  if (!grant) return base;
  if ("denied" in base) return grant;
  if (Object.keys(base).length === 0) return base;
  return { OR: [base, grant] };
}

/**
 * READ list scope for Projects: the existing buildProjectListWhere (Department/
 * Workspace permissions, Audience, request-origin Owners, global scope,
 * view-all) ∪ effective Project visibility grants. An explicit Department
 * only narrows (never broadens) — a Department outside both is still denied.
 */
/**
 * `opts.grantDepartmentFilter` (when `opts` is given) narrows the grant half
 * separately — used by pages whose operational half follows the header's
 * active Department, which must never hide granted Departments (only an
 * explicit user-chosen filter narrows them; `undefined`/`null` = no filter).
 * Without `opts` the grant half is narrowed by `requestedDepartmentId`.
 */
type GrantFilterOpts = { grantDepartmentFilter: string | null | undefined };
export async function buildProjectReadListWhere(userId: string, role: Role, requestedDepartmentId?: string | null, opts?: GrantFilterOpts): Promise<ScopeResult> {
  const base = await buildProjectListWhere(userId, role, requestedDepartmentId);
  const withGrants = unionScope(base as ScopeResult, projectGrantWhere(await getEffectivePmVisibility(userId, role), opts ? opts.grantDepartmentFilter : requestedDepartmentId));
  // Read-only ownership of manual Projects — same placement as the existing
  // record-level relationships in buildProjectListWhere: only the unscoped
  // view (no explicit / single Department), never a reason to open a
  // Department the user cannot otherwise access.
  if (requestedDepartmentId || "denied" in (base as ScopeResult)) return withGrants;
  return unionScope(withGrants, buildManualProjectOwnerReadWhere(userId) as Record<string, unknown>);
}

/** READ list scope for Activities — same composition as buildProjectReadListWhere, with Activity grants and the Creator relationship. */
export async function buildActivityReadListWhere(userId: string, role: Role, requestedDepartmentId?: string | null, opts?: GrantFilterOpts): Promise<ScopeResult> {
  const base = await buildActivityListWhere(userId, role, requestedDepartmentId);
  const grantFilter = opts ? opts.grantDepartmentFilter : requestedDepartmentId;
  // A Department the user cannot access operationally stays DENIED unless a
  // visibility grant covers it: the Creator relationship never opens a
  // Department view (its Activities show under the user's own workspaces /
  // "All Workspaces", and on their detail pages).
  if ("denied" in (base as ScopeResult)) {
    return unionScope(base as ScopeResult, activityGrantWhere(await getEffectivePmVisibility(userId, role), grantFilter) as Record<string, unknown> | null);
  }
  const withExtra = unionScope(base as ScopeResult, (await activityExtraReadWhere(userId, role, grantFilter, requestedDepartmentId)) as Record<string, unknown> | null);
  // Read-only ownership of manual Activities — follows the effective scope
  // like the Creator relationship (never opens a Department of its own).
  return unionScope(withExtra, activityOwnerWhere(userId, requestedDepartmentId) as Record<string, unknown>);
}

/** As a Prisma where (denied → no match). */
export async function viewableProjectReadWhere(userId: string, role: Role, requestedDepartmentId?: string | null): Promise<Prisma.ProjectWhereInput> {
  const s = await buildProjectReadListWhere(userId, role, requestedDepartmentId);
  return "denied" in s ? NO_MATCH : (s as Prisma.ProjectWhereInput);
}
export async function viewableActivityReadWhere(userId: string, role: Role, requestedDepartmentId?: string | null): Promise<Prisma.ProjectActivityWhereInput> {
  const s = await buildActivityReadListWhere(userId, role, requestedDepartmentId);
  return "denied" in s ? NO_MATCH : (s as Prisma.ProjectActivityWhereInput);
}

// ─── Record-level ───────────────────────────────────────────────────────────

const matches = (r: Rel, departmentId: string | null, workspaceIds: string[]) =>
  (!!departmentId && r.belongsTo.includes(departmentId)) || workspaceIds.some((w) => r.implementedBy.includes(w));

/** Does a Project visibility grant (alone) cover this Project? */
export async function projectVisibleByGrant(userId: string, role: Role, project: { id: string; departmentId: string | null }, workspaceIds?: string[]): Promise<boolean> {
  const v = await getEffectivePmVisibility(userId, role);
  if (!hasAnyProjectVisibility(v)) return false;
  return matches({ belongsTo: v.projectBelongsTo, implementedBy: v.projectImplementedBy }, project.departmentId, workspaceIds ?? (await getProjectWorkspaceIds(project.id)));
}

/** Does an Activity visibility grant (alone) cover this Activity? Evaluated on the Activity's OWN Departments, never its Project's. */
export async function activityVisibleByGrant(userId: string, role: Role, activity: { id: string; departmentId: string | null }, workspaceIds?: string[]): Promise<boolean> {
  const v = await getEffectivePmVisibility(userId, role);
  if (!hasAnyActivityVisibility(v)) return false;
  return matches({ belongsTo: v.activityBelongsTo, implementedBy: v.activityImplementedBy }, activity.departmentId, workspaceIds ?? (await getActivityWorkspaceIds(activity.id)));
}

/**
 * Does an additional READ relationship (visibility grant or Creator) cover
 * this Activity? Never consulted by mutation paths. `createdById` is read
 * from the database when not supplied (never from the client).
 */
export async function activityVisibleByReadRelationship(
  userId: string,
  role: Role,
  activity: { id: string; departmentId: string | null; createdById?: string | null },
  workspaceIds?: string[]
): Promise<boolean> {
  if (await activityVisibleByGrant(userId, role, activity, workspaceIds)) return true;
  if (await activityVisibleByManualOwnership(userId, activity.id)) return true;
  if (!(await getCreatorViewEffective(userId, role))) return false;
  const createdById = activity.createdById !== undefined
    ? activity.createdById
    : (await prisma.projectActivity.findUnique({ where: { id: activity.id }, select: { createdById: true } }))?.createdById ?? null;
  return createdById === userId;
}

/**
 * READ access to one Project: the existing hasProjectViewAccess (operational
 * relationships) OR a Project visibility grant. For pages/GET endpoints only —
 * never as a gate for a mutation or for Activity creation.
 */
/**
 * `opts.includeManualOwnership: false` excludes the read-only manual-Project
 * ownership relationship — used where READ access is a PRECONDITION of an
 * operational right (canEditProject's implementing-Department path), so
 * ownership can never become part of an edit authorization.
 */
export async function hasProjectReadAccess(userId: string, role: Role, customRoleId: string | null | undefined, project: { id: string; departmentId: string | null; projectRequestId: string | null }, opts: { includeManualOwnership?: boolean } = {}): Promise<boolean> {
  if (await hasProjectViewAccess(userId, role, customRoleId, project)) return true;
  if (await projectVisibleByGrant(userId, role, project)) return true;
  return opts.includeManualOwnership !== false && !project.projectRequestId && projectVisibleByManualOwnership(userId, project.id);
}

/** READ access to one Activity: the existing canViewActivity OR a visibility grant OR the Creator relationship. Read paths only. */
export async function canReadActivity(a: Actor, activity: { id: string; departmentId: string | null; createdById?: string | null }): Promise<boolean> {
  const workspaceIds = await getActivityWorkspaceIds(activity.id);
  if (await canViewActivity(a, { id: activity.id, departmentId: activity.departmentId, workspaceIds })) return true;
  return activityVisibleByReadRelationship(a.userId, a.role, activity, workspaceIds);
}

/** True when the user's ONLY access to this Project is a visibility grant (UI: hide/disable mutation controls). */
export async function isProjectReadOnlyViaGrant(userId: string, role: Role, customRoleId: string | null | undefined, project: { id: string; departmentId: string | null; projectRequestId: string | null }): Promise<boolean> {
  if (await hasProjectViewAccess(userId, role, customRoleId, project)) return false;
  if (await projectVisibleByGrant(userId, role, project)) return true;
  return !project.projectRequestId && projectVisibleByManualOwnership(userId, project.id);
}

// ─── Filter options ─────────────────────────────────────────────────────────

type DepartmentOption = { id: string; name: string; companyName?: string | null };

/**
 * Adds the Departments a user can see through read-only visibility grants to
 * an existing (operational) Department filter-option list. Only active
 * Departments are effective grants, so only those are added. Filters remain
 * narrowing-only: the list query itself is still the read scope.
 */
export async function withGrantedDepartmentOptions<T extends DepartmentOption>(
  options: T[],
  userId: string,
  role: Role,
  entity: "project" | "activity"
): Promise<(T | DepartmentOption)[]> {
  const v = await getEffectivePmVisibility(userId, role);
  const ids = entity === "project" ? projectVisibilityDepartmentIds(v) : activityVisibilityDepartmentIds(v);
  const have = new Set(options.map((o) => o.id));
  const missing = ids.filter((id) => !have.has(id));
  if (missing.length === 0) return options;
  const rows = await prisma.department.findMany({
    where: { id: { in: missing } },
    select: { id: true, name: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } },
  });
  const added = rows.map((r) => ({ id: r.id, name: r.name, companyName: r.company?.name ?? r.businessUnit?.company?.name ?? null }));
  return [...options, ...added].sort((a, b) => a.name.localeCompare(b.name) || (a.companyName ?? "").localeCompare(b.companyName ?? ""));
}

// ─── Activity visible, parent Project not ───────────────────────────────────

/** Of `ids`, the Activities visible through the EXISTING (operational) rules — everything else in an authorized read result is grant-only. One query. */
export async function operationalActivityIds(userId: string, role: Role, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const base = await buildActivityListWhere(userId, role);
  if ("denied" in base) return new Set();
  if (Object.keys(base).length === 0) return new Set(ids);
  const rows = await prisma.projectActivity.findMany({ where: { AND: [{ id: { in: ids } }, base as Prisma.ProjectActivityWhereInput] }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** Of `ids`, the Projects visible through the EXISTING (operational) list rules. One query. */
export async function operationalProjectIds(userId: string, role: Role, ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const base = await buildProjectListWhere(userId, role);
  if ("denied" in base) return new Set();
  if (Object.keys(base).length === 0) return new Set(ids);
  const rows = await prisma.project.findMany({ where: { AND: [{ id: { in: ids } }, base as Prisma.ProjectWhereInput] }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/**
 * Of `ids`, the Activities the user may READ (operational rules ∪ grants ∪
 * Creator). One query. Used to mask related-record metadata (dependency
 * endpoints) so an unreadable Activity's title/status/link never leaves the
 * server.
 */
export async function readableActivityIds(userId: string, role: Role, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Set();
  const scope = await viewableActivityReadWhere(userId, role);
  const rows = await prisma.projectActivity.findMany({ where: { AND: [{ id: { in: unique } }, scope] }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/** Neutral label for a related Activity the viewer cannot read (no id, no link, no status). */
export const RESTRICTED_ACTIVITY_TITLE = "Restricted activity";

/** Neutral parent-Project label for an Activity seen only through a grant whose Project the viewer cannot read. */
export const RESTRICTED_PROJECT_TITLE = "Restricted project";

/**
 * Of `rows` (Activities already authorized for READ), the ids whose parent
 * Project must be shown as restricted: the Activity is visible ONLY through a
 * read-only relationship (grant or Creator), and the viewer cannot read its Project. Operationally
 * visible Activities keep the existing behaviour unchanged. Two bulk queries,
 * never per row; nothing for users without Activity grants.
 */
export async function restrictedProjectActivityIds(
  userId: string,
  role: Role,
  rows: { id: string; projectId: string | null }[]
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!(await hasAnyActivityExtraRead(userId, role)) && !(await ownsAnyManualActivity(userId))) return out;
  const withProject = rows.filter((r) => r.projectId);
  if (withProject.length === 0) return out;
  const opIds = await operationalActivityIds(userId, role, withProject.map((r) => r.id));
  const candidates = withProject.filter((r) => !opIds.has(r.id));
  if (candidates.length === 0) return out;
  const projectIds = [...new Set(candidates.map((r) => r.projectId!))];
  const readable = await prisma.project.findMany({ where: { AND: [{ id: { in: projectIds } }, await viewableProjectReadWhere(userId, role)] }, select: { id: true } });
  const readableIds = new Set(readable.map((p) => p.id));
  for (const r of candidates) if (!readableIds.has(r.projectId!)) out.add(r.id);
  return out;
}
