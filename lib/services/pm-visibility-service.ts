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
  return unionScope(base as ScopeResult, projectGrantWhere(await getEffectivePmVisibility(userId, role), opts ? opts.grantDepartmentFilter : requestedDepartmentId));
}

/** READ list scope for Activities — same composition as buildProjectReadListWhere, with Activity grants. */
export async function buildActivityReadListWhere(userId: string, role: Role, requestedDepartmentId?: string | null, opts?: GrantFilterOpts): Promise<ScopeResult> {
  const base = await buildActivityListWhere(userId, role, requestedDepartmentId);
  return unionScope(base as ScopeResult, activityGrantWhere(await getEffectivePmVisibility(userId, role), opts ? opts.grantDepartmentFilter : requestedDepartmentId));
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
 * READ access to one Project: the existing hasProjectViewAccess (operational
 * relationships) OR a Project visibility grant. For pages/GET endpoints only —
 * never as a gate for a mutation or for Activity creation.
 */
export async function hasProjectReadAccess(userId: string, role: Role, customRoleId: string | null | undefined, project: { id: string; departmentId: string | null; projectRequestId: string | null }): Promise<boolean> {
  if (await hasProjectViewAccess(userId, role, customRoleId, project)) return true;
  return projectVisibleByGrant(userId, role, project);
}

/** READ access to one Activity: the existing canViewActivity OR an Activity visibility grant. Read paths only. */
export async function canReadActivity(a: Actor, activity: { id: string; departmentId: string | null }): Promise<boolean> {
  const workspaceIds = await getActivityWorkspaceIds(activity.id);
  if (await canViewActivity(a, { id: activity.id, departmentId: activity.departmentId, workspaceIds })) return true;
  return activityVisibleByGrant(a.userId, a.role, activity, workspaceIds);
}

/** True when the user's ONLY access to this Project is a visibility grant (UI: hide/disable mutation controls). */
export async function isProjectReadOnlyViaGrant(userId: string, role: Role, customRoleId: string | null | undefined, project: { id: string; departmentId: string | null; projectRequestId: string | null }): Promise<boolean> {
  if (await hasProjectViewAccess(userId, role, customRoleId, project)) return false;
  return projectVisibleByGrant(userId, role, project);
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

/** Neutral parent-Project label for an Activity seen only through a grant whose Project the viewer cannot read. */
export const RESTRICTED_PROJECT_TITLE = "Restricted project";

/**
 * Of `rows` (Activities already authorized for READ), the ids whose parent
 * Project must be shown as restricted: the Activity is visible ONLY through a
 * read-only grant, and the viewer cannot read its Project. Operationally
 * visible Activities keep the existing behaviour unchanged. Two bulk queries,
 * never per row; nothing for users without Activity grants.
 */
export async function restrictedProjectActivityIds(
  userId: string,
  role: Role,
  rows: { id: string; projectId: string | null }[]
): Promise<Set<string>> {
  const out = new Set<string>();
  const v = await getEffectivePmVisibility(userId, role);
  if (!hasAnyActivityVisibility(v)) return out;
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
