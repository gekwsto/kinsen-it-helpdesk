import { resolveProjectStatusWrite } from "@/lib/services/project-status-service";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";
import { NextRequest, NextResponse } from "next/server";
import { initializeProjectWorkspaces, auditActorFor, WorkspaceRuleError } from "@/lib/services/workspace-assignment-service";
import { prisma } from "@/lib/prisma";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { ProjectParentError, invalidCreationParent, isParentForeignKeyViolation, lockParentForCreationInTx, logProjectParentAssociation, parseCreationParentId } from "@/lib/services/project-parent-service";
import { buildProjectListWhere, getNavVisibilityFlags, hasEffectiveModulePermission } from "@/lib/services/department-scope-service";
import { hasProjectReadAccess } from "@/lib/services/pm-visibility-service";
import { userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { resolveActiveDepartmentMemberIds } from "@/lib/services/department-membership-service";
import { buildManualProjectOwnerReadWhere, resolveProjectAudienceOrganizationalIds, resolveSystemWideActiveUserIds } from "@/lib/services/project-audience-service";
import { validateSubDepartmentInDepartment } from "@/lib/services/sub-department-service";
import { createProjectSchema, createProjectMemberEligibilitySchema, facilitiesProjectFieldsSchema } from "@/lib/validations";
import { publishProjectListInvalidation } from "@/lib/realtime/project-list-invalidation";
import { resolveProjectDuration } from "@/lib/project-duration";
import {
  getFacilitiesServicesDepartmentId,
  hasFacilitiesFieldsPresent,
  resolveFacilitiesWrite,
  facilitiesResolutionErrorMessage,
  type ResolvedFacilitiesWrite,
} from "@/lib/services/project-facilities-service";
import { getViewableActivityWhere } from "@/lib/services/project-activity-visibility-service";

// The DB integrity trigger (project_status_definition_sync) rejected a
// status write — only reachable on a race with a concurrent status remap /
// deactivation (the shared resolver validates everything first).
function projectStatusTriggerRejection(error: any) {
  const msg = String(error?.message ?? "");
  if (msg.includes("project_status_mismatch")) return NextResponse.json({ error: "The selected Project Status changed meanwhile — reload and try again.", code: "status_conflict" }, { status: 409 });
  if (msg.includes("project_status_no_active_definition")) return NextResponse.json({ error: "No active Project Status represents the requested state.", code: "inactive_status" }, { status: 409 });
  return null;
}

export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const { searchParams } = new URL(req.url);

    const page = parseInt(searchParams.get("page") ?? "1");
    const limit = parseInt(searchParams.get("limit") ?? "20");
    const search = searchParams.get("search") ?? "";
    const status = searchParams.get("status");
    const departmentId = searchParams.get("departmentId");
    const subDepartmentId = searchParams.get("subDepartmentId");

    const skip = (page - 1) * limit;

    const scope = await buildProjectListWhere(session.user.id, session.user.role, departmentId);
    if ("denied" in scope) {
      return NextResponse.json({ error: "You don't have access to this department" }, { status: 403 });
    }

    // Read-only ownership of manual Projects (owner-approved 2026-12-22):
    // the unscoped list also returns Projects the caller owns, exactly like
    // the record-level relationships already in buildProjectListWhere. An
    // explicit Department filter (Ticket pickers) is never widened, and the
    // unrestricted `{}` scope already covers every Project. Listing grants
    // nothing operational — every link/create/edit is re-checked server-side.
    const readScope = departmentId || Object.keys(scope).length === 0 ? scope : { OR: [scope, buildManualProjectOwnerReadWhere(session.user.id)] };
    const andConditions: any[] = [readScope];
    if (subDepartmentId) andConditions.push({ subDepartmentId });
    if (search) {
      andConditions.push({
        OR: [
          { title: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ],
      });
    }
    if (status) andConditions.push({ status });

    const where: any = { AND: andConditions };

    // Activity counts include only Activities this viewer may see (project-activity-visibility-service).
    const viewableActivityWhere = await getViewableActivityWhere(session.user.id, session.user.role);
    const [projects, total] = await Promise.all([
      prisma.project.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        include: {
          owner: { select: { id: true, name: true, email: true, image: true } },
          department: { select: { id: true, name: true } },
          // "Implemented by" — lets the Activity form restrict an Activity's
          // Workspaces to its Project's.
          implementationWorkspaces: { select: { departmentId: true, department: { select: { id: true, name: true, isActive: true, company: { select: { name: true } } } } } },
          businessUnit: { select: { id: true, name: true } },
          members: { select: { id: true, name: true, image: true } },
          _count: { select: { activities: { where: viewableActivityWhere } } },
        },
      }),
      prisma.project.count({ where }),
    ]);

    return NextResponse.json({
      projects,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth();

    // Project creation authorization: the user's existing effective
    // project.create (global grant, or any Department where a membership
    // grants it — the same rule that shows "New Project" and gates the
    // /projects/new page). Checked before anything else, so a caller
    // without it is refused regardless of the body. No new permission and
    // no project.scope.all involved.
    if (!(await hasEffectiveModulePermission(session.user.id, session.user.role, session.user.customRoleId, "project.create"))) {
      return NextResponse.json({ error: "You don't have permission to create projects.", code: "forbidden" }, { status: 403 });
    }

    const body = await req.json();
    const data = createProjectSchema.merge(facilitiesProjectFieldsSchema).parse(body);
    const { memberEligibilitySource } = createProjectMemberEligibilitySchema.parse(body);

    // Optional Project Parent (read from the raw body — never part of
    // createProjectSchema, whose .partial() is the PATCH schema). Same rule
    // as Administration -> Project Parent for manual Projects: the GLOBAL
    // projectParent.manage permission, on top of project.create above.
    // Checked before anything is written; a forged parentId without it is
    // refused outright (403), nothing created.
    const creationParentId = parseCreationParentId(body);
    if (creationParentId && !(await hasPermission(session.user.role, "projectParent.manage", session.user.customRoleId))) {
      return NextResponse.json({ error: "You don't have permission to link this Project to a Project Parent.", code: "forbidden_project_parent", field: "parentId" }, { status: 403 });
    }

    // Multi-Workspace: two independent, REQUIRED concepts —
    //  - "Department Belongs to" (departmentId): the destination; ANY
    //    existing, ACTIVE Department of any Company — an authorized Project
    //    creator (checked above) needs no project.create in the destination
    //    itself, and creating there grants no membership or permission;
    //  - "Implemented by" (implementationWorkspaces): explicit, >= 1, any
    //    ACTIVE Department of any Company; no project.create needed there
    //    (same rule as Project Edit). Neither is derived from the other.
    if (!data.departmentId) {
      return NextResponse.json({ error: "Select the department this project belongs to.", code: "department_required", field: "departmentId" }, { status: 400 });
    }
    if (!data.implementationWorkspaces?.length) {
      return NextResponse.json({ error: "Select at least one implementing department.", code: "workspace_required", field: "implementationWorkspaces" }, { status: 400 });
    }
    const belongsTo = await prisma.department.findUnique({ where: { id: data.departmentId }, select: { id: true, isActive: true } });
    if (!belongsTo || !belongsTo.isActive) {
      return NextResponse.json({ error: "Select an active department this project belongs to.", code: "invalid_department", field: "departmentId" }, { status: 400 });
    }
    const workspaceIds = data.implementationWorkspaces.map((w) => w.departmentId);
    const deptResolution = { departmentId: belongsTo.id };

    const {
      memberIds,
      startDate,
      endDate,
      actualTotalDaysOverride,
      departmentId: _ignoredDepartmentId,
      implementationWorkspaces: _implementationWorkspaces,
      facilitiesCompany,
      facilitiesLocation,
      facilitiesStartPrecision,
      facilitiesStartQuarter,
      facilitiesStartYear,
      facilitiesEndPrecision,
      facilitiesEndQuarter,
      facilitiesEndYear,
      facilitiesCategory,
      facilitiesEstimatedCost,
      facilitiesEstimatedCostNotes,
      facilitiesActualCost,
      facilitiesActualCostNotes,
      facilitiesPlannedForAnnualTargets,
      facilitiesIsBigProject,
      facilitiesProjectImportanceOverall,
      facilitiesProjectScore,
      audienceIds,
      audienceDepartmentIds,
      audienceBusinessUnitIds,
      responsiblePeopleIds,
      ownerIds: requestedOwnerIds,
      status: requestedStatus,
      statusDefinitionId: requestedStatusDefinitionId,
      ...rest
    } = data;

    // Project Status — the shared resolver (default SYSTEM PLANNING;
    // contradictory canonical/definition values and inactive selections rejected).
    const statusResolution = await resolveProjectStatusWrite({ status: requestedStatus, statusDefinitionId: requestedStatusDefinitionId }, null);
    if (!statusResolution.ok) {
      return NextResponse.json({ error: statusResolution.error.message, code: statusResolution.error.code }, { status: statusResolution.error.code === "invalid_status_definition" ? 400 : 409 });
    }
    const statusWrite = statusResolution.write!;

    // Organizational Audience — available on every Project, manual or
    // request-origin. Every id re-verified against real, existing (and for
    // Departments, active) rows — never trusted as-is.
    const audienceOrgResolution = await resolveProjectAudienceOrganizationalIds(audienceDepartmentIds, audienceBusinessUnitIds);
    if (!audienceOrgResolution.ok) {
      const message =
        audienceOrgResolution.code === "invalid_audience_department"
          ? "One or more selected Audience Departments do not exist or are not active."
          : "One or more selected Audience Business Units do not exist.";
      return NextResponse.json({ error: message, code: audienceOrgResolution.code }, { status: 400 });
    }

    // Individual Audience — available on every Project as of Phase 1.1
    // (previously request-origin-only, see createProjectFromRequestSchema's
    // own history). Same system-wide "any active user" re-verification
    // createProjectFromApprovedRequest already uses for this exact field.
    const resolvedAudienceUserIds = await resolveSystemWideActiveUserIds(audienceIds);
    if (resolvedAudienceUserIds === null) {
      return NextResponse.json({ error: "One or more selected Audience users are not real, active users.", code: "invalid_audience" }, { status: 400 });
    }

    // Responsible People (Phase 2) — available on every Project, same
    // system-wide "any active user" re-verification as Audience, but its
    // own independent relation (never connected to `audience`).
    const resolvedResponsiblePeopleIds = await resolveSystemWideActiveUserIds(responsiblePeopleIds);
    if (resolvedResponsiblePeopleIds === null) {
      return NextResponse.json({ error: "One or more selected Responsible People are not real, active users.", code: "invalid_responsible_people" }, { status: 400 });
    }

    // Owner(s) — omitted = the creator alone (unchanged legacy behavior);
    // otherwise every selected user must be a real, active user (any
    // Company/Department). Order kept: the first one becomes the primary.
    const resolvedOwnerIds = requestedOwnerIds === undefined ? [session.user.id] : await resolveSystemWideActiveUserIds(requestedOwnerIds);
    if (resolvedOwnerIds === null || resolvedOwnerIds.length === 0) {
      return NextResponse.json({ error: "One or more selected Owners are not real, active users.", code: "invalid_project_owner", field: "ownerIds" }, { status: 400 });
    }

    // Facilities Services-only metadata — rejected outright for any other
    // workspace (requirement: "prevent cross-workspace writes"), resolved
    // (Quarter -> boundary date, or the plain exact date) only when this
    // Project's own department actually IS Facilities Services. Checked
    // against the RAW body (not `data`) so an attempt is caught even if
    // Zod would otherwise have rejected/stripped the value.
    const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();
    // Facilities-specific fields apply when Facilities Services is one of the
    // Project's IMPLEMENTATION Workspaces (approved).
    const isFacilitiesWorkspace = !!facilitiesServicesDepartmentId && workspaceIds.includes(facilitiesServicesDepartmentId);
    if (!isFacilitiesWorkspace && hasFacilitiesFieldsPresent(body)) {
      return NextResponse.json(
        { error: "Facilities-specific fields can only be set for a Project in the Facilities Services department.", code: "facilities_fields_not_allowed" },
        { status: 400 }
      );
    }
    let facilitiesWrite: ResolvedFacilitiesWrite | null = null;
    if (isFacilitiesWorkspace) {
      const resolution = resolveFacilitiesWrite({
        startPrecision: facilitiesStartPrecision ?? null,
        startQuarter: facilitiesStartQuarter ?? null,
        startYear: facilitiesStartYear ?? null,
        startExact: startDate ?? null,
        endPrecision: facilitiesEndPrecision ?? null,
        endQuarter: facilitiesEndQuarter ?? null,
        endYear: facilitiesEndYear ?? null,
        endExact: endDate ?? null,
      });
      if (!resolution.ok) {
        return NextResponse.json({ error: facilitiesResolutionErrorMessage(resolution.error), code: resolution.error.code }, { status: 400 });
      }
      facilitiesWrite = resolution.value;
    }

    if (rest.subDepartmentId) {
      const valid = await validateSubDepartmentInDepartment(rest.subDepartmentId, deptResolution.departmentId);
      if (!valid) {
        return NextResponse.json(
          { error: "The selected sub-department does not belong to this project's department.", code: "subdepartment_department_mismatch" },
          { status: 400 }
        );
      }
    }

    // Two DIFFERENT, mutually exclusive Member-eligibility rules, picked by
    // the request itself (see createProjectMemberEligibilitySchema's own
    // doc comment) — never both, never a silent fallback between them:
    // "workspaceMembership" (the standalone manual-creation form only)
    // requires an active DepartmentMembership in this exact department;
    // "assignable" (the default, every other caller) requires the
    // historical `project.assignable` permission. Whichever rule applies,
    // every id is still independently re-validated server-side — the
    // client's own eligibilitySource choice only selects WHICH check runs,
    // never whether one runs at all.
    if (memberIds.length > 0) {
      if (memberEligibilitySource === "workspaceMembership") {
        // Active member of ANY implementation Workspace.
        let validatedMemberIds: string[] | null = null;
        const remaining = new Set(memberIds);
        for (const w of workspaceIds) {
          const ok = await resolveActiveDepartmentMemberIds(w, [...remaining].filter(Boolean));
          if (ok) { remaining.clear(); validatedMemberIds = memberIds; break; }
          for (const id of [...remaining]) if ((await resolveActiveDepartmentMemberIds(w, [id])) !== null) remaining.delete(id);
        }
        if (remaining.size === 0) validatedMemberIds = memberIds;
        if (validatedMemberIds === null) {
          return NextResponse.json(
            { error: "One or more selected members are not active members of this department.", code: "assignee_not_assignable" },
            { status: 400 }
          );
        }
      } else {
        for (const userId of memberIds) {
          let assignable = false;
          for (const w of workspaceIds) if (await userHasAssignablePermissionForEntity(userId, "project", w)) { assignable = true; break; }
          if (!assignable) {
            return NextResponse.json(
              { error: "One or more selected members cannot be assigned to projects in this department.", code: "assignee_not_assignable" },
              { status: 400 }
            );
          }
        }
      }
    }

    // Actual Total Days — the ONE canonical resolver (lib/project-duration.ts),
    // from the SAME Start/End values persisted below.
    const actualDuration = resolveProjectDuration({
      calendar: await loadWorkingCalendar(),
      start: facilitiesWrite ? facilitiesWrite.startDate : startDate,
      finish: facilitiesWrite ? facilitiesWrite.endDate : endDate,
      override: actualTotalDaysOverride ?? undefined,
    });

    const actor = await auditActorFor(session.user.id);
    const project = await prisma.$transaction(async (tx) => {
    // Parent association is part of THIS transaction (never a second call):
    // a missing/deleted Parent aborts the whole creation.
    if (creationParentId) await lockParentForCreationInTx(tx, creationParentId);
    const created = await tx.project.create({
      data: {
        ...rest,
        parentId: creationParentId ?? undefined,
        status: statusWrite.status,
        statusDefinitionId: statusWrite.statusDefinitionId,
        actualTotalDays: actualDuration.value,
        actualTotalDaysOverridden: actualDuration.overridden,
        departmentId: deptResolution.departmentId,
        // Primary owner = first selected (the creator when omitted); the
        // full set always contains it — see Project.owners' schema comment.
        ownerId: resolvedOwnerIds[0],
        owners: { connect: resolvedOwnerIds.map((id) => ({ id })) },
        audience: resolvedAudienceUserIds.length ? { connect: resolvedAudienceUserIds.map((id) => ({ id })) } : undefined,
        audienceDepartments: audienceOrgResolution.departmentIds.length ? { connect: audienceOrgResolution.departmentIds.map((id) => ({ id })) } : undefined,
        audienceBusinessUnits: audienceOrgResolution.businessUnitIds.length ? { connect: audienceOrgResolution.businessUnitIds.map((id) => ({ id })) } : undefined,
        responsiblePeople: resolvedResponsiblePeopleIds.length ? { connect: resolvedResponsiblePeopleIds.map((id) => ({ id })) } : undefined,
        // Facilities Services: the resolved write wins outright (it
        // already derived startDate/endDate from either the exact date or
        // the Quarter boundary, plus the precision/quarter/year metadata).
        // Every other workspace: the exact, unmodified pre-existing
        // behavior — a plain exact date or nothing.
        ...(isFacilitiesWorkspace && facilitiesWrite
          ? {
              ...facilitiesWrite,
              facilitiesCompany: facilitiesCompany ?? undefined,
              facilitiesLocation: facilitiesLocation ?? undefined,
              // Category/Estimated-Actual Cost/Notes: plain direct inputs,
              // no resolver needed (unlike Start/End) — written straight
              // through, same as Company/Location above.
              facilitiesCategory: facilitiesCategory ?? undefined,
              facilitiesEstimatedCost: facilitiesEstimatedCost ?? undefined,
              facilitiesEstimatedCostNotes: facilitiesEstimatedCostNotes ?? undefined,
              facilitiesActualCost: facilitiesActualCost ?? undefined,
              facilitiesActualCostNotes: facilitiesActualCostNotes ?? undefined,
              facilitiesPlannedForAnnualTargets: facilitiesPlannedForAnnualTargets ?? undefined,
              facilitiesIsBigProject: facilitiesIsBigProject ?? undefined,
              // Project Scoring's two persisted inputs — same "plain
              // direct input, no resolver needed" treatment as Category/
              // Cost above. Importance Score/Score are never written
              // anywhere (always derived on read).
              facilitiesProjectImportanceOverall: facilitiesProjectImportanceOverall ?? undefined,
              facilitiesProjectScore: facilitiesProjectScore ?? undefined,
            }
          : { startDate: startDate ? new Date(startDate) : undefined, endDate: endDate ? new Date(endDate) : undefined }),
        members: memberIds.length
          ? { connect: memberIds.map((id) => ({ id })) }
          : undefined,
      },
      include: {
        owner: { select: { id: true, name: true, email: true, image: true } },
        department: { select: { id: true, name: true } },
        members: { select: { id: true, name: true, image: true } },
        _count: { select: { activities: true } },
      },
    });
    await initializeProjectWorkspaces(tx, { id: created.id, title: created.title }, data.implementationWorkspaces!, actor);
    return created;
    });

    // Published only after the create has actually committed above — the
    // new project needs to appear in every open, matching Project list.
    publishProjectListInvalidation();
    if (creationParentId) {
      logProjectParentAssociation({ source: "project_creation", actorId: session.user.id, projectId: project.id, previousParentId: null, newParentId: creationParentId });
    }

    // Creating a Project in a Department grants the creator nothing there
    // (no membership, no permission). Whether they can open it afterwards is
    // decided by the SAME read rule the Project page uses (hasProjectReadAccess:
    // Department scope / Implemented by / Audience / visibility grants) — the
    // form then navigates to the Project, or to a page the user can open.
    const viewerCanView = await hasProjectReadAccess(session.user.id, session.user.role, session.user.customRoleId, { id: project.id, departmentId: project.departmentId, projectRequestId: null });
    let nextHref = `/projects/${project.id}`;
    if (!viewerCanView) {
      nextHref = (await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId)).canViewProjectLists ? "/projects" : "/dashboard";
    }

    return NextResponse.json({ ...project, viewerCanView, nextHref }, { status: 201 });
  } catch (error: any) {
    if (error instanceof WorkspaceRuleError) {
      return NextResponse.json({ error: error.message, code: error.code, field: "implementationWorkspaces", details: error.details }, { status: 400 });
    }
    const parentError = error instanceof ProjectParentError ? error : isParentForeignKeyViolation(error) ? invalidCreationParent() : null;
    if (parentError) return NextResponse.json({ error: parentError.message, code: parentError.code, ...parentError.details }, { status: parentError.status });
    if (error?.message === "Unauthorized" || error?.name === "SessionExpiredError") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const statusRejection = projectStatusTriggerRejection(error);
    if (statusRejection) return statusRejection;
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
