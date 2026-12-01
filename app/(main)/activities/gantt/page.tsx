import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { buildActivityListWhere, getNavVisibilityFlags, hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { getActiveWorkspace } from "@/lib/services/workspace-service";
import { NoWorkspaceState, ChooseWorkspaceState } from "@/components/workspace/workspace-gate";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ArrowLeft, GanttChartSquare, ShieldOff } from "lucide-react";
import { GanttChart, GanttGroup, GanttDependency } from "@/components/gantt/gantt-chart";
import { getProgressConfigsForDepartments, resolveProgressPercentOrNull } from "@/lib/activities/activity-progress";
import { getActivityStatusDisplayConfigsForDepartments, resolveActivityStatusDisplay } from "@/lib/services/activity-status-config";
import { getFacilitiesServicesDepartmentId, formatFacilitiesQuarterLabel } from "@/lib/services/project-facilities-service";
import { participantActivityWhere } from "@/lib/services/participation-service";

interface SearchParams {
  status?: string;
  projectId?: string;
  /** Participant filter — Activity owner / assigned user, or Project owner / co-owner / responsible person. */
  userId?: string;
  departmentId?: string;
  from?: string;
  to?: string;
}

export default async function ActivityGanttPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  // Activity Gantt access = effective gantt.view AND effective
  // activity.view. gantt.view is a capability gate for the Gantt UI
  // itself, never a replacement for the underlying entity-view
  // authorization — an admin can revoke it to hide Gantt for a role while
  // that role keeps normal activity.view (list/detail) access. Department
  // DATA scoping (buildActivityListWhere below) is completely unaffected
  // by either check.
  //
  // canViewActivities is the same union canFlags.canViewActivities
  // computes for the sidebar and for app/(main)/activities/page.tsx — see
  // that page's comment for why the previous canManageProjects(role)
  // pre-gate here was wrong (global-enum-only, blind to custom roles and
  // department-scoped grants).
  const [canViewGantt, canViewActivities] = await Promise.all([
    hasEffectiveModulePermission(session.user.id, session.user.role, session.user.customRoleId, "gantt.view"),
    getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId).then((f) => f.canViewActivities),
  ]);
  if (!canViewGantt || !canViewActivities) redirect("/dashboard");

  const params = await searchParams;

  // Active workspace is the default scope (Phase 2B); an explicit
  // ?departmentId= is still honored as a one-off "explicit scoped view."
  const activeWorkspace = await getActiveWorkspace(session.user.id, session.user.role);
  const effectiveDepartmentId =
    params.departmentId ?? (activeWorkspace.isAllSelected ? undefined : activeWorkspace.departmentId);

  if (!effectiveDepartmentId && !activeWorkspace.isAllSelected) {
    return activeWorkspace.departments.length === 0 ? (
      <NoWorkspaceState />
    ) : (
      <ChooseWorkspaceState departments={activeWorkspace.departments} />
    );
  }

  // Department scoping is validated server-side here, not trusted from the
  // URL — an out-of-scope ?departmentId= renders an access-denied message
  // below rather than leaking that department's activities.
  const scope = await buildActivityListWhere(session.user.id, session.user.role, effectiveDepartmentId);
  if ("denied" in scope) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
        <ShieldOff className="h-12 w-12 text-muted-foreground" />
        <h1 className="text-xl font-semibold">Access denied</h1>
        <p className="text-muted-foreground text-sm max-w-sm">
          You don&apos;t have access to that department.
        </p>
        <Button asChild variant="outline" size="sm">
          <Link href="/activities/gantt">View my Gantt</Link>
        </Button>
      </div>
    );
  }

  const andConditions: any[] = [scope];
  if (params.status) andConditions.push({ status: params.status });
  if (params.projectId) andConditions.push({ projectId: params.projectId });
  // Participation-based (lib/services/participation-service.ts): activities the
  // user owns / is assigned to, plus every activity of a project they own,
  // co-own or are responsible for — never role- or membership-based.
  if (params.userId) andConditions.push(participantActivityWhere(params.userId));
  if (params.from || params.to) {
    andConditions.push({
      OR: [
        {
          startDate: {
            ...(params.from ? { gte: new Date(params.from) } : {}),
            ...(params.to ? { lte: new Date(params.to) } : {}),
          },
        },
        {
          dueDate: {
            ...(params.from ? { gte: new Date(params.from) } : {}),
            ...(params.to ? { lte: new Date(params.to) } : {}),
          },
        },
      ],
    });
  }
  const where: any = { AND: andConditions };

  const activities = await prisma.projectActivity.findMany({
    where,
    orderBy: { startDate: "asc" },
    include: {
      project: {
        select: {
          id: true,
          title: true,
          status: true,
          statusDefinition: { select: { id: true, label: true, color: true } },
          departmentId: true,
          startDate: true,
          endDate: true,
          updatedAt: true,
          progress: true,
          owner: { select: { id: true, name: true, image: true } },
          facilitiesStartQuarter: true,
          facilitiesStartYear: true,
          facilitiesEndQuarter: true,
          facilitiesEndYear: true,
        },
      },
      assignedUsers: { select: { id: true, name: true, image: true } },
    },
  });

  // Group by project; standalone activities get their own "group"
  const projectMap = new Map<string, GanttGroup>();
  const standaloneGroup: GanttGroup = {
    id: "standalone",
    title: "No Project",
    href: "/activities",
    status: "IN_PROGRESS",
    startDate: null,
    endDate: null,
    progress: 0,
    type: "standalone",
    children: [],
  };

  // Activity progress is derived from status (per-department configurable —
  // see lib/activities/activity-progress.ts), resolved fresh here rather
  // than trusting the possibly-stale stored column.
  const activityDepartmentIds = activities.map((a) => a.departmentId).filter((id): id is string => !!id);
  const progressConfigs = await getProgressConfigsForDepartments(activityDepartmentIds);
  const statusDisplayConfigs = await getActivityStatusDisplayConfigsForDepartments(activityDepartmentIds);
  // Facilities Services-only — id comparison, never a display-name match;
  // same rule as app/(main)/projects/gantt/page.tsx's own identical check.
  const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();

  for (const a of activities) {
    const child = {
      id: a.id,
      title: a.title,
      status: a.status,
      statusLabel: resolveActivityStatusDisplay(statusDisplayConfigs, a.departmentId, a.status).label,
      statusColor: resolveActivityStatusDisplay(statusDisplayConfigs, a.departmentId, a.status).color,
      startDate: a.isMilestone
        ? (a.dueDate?.toISOString() ?? null)
        : (a.startDate?.toISOString() ?? null),
      endDate: a.dueDate?.toISOString() ?? null,
      progress: resolveProgressPercentOrNull(progressConfigs, a.departmentId, a.status),
      href: `/activities/${a.id}`,
      priority: a.priority,
      assigneeName: a.assignedUsers[0]?.name ?? null,
      assigneeImage: a.assignedUsers[0]?.image ?? null,
      type: (a.isMilestone ? "milestone" : "activity") as "milestone" | "activity",
      // Record version — lets the chart tell a stale refresh from a newer committed drag.
      updatedAt: a.updatedAt.toISOString(),
    };

    if (!a.project) {
      standaloneGroup.children.push(child);
    } else {
      if (!projectMap.has(a.project.id)) {
        const isFacilitiesServicesWorkspace = !!facilitiesServicesDepartmentId && a.project.departmentId === facilitiesServicesDepartmentId;
        projectMap.set(a.project.id, {
          id: a.project.id,
          title: a.project.title,
          href: `/projects/${a.project.id}`,
          status: a.project.status,
          statusLabel: a.project.statusDefinition.label,
          statusColor: a.project.statusDefinition.color,
          statusFilterValue: `project-status:${a.project.statusDefinition.id}`,
          startDate: a.project.startDate?.toISOString() ?? null,
          endDate: a.project.endDate?.toISOString() ?? null,
          updatedAt: a.project.updatedAt.toISOString(),
          facilitiesStartLabel: isFacilitiesServicesWorkspace ? formatFacilitiesQuarterLabel(a.project.facilitiesStartQuarter, a.project.facilitiesStartYear) : null,
          facilitiesEndLabel: isFacilitiesServicesWorkspace ? formatFacilitiesQuarterLabel(a.project.facilitiesEndQuarter, a.project.facilitiesEndYear) : null,
          progress: a.project.progress,
          ownerName: a.project.owner.name,
          ownerImage: a.project.owner.image,
          type: "project",
          children: [],
        });
      }
      projectMap.get(a.project.id)!.children.push(child);
    }
  }

  const groups: GanttGroup[] = [
    ...projectMap.values(),
    ...(standaloneGroup.children.length > 0 ? [standaloneGroup] : []),
  ];

  const activityIds = activities.map((a) => a.id);
  const rawDeps = activityIds.length > 0
    ? await prisma.activityDependency.findMany({
        where: { OR: [{ predecessorId: { in: activityIds } }, { successorId: { in: activityIds } }] },
        select: { id: true, predecessorId: true, successorId: true, type: true },
      })
    : [];
  const dependencies: GanttDependency[] = rawDeps.map((d) => ({
    id: d.id,
    predecessorId: d.predecessorId,
    successorId:   d.successorId,
    type: d.type as GanttDependency["type"],
  }));

  const totalActivities = activities.length;

  // Drag-to-reschedule capability hint — same union rule `canView` above
  // uses, checked against activity.edit rather than a raw isAdmin(role)/
  // role===ADMIN check (the exact anti-pattern this fix removes): a
  // DEPARTMENT_ADMIN (or anyone else holding activity.edit only via a
  // DepartmentMembership) can now see the drag affordance too, not just a
  // global System Admin. This is a UI hint only — PATCH
  // /api/activities/[id] (what an actual drag ultimately calls)
  // independently re-checks activity.edit per-activity via canActOnEntity
  // and remains the real authority.
  const canEditActivities = await hasEffectiveModulePermission(session.user.id, session.user.role, session.user.customRoleId, "activity.edit");

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <Button variant="ghost" size="sm" asChild>
          <Link href="/activities">
            <ArrowLeft className="h-4 w-4 mr-1" />
            Activities
          </Link>
        </Button>
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10">
            <GanttChartSquare className="h-5 w-5 text-primary" />
          </div>
          <div>
            <h1 className="text-xl font-bold">Activity Gantt</h1>
            <p className="text-muted-foreground text-sm">
              {totalActivities} activit{totalActivities !== 1 ? "ies" : "y"} across {groups.length} group{groups.length !== 1 ? "s" : ""}
            </p>
          </div>
        </div>
      </div>

      <GanttChart
        groups={groups}
        canEdit={canEditActivities}
        dependencies={dependencies}
        activityStatusLegendEntries={
          effectiveDepartmentId
            ? Object.entries(statusDisplayConfigs[effectiveDepartmentId] ?? {})
                .sort(([, a], [, b]) => a!.sortOrder - b!.sortOrder)
                .map(([key, row]) => ({ key, label: row!.label, color: row!.color }))
            : undefined
        }
      />
    </div>
  );
}
