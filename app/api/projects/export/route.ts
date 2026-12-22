import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { getModuleWorkspace } from "@/lib/services/workspace-service";
import { getNavVisibilityFlags } from "@/lib/services/department-scope-service";
import { buildProjectListQuery, type ProjectListFilterParams } from "@/lib/services/project-query-service";
import { getProjectTerminalConfigsForDepartments, resolveProjectTerminal } from "@/lib/status-terminal";
import { isProjectOverdue } from "@/lib/overdue";
import { buildProjectsListWorkbook, type ProjectExportRow } from "@/lib/services/project-export-service";
import { getFacilitiesServicesDepartmentId } from "@/lib/services/project-facilities-service";
import { getFacilitiesImportanceGroupCounts, computeFacilitiesScorePercent } from "@/lib/services/project-scoring-service";
import { formatScorePercent, getImportanceScoreFraction } from "@/lib/project-scoring-shared";
import { getViewableActivityWhere } from "@/lib/services/project-activity-visibility-service";
import { getEffectivePmVisibility, hasAnyProjectVisibility } from "@/lib/services/pm-visibility-service";

/**
 * "Export to Excel" for the All Projects list — intentionally re-reads the
 * SAME `?search=/?status=/?sortBy=/...` query params the list page
 * (app/(main)/projects/page.tsx) reads, resolves the SAME effectiveDepartmentId
 * (only an explicit `?departmentId=` — never the header's active department —
 * validated the exact same way), and calls the SAME buildProjectListQuery — so this can never
 * show a different set of Projects than what the triggering page's current
 * filters show on screen. No `skip`/`take`: every authorized, matching row
 * is exported, never just the current page.
 */
export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const navFlags = await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId);
  // Same gate as the All Projects page; the shared list builder below
  // decides the actual rows (or 403 when there is no Project read access).
  if (!navFlags.canViewProjectLists) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const searchParams = request.nextUrl.searchParams;
  const params: ProjectListFilterParams & { departmentId?: string } = {
    sortBy: searchParams.get("sortBy") ?? undefined,
    sortOrder: searchParams.get("sortOrder") ?? undefined,
    search: searchParams.get("search") ?? undefined,
    status: searchParams.get("status") ?? undefined,
    statusId: searchParams.get("statusId") ?? undefined,
    statusGroup: searchParams.get("statusGroup") ?? undefined,
    overdue: searchParams.get("overdue") ?? undefined,
    priority: searchParams.get("priority") ?? undefined,
    origin: searchParams.get("origin") ?? undefined,
    ownerId: searchParams.get("ownerId") ?? undefined,
    memberId: searchParams.get("memberId") ?? undefined,
    requesterId: searchParams.get("requesterId") ?? undefined,
    subDepartmentId: searchParams.get("subDepartmentId") ?? undefined,
    belongsToDepartmentId: searchParams.get("belongsToDepartmentId") ?? undefined,
    startDateAfter: searchParams.get("startDateAfter") ?? undefined,
    startDateBefore: searchParams.get("startDateBefore") ?? undefined,
    dueDateAfter: searchParams.get("dueDateAfter") ?? undefined,
    dueDateBefore: searchParams.get("dueDateBefore") ?? undefined,
    createdAfter: searchParams.get("createdAfter") ?? undefined,
    createdBefore: searchParams.get("createdBefore") ?? undefined,
    expectedStartDateAfter: searchParams.get("expectedStartDateAfter") ?? undefined,
    expectedStartDateBefore: searchParams.get("expectedStartDateBefore") ?? undefined,
    expectedFinishDateAfter: searchParams.get("expectedFinishDateAfter") ?? undefined,
    expectedFinishDateBefore: searchParams.get("expectedFinishDateBefore") ?? undefined,
    actualDateStatus: searchParams.get("actualDateStatus") ?? undefined,
    expectedDateStatus: searchParams.get("expectedDateStatus") ?? undefined,
    hasActivities: searchParams.get("hasActivities") ?? undefined,
    activityStatus: searchParams.get("activityStatus") ?? undefined,
    activityOverdue: searchParams.get("activityOverdue") ?? undefined,
    departmentId: searchParams.get("departmentId") ?? undefined,
  };

  // Same gate and scope as the page: the header's active department only
  // matters for "no department access at all", never for scoping. Skipped,
  // exactly like the page, for a user whose access is personal record-level
  // only (canViewProjectLists without canViewProjects) — the builder below
  // still decides every row.
  const activeWorkspace = await getModuleWorkspace(session.user.id, session.user.role, "project.view");
  if (navFlags.canViewProjects && !activeWorkspace.departmentId && !activeWorkspace.isAllSelected && activeWorkspace.departments.length === 0 && !hasAnyProjectVisibility(await getEffectivePmVisibility(session.user.id, session.user.role))) {
    return NextResponse.json({ error: "No accessible department" }, { status: 403 });
  }
  const effectiveDepartmentId = params.departmentId || undefined;

  const query = await buildProjectListQuery(session.user.id, session.user.role, effectiveDepartmentId, params);
  if (query.denied) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  const { where, orderBy } = query;

  // Activity counts include only Activities this viewer may see (project-activity-visibility-service).
  const viewableActivityWhere = await getViewableActivityWhere(session.user.id, session.user.role);
  const projects = await prisma.project.findMany({
    where,
    orderBy,
    include: {
      owner: { select: { id: true, name: true } },
      statusDefinition: { select: { label: true } },
      owners: { select: { id: true, name: true } },
      department: { select: { id: true, name: true } },
      implementationWorkspaces: { select: { departmentId: true, department: { select: { name: true } } }, orderBy: { department: { name: "asc" } } },
      members: { select: { id: true, name: true } },
      // Actual requester of the originating Project Request (null for manual/historical Projects).
      projectRequest: { select: { requester: { select: { name: true } } } },
      _count: { select: { activities: { where: viewableActivityWhere } } },
    },
  });

  const terminalConfigs = await getProjectTerminalConfigsForDepartments(
    projects.map((p) => p.departmentId).filter((id): id is string => !!id)
  );
  const now = new Date();
  const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();
  // ONE grouped query for the whole export, never per-row.
  const facilitiesImportanceGroupCounts = await getFacilitiesImportanceGroupCounts();

  const rows: ProjectExportRow[] = projects.map((p) => {
    const ownerNames = new Set<string>();
    if (p.owner.name) ownerNames.add(p.owner.name);
    for (const o of p.owners) {
      if (o.name) ownerNames.add(o.name);
    }
    return {
      title: p.title,
      description: p.description,
      // The configured Project Status label (what every screen shows).
      status: p.statusDefinition.label,
      priority: p.priority,
      origin: p.projectRequestId ? "From Request" : "Manual",
      departmentName: p.department?.name ?? null,
      workspaceNames: p.implementationWorkspaces.map((w) => w.department.name),
      owners: Array.from(ownerNames),
      members: p.members.map((m) => m.name).filter((n): n is string => !!n),
      requester: p.projectRequest?.requester?.name ?? null,
      activitiesCount: p._count.activities,
      progress: p.progress,
      overdue: isProjectOverdue(p.endDate, resolveProjectTerminal(terminalConfigs, p.departmentId, p.status), now),
      expectedStartDate: p.expectedStartDate,
      expectedFinishDate: p.expectedFinishDate,
      startDate: p.startDate,
      endDate: p.endDate,
      createdAt: p.createdAt,
      facilitiesCompany: p.facilitiesCompany,
      facilitiesLocation: p.facilitiesLocation,
      facilitiesStartQuarter: p.facilitiesStartQuarter,
      facilitiesStartYear: p.facilitiesStartYear,
      facilitiesEndQuarter: p.facilitiesEndQuarter,
      facilitiesEndYear: p.facilitiesEndYear,
      facilitiesCategory: p.facilitiesCategory,
      facilitiesEstimatedCost: p.facilitiesEstimatedCost,
      facilitiesEstimatedCostNotes: p.facilitiesEstimatedCostNotes,
      facilitiesActualCost: p.facilitiesActualCost,
      facilitiesActualCostNotes: p.facilitiesActualCostNotes,
      isFacilitiesServicesWorkspace: !!facilitiesServicesDepartmentId && p.implementationWorkspaces.some((w) => w.departmentId === facilitiesServicesDepartmentId),
      facilitiesPlannedForAnnualTargets: p.facilitiesPlannedForAnnualTargets,
      facilitiesIsBigProject: p.facilitiesIsBigProject,
      facilitiesProjectImportanceOverall: p.facilitiesProjectImportanceOverall,
      facilitiesProjectScore: p.facilitiesProjectScore,
      facilitiesImportanceScoreLabel: formatScorePercent(getImportanceScoreFraction(p.facilitiesProjectImportanceOverall)),
      facilitiesScoreLabel: formatScorePercent(computeFacilitiesScorePercent(p.facilitiesProjectImportanceOverall, p.facilitiesProjectScore, facilitiesImportanceGroupCounts)),
    };
  });

  const buffer = await buildProjectsListWorkbook(rows);

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="projects-export-${now.toISOString().slice(0, 10)}.xlsx"`,
    },
  });
}
