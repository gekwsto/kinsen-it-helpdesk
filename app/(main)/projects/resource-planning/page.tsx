import { formatDateOnly } from "@/lib/utils";
import { getGrantResourcePlanningDepartmentIds } from "@/lib/services/resource-planning-service";
import { viewableProjectReadWhere } from "@/lib/services/pm-visibility-service";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getAccessibleDepartmentSummaries, hasEffectiveEntityPermission, hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { getModuleWorkspace } from "@/lib/services/workspace-service";
import { getResourcePlanningData } from "@/lib/services/resource-planning-service";
import { DEPARTMENT_ROLE_LABELS, GLOBAL_ROLE_LABELS } from "@/lib/services/department-role-translation";
import { redirect } from "next/navigation";
import { CalendarRange, ShieldOff, Building2 } from "lucide-react";
import { ActivityStatus, ActivityPriority } from "@prisma/client";
import { shiftDateOnly, toDateOnlyIso } from "@/lib/date-only";
import { ResourcePlanningFilters } from "@/components/resource-planning/resource-planning-filters";
import { canonicalQuery } from "@/lib/canonical-query";
import { getActivityPriorityConfigsForDepartments, buildPriorityFilterOptions } from "@/lib/priority-config";
import { ResourcePlanningToolbar, type ResourcePlanningView } from "@/components/resource-planning/resource-planning-toolbar";
import { ResourceTimeline, type ResourceRow } from "@/components/resource-planning/resource-timeline";
import { UnscheduledPanel } from "@/components/resource-planning/unscheduled-panel";
import { StatusLegend } from "@/components/gantt/status-legend";
import { RESOURCE_PLANNING_CLASSIFICATIONS } from "@/lib/resource-planning-classification";
import { OUT_OF_OFFICE_DISPLAY } from "@/lib/out-of-office-display";
import { getDepartmentActivityStatusRows } from "@/lib/services/activity-status-config";
import { parseTimelineMode } from "@/lib/timeline-mode";

interface SearchParams {
  departmentId?: string;
  subDepartmentId?: string;
  projectId?: string;
  status?: string;
  priority?: string;
  view?: string;
  from?: string;
  /** Expected (default) / Actual timeline — see lib/timeline-mode.ts. */
  timeline?: string;
  /** "Show eligible users": "1" adds active assignment-eligible users (participants only by default). */
  eligible?: string;
}

/** v1, count-based (no hours/estimate field exists on ProjectActivity — see the architecture plan). Thresholds are approximate and labeled as such in the UI, never shown as fake precision. */
function utilizationFor(count: number): { count: number; label: string; className: string } {
  if (count === 0) return { count, label: "Idle", className: "bg-muted text-muted-foreground" };
  if (count <= 2) return { count, label: "Low", className: "bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400" };
  if (count <= 5) return { count, label: "Normal", className: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400" };
  if (count <= 8) return { count, label: "High", className: "bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400" };
  return { count, label: "Overloaded", className: "bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400" };
}

export default async function ResourcePlanningPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  // Module/page visibility — same GLOBAL-grant-OR-qualifying-active-
  // department-grant union used elsewhere (getNavVisibilityFlags/
  // hasEffectiveModulePermission); a plain global-only hasPermission check
  // here previously redirected a department-only grantee (e.g. a
  // DEPARTMENT_ADMIN with resourcePlanning.view via their membership, no
  // global grant) straight to the dashboard before ever reaching the
  // accessibleDepartments check below, which already correctly resolves
  // department-scoped access on its own — this fix only removes that
  // redundant, wrongly-restrictive earlier gate.
  const canView = await hasEffectiveModulePermission(session.user.id, session.user.role, session.user.customRoleId, "resourcePlanning.view");
  if (!canView) redirect("/dashboard");

  const params = await searchParams;

  const operationalDepartments = await getAccessibleDepartmentSummaries(session.user.id, session.user.role, "resourcePlanning.view");
  // + boards reachable only through a read-only Activity visibility grant
  // (resourcePlanning.view itself is still required — checked above).
  const grantDepartmentIds = await getGrantResourcePlanningDepartmentIds(session.user.id, session.user.role, operationalDepartments.map((d) => d.id));
  const grantDepartments = grantDepartmentIds.length
    ? await prisma.department.findMany({ where: { id: { in: grantDepartmentIds }, isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } })
    : [];
  const accessibleDepartments = [...operationalDepartments, ...grantDepartments].sort((a, b) => a.name.localeCompare(b.name));

  if (accessibleDepartments.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <ShieldOff className="h-12 w-12 text-muted-foreground" />
        <h1 className="text-xl font-semibold">No accessible department</h1>
        <p className="text-muted-foreground text-sm max-w-sm">
          You don&apos;t have resource planning access in any department yet.
        </p>
      </div>
    );
  }

  let departmentId = params.departmentId;
  if (departmentId && !accessibleDepartments.some((d) => d.id === departmentId)) {
    departmentId = undefined; // out-of-scope id in the URL — fall through to a safe default below
  }
  if (!departmentId) {
    const activeWorkspace = await getModuleWorkspace(session.user.id, session.user.role, "resourcePlanning.view");
    departmentId =
      (activeWorkspace.departmentId && accessibleDepartments.some((d) => d.id === activeWorkspace.departmentId)
        ? activeWorkspace.departmentId
        : undefined) ?? (operationalDepartments[0] ?? accessibleDepartments[0]).id;
  }

  const subDepartmentId = params.subDepartmentId || undefined;
  // Default OFF: rows are active department members who own / are assigned to an
  // in-scope Activity; ON adds eligible active members (getResourcePlanningResources).
  const showEligible = params.eligible === "1";
  const projectId = params.projectId || undefined;
  const status =
    params.status && (Object.values(ActivityStatus) as string[]).includes(params.status)
      ? (params.status as ActivityStatus)
      : undefined;
  const priority =
    params.priority && (Object.values(ActivityPriority) as string[]).includes(params.priority)
      ? (params.priority as ActivityPriority)
      : undefined;

  // URL-driven view/date range (architecture plan Decision #2) — Prev/Next/
  // Today/view-toggle in ResourcePlanningToolbar all push `view`/`from` and
  // land back here, causing a fresh server-side range computation + fetch.
  const view: ResourcePlanningView = params.view === "month" ? "month" : "week";
  // Which activity dates place, range-filter, lane and count events (server
  // side, in getResourcePlanningEvents). Actual = pre-existing behaviour.
  const timelineMode = parseTimelineMode(params.timeline);
  // Computed on UTC calendar dates (lib/date-only.ts — how every scheduling
  // date is stored), so the selected week/month, and therefore which events
  // are placed, lane-stacked and counted, never depends on the server's
  // time zone or DST. Same shapes as before: week = Monday 00:00 … Sunday
  // 00:00; month = 1st 00:00 … last day 23:59:59.999.
  const parsedFrom = params.from ? new Date(params.from) : null;
  const anchor = new Date(toDateOnlyIso(parsedFrom && !Number.isNaN(parsedFrom.getTime()) ? parsedFrom : new Date()));
  const rangeStart =
    view === "week"
      ? new Date(shiftDateOnly(anchor, -((anchor.getUTCDay() + 6) % 7)))
      : new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
  const rangeEnd =
    view === "week"
      ? new Date(shiftDateOnly(rangeStart, 6))
      : new Date(Date.UTC(rangeStart.getUTCFullYear(), rangeStart.getUTCMonth() + 1, 1) - 1);
  const utcLabel = (d: Date, opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...opts }).format(d);
  const rangeLabel =
    view === "week"
      ? `${formatDateOnly(rangeStart)} – ${formatDateOnly(rangeEnd)}`
      : utcLabel(rangeStart, { month: "long", year: "numeric" });

  const [result, projects, canEdit, priorityConfigs] = await Promise.all([
    getResourcePlanningData(
      { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId },
      { departmentId, subDepartmentId, projectId, status, priority, rangeStart, rangeEnd, timelineMode, includeEligible: showEligible }
    ),
    prisma.project.findMany({ where: { departmentId }, select: { id: true, title: true }, orderBy: { title: "asc" } }),
    // resourcePlanning.view never implies edit — this is the same
    // hasEffectiveEntityPermission(..., "activity.edit") check PATCH /api/activities/[id]
    // itself re-validates, computed once for the single resolved department
    // this page always operates on.
    hasEffectiveEntityPermission(session.user.id, session.user.role, session.user.customRoleId, departmentId, "activity.edit"),
    // Same scoped priority source (ActivityPriorityConfig) Project Gantt's
    // own Priority filter reads (lib/priority-config.ts) — no separate
    // hardcoded canonical-order constant here anymore.
    getActivityPriorityConfigsForDepartments([departmentId]),
  ]);
  const priorityOptions = buildPriorityFilterOptions(priorityConfigs, departmentId);
  // This department's own real Activity Status rows — the same table/
  // resolver Activity List/Grid/Gantt read (lib/services/activity-status-config.ts);
  // here they feed the status FILTER only — Resource Planning bars are colored
  // by classification (lib/resource-planning-classification.ts). Only ENABLED rows are offered
  // for filtering/selecting; a disabled status's historical activities are
  // still shown normally on the timeline itself, just not selectable here.
  const activityStatusRows = await getDepartmentActivityStatusRows(departmentId);
  const enabledStatusOptions = activityStatusRows.filter((r) => r.isEnabled).map((r) => ({ value: r.status, label: r.label }));

  if (result.denied) redirect("/dashboard");
  // Read-only grant board: never editable; Project filter offers only
  // Projects the viewer can read that have an Activity on this board.
  const readOnlyGrant = !!result.readOnlyGrant;
  const effectiveCanEdit = canEdit && !readOnlyGrant;
  let projectOptions = projects;
  if (readOnlyGrant) {
    const boardProjectIds = [...new Set([...result.events, ...result.unscheduled].map((e) => e.projectId).filter((id): id is string => !!id))];
    projectOptions = boardProjectIds.length
      ? await prisma.project.findMany({ where: { AND: [{ id: { in: boardProjectIds } }, await viewableProjectReadWhere(session.user.id, session.user.role)] }, select: { id: true, title: true }, orderBy: { title: "asc" } })
      : [];
  }

  const { resources, events, unscheduled, outOfOffice } = result;
  const resourceIds = resources.map((r) => r.id);

  // Department-role label per resource — from the DepartmentMembership every
  // row now has (rows are department members only); the global Role label
  // remains only as a defensive fallback.
  const [memberships, usersWithoutMembership] = await Promise.all([
    resourceIds.length > 0
      ? prisma.departmentMembership.findMany({
          where: { departmentId, userId: { in: resourceIds }, isActive: true },
          select: { userId: true, role: true, customRole: { select: { name: true } } },
        })
      : Promise.resolve([]),
    resourceIds.length > 0 ? prisma.user.findMany({ where: { id: { in: resourceIds } }, select: { id: true, role: true } }) : Promise.resolve([]),
  ]);
  const membershipByUserId = new Map(memberships.map((m) => [m.userId, m]));
  const globalRoleByUserId = new Map(usersWithoutMembership.map((u) => [u.id, u.role]));

  const rangeEvents = events; // already the current-window events per getResourcePlanningData

  const resourceRows: ResourceRow[] = resources.map((r) => {
    const membership = membershipByUserId.get(r.id);
    const roleLabel = membership
      ? (membership.customRole?.name ?? DEPARTMENT_ROLE_LABELS[membership.role])
      : (GLOBAL_ROLE_LABELS[globalRoleByUserId.get(r.id)!] ?? "—");
    // Utilization = Activities this user OWNS in the visible range (Owner-based board; Related Users count for nothing).
    const count = rangeEvents.filter((e) => e.ownerId === r.id).length;
    return { ...r, roleLabel, utilization: utilizationFor(count) };
  });

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
          <CalendarRange className="h-5 w-5 text-primary" />
        </div>
        <div>
          <h1 className="text-2xl font-bold">Resource Planning</h1>
          <p className="text-muted-foreground mt-0.5">
            Plan department resources across projects and activities.
          </p>
          {readOnlyGrant && (
            <p data-testid="rp-read-only-grant" className="text-xs text-muted-foreground mt-1">
              Read-only view: only Activities covered by your Project Management visibility grants are shown.
            </p>
          )}
        </div>
      </div>

      {/* Two-region planning board: [filters + unscheduled rail] [main timeline].
          ResourcePlanningFilters owns the entire lg+ rail (Filters card +
          Unscheduled card stacked, see that component) as well as the
          below-lg "Filters" button/dialog, so this row only ever has to
          place it once. The main column is flex-1/min-w-0 so the timeline
          takes all remaining width — no right-hand rail reserved for it
          anymore. */}
      <div className="flex flex-col lg:flex-row gap-4 items-start">
        <ResourcePlanningFilters
          departments={accessibleDepartments}
          selectedDepartmentId={departmentId}
          projects={projectOptions}
          selectedProjectId={projectId}
          selectedStatus={status}
          selectedPriority={priority}
          priorityOptions={priorityOptions}
          statusOptions={enabledStatusOptions}
          unscheduled={unscheduled}
          resources={resources}
          timelineMode={timelineMode}
          showEligible={showEligible}
          renderedQuery={canonicalQuery(params as Record<string, string | string[] | undefined>)}
        />

        <div className="flex-1 min-w-0 w-full space-y-3">
          <ResourcePlanningToolbar view={view} rangeStart={rangeStart.toISOString().slice(0, 10)} rangeLabel={rangeLabel} timelineMode={timelineMode} />

          {/* Bar colors on this board are by classification (both timeline modes), not status; Out of Office last. */}
          <div data-testid="rp-classification-legend" aria-label="Bar colors">
            <StatusLegend
              entries={[
                ...RESOURCE_PLANNING_CLASSIFICATIONS.map((c) => ({ key: c.key, label: c.label, color: c.color })),
                { key: OUT_OF_OFFICE_DISPLAY.key, label: OUT_OF_OFFICE_DISPLAY.label, color: OUT_OF_OFFICE_DISPLAY.color },
              ]}
            />
          </div>

          {resourceRows.length === 0 ? (
            <div data-testid="resource-planning-empty" className="flex flex-col items-center justify-center gap-3 rounded-lg border py-16 text-center text-muted-foreground">
              <Building2 className="h-8 w-8" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">{showEligible ? "No eligible users found" : "No Activity Owners found"}</p>
                <p className="text-sm">
                  {showEligible
                    ? "No eligible department members match the current filters."
                    : "No active department members own Activities matching the current filters. Activities without an Owner appear under Unscheduled."}
                </p>
              </div>
            </div>
          ) : (
            <ResourceTimeline
              resources={resourceRows}
              events={rangeEvents}
              outOfOffice={outOfOffice}
              rangeStart={rangeStart}
              rangeEnd={rangeEnd}
              view={view}
              // Same activity.edit check in both modes; a drag writes only the
              // selected mode's own date fields (buildSchedulingPatch).
              canEdit={effectiveCanEdit}
              timelineMode={timelineMode}
            />
          )}

          {/* Below lg, Unscheduled isn't part of the (hidden) rail — shown
              here instead, stacked below the timeline. */}
          <div className="lg:hidden">
            <UnscheduledPanel unscheduled={unscheduled} resources={resources} timelineMode={timelineMode} />
          </div>
        </div>
      </div>
    </div>
  );
}
