/**
 * Central service backing /projects/resource-planning — the one place
 * scope/resource/event logic lives so both the page and tests call the same
 * code (see the architecture plan). Deliberately does NOT relocate
 * buildResourcePlanningWhere out of department-scope-service.ts — it stays
 * there alongside buildProjectListWhere/buildActivityListWhere (the
 * scoping-function family it belongs to); this file imports and orchestrates
 * it instead of duplicating it.
 */
import { prisma } from "@/lib/prisma";
import { Role, ActivityStatus, ActivityPriority, type Prisma } from "@prisma/client";
import { resolveParticipants } from "@/lib/services/participation-service";
import { buildResourcePlanningWhere } from "@/lib/services/department-scope-service";
import {
  getAssignableUsersForActivity,
  getAssignableUsersForProject,
  type AssignableUserSummary,
} from "@/lib/services/assignment-eligibility-service";
import { comparePriorityDesc } from "@/lib/activity-priority";
import { getActivityStatusDisplayConfigsForDepartments, resolveActivityStatusDisplay } from "@/lib/services/activity-status-config";
import {
  UNSPECIFIED_TIMELINE_MODE,
  activityTimelineFields,
  resolveResourcePlanningActivityDates,
  type TimelineMode,
} from "@/lib/timeline-mode";
import { toDateOnlyIso } from "@/lib/date-only";
import { getOutOfOfficeForUsers, type OutOfOfficeEntryDto } from "@/lib/services/out-of-office-service";

export interface ResourcePlanningResource extends AssignableUserSummary {
  /** Which assignability check(s) this resource qualified through — shown as a badge only when it's not both. */
  assignableFor: Array<"activity" | "project">;
  /** True when the user actually participates in the scoped dataset; false for a row added only by "Show eligible users" or by an Out of Office entry. */
  isParticipant: boolean;
  /** True for a row present ONLY because the member is Out of Office in the visible range (no in-scope Activity, not added by "Show eligible users"). */
  isOutOfOfficeOnly?: boolean;
}

export interface ResourceEvent {
  id: string;
  title: string;
  projectId: string | null;
  projectTitle: string | null;
  status: string;
  /** This activity's department-resolved status display label — see lib/services/activity-status-config.ts. Never a hardcoded map. */
  statusLabel: string;
  /** This activity's department-resolved status color (#RRGGBB). */
  statusColor: string;
  /** Always one of ActivityPriority's values — ProjectActivity.priority is non-nullable (@default(MEDIUM)) — typed as a plain string here since it crosses the same server/client boundary status already does. */
  priority: string;
  /** Classification flags (independent) — the bar background is resolved from them by lib/resource-planning-classification.ts. */
  isDayToDayTask: boolean;
  isExtraRequirement: boolean;
  start: string | null;
  end: string | null;
  isFallbackDate: boolean;
  assignedUserIds: string[];
  /** Why this landed in `unscheduled` instead of `events` — null for anything in `events`. Two genuinely different reasons ("no dates" vs "no assignee") share the one Unscheduled bucket (see getResourcePlanningEvents) so the panel can still show accurate copy per item instead of a blanket message that's wrong for half of them. */
  /** "no-expected-dates" only ever occurs in Expected timeline mode: Expected Start and/or Expected Finish is missing (no Actual fallback — see lib/timeline-mode.ts). */
  unscheduledReason: "no-dates" | "no-expected-dates" | "no-assignee" | null;
  /** Record version (updatedAt ISO) — lets the timeline tell a stale refresh from a newer committed drag (lib/timeline-reconcile.ts). */
  updatedAt?: string;
}

/**
 * Resource Planning rows — STRICT department rule (both conditions, evaluated
 * for the ONE selected department; Resource Planning never combines
 * departments):
 *   1. an ACTIVE DepartmentMembership in the selected department (active
 *      user, active membership — the canonical membership table), AND
 *   2. Owner or Assigned User of at least one in-scope Activity of that
 *      department (participation-service, activity level only).
 * Project ownership / co-ownership / responsibility, Project audience,
 * global roles (Administrator, Director, System Administrator included —
 * no bypass) and participation in OTHER departments never qualify a user on
 * their own. Participation is evaluated against the board's Activity scope
 * (buildResourcePlanningActivityWhere: implemented by this department, plus
 * the board's own project / status / priority / sub-department filters) and
 * is independent of the visible date range and the Expected/Actual mode.
 *
 * `includeEligible` ("Show eligible users", default off) additionally adds
 * the department's ACTIVE MEMBERS that the unchanged assignability checks
 * consider eligible — even without Activities. Non-members are never added
 * in either mode (assignability alone, e.g. an Administrator's global-role
 * fallback, is not membership). Rows are deduplicated; each is flagged
 * `isParticipant`.
 *
 * `outOfOfficeRange` additionally adds the department's ACTIVE MEMBERS with an
 * Out of Office entry overlapping that window, even without Activities and
 * regardless of the Activity-level filters (project / status / priority) —
 * an absence is not an Activity, so those filters never hide it. Entries are
 * user-level: a member of several departments is shown as absent on each.
 *
 * Row VISIBILITY is separate from assignment ELIGIBILITY: `assignableFor`
 * still comes from the unchanged assignability checks and only decides
 * whether a row is a valid drag-and-drop target (the PATCH route
 * re-validates either way). A selected sub-department still narrows rows to
 * its active members.
 */
export interface ResourcePlanningResourceScope {
  departmentId: string;
  subDepartmentId?: string | null;
  projectId?: string | null;
  status?: ActivityStatus | null;
  priority?: ActivityPriority | null;
}

/** The in-scope activities of a Resource Planning view — shared by events and resource rows so both always describe the same dataset. */
export async function buildResourcePlanningActivityWhere(scope: ResourcePlanningResourceScope): Promise<Prisma.ProjectActivityWhereInput> {
  const { departmentId, subDepartmentId, projectId, status, priority } = scope;
  // ProjectActivity.departmentId is nullable — rows predating department
  // scoping (or created by a path that never set it, e.g. seed/import data)
  // sit with departmentId: null. Every OTHER department-scoped list query
  // in this app (buildEntityListWhere, backing buildProjectListWhere/
  // buildActivityListWhere/ticket lists) folds those legacy rows into
  // whichever department is configured as the app's default legacy
  // department (DEFAULT_DEPARTMENT_SLUG, "IT Department" here).
  // Multi-Workspace: the board is the selected IMPLEMENTATION Workspace —
  // Activities implemented by it (their OWN associations), regardless of
  // their business Department. The Sub-department filter is the
  // IMPLEMENTATION Sub-department on THIS Workspace's association (approved);
  // the Activity's business Sub-department is ignored on an implementation
  // board. A shared Activity is one row per board, never multiplied.
  return {
    implementationWorkspaces: { some: { departmentId, ...(subDepartmentId ? { subDepartmentId } : {}) } },
    ...(projectId ? { projectId } : {}),
    ...(status ? { status } : {}),
    ...(priority ? { priority } : {}),
  };
}

export async function getResourcePlanningResources(
  scope: ResourcePlanningResourceScope,
  options: { includeEligible?: boolean; outOfOfficeRange?: { rangeStart: Date; rangeEnd: Date } } = {}
): Promise<ResourcePlanningResource[]> {
  const { departmentId, subDepartmentId } = scope;
  const activityWhere = await buildResourcePlanningActivityWhere(scope);

  const [activityParticipants, members, activityAssignable, projectAssignable] = await Promise.all([
    // Activity level ONLY (owner / assigned user) — no project-level roles, no parent projects.
    resolveParticipants({ projectWhere: null, activityWhere, includeActivityParentProjects: false }),
    // Active members of THIS department (active membership, active user).
    prisma.departmentMembership.findMany({ where: { departmentId, isActive: true, user: { isActive: true } }, select: { userId: true } }),
    getAssignableUsersForActivity(departmentId),
    getAssignableUsersForProject(departmentId),
  ]);
  const memberIds = new Set(members.map((m) => m.userId));
  const activityEligible = new Set(activityAssignable.map((u) => u.id));
  const projectEligible = new Set(projectAssignable.map((u) => u.id));

  const flagsFor = (id: string): ResourcePlanningResource["assignableFor"] => [
    ...(activityEligible.has(id) ? (["activity"] as const) : []),
    ...(projectEligible.has(id) ? (["project"] as const) : []),
  ];
  const byId = new Map<string, ResourcePlanningResource>();
  // Default rows: department membership AND Activity participation.
  for (const p of activityParticipants) {
    if (!p.isActive || !memberIds.has(p.id)) continue;
    byId.set(p.id, { id: p.id, name: p.name, email: p.email, image: p.image, assignableFor: flagsFor(p.id), isParticipant: true });
  }
  if (options.includeEligible) {
    // Eligible ACTIVE MEMBERS only (the eligibility lists contain only active users).
    for (const u of [...activityAssignable, ...projectAssignable]) {
      if (!memberIds.has(u.id) || byId.has(u.id)) continue;
      byId.set(u.id, { id: u.id, name: u.name, email: u.email, image: u.image, assignableFor: flagsFor(u.id), isParticipant: false });
    }
  }
  if (options.outOfOfficeRange && memberIds.size > 0) {
    const { rangeStart, rangeEnd } = options.outOfOfficeRange;
    const absent = await prisma.user.findMany({
      where: {
        id: { in: [...memberIds] },
        isActive: true,
        outOfOfficeEntries: { some: { startDate: { lte: new Date(toDateOnlyIso(rangeEnd)) }, endDate: { gte: new Date(toDateOnlyIso(rangeStart)) } } },
      },
      select: { id: true, name: true, email: true, image: true },
    });
    for (const u of absent) {
      if (byId.has(u.id)) continue;
      byId.set(u.id, { id: u.id, name: u.name, email: u.email, image: u.image, assignableFor: flagsFor(u.id), isParticipant: false, isOutOfOfficeOnly: true });
    }
  }
  let resources: ResourcePlanningResource[] = [...byId.values()];

  if (subDepartmentId) {
    const memberships = await prisma.subDepartmentMembership.findMany({
      where: { subDepartmentId, departmentId, isActive: true },
      select: { userId: true },
    });
    const allowedIds = new Set(memberships.map((m) => m.userId));
    resources = resources.filter((r) => allowedIds.has(r.id));
  }

  return resources.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email));
}

export interface ResourcePlanningEventFilters {
  departmentId: string;
  subDepartmentId?: string | null;
  projectId?: string | null;
  status?: ActivityStatus | null;
  priority?: ActivityPriority | null;
  rangeStart: Date;
  rangeEnd: Date;
  /** Which date fields place, range-filter and lane events — "actual" when omitted (the pre-existing behaviour; the page always passes the URL-resolved mode). */
  timelineMode?: TimelineMode;
}

export interface ResourcePlanningEventsResult {
  events: ResourceEvent[];
  unscheduled: ResourceEvent[];
  /** Every distinct user id assigned to at least one in-scope activity (scheduled or unscheduled). Informational only — rows come solely from getResourcePlanningResources (active Department members who participate in an in-scope Activity), so work assigned only to non-members has no row. */
  assignedUserIds: string[];
}

/**
 * ALL activities in scope (department/subdepartment/project/status/priority
 * — no assignee filter at the DB level at all), then bucketed here:
 * `unscheduled` (no start/due date, OR no assignee at all — neither can
 * ever be placed on a resource row, so both are "always returned,
 * independent of the range," distinguished by `unscheduledReason` for the
 * UI) vs `events` (has an assignee AND usable dates AND overlaps
 * [rangeStart, rangeEnd]) vs silently dropped (has an assignee and dates,
 * but outside the range — genuinely filtered out, not returned in either
 * bucket). This IS the server-side date-range filter — it happens here,
 * not in a client component, just not as a DB WHERE predicate (a plain
 * overlap scan is simpler/less fragile than the Prisma OR-clause
 * equivalent at this dataset's expected size — one department's
 * activities, not company-wide).
 *
 * Deliberately does NOT filter by `assignedUsers` at all (an earlier
 * version took a `resourceIds` list — the "currently assignable" users —
 * and required `assignedUsers: { some: { id: { in: resourceIds } } }`;
 * that's a real bug, not a scoping choice: whether an activity is
 * *currently assignable* to someone and whether it's *already assigned* to
 * them are different questions, and conflating them silently dropped any
 * activity assigned to a user whose role changed after the fact, AND any
 * activity with zero assignees at all — an empty relation can never
 * satisfy `some`, so unassigned activities vanished unconditionally).
 * Visibility on the grid is a resource-ROW question (does this user have a
 * row to render into), not a query-scope question — see
 * getResourcePlanningResources, which is guaranteed a row for every id in
 * this function's own `assignedUserIds` output.
 *
 * Both buckets are sorted by canonical priority (URGENT..LOW, see
 * lib/activity-priority.ts) first, then start date / title / id as a
 * deterministic tiebreak — the DB `orderBy` below already gets this mostly
 * right for free (Postgres orders a native enum by its declared ordinal,
 * and the schema declares ActivityPriority LOW..URGENT ascending, so
 * `desc` yields URGENT first), but the explicit sort here is what actually
 * guarantees it: correctness shouldn't depend on a reader recognizing that
 * enum-ordinal detail, and this is also the single source of truth
 * ResourceTimeline's per-resource-row lane order (one lane per activity,
 * most urgent on top) needs to match.
 */
export async function getResourcePlanningEvents(
  filters: ResourcePlanningEventFilters
): Promise<ResourcePlanningEventsResult> {
  const { departmentId, rangeStart, rangeEnd } = filters;
  const timelineMode = filters.timelineMode ?? UNSPECIFIED_TIMELINE_MODE;

  // Same in-scope activity set the resource rows are derived from (incl. the
  // legacy-department fallback — see buildResourcePlanningActivityWhere).
  const activities = await prisma.projectActivity.findMany({
    where: await buildResourcePlanningActivityWhere(filters),
    include: {
      assignedUsers: { select: { id: true } },
      project: { select: { id: true, title: true } },
    },
    orderBy: [{ priority: "desc" }, { [activityTimelineFields(timelineMode).start]: "asc" }],
  });

  const events: ResourceEvent[] = [];
  const unscheduled: ResourceEvent[] = [];
  const assignedUserIds = new Set<string>();

  // Resource Planning is always scoped to exactly one department (this
  // function's own `departmentId` filter), so one small map covers every
  // activity here — including legacy departmentId:null rows, which the
  // resolver already folds into this same department when it's the app's
  // default legacy department (matching departmentWhere's own fallback above).
  const statusDisplayConfigs = await getActivityStatusDisplayConfigsForDepartments([departmentId]);

  for (const a of activities) {
    // Mode-resolved dates (lib/timeline-mode.ts): Actual keeps the
    // single-side fallback exactly as before; Expected requires BOTH
    // Expected dates and never falls back to Actual. Everything below —
    // unscheduled bucketing, the range-overlap filter, sorting, and
    // (client-side) lanes/overlaps/utilization — reads only these.
    const { start, end, isFallbackDate } = resolveResourcePlanningActivityDates(a, timelineMode);
    const activityAssignedUserIds = a.assignedUsers.map((u) => u.id);
    for (const id of activityAssignedUserIds) assignedUserIds.add(id);
    const statusDisplay = resolveActivityStatusDisplay(statusDisplayConfigs, a.departmentId, a.status);
    const base = {
      id: a.id,
      title: a.title,
      projectId: a.project?.id ?? null,
      projectTitle: a.project?.title ?? null,
      status: a.status,
      statusLabel: statusDisplay.label,
      statusColor: statusDisplay.color,
      priority: a.priority,
      isDayToDayTask: a.isDayToDayTask,
      isExtraRequirement: a.isExtraRequirement,
      assignedUserIds: activityAssignedUserIds,
      updatedAt: a.updatedAt.toISOString(),
    };

    // No assignee at all -> there is no resource row it could ever render
    // into, structurally the same reason a date-less activity can't be
    // placed on the grid either. Always surfaced (not range-filtered),
    // same as the no-dates case below.
    if (activityAssignedUserIds.length === 0) {
      unscheduled.push({ ...base, start: start?.toISOString() ?? null, end: end?.toISOString() ?? null, isFallbackDate: false, unscheduledReason: "no-assignee" });
      continue;
    }

    if (!start || !end) {
      unscheduled.push({ ...base, start: null, end: null, isFallbackDate: false, unscheduledReason: timelineMode === "expected" ? "no-expected-dates" : "no-dates" });
      continue;
    }

    if (end < rangeStart || start > rangeEnd) continue; // outside the selected window — dropped, not shown anywhere

    events.push({
      ...base,
      start: start.toISOString(),
      end: end.toISOString(),
      // True when only one of startDate/dueDate was actually set — the
      // other side is a single-day fallback, not a real range. Always
      // false in Expected mode (no fallback exists there).
      isFallbackDate,
      unscheduledReason: null,
    });
  }

  const byPriorityThenTitle = (a: ResourceEvent, b: ResourceEvent) =>
    comparePriorityDesc(a.priority, b.priority) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);

  events.sort(
    (a, b) =>
      comparePriorityDesc(a.priority, b.priority) ||
      new Date(a.start!).getTime() - new Date(b.start!).getTime() ||
      a.title.localeCompare(b.title) ||
      a.id.localeCompare(b.id)
  );
  unscheduled.sort(byPriorityThenTitle);

  return { events, unscheduled, assignedUserIds: Array.from(assignedUserIds) };
}

export interface ResourcePlanningDataFilters {
  /** Always required — Resource Planning operates on exactly one resolved department; the caller (the page) resolves which one before calling this. */
  departmentId: string;
  subDepartmentId?: string | null;
  projectId?: string | null;
  status?: ActivityStatus | null;
  priority?: ActivityPriority | null;
  rangeStart: Date;
  rangeEnd: Date;
  timelineMode?: TimelineMode;
  /** "Show eligible users" — see getResourcePlanningResources. Default false (participants only). */
  includeEligible?: boolean;
}

export type ResourcePlanningDataResult =
  | { denied: true }
  | { denied: false; resources: ResourcePlanningResource[]; events: ResourceEvent[]; unscheduled: ResourceEvent[]; outOfOffice: OutOfOfficeEntryDto[] };

/**
 * The single entry point the page (and tests) call — resolves the
 * resourcePlanning.view scope check for the requested department, then
 * events and resources for it. Rows are only active Department members who
 * own/are assigned to an in-scope Activity (plus eligible members with the
 * toggle on) — an assignee who is not a member has no row. Returns
 * `{ denied: true }` rather than throwing so callers can render a clean
 * access-denied state.
 */
export async function getResourcePlanningData(
  viewer: { userId: string; role: Role; customRoleId?: string | null },
  filters: ResourcePlanningDataFilters
): Promise<ResourcePlanningDataResult> {
  const scope = await buildResourcePlanningWhere(viewer.userId, viewer.role, filters.departmentId);
  if ("denied" in scope) return { denied: true };

  const { events, unscheduled } = await getResourcePlanningEvents({
    departmentId: filters.departmentId,
    subDepartmentId: filters.subDepartmentId,
    projectId: filters.projectId,
    status: filters.status,
    priority: filters.priority,
    rangeStart: filters.rangeStart,
    rangeEnd: filters.rangeEnd,
    timelineMode: filters.timelineMode,
  });

  // Rows = active members of the Department who own/are assigned to an
  // Activity of the same scoped dataset (plus eligible members when the toggle
  // is on). Work assigned only to non-members has no row.
  const resources = await getResourcePlanningResources({
    departmentId: filters.departmentId,
    subDepartmentId: filters.subDepartmentId,
    projectId: filters.projectId,
    status: filters.status,
    priority: filters.priority,
  }, { includeEligible: filters.includeEligible, outOfOfficeRange: { rangeStart: filters.rangeStart, rangeEnd: filters.rangeEnd } });

  // Out of Office entries of the visible rows in the visible window — the
  // same dates in both timeline modes; notes only for the entry's own user
  // and Administrators (out-of-office-service).
  const outOfOffice = await getOutOfOfficeForUsers({ userId: viewer.userId, role: viewer.role }, resources.map((r) => r.id), filters.rangeStart, filters.rangeEnd);

  return { denied: false, resources, events, unscheduled, outOfOffice };
}
