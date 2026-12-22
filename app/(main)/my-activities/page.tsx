import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ActivityStatus } from "@prisma/client";
import { CheckSquare, Plus } from "lucide-react";
import { ActivityList, type SerializedActivity } from "@/components/activities/activity-list";
import { ActivityListLiveRefresh } from "@/components/activities/activity-list-live-refresh";
import { ViewToggle } from "@/components/ui/view-toggle";
import { getActivityTerminalConfigsForDepartments, resolveActivityTerminal } from "@/lib/status-terminal";
import { getActivityStatusDisplayConfigsForDepartments, resolveActivityStatusDisplay } from "@/lib/services/activity-status-config";
import { isActivityOverdue } from "@/lib/overdue";
import { computeActivityFinancials } from "@/lib/services/project-financials-service";
import { restrictedProjectActivityIds, RESTRICTED_PROJECT_TITLE, viewableActivityReadWhere } from "@/lib/services/pm-visibility-service";

interface SearchParams { status?: string }

export default async function MyActivitiesPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  // Module/page visibility — same GLOBAL-grant-OR-qualifying-active-
  // department-grant union sidebar.tsx's own "Activities" link already
  // uses (getNavVisibilityFlags). This page's own data query below is
  // entirely assignedUsers-based (never department-scoped), so a user with
  // ONLY a department-level activity.view grant (no global one) can
  // legitimately be assigned an activity and must not be redirected away
  // from seeing it — a plain global-only hasPermission check here
  // previously did exactly that.
  const navFlags = await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId);
  // canViewActivityLists also admits a user whose only Activity access is
  // read-only ownership of a manual Activity (owner-approved 2026-12-22).
  if (!navFlags.canViewActivityLists) redirect("/dashboard");

  const canCreate = navFlags.canCreateActivities;

  const params = await searchParams;
  // Assigned to me (unchanged) OR owned by me — an owned Activity only when
  // it is READABLE (read scope: operational ∪ grants ∪ Creator ∪ manual
  // Activity ownership), so a request-origin Activity's Owner sees it only
  // through their existing access.
  const readScope = await viewableActivityReadWhere(session.user.id, session.user.role);
  const where: any = {
    OR: [{ assignedUsers: { some: { id: session.user.id } } }, { AND: [{ ownerId: session.user.id }, readScope] }],
  };

  const validStatuses = Object.values(ActivityStatus) as string[];
  if (params.status && validStatuses.includes(params.status)) {
    where.status = params.status as ActivityStatus;
  }

  const activities = await prisma.projectActivity.findMany({
    where,
    orderBy: { createdAt: "desc" },
    include: {
      project: { select: { id: true, title: true } },
      department: { select: { id: true, name: true } },
      implementationWorkspaces: { select: { departmentId: true, department: { select: { name: true, isActive: true, company: { select: { name: true } } } } }, orderBy: { department: { name: "asc" } } },
      assignedUsers: { select: { id: true, name: true, email: true, image: true } },
      // Preview-only relations — see app/(main)/activities/page.tsx's
      // identical addition for the full rationale.
      owner: { select: { id: true, name: true, email: true } },
      taskType: { select: { id: true, name: true } },
      taskSubType: { select: { id: true, name: true } },
    },
  });

  const activityDepartmentIds = activities.map((a) => a.departmentId).filter((id): id is string => !!id);
  const terminalConfigs = await getActivityTerminalConfigsForDepartments(activityDepartmentIds);
  const statusDisplayConfigs = await getActivityStatusDisplayConfigsForDepartments(activityDepartmentIds);
  const now = new Date();
  // A parent Project the viewer cannot read is shown as a neutral placeholder
  // (same rule as All Activities) — owning an Activity never reveals its Project.
  const restrictedProjectIds = await restrictedProjectActivityIds(session.user.id, session.user.role, activities);

  const serializedActivities: SerializedActivity[] = activities.map((a) => {
    const { estimatedCost, actualCost } = computeActivityFinancials(a);
    return {
      id: a.id,
      title: a.title,
      status: a.status,
      statusLabel: resolveActivityStatusDisplay(statusDisplayConfigs, a.departmentId, a.status).label,
      statusColor: resolveActivityStatusDisplay(statusDisplayConfigs, a.departmentId, a.status).color,
      priority: a.priority,
      isCompleted: a.isCompleted,
      startDate: a.startDate?.toISOString() ?? null,
      dueDate: a.dueDate?.toISOString() ?? null,
      progress: a.progress /* stored historical snapshot — see lib/services/global-lifecycle-config.ts */,
      createdAt: a.createdAt.toISOString(),
      overdue: isActivityOverdue(a.dueDate, resolveActivityTerminal(terminalConfigs, a.departmentId, a.status), now),
      project: a.project && restrictedProjectIds.has(a.id) ? { id: a.project.id, title: RESTRICTED_PROJECT_TITLE, restricted: true } : a.project,
      department: a.department,
      implementationWorkspaces: a.implementationWorkspaces,
      assignedUsers: a.assignedUsers.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        image: u.image,
      })),
      description: a.description,
      owner: a.owner,
      expectedStartDate: a.expectedStartDate?.toISOString() ?? null,
      expectedFinishDate: a.expectedFinishDate?.toISOString() ?? null,
      expectedDays: a.expectedDays,
      actualDays: a.actualDays,
      isExtraRequirement: a.isExtraRequirement,
      isDayToDayTask: a.isDayToDayTask,
      taskType: a.taskType,
      taskSubType: a.taskSubType,
      taskSubTypeCost: a.taskSubTypeCost !== null ? Number(a.taskSubTypeCost) : null,
      estimatedCost: a.taskSubTypeCost !== null && a.expectedDays !== null ? Number(estimatedCost) : null,
      actualCost: a.taskSubTypeCost !== null && a.actualDays !== null ? Number(actualCost) : null,
    };
  });

  return (
    <div className="space-y-6">
      <ActivityListLiveRefresh />
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">My Activities</h1>
          <p className="text-muted-foreground mt-1">Activities assigned to you or owned by you</p>
        </div>
        <div className="flex items-center gap-2">
          <ViewToggle defaultView="list" />
          {canCreate && (
            <Button asChild>
              <Link href="/activities/new">
                <Plus className="h-4 w-4 mr-2" />
                New Activity
              </Link>
            </Button>
          )}
        </div>
      </div>

      {serializedActivities.length === 0 ? (
        <div className="text-center py-20">
          <CheckSquare className="h-12 w-12 text-muted-foreground mx-auto mb-4" />
          <p className="text-muted-foreground">No activities assigned to or owned by you.</p>
        </div>
      ) : (
        <ActivityList activities={serializedActivities} defaultView="list" expectedDateSortable={false} />
      )}
    </div>
  );
}
