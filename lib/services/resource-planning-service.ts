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
import { buildResourcePlanningWhere, hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { activityExtraReadWhere, activityVisibilityDepartmentIds, getEffectivePmVisibility, restrictedProjectActivityIds, RESTRICTED_PROJECT_TITLE } from "@/lib/services/pm-visibility-service";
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
  /** True when the user OWNS at least one in-scope Activity; false for a row added only by "Show eligible users" or by an Out of Office entry. */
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
  /**
   * The Activity Owner (ProjectActivity.ownerId) — the SOLE resource
   * allocation source on Resource Planning (owner-approved 2026-12-24): a bar
   * renders only on its Owner's row, utilization counts only owned
   * Activities, and a vertical drag changes the Owner. Related Users
   * (assignedUsers) play no part on this board and are never exposed here.
   * Null when the Activity has no Owner, and also nulled (with reason
   * "owner-not-on-board") when the Owner has no row on this board, so no
   * user id outside the board's own rows is ever sent to the client.
   */
  ownerId: string | null;
  /**
   * Why this landed in `unscheduled` instead of `events` — null for anything in `events`.
   *  - "no-owner": the Activity has no Owner (Related Users never schedule it).
   *  - "no-expected-dates": Expected mode only — Expected Start and/or Expected Finish missing (no Actual fallback, lib/timeline-mode.ts).
   *  - "no-dates": Actual mode — neither Start nor Due Date.
   *  - "owner-not-on-board": in range and dated, but its Owner cannot have a row on this board (not an active member of the Department / of the selected Sub-department, or an inactive user).
   */
  unscheduledReason: "no-dates" | "no-expected-dates" | "no-owner" | "owner-not-on-board" | null;
  /** Record version (updatedAt ISO) — lets the timeline tell a stale refresh from a newer committed drag (lib/timeline-reconcile.ts). */
  updatedAt?: string;
}

/**
 * Resource Planning rows — STRICT department rule (both conditions, evaluated
 * for the ONE selected department; Resource Planning never combines
 * departments):
 *   1. an ACTIVE DepartmentMembership in the selected department (active
 *      user, active membership — the canonical membership table), AND
 *   2. OWNER (ProjectActivity.ownerId) of at least one in-scope Activity of
 *      that department. Related Users (assignedUsers) never qualify a user
 *      (owner-approved 2026-12-24: Resource Planning is Owner-based).
 * Project ownership / co-ownership / responsibility, Project audience,
 * global roles (Administrator, Director, System Administrator included —
 * no bypass) and participation in OTHER departments never qualify a user on
 * their own. Participation is evaluated against the board's Activity scope
 * (buildResourcePlanningActivityWhere: implemented by this department, plus
 * the board's own project / status / priority / sub-department filters) and
 * is independent of the visible date range and the Expected/Actual mode.
 *
 * `includeEligible` ("Show eligible users", default off) additionally adds
 * the department's ACTIVE MEMBERS eligible to OWN an Activity here (the
 * unchanged Activity assignability check, activity.assignable — Project
 * assignability alone does not add a row) — even without Activities. Non-members are never added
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
  /** Read-only grant board only: the viewer's Activity visibility-grant predicate — every in-scope Activity must also match it. */
  visibilityWhere?: Prisma.ProjectActivityWhereInput | null;
}

/** The in-scope activities of a Resource Planning view — shared by events and resource rows so both always describe the same dataset. */
export async function buildResourcePlanningActivityWhere(scope: ResourcePlanningResourceScope): Promise<Prisma.ProjectActivityWhereInput> {
  const { departmentId, subDepartmentId, projectId, status, priority, visibilityWhere } = scope;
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
    ...(visibilityWhere ? { AND: [visibilityWhere] } : {}),
  };
}

export async function getResourcePlanningResources(
  scope: ResourcePlanningResourceScope,
  options: { includeEligible?: boolean; outOfOfficeRange?: { rangeStart: Date; rangeEnd: Date } } = {}
): Promise<ResourcePlanningResource[]> {
  const { departmentId, subDepartmentId } = scope;
  const activityWhere = await buildResourcePlanningActivityWhere(scope);

  const [owned, members, activityAssignable, projectAssignable] = await Promise.all([
    // Activity OWNERS only — Related Users, Project-level roles and parent Projects never qualify a row.
    prisma.projectActivity.findMany({
      where: { AND: [activityWhere, { ownerId: { not: null } }] },
      distinct: ["ownerId"],
      select: { owner: { select: { id: true, name: true, email: true, image: true, isActive: true } } },
    }),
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
  // Default rows: department membership AND Activity ownership.
  for (const { owner: p } of owned) {
    if (!p || !p.isActive || !memberIds.has(p.id)) continue;
    byId.set(p.id, { id: p.id, name: p.name, email: p.email, image: p.image, assignableFor: flagsFor(p.id), isParticipant: true });
  }
  if (options.includeEligible) {
    // Eligible ACTIVE MEMBERS only (the eligibility lists contain only active
    // users) — eligible to OWN an Activity (activity.assignable); Project
    // assignability alone is not Activity-Owner eligibility.
    for (const u of activityAssignable) {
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
  /** See ResourcePlanningResourceScope.visibilityWhere. */
  visibilityWhere?: Prisma.ProjectActivityWhereInput | null;
}

export interface ResourcePlanningEventsResult {
  events: ResourceEvent[];
  unscheduled: ResourceEvent[];
  /** Every distinct Owner id of an in-scope activity (scheduled or unscheduled). Informational only (server-side) — rows come solely from getResourcePlanningResources. */
  ownerIds: string[];
}

/**
 * ALL activities in scope (department/subdepartment/project/status/priority
 * — no Owner filter at the DB level at all), then bucketed here:
 * `unscheduled` (no Owner, OR no usable dates for the timeline mode — neither
 * can ever be placed on a resource row, so both are "always returned,
 * independent of the range," distinguished by `unscheduledReason` for the
 * UI) vs `events` (has an Owner AND usable dates AND overlaps
 * [rangeStart, rangeEnd]) vs silently dropped (has an Owner and dates, but
 * outside the range — genuinely filtered out). This IS the server-side
 * date-range filter (a plain overlap scan at one department's size).
 *
 * The Owner (ProjectActivity.ownerId) is the only allocation source;
 * Related Users (assignedUsers) are not read at all. Whether the Owner has a
 * row on this board is a resource-ROW question decided afterwards by
 * getResourcePlanningData (splitOwnerNotOnBoard): an Owner without a row
 * sends the Activity to Unscheduled ("owner-not-on-board"), never lost and
 * never placed under someone else.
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
      project: { select: { id: true, title: true } },
    },
    orderBy: [{ priority: "desc" }, { [activityTimelineFields(timelineMode).start]: "asc" }],
  });

  const events: ResourceEvent[] = [];
  const unscheduled: ResourceEvent[] = [];
  const ownerIds = new Set<string>();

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
    if (a.ownerId) ownerIds.add(a.ownerId);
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
      ownerId: a.ownerId,
      updatedAt: a.updatedAt.toISOString(),
    };

    // No Owner -> no resource row it could ever render into (Related Users
    // never place an Activity on this board). Always surfaced (not
    // range-filtered), same as the no-dates case below.
    if (!a.ownerId) {
      unscheduled.push({ ...base, start: start?.toISOString() ?? null, end: end?.toISOString() ?? null, isFallbackDate: false, unscheduledReason: "no-owner" });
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

  return { events, unscheduled, ownerIds: Array.from(ownerIds) };
}

/**
 * An in-range, dated Activity whose Owner has no row on this board (not an
 * active member of the Department / selected Sub-department, or inactive)
 * goes to Unscheduled as "owner-not-on-board" instead of silently vanishing.
 * Its ownerId is cleared so no user id outside the board's rows reaches the
 * client. Never placed under anyone else (Related Users included).
 */
function splitOwnerNotOnBoard(events: ResourceEvent[], unscheduled: ResourceEvent[], resources: ResourcePlanningResource[]) {
  const rowIds = new Set(resources.map((r) => r.id));
  const placed: ResourceEvent[] = [];
  const orphaned: ResourceEvent[] = [];
  for (const e of events) {
    if (e.ownerId && rowIds.has(e.ownerId)) placed.push(e);
    else orphaned.push({ ...e, ownerId: null, unscheduledReason: "owner-not-on-board" });
  }
  // Dateless/ownerless items keep their reason; a dateless item's Owner id is likewise hidden when off-board.
  const rest = unscheduled.map((e) => (e.ownerId && !rowIds.has(e.ownerId) ? { ...e, ownerId: null } : e));
  const all = [...rest, ...orphaned].sort((a, b) => comparePriorityDesc(a.priority, b.priority) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
  return { events: placed, unscheduled: all };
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
  /** "Show eligible users" — see getResourcePlanningResources. Default false (Activity Owners only). */
  includeEligible?: boolean;
}

export type ResourcePlanningDataResult =
  | { denied: true }
  | {
      denied: false;
      resources: ResourcePlanningResource[];
      events: ResourceEvent[];
      unscheduled: ResourceEvent[];
      outOfOffice: OutOfOfficeEntryDto[];
      /** True on a board reached only through a read-only Activity visibility grant: Activities limited to the grant, no eligible / out-of-office-only rows, never editable. */
      readOnlyGrant?: boolean;
    };

/**
 * Departments whose board the viewer may open ONLY through a read-only
 * Activity visibility grant (module permission resourcePlanning.view is
 * still required, checked by the caller). Excludes Departments they already
 * reach operationally.
 */
export async function getGrantResourcePlanningDepartmentIds(userId: string, role: Role, operationalIds: string[]): Promise<string[]> {
  const v = await getEffectivePmVisibility(userId, role);
  const have = new Set(operationalIds);
  return activityVisibilityDepartmentIds(v).filter((id) => !have.has(id));
}

/**
 * The single entry point the page (and tests) call — resolves the
 * resourcePlanning.view scope check for the requested department, then
 * events and resources for it. Rows are only active Department members who
 * OWN an in-scope Activity (plus eligible potential Owners with the toggle
 * on); an Owner without a row sends the Activity to Unscheduled. Returns
 * `{ denied: true }` rather than throwing so callers can render a clean
 * access-denied state.
 */
export async function getResourcePlanningData(
  viewer: { userId: string; role: Role; customRoleId?: string | null },
  filters: ResourcePlanningDataFilters
): Promise<ResourcePlanningDataResult> {
  const scope = await buildResourcePlanningWhere(viewer.userId, viewer.role, filters.departmentId);
  if ("denied" in scope) return getGrantResourcePlanningData(viewer, filters);

  const raw = await getResourcePlanningEvents({
    departmentId: filters.departmentId,
    subDepartmentId: filters.subDepartmentId,
    projectId: filters.projectId,
    status: filters.status,
    priority: filters.priority,
    rangeStart: filters.rangeStart,
    rangeEnd: filters.rangeEnd,
    timelineMode: filters.timelineMode,
  });

  // Rows = active members of the Department who OWN an Activity of the same
  // scoped dataset (plus eligible potential Owners when the toggle is on).
  const resources = await getResourcePlanningResources({
    departmentId: filters.departmentId,
    subDepartmentId: filters.subDepartmentId,
    projectId: filters.projectId,
    status: filters.status,
    priority: filters.priority,
  }, { includeEligible: filters.includeEligible, outOfOfficeRange: { rangeStart: filters.rangeStart, rangeEnd: filters.rangeEnd } });
  const { events, unscheduled } = splitOwnerNotOnBoard(raw.events, raw.unscheduled, resources);

  // Out of Office entries of the visible rows in the visible window — the
  // same dates in both timeline modes; notes only for the entry's own user
  // and Administrators (out-of-office-service).
  const outOfOffice = await getOutOfOfficeForUsers({ userId: viewer.userId, role: viewer.role }, resources.map((r) => r.id), filters.rangeStart, filters.rangeEnd);

  return { denied: false, resources, events, unscheduled, outOfOffice };
}

/**
 * Read-only board for a Department the viewer reaches only through an
 * Activity visibility grant (pm-visibility-service). Same events/rows
 * pipeline, with three restrictions: every Activity must match the grant;
 * rows come only from those Activities' Owners (no "eligible" or
 * out-of-office-only rows — a person never appears without an authorized
 * Activity); a Project the viewer cannot read is shown as "Restricted
 * project". Never editable (the caller forces canEdit off).
 */
async function getGrantResourcePlanningData(
  viewer: { userId: string; role: Role; customRoleId?: string | null },
  filters: ResourcePlanningDataFilters
): Promise<ResourcePlanningDataResult> {
  if (!(await hasEffectiveModulePermission(viewer.userId, viewer.role, viewer.customRoleId ?? null, "resourcePlanning.view"))) return { denied: true };
  const v = await getEffectivePmVisibility(viewer.userId, viewer.role);
  if (!activityVisibilityDepartmentIds(v).includes(filters.departmentId)) return { denied: true };
  // Grant ∪ Creator read relationships (the Department itself is still only
  // reachable here through a grant; the board's Department filter applies).
  const visibilityWhere = await activityExtraReadWhere(viewer.userId, viewer.role);
  if (!visibilityWhere) return { denied: true };

  const scope = {
    departmentId: filters.departmentId,
    subDepartmentId: filters.subDepartmentId,
    projectId: filters.projectId,
    status: filters.status,
    priority: filters.priority,
    visibilityWhere,
  };
  const raw = await getResourcePlanningEvents({ ...scope, rangeStart: filters.rangeStart, rangeEnd: filters.rangeEnd, timelineMode: filters.timelineMode });
  const resources = (await getResourcePlanningResources(scope, {})).map((r) => ({ ...r, assignableFor: [] as ResourcePlanningResource["assignableFor"] }));
  const { events, unscheduled } = splitOwnerNotOnBoard(raw.events, raw.unscheduled, resources);

  const all = [...events, ...unscheduled];
  const restricted = await restrictedProjectActivityIds(viewer.userId, viewer.role, all.map((e) => ({ id: e.id, projectId: e.projectId })));
  const mask = (e: ResourceEvent): ResourceEvent => (restricted.has(e.id) ? { ...e, projectTitle: RESTRICTED_PROJECT_TITLE } : e);

  const outOfOffice = await getOutOfOfficeForUsers({ userId: viewer.userId, role: viewer.role }, resources.map((r) => r.id), filters.rangeStart, filters.rangeEnd);
  return { denied: false, resources, events: events.map(mask), unscheduled: unscheduled.map(mask), outOfOffice, readOnlyGrant: true };
}
