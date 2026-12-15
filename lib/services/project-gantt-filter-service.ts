import { ActivityStatus, Prisma, Role } from "@prisma/client";
import { activityExtraReadWhere, getEffectivePmVisibility, projectGrantWhere, projectVisibilityDepartmentIds } from "@/lib/services/pm-visibility-service";
import { prisma } from "@/lib/prisma";
import { buildActivityListWhere, buildImplementationScopeWhere, coversAllDepartments, resolveWorkspaceScopeDepartments, getAccessibleDepartmentSummaries } from "@/lib/services/department-scope-service";
import { getActivityStatusDisplayConfigsForDepartments } from "@/lib/services/activity-status-config";
import { listProjectStatusDefinitions } from "@/lib/services/project-status-service";
import { ACTIVITY_STATUS_KEYS } from "@/components/gantt/status-colors";
import type { ActiveWorkspaceContext } from "@/types/department";
import { listParticipantUsers, participantActivityWhere, participantProjectWhere } from "@/lib/services/participation-service";

/**
 * Project Gantt filters (Company / Department / Project / Project Status /
 * Activity Status / Assigned User) — URL-driven and applied SERVER-side,
 * the same architecture as Resource Planning's filters: a filter change is
 * a navigation that re-runs the page query, never a client-side narrowing
 * of an over-fetched dataset.
 *
 * Authorization is never widened here:
 *  - Department scope always comes from buildProjectListWhere (the same
 *    project.view scoping as the Projects list / previous Gantt), so an
 *    out-of-scope ?departmentId= is denied exactly as before.
 *  - Without ?departmentId= the ACTIVE WORKSPACE stays the default scope
 *    (workspace isolation unchanged). An explicit department is a one-off
 *    view and never changes the active workspace.
 *  - "All Departments" (?departmentId=all):
 *      - canViewAllDepartments roles (ADMIN/DIRECTOR): every department,
 *        exactly as before (buildProjectListWhere with no department).
 *      - anyone else with project.view in 2+ departments: the UNION of the
 *        per-department scopes they already get when picking each of those
 *        departments individually (buildProjectListWhere(dept) OR-ed) — no
 *        extra departments, memberships or record visibility.
 *      - a single authorized department: not offered; the value is ignored
 *        and the workspace default applies.
 *    The global workspace selector / active workspace are never touched.
 *  - Company / Project / Status / Participant only ever NARROW the scoped set.
 */

export const GANTT_ALL_DEPARTMENTS = "all";

export interface ProjectGanttFilterParams {
  companyId?: string;
  departmentId?: string;
  projectId?: string;
  projectStatusId?: string;
  activityStatus?: string;
  /** Participant (Project owner / co-owner / responsible person, Activity owner / assigned user). */
  participantId?: string;
  /** Legacy alias of participantId (older links used ?assigneeId=). */
  assigneeId?: string;
}

export interface ProjectGanttFilters {
  companyId?: string;
  projectId?: string;
  projectStatusId?: string;
  activityStatus?: ActivityStatus;
  participantId?: string;
}

export type ProjectGanttScope =
  | { kind: "gate" }
  | { kind: "denied" }
  | {
      kind: "ok";
      /** IMPLEMENTATION-Workspace scope for Projects (buildImplementationScopeWhere) — never business Department / audience. */
      scopeWhere: Record<string, unknown>;
      /** The same Workspace scope for Activities (their OWN implementation Workspaces); undefined = unrestricted (view-all, All). */
      activityScopeWhere?: Prisma.ProjectActivityWhereInput;
      /** The single department being viewed, or undefined for a multi-department view. */
      effectiveDepartmentId?: string;
      /** Value the Department filter shows: a department id, or GANTT_ALL_DEPARTMENTS. */
      departmentSelection: string;
      /** True when the URL picked the department explicitly (vs the workspace default). */
      isExplicitDepartment: boolean;
      canSelectAllDepartments: boolean;
    };

/**
 * Resolves the department scope from ?departmentId= and the active
 * workspace — the exact precedence the page used before (explicit param >
 * workspace), plus the guarded "all" value.
 */
export async function resolveProjectGanttScope(
  userId: string,
  role: Role,
  requestedDepartmentId: string | undefined,
  activeWorkspace: Pick<ActiveWorkspaceContext, "departmentId" | "isAllSelected">
): Promise<ProjectGanttScope> {
  // Every Department for project.view: a view-all role, or organization-wide
  // Project scope (project.scope.all + project.view on a global role).
  const viewsAllDepartments = await coversAllDepartments(userId, role, "project.view");
  // Same department list the Department filter offers (project.view).
  const authorizedDepartments = viewsAllDepartments ? null : await getAccessibleDepartmentSummaries(userId, role, "project.view");
  // Read-only Project Management visibility grants (pm-visibility-service):
  // their Departments join the selectable set; "All" = the authorized union.
  const pmVisibility = await getEffectivePmVisibility(userId, role);
  const grantDepartmentIds = viewsAllDepartments ? [] : projectVisibilityDepartmentIds(pmVisibility);
  const selectableCount = new Set([...(authorizedDepartments ?? []).map((d) => d.id), ...grantDepartmentIds]).size;
  const canSelectAllDepartments = viewsAllDepartments || selectableCount >= 2;
  const wantsAll = requestedDepartmentId === GANTT_ALL_DEPARTMENTS && canSelectAllDepartments;
  const explicitId = requestedDepartmentId && requestedDepartmentId !== GANTT_ALL_DEPARTMENTS ? requestedDepartmentId : undefined;

  let effectiveDepartmentId: string | undefined;
  if (explicitId) effectiveDepartmentId = explicitId;
  else if (wantsAll) effectiveDepartmentId = undefined;
  else effectiveDepartmentId = activeWorkspace.isAllSelected ? undefined : (activeWorkspace.departmentId ?? undefined);

  // No workspace chosen yet and nothing explicit — the existing gate. A user
  // whose only Project access is a visibility grant (no workspace at all)
  // sees the authorized union instead.
  const grantOnly = (authorizedDepartments?.length ?? 1) === 0 && grantDepartmentIds.length > 0;
  if (!explicitId && !wantsAll && !effectiveDepartmentId && !activeWorkspace.isAllSelected && !grantOnly) return { kind: "gate" };

  // Multi-Workspace: the Gantt is generated EXCLUSIVELY from implementation
  // Workspace associations — Projects by theirs, Activities by their own. One
  // set-based predicate for the whole (possibly multi-Workspace) scope, so a
  // record implemented by several Workspaces appears once; never a
  // per-Workspace query loop. Business Department, audience and ownership
  // never put a record into a Workspace Gantt.
  const operationalScope = (authorizedDepartments?.length ?? 1) === 0 && !viewsAllDepartments
    ? ({ denied: "no_department" } as const)
    : await buildImplementationScopeWhere(userId, role, "project.view", effectiveDepartmentId);
  // The grant half is narrowed only by an EXPLICIT Department filter, never
  // by the header's workspace (which can't select a grant-only Department) —
  // same rule as the Activity Gantt and the All Projects / All Activities lists.
  const grantDepartmentFilter = explicitId;
  const projectGrant = projectGrantWhere(pmVisibility, grantDepartmentFilter);
  const scope: Record<string, unknown> | { denied: string } =
    !projectGrant ? operationalScope
    : "denied" in operationalScope ? (projectGrant as Record<string, unknown>)
    : Object.keys(operationalScope).length === 0 ? operationalScope
    : { OR: [operationalScope, projectGrant] };
  if ("denied" in scope) return { kind: "denied" };
  if (wantsAll && !viewsAllDepartments && selectableCount === 0) return { kind: "denied" };
  const scopeDepartments = await resolveWorkspaceScopeDepartments(userId, role, "project.view", effectiveDepartmentId);
  const workspaceActivityWhere: Prisma.ProjectActivityWhereInput | undefined =
    "ids" in scopeDepartments ? { implementationWorkspaces: { some: { departmentId: { in: scopeDepartments.ids } } } } : undefined;
  // Project visibility is not Activity visibility: Activity bars are also
  // limited to the Activities the viewer may list themselves
  // (buildActivityListWhere: their activity.view memberships, organization-
  // wide Activity scope, or a view-all role, for which it is unrestricted).
  let activityScopeWhere = workspaceActivityWhere;
  {
    const ownActivityScope = await buildActivityListWhere(userId, role, effectiveDepartmentId);
    const activityVisible: Prisma.ProjectActivityWhereInput | undefined =
      "denied" in ownActivityScope ? { id: { in: [] } } : Object.keys(ownActivityScope).length === 0 ? undefined : (ownActivityScope as Prisma.ProjectActivityWhereInput);
    const parts = [workspaceActivityWhere, activityVisible].filter((w): w is Prisma.ProjectActivityWhereInput => !!w);
    const operationalActivities: Prisma.ProjectActivityWhereInput | undefined =
      "denied" in operationalScope ? { id: { in: [] } } : parts.length === 0 ? undefined : parts.length === 1 ? parts[0] : { AND: parts };
    // Activity bars: each Activity independently — operational rule ∪ its
    // OWN Activity visibility grant (a Project grant never shows Activities).
    // Grant half: explicit filter only; Creator half follows the effective scope (header included).
    const activityGrant = await activityExtraReadWhere(userId, role, grantDepartmentFilter, effectiveDepartmentId);
    activityScopeWhere = !activityGrant || !operationalActivities ? operationalActivities : { OR: [operationalActivities, activityGrant] };
  }
  return {
    kind: "ok",
    scopeWhere: scope,
    activityScopeWhere,
    effectiveDepartmentId,
    departmentSelection: effectiveDepartmentId ?? GANTT_ALL_DEPARTMENTS,
    isExplicitDepartment: !!explicitId || wantsAll,
    canSelectAllDepartments,
  };
}

/** Normalizes raw params: unknown enum values are dropped, empty strings ignored. */
export function parseProjectGanttFilters(params: ProjectGanttFilterParams): ProjectGanttFilters {
  const clean = (v?: string) => (v && v.trim() && v !== "all" ? v.trim() : undefined);
  const activityStatus = clean(params.activityStatus);
  return {
    companyId: clean(params.companyId),
    projectId: clean(params.projectId),
    projectStatusId: clean(params.projectStatusId),
    activityStatus: activityStatus && (Object.values(ActivityStatus) as string[]).includes(activityStatus) ? (activityStatus as ActivityStatus) : undefined,
    participantId: clean(params.participantId) ?? clean(params.assigneeId),
  };
}

/** Company narrowing on Project's own department. */
/** Company filter on IMPLEMENTATION Workspaces (a Department placed directly in the Company or through one of its Business Units). */
const workspaceInCompany = (companyId: string) => ({ some: { department: { OR: [{ companyId }, { businessUnit: { companyId } }] } } });
function companyWhere(companyId?: string): Prisma.ProjectWhereInput | null {
  return companyId ? { implementationWorkspaces: workspaceInCompany(companyId) } : null;
}

/**
 * Project + Activity where clauses. Hierarchy is preserved: Project-level
 * filters (company/project/status) select Projects and keep all of their
 * Activities; the Activity Status filter keeps only matching Activities AND
 * only Projects that still contain at least one — a matching Activity is
 * never shown without its parent Project.
 *
 * Participant filter (lib/services/participation-service.ts): a PROJECT-level
 * participant (owner / co-owner / responsible person) keeps the whole
 * Project with all of its Activities (even a Project with no Activities);
 * an ACTIVITY-level participant (owner / assigned user) keeps only those
 * Activities, under their parent Project. Combined with Activity Status,
 * both apply per Activity. None of these depend on dates, so Actual and
 * Expected modes filter identically.
 */
export function buildProjectGanttWhere(
  scopeWhere: Record<string, unknown>,
  filters: ProjectGanttFilters,
  activityScopeWhere?: Prisma.ProjectActivityWhereInput
): { projectWhere: Prisma.ProjectWhereInput; activityWhere?: Prisma.ProjectActivityWhereInput } {
  const and: Prisma.ProjectWhereInput[] = [scopeWhere as Prisma.ProjectWhereInput];
  const company = companyWhere(filters.companyId);
  if (company) and.push(company);
  if (filters.projectId) and.push({ id: filters.projectId });
  if (filters.projectStatusId) and.push({ statusDefinitionId: filters.projectStatusId });

  // Activities are always restricted to the Workspace scope by THEIR OWN
  // implementation Workspaces (an Activity implemented only by another
  // Workspace never appears), and to the Company's Workspaces.
  const workspaceAnd: Prisma.ProjectActivityWhereInput[] = [];
  if (activityScopeWhere) workspaceAnd.push(activityScopeWhere);
  if (filters.companyId) workspaceAnd.push({ implementationWorkspaces: workspaceInCompany(filters.companyId) });
  const activityAnd: Prisma.ProjectActivityWhereInput[] = [];
  if (filters.activityStatus) activityAnd.push({ status: filters.activityStatus });
  if (filters.participantId) activityAnd.push(participantActivityWhere(filters.participantId));
  if (activityAnd.length === 0) return { projectWhere: { AND: and }, ...(workspaceAnd.length ? { activityWhere: { AND: workspaceAnd } } : {}) };

  const activityWhere: Prisma.ProjectActivityWhereInput = { AND: [...workspaceAnd, ...activityAnd] };
  if (filters.activityStatus) {
    // An Activity Status is selected: a Project is shown only with at least one matching Activity.
    and.push({ activities: { some: activityWhere } });
  } else {
    // Participant only: project-level participation (all Activities, even none) or an Activity they take part in.
    and.push(participantProjectWhere(filters.participantId!));
  }
  return { projectWhere: { AND: and }, activityWhere };
}

export interface ProjectGanttFilterOptions {
  companies: { id: string; name: string }[];
  departments: { id: string; name: string; companyId: string | null }[];
  projects: { id: string; title: string }[];
  projectStatuses: { id: string; label: string; color: string; isActive: boolean }[];
  activityStatuses: { value: string; label: string }[];
  /** Participants of the scoped Projects and their Activities (each user once) — lib/services/participation-service.ts. */
  participants: { id: string; name: string }[];
}

/** Most frequent label wins (ties: first seen) — departments may name the same status differently. */
function pickLabel(labels: string[]): string {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  let best = labels[0];
  for (const [l, c] of counts) if (c > (counts.get(best) ?? 0)) best = l;
  return best;
}

/**
 * Filter option lists, all derived from what the viewer may already see:
 * departments = their project.view departments; companies = those
 * departments' companies; projects / participants = drawn from the scoped
 * (Department + Company) Project set only — never a global user/project
 * list. Option lists intentionally do NOT shrink as the other filters
 * change (same convention as the Projects list's Owner/Member options).
 */
export async function getProjectGanttFilterOptions(
  userId: string,
  role: Role,
  scopeWhere: Record<string, unknown>,
  effectiveDepartmentId: string | undefined,
  companyId: string | undefined,
  activityScopeWhere?: Prisma.ProjectActivityWhereInput
): Promise<ProjectGanttFilterOptions> {
  const accessible = await getAccessibleDepartmentSummaries(userId, role, "project.view");
  // + Departments covered by read-only Project visibility grants.
  const optionIds = [...new Set([...accessible.map((d) => d.id), ...projectVisibilityDepartmentIds(await getEffectivePmVisibility(userId, role))])];
  const deptRows = optionIds.length
    ? await prisma.department.findMany({
        where: { id: { in: optionIds } },
        select: { id: true, name: true, companyId: true, company: { select: { id: true, name: true } } },
      })
    : [];
  const companies = new Map<string, string>();
  for (const d of deptRows) if (d.company) companies.set(d.company.id, d.company.name);
  const departments = deptRows
    .map((d) => ({ id: d.id, name: d.name, companyId: d.companyId }))
    .sort((a, b) => a.name.localeCompare(b.name, "el"));

  const scoped: Prisma.ProjectWhereInput = { AND: [scopeWhere as Prisma.ProjectWhereInput, ...(companyId ? [companyWhere(companyId)!] : [])] };

  // Status configuration of the departments in view: the single selected
  // department, else every accessible department (narrowed by Company).
  const statusDepartmentIds = effectiveDepartmentId
    ? [effectiveDepartmentId]
    : departments.filter((d) => !companyId || d.companyId === companyId).map((d) => d.id);

  const [projects, projectStatuses, participants, statusConfigs] = await Promise.all([
    prisma.project.findMany({ where: scoped, select: { id: true, title: true }, orderBy: { title: "asc" }, take: 500 }),
    listProjectStatusDefinitions(),
    // Actual participation in the scoped dataset — never role / membership /
    // assignability based (an uninvolved administrator is not offered).
    // Set-based (one EXISTS query) — same participation definition as
    // resolveParticipants, ~12x faster on large scopes (it no longer loads
    // every scoped Project/Activity with its people just to list users).
    listParticipantUsers({ projectWhere: scoped, activityWhere: { AND: [{ project: scoped }, ...(activityScopeWhere ? [activityScopeWhere] : [])] } }),
    getActivityStatusDisplayConfigsForDepartments(statusDepartmentIds),
  ]);

  const byStatus = new Map<ActivityStatus, { labels: string[]; sortOrder: number }>();
  for (const id of statusDepartmentIds) {
    for (const row of Object.values(statusConfigs[id] ?? {})) {
      if (!row || !row.isEnabled) continue;
      const entry = byStatus.get(row.status) ?? { labels: [], sortOrder: row.sortOrder };
      entry.labels.push(row.label);
      entry.sortOrder = Math.min(entry.sortOrder, row.sortOrder);
      byStatus.set(row.status, entry);
    }
  }
  const activityStatuses = [...byStatus.entries()]
    .sort(([sa, a], [sb, b]) => a.sortOrder - b.sortOrder || ACTIVITY_STATUS_KEYS.indexOf(sa) - ACTIVITY_STATUS_KEYS.indexOf(sb))
    .map(([status, e]) => ({ value: status, label: pickLabel(e.labels) }));

  return {
    companies: [...companies.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, "el")),
    departments,
    projects,
    projectStatuses: projectStatuses.map((s) => ({ id: s.id, label: s.label, color: s.color, isActive: s.isActive })),
    activityStatuses,
    participants: participants.slice(0, 500).map((u) => ({ id: u.id, name: u.name ?? u.email })),
  };
}
