import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasProjectReadAccess } from "@/lib/services/pm-visibility-service";
import { partitionProjectActivities } from "@/lib/services/project-activity-visibility-service";
import { buildProjectDetailWorkbook, type ProjectDetailExportData } from "@/lib/services/project-export-service";
import { getFacilitiesServicesDepartmentId } from "@/lib/services/project-facilities-service";
import { getFacilitiesImportanceGroupCounts, computeFacilitiesScorePercent } from "@/lib/services/project-scoring-service";
import { formatScorePercent, getImportanceScoreFraction } from "@/lib/project-scoring-shared";

/**
 * "Export to Excel" for a single Project's detail page — reuses
 * hasProjectViewAccess, the EXACT same authorization check
 * app/(main)/projects/[id]/page.tsx itself uses, never a re-derived rule.
 * Three worksheets (Project Details, Financials, Activities); see
 * lib/services/project-export-service.ts for the workbook structure.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const project = await prisma.project.findUnique({
    where: { id },
    include: {
      owner: { select: { id: true, name: true } },
      statusDefinition: { select: { label: true } },
      owners: { select: { id: true, name: true } },
      audience: { select: { id: true, name: true } },
      department: { select: { id: true, name: true } },
      implementationWorkspaces: { select: { departmentId: true, department: { select: { name: true } } }, orderBy: { department: { name: "asc" } } },
      businessUnit: { select: { id: true, name: true } },
      members: { select: { id: true, name: true } },
      projectRequest: { select: { id: true, title: true } },
      activities: {
        orderBy: { createdAt: "desc" },
        include: {
          assignedUsers: { select: { id: true, name: true } },
          owner: { select: { id: true, name: true } },
          taskType: { select: { id: true, name: true } },
          taskSubType: { select: { id: true, name: true } },
        },
      },
    },
  });

  if (!project) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  // READ: operational access OR a read-only Project Management visibility grant.
    const canView = await hasProjectReadAccess(session.user.id, session.user.role, session.user.customRoleId, project);
  if (!canView) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Activity visibility: only the Activities this viewer may see are
  // exported (Activities and Financials sheets alike).
  const activityVisibility = await partitionProjectActivities(session.user.id, session.user.role, project.id, project.activities);

  const ownerNames = new Set<string>();
  if (project.owner.name) ownerNames.add(project.owner.name);
  for (const o of project.owners) {
    if (o.name) ownerNames.add(o.name);
  }

  const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();
  const isFacilitiesServicesWorkspaceForExport = !!facilitiesServicesDepartmentId && project.implementationWorkspaces.some((w) => w.departmentId === facilitiesServicesDepartmentId);
  const facilitiesScorePercentForExport = isFacilitiesServicesWorkspaceForExport
    ? computeFacilitiesScorePercent(project.facilitiesProjectImportanceOverall, project.facilitiesProjectScore, await getFacilitiesImportanceGroupCounts())
    : null;

  const data: ProjectDetailExportData = {
    title: project.title,
    description: project.description,
    // The configured Project Status label (what every screen shows).
    status: project.statusDefinition.label,
    priority: project.priority,
    origin: project.projectRequestId ? "From Request" : "Manual",
    projectRequestTitle: project.projectRequest?.title ?? null,
    departmentName: project.department?.name ?? null,
    workspaceNames: project.implementationWorkspaces.map((w) => w.department.name),
    businessUnitName: project.businessUnit?.name ?? null,
    owners: Array.from(ownerNames),
    audience: project.audience.map((a) => a.name).filter((n): n is string => !!n),
    members: project.members.map((m) => m.name).filter((n): n is string => !!n),
    expectedStartDate: project.expectedStartDate,
    expectedFinishDate: project.expectedFinishDate,
    expectedTotalInitialDays: project.expectedTotalInitialDays,
    actualTotalDays: project.actualTotalDays,
    startDate: project.startDate,
    endDate: project.endDate,
    progress: project.progress,
    createdAt: project.createdAt,
    facilitiesCompany: project.facilitiesCompany,
    facilitiesLocation: project.facilitiesLocation,
    facilitiesStartQuarter: project.facilitiesStartQuarter,
    facilitiesStartYear: project.facilitiesStartYear,
    facilitiesEndQuarter: project.facilitiesEndQuarter,
    facilitiesEndYear: project.facilitiesEndYear,
    facilitiesCategory: project.facilitiesCategory,
    facilitiesEstimatedCost: project.facilitiesEstimatedCost,
    facilitiesEstimatedCostNotes: project.facilitiesEstimatedCostNotes,
    facilitiesActualCost: project.facilitiesActualCost,
    facilitiesActualCostNotes: project.facilitiesActualCostNotes,
    isFacilitiesServicesWorkspace: isFacilitiesServicesWorkspaceForExport,
    facilitiesPlannedForAnnualTargets: project.facilitiesPlannedForAnnualTargets,
    facilitiesIsBigProject: project.facilitiesIsBigProject,
    facilitiesProjectImportanceOverall: project.facilitiesProjectImportanceOverall,
    facilitiesProjectScore: project.facilitiesProjectScore,
    facilitiesImportanceScoreLabel: formatScorePercent(getImportanceScoreFraction(project.facilitiesProjectImportanceOverall)),
    facilitiesScoreLabel: formatScorePercent(facilitiesScorePercentForExport),
    activitiesRestricted: !activityVisibility.complete,
    activities: activityVisibility.visible.map((a) => ({
      title: a.title,
      status: a.status,
      ownerName: a.owner?.name ?? null,
      relatedUsers: a.assignedUsers.map((u) => u.name).filter((n): n is string => !!n),
      taskTypeName: a.taskType?.name ?? null,
      taskSubTypeName: a.taskSubType?.name ?? null,
      taskSubTypeCost: a.taskSubTypeCost,
      expectedStartDate: a.expectedStartDate,
      expectedFinishDate: a.expectedFinishDate,
      expectedDays: a.expectedDays,
      actualDays: a.actualDays,
      progress: a.progress,
      isCompleted: a.isCompleted,
      isExtraRequirement: a.isExtraRequirement,
      isDayToDayTask: a.isDayToDayTask,
      createdAt: a.createdAt,
    })),
  };

  const buffer = await buildProjectDetailWorkbook(data);

  const safeTitle = project.title.replace(/[^a-z0-9]+/gi, "-").slice(0, 60);
  return new NextResponse(buffer, {
    status: 200,
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="project-${safeTitle}-export.xlsx"`,
    },
  });
}
