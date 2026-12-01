import { ActivityStatus, Prisma, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { buildProjectListWhere, getAccessibleDepartmentSummaries } from "@/lib/services/department-scope-service";
import { canViewAllDepartments } from "@/lib/permissions";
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
      /** project.view-scoped Project where (buildProjectListWhere). */
      scopeWhere: Record<string, unknown>;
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
  const viewsAllDepartments = canViewAllDepartments(role);
  // Same department list the Department filter offers (project.view).
  const authorizedDepartments = viewsAllDepartments ? null : await getAccessibleDepartmentSummaries(userId, role, "project.view");
  const canSelectAllDepartments = viewsAllDepartments || (authorizedDepartments?.length ?? 0) >= 2;
  const wantsAll = requestedDepartmentId === GANTT_ALL_DEPARTMENTS && canSelectAllDepartments;
  const explicitId = requestedDepartmentId && requestedDepartmentId !== GANTT_ALL_DEPARTMENTS ? requestedDepartmentId : undefined;

  let effectiveDepartmentId: string | undefined;
  if (explicitId) effectiveDepartmentId = explicitId;
  else if (wantsAll) effectiveDepartmentId = undefined;
  else effectiveDepartmentId = activeWorkspace.isAllSelected ? undefined : (activeWorkspace.departmentId ?? undefined);

  // No workspace chosen yet and nothing explicit — the existing gate.
  if (!explicitId && !wantsAll && !effectiveDepartmentId && !activeWorkspace.isAllSelected) return { kind: "gate" };

  let scope: Record<string, unknown> | { denied: string };
  if (wantsAll && !viewsAllDepartments) {
    // Union of the user's own per-department scopes — each built by the
    // exact rule a single-department selection uses, so "All Departments"
    // shows nothing a one-by-one walk through the departments wouldn't.
    const perDepartment = await Promise.all(authorizedDepartments!.map((d) => buildProjectListWhere(userId, role, d.id)));
    const allowed = perDepartment.filter((w): w is Record<string, unknown> => !("denied" in w));
    scope = allowed.length > 0 ? { OR: allowed } : { denied: "invalid_department" };
  } else {
    scope = await buildProjectListWhere(userId, role, effectiveDepartmentId);
  }
  if ("denied" in scope) return { kind: "denied" };
  return {
    kind: "ok",
    scopeWhere: scope,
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
function companyWhere(companyId?: string): Prisma.ProjectWhereInput | null {
  return companyId ? { department: { companyId } } : null;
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
  filters: ProjectGanttFilters
): { projectWhere: Prisma.ProjectWhereInput; activityWhere?: Prisma.ProjectActivityWhereInput } {
  const and: Prisma.ProjectWhereInput[] = [scopeWhere as Prisma.ProjectWhereInput];
  const company = companyWhere(filters.companyId);
  if (company) and.push(company);
  if (filters.projectId) and.push({ id: filters.projectId });
  if (filters.projectStatusId) and.push({ statusDefinitionId: filters.projectStatusId });

  const activityAnd: Prisma.ProjectActivityWhereInput[] = [];
  if (filters.activityStatus) activityAnd.push({ status: filters.activityStatus });
  if (filters.participantId) activityAnd.push(participantActivityWhere(filters.participantId));
  if (activityAnd.length === 0) return { projectWhere: { AND: and } };

  const activityWhere: Prisma.ProjectActivityWhereInput = { AND: activityAnd };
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
  companyId: string | undefined
): Promise<ProjectGanttFilterOptions> {
  const accessible = await getAccessibleDepartmentSummaries(userId, role, "project.view");
  const deptRows = accessible.length
    ? await prisma.department.findMany({
        where: { id: { in: accessible.map((d) => d.id) } },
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
    listParticipantUsers({ projectWhere: scoped, activityWhere: { project: scoped } }),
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
