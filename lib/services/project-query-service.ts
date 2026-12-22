/**
 * Shared Prisma `where`-condition builders for the Project/ProjectActivity
 * "terminal status" concept — used by BOTH the Projects Dashboard's KPI
 * counts (lib/services/projects-dashboard-service.ts) and the All Projects
 * list's URL-driven filters (app/(main)/projects/page.tsx), so a dashboard
 * card's number and what its link actually shows can never silently
 * disagree. Every function here calls the exact same low-level primitives
 * the dashboard already uses (resolveProjectTerminal/resolveActivityTerminal
 * from lib/status-terminal.ts, isOverdue's SQL-pushable prefilter from
 * lib/overdue.ts) — never a re-derived or approximated copy of that logic.
 *
 * Terminal-ness is per (departmentId, status) — see ProjectStatusConfig/
 * ActivityStatusConfig in prisma/schema.prisma — so it cannot be expressed
 * as a single static Prisma `where` clause. Instead: a bounded `groupBy`
 * discovers exactly which (departmentId, status) combinations exist among
 * rows already matching every OTHER active filter, each combination's
 * terminal-ness is resolved via the same bulk-loaded config map the
 * dashboard uses, and only the matching combinations are turned into an
 * explicit `OR` list — bounded by "distinct departments × distinct status
 * values actually present" (at most 5 project statuses / 4-ish activity
 * statuses per department), never by row count. No project/activity rows
 * are ever loaded into memory to be filtered client-side.
 */
import { dateStatusWhere, parseDateStatus } from "@/lib/date-status-filter";
import { prisma } from "@/lib/prisma";
import {
  getProjectTerminalConfigsForDepartments,
  getActivityTerminalConfigsForDepartments,
  resolveProjectTerminal,
  resolveActivityTerminal,
} from "@/lib/status-terminal";
import { startOfTodayUtc } from "@/lib/overdue";
import { resolveWorkspaceScopeDepartments } from "@/lib/services/department-scope-service";
import { getViewableActivityWhere } from "@/lib/services/project-activity-visibility-service";
import { buildProjectReadListWhere, getEffectivePmVisibility, hasAnyProjectVisibility, projectVisibilityDepartmentIds } from "@/lib/services/pm-visibility-service";
import { resolveListSort, type SortKeyDef } from "@/lib/list-sort";
import { ProjectStatus, type Prisma, type Role } from "@prisma/client";

const NO_MATCH: Record<string, unknown> = { id: { in: [] as string[] } };

export interface PersonFilterOption {
  id: string;
  name: string | null;
}

/**
 * Owner/Member filter-dropdown options for the All Projects list — built
 * from the ACTUAL relation each dropdown filters (Project.owner /
 * Project.members), scoped by the exact same `scopeWhere` the main list
 * query's own authorization (buildProjectListWhere) already resolved —
 * never a disconnected `User.role` query. Queried FROM the User side via
 * the ownedProjects/projectMemberships back-relations (see prisma/schema.prisma)
 * so deduplication is a property of the SQL itself (one row per matching
 * User — an `EXISTS` correlated subquery under the hood, never a
 * `distinct` pass over loaded rows): a user can own/belong to many
 * projects in scope and still appears exactly once. Naturally supports any
 * CustomRole user, and an inactive user is still included as long as
 * they're still genuinely attached to a project inside `scopeWhere` —
 * `isActive` is deliberately never filtered on here, since "historical/
 * inactive users remain filterable if still attached to a visible entity"
 * is a requirement, not an oversight.
 */
/**
 * Project ownership match for one user: the PRIMARY owner (Project.ownerId)
 * OR any assigned owner (the canonical Project.owners relation — co-owners
 * of a Request-origin Project). Both sides are needed: some older Projects'
 * `owners` set doesn't include their primary owner.
 */
export function buildProjectOwnedByWhere(userId: string): Record<string, unknown> {
  return { OR: [{ ownerId: userId }, { owners: { some: { id: userId } } }] };
}

export async function getProjectOwnerOptions(scopeWhere: Record<string, unknown>): Promise<PersonFilterOption[]> {
  return prisma.user.findMany({
    // Primary owners AND co-owners (see buildProjectOwnedByWhere).
    where: { OR: [{ ownedProjects: { some: scopeWhere as any } }, { projectOwnerships: { some: scopeWhere as any } }] },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}

/** See getProjectOwnerOptions's doc comment — same rationale, via the Project.members (many-to-many) relation. */
export async function getProjectMemberOptions(scopeWhere: Record<string, unknown>): Promise<PersonFilterOption[]> {
  return prisma.user.findMany({
    where: { projectMemberships: { some: scopeWhere as any } },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}

/**
 * Requester filter-dropdown options — the ACTUAL requesters of the Project
 * Requests that Projects inside `scopeWhere` originated from (Project ->
 * ProjectRequest -> requester). Same scoping, dedup and inactive-user rule as
 * getProjectOwnerOptions: a requester is offered only when at least one
 * Project the viewer may see came from their request, so the list never
 * reveals people attached only to inaccessible Projects. Manual/historical
 * Projects without a recorded requester contribute nothing.
 */
export async function getProjectRequesterOptions(scopeWhere: Record<string, unknown>): Promise<PersonFilterOption[]> {
  return prisma.user.findMany({
    where: { projectRequestsSubmitted: { some: { project: { is: scopeWhere as any } } } },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}

/** Case-insensitive title/description search — the only free-text fields Project has (no code/reference or customer field exists on the model). */
export function buildProjectSearchCondition(search: string): Record<string, unknown> {
  return {
    OR: [
      { title: { contains: search, mode: "insensitive" } },
      { description: { contains: search, mode: "insensitive" } },
    ],
  };
}

/**
 * Resolves to a `where` condition matching exactly the projects in
 * `baseWhere` whose (departmentId, status) resolves to `wantTerminal` —
 * "Active" (wantTerminal=false) or "Completed" (wantTerminal=true) per the
 * All Projects list's `?statusGroup=` filter, identical semantics to the
 * Projects Dashboard's Active/Completed KPI cards.
 */
export async function resolveProjectStatusGroupWhere(
  baseWhere: Record<string, unknown>,
  wantTerminal: boolean
): Promise<Record<string, unknown>> {
  const groups = await prisma.project.groupBy({
    by: ["departmentId", "status"],
    where: baseWhere as any,
    _count: { _all: true },
  });
  if (groups.length === 0) return NO_MATCH;

  const deptIds = Array.from(new Set(groups.map((g) => g.departmentId).filter((id): id is string => !!id)));
  const configMap = await getProjectTerminalConfigsForDepartments(deptIds);
  const matching = groups.filter((g) => resolveProjectTerminal(configMap, g.departmentId, g.status) === wantTerminal);
  if (matching.length === 0) return NO_MATCH;

  return { OR: matching.map((g) => ({ departmentId: g.departmentId, status: g.status })) };
}

/**
 * "Overdue" for the All Projects list's `?overdue=true` filter — the exact
 * same rule as the Projects Dashboard's Overdue Projects card: a due date
 * (Project.endDate) strictly before today (UTC), AND not terminal. Combines
 * the SQL-pushable date prefilter with resolveProjectStatusGroupWhere's
 * per-department terminal resolution over that same prefiltered set.
 */
export async function resolveProjectOverdueWhere(
  baseWhere: Record<string, unknown>,
  now: Date = new Date()
): Promise<Record<string, unknown>> {
  const overdueEligibleWhere = { ...baseWhere, endDate: { not: null, lt: startOfTodayUtc(now) } };
  const nonTerminalCondition = await resolveProjectStatusGroupWhere(overdueEligibleWhere, false);
  return { AND: [{ endDate: { not: null, lt: startOfTodayUtc(now) } }, nonTerminalCondition] };
}

export type ProjectActivityFilterKind = "has" | "completed" | "incomplete" | "overdue";

/**
 * Activity-based project filters (`?hasActivities=true`, `?activityStatus=
 * completed|incomplete`, `?activityOverdue=true`) — "projects that have at
 * least one activity matching X". "completed"/"incomplete" use the same
 * terminal-status resolution as the dashboard's Completed/Overdue Activities
 * counts (ActivityStatusConfig.isTerminal — NOT the separate isCompleted/
 * completedAt boolean fields, which the dashboard doesn't use either, so
 * this stays consistent with it). Scoped to activities belonging to projects
 * already matching every other active filter (`projectWhereSoFar`), so
 * combining this with search/status/etc. filters further first.
 *
 * `activityVisibleWhere` limits the matched Activities to those the viewer
 * may see (project-activity-visibility-service), so a filter can never
 * reveal a hidden Activity's existence or status. `{}` = every Activity.
 */
export async function resolveProjectActivityWhere(
  projectWhereSoFar: Record<string, unknown>,
  kind: ProjectActivityFilterKind,
  now: Date = new Date(),
  activityVisibleWhere: Prisma.ProjectActivityWhereInput = {}
): Promise<Record<string, unknown>> {
  const visible = Object.keys(activityVisibleWhere).length === 0 ? [] : [activityVisibleWhere];
  if (kind === "has") {
    return { activities: { some: visible.length ? { AND: visible } : {} } };
  }

  const overdueDatePrefilter = kind === "overdue" ? { dueDate: { not: null, lt: startOfTodayUtc(now) } } : {};
  const groups = await prisma.projectActivity.groupBy({
    by: ["departmentId", "status"],
    where: { AND: [{ project: projectWhereSoFar as any, ...overdueDatePrefilter }, ...visible] },
    _count: { _all: true },
  });
  if (groups.length === 0) return NO_MATCH;

  const deptIds = Array.from(new Set(groups.map((g) => g.departmentId).filter((id): id is string => !!id)));
  const configMap = await getActivityTerminalConfigsForDepartments(deptIds);
  const wantTerminal = kind === "completed";
  const matching = groups.filter((g) => resolveActivityTerminal(configMap, g.departmentId, g.status) === wantTerminal);
  if (matching.length === 0) return NO_MATCH;

  return {
    activities: {
      some: { AND: [{ OR: matching.map((g) => ({ departmentId: g.departmentId, status: g.status, ...overdueDatePrefilter })) }, ...visible] },
    },
  };
}

// ─── Shared All-Projects-list query builder ──────────────────────────────────
// The SINGLE place the exact filter/sort semantics of app/(main)/projects/page.tsx
// live — reused VERBATIM (never re-implemented) by the Excel export route
// (app/api/projects/export/route.ts), so an export can never show a
// different result set than what the same filters show on-screen. The page
// itself calls this too (see its own refactor) instead of inlining the
// logic a second time.

/** Whitelisted against the List view's clickable column headers (Name, Department, Status, Priority, Date range, Created) — see lib/list-sort.ts's own doc comment for why this is never a dynamic `{ [sortBy]: order }` object. Exported so both the page and the export route resolve `?sortBy=` identically. */
export const PROJECT_SORT_KEYS: Record<string, SortKeyDef> = {
  title: (order) => ({ title: order }),
  // Prisma does not accept a `nulls` modifier on a nested RELATION field's
  // orderBy (only on a scalar column of the model being directly queried).
  // department is a nullable relation, so this relies on Postgres's own
  // deterministic default null ordering instead.
  department: (order) => ({ department: { name: order } }),
  // Configured display order of the Project Status (not the enum order).
  status: (order) => ({ statusDefinition: { sortOrder: order } }),
  priority: (order) => ({ priority: order }),
  startDate: (order) => ({ startDate: { sort: order, nulls: "last" } }),
  // "Expected Date Range" column — sorted by the stored expected start only.
  expectedStartDate: (order) => ({ expectedStartDate: { sort: order, nulls: "last" } }),
  // Never null, so no `nulls` modifier needed — same as title/status/priority.
  createdAt: (order) => ({ createdAt: order }),
};
export const PROJECT_DEFAULT_ORDER_BY = [{ createdAt: "desc" as const }, { id: "asc" as const }];

const PROJECT_STATUS_VALUES = new Set<string>(Object.values(ProjectStatus));

/** Strict — rejects anything but exactly YYYY-MM-DD (the native `<input type="date">` format); never silently truncates garbage like a lenient `new Date()` call would. */
function parseStrictDate(raw: string | undefined): Date | undefined {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return undefined;
  const d = new Date(raw);
  return isNaN(d.getTime()) ? undefined : d;
}

/** Strict — rejects non-digit-only strings (e.g. "2abc"), never a lenient parseInt() truncation. */
function parseStrictIntIn(raw: string | undefined, allowed: readonly number[]): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return allowed.includes(n) ? n : undefined;
}

/** Every filter query param the All Projects list (and its Excel export) accept — exactly the page's own SearchParams interface, minus the pagination/view-only fields neither a `where` nor a `sort` cares about. */
export interface ProjectListFilterParams {
  sortBy?: string;
  sortOrder?: string;
  search?: string;
  status?: string;
  statusId?: string;
  statusGroup?: string;
  overdue?: string;
  priority?: string;
  origin?: string;
  ownerId?: string;
  memberId?: string;
  /** Requester of the originating Project Request (Project -> ProjectRequest -> requesterId); never the owner/creator. */
  requesterId?: string;
  /** Implementation sub-department WITHIN the selected Workspace (the ProjectImplementationWorkspace association's own sub-department). */
  subDepartmentId?: string;
  /** "Department" (Belongs to) filter — business ownership; independent of the Workspace scope and only ever narrows already-authorized rows. */
  belongsToDepartmentId?: string;
  startDateAfter?: string;
  startDateBefore?: string;
  dueDateAfter?: string;
  dueDateBefore?: string;
  createdAfter?: string;
  createdBefore?: string;
  /** Stored Project.expectedStartDate / expectedFinishDate (date-only, inclusive; a NULL expected date never matches an active bound on that field). */
  expectedStartDateAfter?: string;
  expectedStartDateBefore?: string;
  expectedFinishDateAfter?: string;
  expectedFinishDateBefore?: string;
  /** "none" | "partial" | "complete" on the stored startDate / endDate pair (omitted / other = Any dates). */
  actualDateStatus?: string;
  /** "none" | "partial" | "complete" on the stored expectedStartDate / expectedFinishDate pair. */
  expectedDateStatus?: string;
  hasActivities?: string;
  activityStatus?: string;
  activityOverdue?: string;
}

export type ProjectListQueryResult =
  /** reason "no_project_access": the user has no legitimate Project read authorization at all. */
  | { denied: true; reason?: "no_project_access" }
  | {
      denied: false;
      where: Record<string, unknown>;
      orderBy: Record<string, unknown>[];
      /** The raw department-authorization scope (BEFORE any flat/terminal filter is layered on) — exposed so a caller needing it independently (e.g. the page's own Owner/Member filter-dropdown options, which are deliberately scoped by department only, never by the OTHER active filters — see getProjectOwnerOptions' doc comment) never has to re-call buildProjectListWhere a second time. */
      scope: Record<string, unknown>;
    };

/**
 * Builds the exact `where`/`orderBy` the All Projects list uses — scope
 * (department-authorization, via buildProjectListWhere) + every flat filter
 * + the terminal-status-dependent ones, in the SAME order/combination
 * app/(main)/projects/page.tsx already applied inline before this was
 * extracted. `effectiveDepartmentId` is resolved by the CALLER — for the
 * All Projects list and its export it is ONLY an explicit `?departmentId=`
 * ("Implemented by" filter), never the header's active department, so the
 * unfiltered list is the union of every Project the user may view.
 *
 * Both department filters only ever NARROW the authorized set: an
 * "Implemented by" id outside the user's project.view departments is denied
 * by buildProjectListWhere, and a "Department" (Belongs to) id outside them
 * is denied here — the same rule, so a crafted URL/API request can never
 * probe a department the filter options don't offer. View-all roles
 * (Administrator/Director) keep their full scope.
 */
/**
 * Does the user hold ANY legitimate Project read authorization? Distinguishes
 * "Access denied" (none) from an empty list (authorized, nothing accessible)
 * and a no-results state (authorized, filters exclude everything). Every
 * existing read path counts — never a blanket project.view check:
 *  - a project.view Department scope (Department roles, Implemented by
 *    Workspaces, global scope / ADMIN / DIRECTOR → all);
 *  - a read-only Project Management visibility grant;
 *  - a record-level relationship to at least one Project (owners, audience,
 *    Responsible People, …) — evaluated with the user's own unfiltered READ
 *    scope, so it reveals nothing beyond what the list would show anyway.
 */
export async function hasProjectReadAuthorization(userId: string, role: Role, readScope: Prisma.ProjectWhereInput): Promise<boolean> {
  const departments = await resolveWorkspaceScopeDepartments(userId, role, "project.view");
  if ("all" in departments || ("ids" in departments && departments.ids.length > 0)) return true;
  if (hasAnyProjectVisibility(await getEffectivePmVisibility(userId, role))) return true;
  return !!(await prisma.project.findFirst({ where: readScope, select: { id: true } }));
}

export async function buildProjectListQuery(
  userId: string,
  role: Role,
  effectiveDepartmentId: string | null | undefined,
  params: ProjectListFilterParams
): Promise<ProjectListQueryResult> {
  // READ scope: operational visibility ∪ read-only Project Management
  // visibility grants (pm-visibility-service). Only list/export read surfaces
  // call this builder.
  const scope = await buildProjectReadListWhere(userId, role, effectiveDepartmentId);
  if ("denied" in scope) return { denied: true };
  if (!effectiveDepartmentId && !(await hasProjectReadAuthorization(userId, role, scope as Prisma.ProjectWhereInput))) return { denied: true, reason: "no_project_access" };

  const andConditions: Record<string, unknown>[] = [scope as Record<string, unknown>];

  if (params.subDepartmentId) {
    andConditions.push({
      implementationWorkspaces: { some: { ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}), subDepartmentId: params.subDepartmentId } },
    });
  }
  if (params.belongsToDepartmentId) {
    const allowed = await resolveWorkspaceScopeDepartments(userId, role, "project.view");
    const granted = projectVisibilityDepartmentIds(await getEffectivePmVisibility(userId, role));
    if (!("all" in allowed) && !granted.includes(params.belongsToDepartmentId) && ("denied" in allowed || !allowed.ids.includes(params.belongsToDepartmentId))) return { denied: true };
    andConditions.push({ departmentId: params.belongsToDepartmentId });
  }
  if (params.search) andConditions.push(buildProjectSearchCondition(params.search));

  // `status` = CANONICAL lifecycle state (unchanged; legacy links/drill-
  // downs); `statusId` = a configured Project Status definition (the list
  // filter dropdown).
  const exactStatus = params.status && PROJECT_STATUS_VALUES.has(params.status) ? (params.status as ProjectStatus) : undefined;
  if (exactStatus) andConditions.push({ status: exactStatus });
  if (params.statusId) andConditions.push({ statusDefinitionId: params.statusId });

  const priority = parseStrictIntIn(params.priority, [1, 2, 3]);
  if (priority !== undefined) andConditions.push({ priority });

  // "Owner" filter matches primary owners AND co-owners.
  if (params.ownerId) andConditions.push(buildProjectOwnedByWhere(params.ownerId));
  if (params.memberId) andConditions.push({ members: { some: { id: params.memberId } } });
  // Only narrows the already-authorized scope above — an id outside it simply matches nothing.
  if (params.requesterId) andConditions.push({ projectRequest: { is: { requesterId: params.requesterId } } });

  // Origin — canonical source of truth is Project.projectRequestId, never
  // inferred from title/members/owner count/anything else.
  const origin = params.origin === "request" || params.origin === "manual" ? params.origin : undefined;
  if (origin === "request") andConditions.push({ projectRequestId: { not: null } });
  else if (origin === "manual") andConditions.push({ projectRequestId: null });

  const startDateAfter = parseStrictDate(params.startDateAfter);
  const startDateBefore = parseStrictDate(params.startDateBefore);
  if (startDateAfter || startDateBefore) {
    andConditions.push({ startDate: { ...(startDateAfter ? { gte: startDateAfter } : {}), ...(startDateBefore ? { lte: startDateBefore } : {}) } });
  }
  const dueDateAfter = parseStrictDate(params.dueDateAfter);
  const dueDateBefore = parseStrictDate(params.dueDateBefore);
  if (dueDateAfter || dueDateBefore) {
    andConditions.push({ endDate: { ...(dueDateAfter ? { gte: dueDateAfter } : {}), ...(dueDateBefore ? { lte: dueDateBefore } : {}) } });
  }
  const createdAfter = parseStrictDate(params.createdAfter);
  const createdBefore = parseStrictDate(params.createdBefore);
  if (createdAfter || createdBefore) {
    andConditions.push({ createdAt: { ...(createdAfter ? { gte: createdAfter } : {}), ...(createdBefore ? { lte: createdBefore } : {}) } });
  }
  // Expected dates — the stored values only, never actual dates as a
  // fallback. A gte/lte bound excludes NULLs, so a Project with no expected
  // date only drops out while a bound on that same field is active.
  const expectedStartAfter = parseStrictDate(params.expectedStartDateAfter);
  const expectedStartBefore = parseStrictDate(params.expectedStartDateBefore);
  if (expectedStartAfter || expectedStartBefore) {
    andConditions.push({ expectedStartDate: { ...(expectedStartAfter ? { gte: expectedStartAfter } : {}), ...(expectedStartBefore ? { lte: expectedStartBefore } : {}) } });
  }
  const expectedFinishAfter = parseStrictDate(params.expectedFinishDateAfter);
  const expectedFinishBefore = parseStrictDate(params.expectedFinishDateBefore);
  if (expectedFinishAfter || expectedFinishBefore) {
    andConditions.push({ expectedFinishDate: { ...(expectedFinishAfter ? { gte: expectedFinishAfter } : {}), ...(expectedFinishBefore ? { lte: expectedFinishBefore } : {}) } });
  }
  // Date Status (lib/date-status-filter.ts) — each date group on its own
  // stored fields; AND-ed, so a contradictory combination only narrows.
  const actualStatusWhere = dateStatusWhere("startDate", "endDate", parseDateStatus(params.actualDateStatus));
  if (actualStatusWhere) andConditions.push(actualStatusWhere);
  const expectedStatusWhere = dateStatusWhere("expectedStartDate", "expectedFinishDate", parseDateStatus(params.expectedDateStatus));
  if (expectedStatusWhere) andConditions.push(expectedStatusWhere);

  // A snapshot (spread copy), not a live reference — see the identical
  // rationale this had inline on the page before extraction: a LATER
  // terminal-dependent push here must never retroactively change what an
  // EARLIER resolve* call in this same block already saw.
  const flatWhere = { AND: [...andConditions] };

  if (params.overdue === "true") {
    andConditions.push(await resolveProjectOverdueWhere(flatWhere));
  }
  const statusGroup = params.statusGroup === "active" || params.statusGroup === "completed" ? params.statusGroup : undefined;
  if (statusGroup) {
    andConditions.push(await resolveProjectStatusGroupWhere(flatWhere, statusGroup === "completed"));
  }
  const activityStatus = params.activityStatus === "completed" || params.activityStatus === "incomplete" ? params.activityStatus : undefined;
  const usesActivityFilter = params.hasActivities === "true" || !!activityStatus || params.activityOverdue === "true";
  // Activity-based filters only ever match Activities this viewer may see.
  const activityVisibleWhere = usesActivityFilter ? await getViewableActivityWhere(userId, role) : {};
  if (params.hasActivities === "true") {
    andConditions.push(await resolveProjectActivityWhere(flatWhere, "has", undefined, activityVisibleWhere));
  }
  if (activityStatus) {
    andConditions.push(await resolveProjectActivityWhere(flatWhere, activityStatus, undefined, activityVisibleWhere));
  }
  if (params.activityOverdue === "true") {
    andConditions.push(await resolveProjectActivityWhere(flatWhere, "overdue", undefined, activityVisibleWhere));
  }

  const sort = resolveListSort(PROJECT_SORT_KEYS, PROJECT_DEFAULT_ORDER_BY, params.sortBy, params.sortOrder);

  return { denied: false, where: { AND: andConditions }, orderBy: sort.orderBy, scope: scope as Record<string, unknown> };
}
