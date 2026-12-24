import { NextRequest, NextResponse } from "next/server";
import { activityVisibleByReadRelationship, hasProjectReadAccess } from "@/lib/services/pm-visibility-service";
import { isCostSnapshotFrozen, lockTaskSubTypeCostShared, reopenedActivityCost } from "@/lib/services/task-sub-type-cost-service";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";
import { canEditActivity, canEditActivityCostDrivers, canAssignActivityUser, canAddActivityRelatedUser, canAddActivityWorkspace, canRemoveActivityWorkspace, canEditActivityWorkspaceSubDepartment, canManageActivityDepartmentsViaPermission, canViewActivity, canDeleteActivity, getActivityWorkspaceIds, canCreateActivityInDepartment } from "@/lib/services/workspace-authorization-service";
import { diffActivityWorkspaces, setActivityWorkspaces, linkActivityToProject, auditActorFor, WorkspaceRuleError, lockProject, lockActivity } from "@/lib/services/workspace-assignment-service";

/** Thrown inside the PATCH transaction when a Workspace change isn't authorized (rolls everything back). */
class WorkspaceAuthorizationError extends Error {}
/** In-transaction destination re-check of a cross-Department move — same 403 contract as the pre-transaction check. */
class DestinationDepartmentAuthorizationError extends WorkspaceAuthorizationError {}
/** A Resource Planning move that would introduce an Out of Office conflict (409). */
class OutOfOfficeConflictError extends Error {}
import { prisma } from "@/lib/prisma";
import { requireAuth, hasDepartmentPermission, SessionExpiredError } from "@/lib/permissions";
import { unauthorizedResponse, sessionExpiredResponse } from "@/lib/api-errors";
import { canActOnEntity, hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import { getMembership } from "@/lib/services/department-membership-service";
import { userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { validateSubDepartmentInDepartment } from "@/lib/services/sub-department-service";
import { updateActivitySchema, requestOriginActivityMissingFields } from "@/lib/validations";
import { recalculateProjectRollup, type ProjectRollupResult } from "@/lib/projects/progress-rollup";
import { tryGetActivityProgressFromStatus, getActivityProgressFromStatus, ActivityProgressConfigurationError } from "@/lib/activities/activity-progress";
import { getActivityStatusDisplay } from "@/lib/services/activity-status-config";
import { getDefaultLegacyDepartmentId } from "@/lib/services/department-service";
import { publishActivityListInvalidation } from "@/lib/realtime/activity-list-invalidation";
import { publishProjectListInvalidation } from "@/lib/realtime/project-list-invalidation";
import { isSameDateOnly } from "@/lib/date-only";
import { calculateProjectDurationDays, resolveActivityActualDays, resolveActivityExpectedDays } from "@/lib/project-duration";
import { computeActivityFinancials } from "@/lib/services/project-financials-service";
import { getAppendSequenceLocked, normalizeProjectSequenceLocked, isRequestOriginProject } from "@/lib/services/activity-sequence-service";
import { Role, ActivityStatus } from "@prisma/client";
import { resolveResourcePlanningActivityDates, type TimelineMode } from "@/lib/timeline-mode";
import { findIntroducedOutOfOfficeConflicts, outOfOfficeConflictMessage } from "@/lib/services/out-of-office-service";

// Every field the Activity List (table) or Grid (card) view actually
// renders, or that any real Activity-list page's filters/sorting/scope
// keys off (see components/activities/activity-list.tsx,
// app/(main)/my-activities/page.tsx, app/(main)/activities/page.tsx's
// ACTIVITY_SORT_KEYS and projectId/subDepartmentId/assignedUserId filters —
// GET /api/activities also filters by subDepartmentId, matching Projects).
// Deliberately excludes description, isMilestone and businessUnitId — none
// of those are rendered, filtered, or sorted on by any real Activity list
// page today. `progress` is always re-derived below regardless of what's in
// this list (see derivedProgress), so it doesn't need its own entry here.
const ACTIVITY_LIST_RELEVANT_FIELDS = [
  "title",
  "projectId",
  "departmentId",
  "subDepartmentId",
  "status",
  "priority",
  "assignedUserIds",
  "startDate",
  "dueDate",
  // Explicit Expected Days edit — the Activity list shows Expected Days and
  // the Estimated Cost derived from it.
  "expectedDaysOverride",
  // Explicit Total Actual Days edit — shown on the lists, drives Actual Cost.
  "actualDaysOverride",
  // Expected Start/Finish are shown on the Activity list too, and are what
  // an Expected-mode timeline drag writes — they refresh viewers exactly
  // like an Actual-date change does.
  "expectedStartDate",
  "expectedFinishDate",
  "isCompleted",
  // Classification flags — the Activities list filters on both.
  "isExtraRequirement",
  "isDayToDayTask",
] as const;

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    const activity = await prisma.projectActivity.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, title: true, projectRequestId: true, departmentId: true } },
        assignedUsers: { select: { id: true, name: true, email: true, image: true } },
        department: { select: { id: true, name: true } },
        businessUnit: { select: { id: true, name: true } },
        // "Implemented by" — this Activity's own implementation Workspaces.
        implementationWorkspaces: {
          select: { departmentId: true, department: { select: { id: true, name: true, isActive: true, company: { select: { name: true } } } }, subDepartment: { select: { id: true, name: true } } },
          orderBy: { department: { name: "asc" } },
        },
        owner: { select: { id: true, name: true, email: true, image: true, isActive: true } },
        taskType: { select: { id: true, name: true } },
        taskSubType: { select: { id: true, name: true } },
      },
    });

    if (!activity) return NextResponse.json({ error: "Not found" }, { status: 404 });

    // hasEffectiveEntityPermission (global grant OR this entity's own department
    // grant) — bare canActOnEntity ignored a global role/custom-role activity.view.
    // Department is the real row's, never the workspace or the client.
    // Multi-Workspace: activity.view in the business Department or any of the
    // Activity's own implementation Workspaces (project visibility never grants it).
    const viewerRef = { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId };
    const activityAuthRef = { id: activity.id, departmentId: activity.departmentId, workspaceIds: await getActivityWorkspaceIds(activity.id) };
    const operationalView = await canViewActivity(viewerRef, activityAuthRef);
    // Additional READ relationships — a Project Management visibility grant
    // (evaluated on the Activity's OWN Departments) or the recorded Creator
    // with an effective activity.view. Never feeds any mutation flag below.
    const grantView = !operationalView && (await activityVisibleByReadRelationship(session.user.id, session.user.role, { id: activity.id, departmentId: activity.departmentId }, activityAuthRef.workspaceIds));
    if (!operationalView && !grantView) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    // Grant-only viewer of an Activity whose parent Project they cannot read:
    // a neutral placeholder instead of the Project's title / request link.
    const projectRestricted =
      grantView && !!activity.project &&
      !(await hasProjectReadAccess(session.user.id, session.user.role, session.user.customRoleId, { id: activity.project.id, departmentId: activity.project.departmentId ?? null, projectRequestId: activity.project.projectRequestId }));

    // The STORED progress (historical snapshot from the multi-Workspace
    // migration, or the global percentage at the last status change) — a
    // later global configuration edit never silently recalculates it (see
    // lib/services/global-lifecycle-config.ts).
    const progress = activity.progress;
    const progressConfigError = null;
    const statusDisplay = await getActivityStatusDisplay(activity.departmentId, activity.status);

    // Lets the Edit Activity client know whether to offer "+ New Project"
    // without a second round-trip — same canActOnEntity gate POST
    // /api/projects itself enforces (via resolveDepartmentForCreate), this
    // is only ever a UI hint; the backend remains the authoritative check.
    const canCreateProjectInDept = await canActOnEntity(session.user.id, session.user.role, activity.departmentId, "project.create");

    // Lets the Activity detail client know whether to offer the Notes
    // composer and the quick-status dropdown without a second round-trip —
    // POST /api/activities/[id]/notes and PATCH /api/activities/[id]
    // independently re-check activity.edit and are the actual authority;
    // this is only ever a UI hint, shared by both controls since they need
    // the exact same permission.
    const canEditActivityFlag = await canEditActivity(viewerRef, activityAuthRef);
    // Department management UI hints (PATCH re-checks): the
    // activity.department.manage path (canEdit + the key at THIS Activity's
    // own Departments), else the unchanged legacy rules — Implemented by:
    // activity.edit in the owning Department; Belongs to: a standalone
    // Activity's editor (destination re-checked on save).
    const canManageDepartmentsViaPermission = canEditActivityFlag && (await canManageActivityDepartmentsViaPermission(viewerRef, activityAuthRef));
    const viewerCanChangeImplementedBy = canManageDepartmentsViaPermission || (await canAddActivityWorkspace(viewerRef, activityAuthRef, ""));
    const viewerCanChangeBelongsTo = canManageDepartmentsViaPermission || (!activity.projectId && canEditActivityFlag);
    // UI hint for the cost-driver fields (Total Actual Days): PATCH re-checks.
    const viewerCanEditCostDrivers = canEditActivityFlag && (await canEditActivityCostDrivers(viewerRef, activityAuthRef));

    // Lets the Activity detail client know whether to render the Delete
    // control without a second round-trip — DELETE /api/activities/[id]
    // independently re-checks activity.delete and is the actual authority;
    // this is only ever a UI hint. Deliberately its OWN hasEffectiveEntityPermission call
    // (never derived from canEditActivity above): activity.delete is a
    // separate, independently-grantable permission (see prisma/seed.ts —
    // DEPARTMENT_ADMIN has both, but they are not implied by each other),
    // so edit access must never be treated as delete access.
    const canDeleteActivityFlag = await canDeleteActivity(viewerRef, activityAuthRef);

    // The SAME fallback tryGetActivityProgressFromStatus/getActivityStatusDisplay
    // already applied internally, exposed explicitly — a legacy Activity
    // with departmentId: null still resolves its status/progress config
    // through the configured legacy department (never a gap, never
    // "no department"). Without this, the client has no way to know WHICH
    // department's status list to fetch for such an Activity (its own raw
    // `departmentId` is null) and silently never fetches one at all — the
    // root cause of the empty Quick Status dropdown for these Activities.
    // Standalone-vs-legacy are different concepts: `projectId: null` means
    // no parent Project; `departmentId: null` means a pre-department-scoping
    // row that still needs a real department to resolve status config
    // against — this field lets every client-side consumer (Quick Status,
    // Activity Edit) fetch the correct one without re-deriving the fallback
    // themselves.
    const effectiveDepartmentId = activity.departmentId ?? (await getDefaultLegacyDepartmentId());

    // Estimated/Actual Cost — derived here (never stored), reusing the SAME
    // computeActivityFinancials used by Project-level aggregation (see
    // lib/services/project-financials-service.ts). Harmless for a manual
    // Activity too (naturally €0/€0, since taskSubTypeCost is never set there).
    const { estimatedCost, actualCost } = computeActivityFinancials(activity);
    // The edit form shows the STORED snapshot (historical cost) for closed
    // work instead of the current master cost of the Task Sub Type.
    const costSnapshotFrozen = await isCostSnapshotFrozen(prisma, { departmentId: activity.departmentId, status: activity.status, projectId: activity.projectId });

    const projectForViewer = projectRestricted ? { id: activity.project!.id, title: "Restricted project", projectRequestId: null, restricted: true } : activity.project;
    return NextResponse.json({ ...activity, project: projectForViewer, readOnlyViaGrant: grantView, estimatedCost: estimatedCost.toString(), actualCost: actualCost.toString(), progress, progressConfigError, statusLabel: statusDisplay.label, statusColor: statusDisplay.color, canCreateProjectInDept, canEditActivity: canEditActivityFlag, canDeleteActivity: canDeleteActivityFlag, viewerCanEditCostDrivers, viewerCanManageActivityDepartmentsViaPermission: canManageDepartmentsViaPermission, viewerCanChangeActivityBelongsTo: viewerCanChangeBelongsTo, viewerCanChangeActivityImplementedBy: viewerCanChangeImplementedBy, effectiveDepartmentId, costSnapshotFrozen });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const existing = await prisma.projectActivity.findUnique({
      where: { id },
      select: {
        departmentId: true,
        startDate: true,
        dueDate: true,
        status: true,
        projectId: true,
        expectedStartDate: true,
        expectedFinishDate: true,
        expectedDays: true,
        expectedDaysOverridden: true,
        actualDays: true,
        actualDaysOverridden: true,
        ownerId: true,
        taskSubTypeId: true,
        taskTypeId: true,
        taskSubTypeCost: true,
      },
    });
    if (!existing) return NextResponse.json({ error: "Not found", code: "activity_not_found" }, { status: 404 });


    const body = await req.json();
    const data = updateActivitySchema.parse(body);
    // Sent ONLY by the Resource Planning board's drag-and-drop (the mode whose
    // dates the board shows). Enables the Out of Office availability check
    // below; every other caller (edit form, Gantt, …) is unaffected — no
    // global scheduling restriction.
    const resourcePlanningMode: TimelineMode | null =
      body && (body.resourcePlanningMode === "expected" || body.resourcePlanningMode === "actual") ? body.resourcePlanningMode : null;

    // Multi-Workspace authorization (workspace-authorization-service):
    //  - operational fields (title, dates, status, completion/reopening, …):
    //    activity.edit in the business Department or any of THIS Activity's
    //    own implementation Workspaces;
    //  - cost drivers (Task Type / Sub Type, Expected Days / Total Actual Days
    //    override, manual estimated cost): activity.edit in one of its
    //    implementation Workspaces;
    //  - assignees / Owner: the caller holds activity.edit in a Workspace where
    //    the user is activity.assignable;
    //  - "Implemented by" add / remove / implementation Sub-department:
    //    authorized per Workspace INSIDE the transaction (current, locked rows).
    const actorRef = { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId };
    const currentWorkspaceIds = await getActivityWorkspaceIds(id);
    const activityRef = { id, departmentId: existing.departmentId, workspaceIds: currentWorkspaceIds };
    const COST_DRIVER_KEYS = ["taskTypeId", "taskSubTypeId", "expectedDaysOverride", "actualDaysOverride", "manualEstimatedCost"] as const;
    // Working Days Calendar: one query for every duration of this request.
    const workingCalendar = await loadWorkingCalendar();
    const touched = Object.keys(data).filter((k) => (data as Record<string, unknown>)[k] !== undefined);
    const operationalKeys = touched.filter((k) => k !== "implementationWorkspaces");
    if ((operationalKeys.length > 0 || touched.length === 0) && !(await canEditActivity(actorRef, activityRef))) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }
    // A cost driver counts only when it actually CHANGES: the edit form
    // re-sends the unchanged Task Type / Sub Type / manual cost on every save,
    // which must not lock out an operational editor (e.g. the Belongs-to
    // editor of an Activity implemented only by other Departments).
    const costDriverUnchanged: Record<(typeof COST_DRIVER_KEYS)[number], boolean> = {
      taskTypeId: data.taskTypeId !== undefined && data.taskTypeId === existing.taskTypeId,
      taskSubTypeId: data.taskSubTypeId !== undefined && (data.taskSubTypeId ?? null) === existing.taskSubTypeId,
      manualEstimatedCost:
        data.manualEstimatedCost !== undefined &&
        existing.taskSubTypeCost !== null &&
        Math.round(Number(existing.taskSubTypeCost) * 100) === Math.round(data.manualEstimatedCost * 100) &&
        (data.taskSubTypeId === undefined || (data.taskSubTypeId ?? null) === existing.taskSubTypeId),
      expectedDaysOverride: false,
      // Re-sending the CURRENT state changes nothing: manual N while already
      // manual N, or a reset while already automatic AND already equal to the
      // calculation (a reset that FILLS a missing historical value is a real
      // cost-driver change).
      actualDaysOverride:
        data.actualDaysOverride !== undefined &&
        (data.actualDaysOverride === null
          ? !existing.actualDaysOverridden &&
            existing.actualDays ===
              calculateProjectDurationDays(
                data.startDate !== undefined ? data.startDate : existing.startDate,
                data.dueDate !== undefined ? data.dueDate : existing.dueDate,
                workingCalendar
              )
          : existing.actualDaysOverridden && existing.actualDays === data.actualDaysOverride),
    };
    const costDriversChanging = touched.some((k) => (COST_DRIVER_KEYS as readonly string[]).includes(k) && !costDriverUnchanged[k as (typeof COST_DRIVER_KEYS)[number]]);
    if (costDriversChanging && !(await canEditActivityCostDrivers(actorRef, activityRef))) {
      return NextResponse.json({ error: "Changing cost drivers (task type, expected days, total actual days, estimated cost) requires activity edit rights in one of the implementing departments.", code: "missing_permission" }, { status: 403 });
    }
    const effectiveWorkspaceIds = data.implementationWorkspaces ? data.implementationWorkspaces.map((w) => w.departmentId) : currentWorkspaceIds;

    // Same shared check regardless of caller (manual edit form, Project
    // Gantt drag, or Resource Planning drag) — computed from whichever of
    // startDate/dueDate this request actually changes, falling back to the
    // stored value for the one it doesn't.
    const effectiveStart = data.startDate !== undefined ? (data.startDate ? new Date(data.startDate) : null) : existing.startDate;
    const effectiveDue = data.dueDate !== undefined ? (data.dueDate ? new Date(data.dueDate) : null) : existing.dueDate;
    if (effectiveStart && effectiveDue && effectiveStart > effectiveDue) {
      return NextResponse.json(
        { error: "Start date cannot be after due date.", code: "invalid_date_range" },
        { status: 400 }
      );
    }

    // The completion checkbox always sends isCompleted+status together — a
    // mismatched pair (e.g. isCompleted:true with a non-COMPLETED status, or
    // isCompleted:false with status:COMPLETED) means the two fields drifted
    // apart client-side, which the write must reject rather than silently
    // persist an inconsistent row.
    if (data.isCompleted !== undefined && data.status !== undefined) {
      const consistent = data.isCompleted ? data.status === "COMPLETED" : data.status !== "COMPLETED";
      if (!consistent) {
        return NextResponse.json(
          { error: "isCompleted and status are inconsistent.", code: "invalid_status_transition" },
          { status: 400 }
        );
      }
    }

    // activity.department.manage path (owner-approved, ADDITIONAL to the
    // legacy rules below): canEditActivity + the key at the Activity's OWN
    // persisted Departments. It lets "Department Belongs to" change for a
    // standalone OR a Project Activity (which then differs from its Project —
    // the Project is never modified), with no destination membership /
    // activity.create there. Combined with a Project move in the same save
    // (owner-approved): the Project move keeps ALL its own existing checks
    // (destination Project, activity.create there, re-checked in the
    // transaction) and the explicitly sent Belongs to — even the current one
    // — is kept instead of inheriting the destination Project's. Without the
    // permission a move keeps the legacy inherit-the-Project rule.
    let businessChangeViaPermission = false;
    const movingIntoProject = data.projectId !== undefined && data.projectId !== null && data.projectId !== existing.projectId;
    const explicitDepartment = data.departmentId !== undefined && data.departmentId !== null;
    const departmentDiffers = explicitDepartment && data.departmentId !== existing.departmentId;
    if (departmentDiffers || (explicitDepartment && movingIntoProject)) {
      // Always evaluated against the PERSISTED Activity (activityRef), before any mutation.
      businessChangeViaPermission = await canManageActivityDepartmentsViaPermission(actorRef, activityRef);
    }
    if (departmentDiffers) {
      // A Project Activity's "Department Belongs to" is its Project's (it
      // follows a Project business-Department change; or a move to another
      // Project). Only a standalone Activity's can be changed directly —
      // unless through activity.department.manage (above).
      const stayingInProject = data.projectId === undefined ? !!existing.projectId : !!data.projectId;
      if (stayingInProject && !businessChangeViaPermission) {
        return NextResponse.json({ error: "A project activity belongs to its project's department.", code: "invalid_business_department" }, { status: 400 });
      }
      // An inactive (or unknown) department is never a new destination —
      // for any role, ADMIN included.
      const target = await prisma.department.findUnique({ where: { id: data.departmentId }, select: { isActive: true } });
      if (!target?.isActive) {
        return NextResponse.json({ error: "Select an active department this activity belongs to.", code: "department_inactive", field: "departmentId" }, { status: 409 });
      }
      // Transfer authorization (unchanged legacy path): ADMIN, or an active
      // membership with activity.create in the target department. Not
      // required on the activity.department.manage path.
      if (session.user.role !== Role.ADMIN && !businessChangeViaPermission) {
        const targetMembership = await getMembership(session.user.id, data.departmentId!);
        const allowed = targetMembership
          ? await hasDepartmentPermission(targetMembership.role, "activity.create", targetMembership.customRoleId)
          : false;
        if (!allowed) {
          return NextResponse.json({ error: "You don't have access to the target department" }, { status: 403 });
        }
      }
    }

    const {
      dueDate,
      startDate,
      isCompleted,
      assignedUserIds,
      expectedStartDate,
      expectedFinishDate,
      expectedDaysOverride,
      actualDaysOverride,
      ownerId,
      taskTypeId,
      taskSubTypeId,
      manualEstimatedCost,
      implementationWorkspaces: requestedWorkspaces,
      ...rest
    } = data;
    let effectiveDepartmentId = data.departmentId !== undefined ? data.departmentId : existing.departmentId;

    // Moving an activity into a different project (or clearing it back to
    // Standalone) — shared by the Activity edit form's Project dropdown and
    // any other caller of this route. Only validated when the project is
    // actually CHANGING — the edit form always resends the current
    // projectId whether or not the user touched that field, so gating on
    // "present in the payload" alone would re-validate (and could wrongly
    // reject) an unchanged value, e.g. for a legacy activity with no
    // departmentId of its own being compared against its own already-valid
    // project. Clearing to null needs no extra check; moving into a real
    // project requires it to exist; moving into a project of ANOTHER
    // department additionally requires activity.create there (below), on top
    // of the activity.edit authorization every Project change already needs
    // (canEditActivity — before and inside the transaction).
    const projectChanged = data.projectId !== undefined && data.projectId !== existing.projectId;
    // Set only in the "moving INTO a real project" branch below — used
    // after this whole validation block to decide this Activity's new
    // `sequence` (see the sequence computation further down).
    let targetProjectIsRequestOrigin = false;
    if (projectChanged && data.projectId !== null) {
      const targetProject = await prisma.project.findUnique({
        where: { id: data.projectId! },
        select: { id: true, departmentId: true, projectRequestId: true },
      });
      if (!targetProject) {
        return NextResponse.json({ error: "Project not found", code: "project_not_found" }, { status: 404 });
      }
      targetProjectIsRequestOrigin = targetProject.projectRequestId !== null;
      // Moving/linking into a Project: the Activity INHERITS the Project's
      // business Department (its implementation Workspaces are kept —
      // independent of the Project's). Moving into ANOTHER Department needs
      // activity.create there, the same right as creating an Activity in it.
      // activity.department.manage path: the explicit Belongs to is kept (validated above).
      effectiveDepartmentId = businessChangeViaPermission ? data.departmentId! : targetProject.departmentId;
      if (targetProject.departmentId !== existing.departmentId && !(await canCreateActivityInDepartment(actorRef, targetProject.departmentId))) {
        return NextResponse.json({ error: "You can't move this activity into a project of a department where you can't create activities.", code: "forbidden_department", field: "projectId" }, { status: 403 });
      }

      // Relinking an Activity INTO a request-origin Project must never
      // bypass the same invariant creation enforces — block the relink
      // (never silently relaxed) until the resulting Activity would have
      // every required field, using THIS SAME request's own values where
      // supplied (so an edit that moves the project AND fills in the
      // missing metadata in one go is allowed) and the Activity's current
      // stored values otherwise.
      if (targetProject.projectRequestId !== null) {
        const missing = requestOriginActivityMissingFields({
          expectedStartDate: expectedStartDate !== undefined ? expectedStartDate : existing.expectedStartDate?.toISOString(),
          expectedFinishDate: expectedFinishDate !== undefined ? expectedFinishDate : existing.expectedFinishDate?.toISOString(),
          taskSubTypeId: taskSubTypeId !== undefined ? taskSubTypeId : existing.taskSubTypeId,
          ownerId: ownerId !== undefined ? ownerId : existing.ownerId,
        });
        if (missing.length > 0) {
          return NextResponse.json(
            {
              error: "This Project originates from a Project Request — moving this Activity into it requires Expected Start, Expected Finish, Task Sub Type and Owner. Supply the missing fields in the same request, or complete them first.",
              code: "request_origin_fields_required",
              missingFields: missing,
            },
            { status: 400 }
          );
        }
      }
    }

    if (assignedUserIds && assignedUserIds.length > 0) {
      // Related Users: enforced for NEWLY added users only — any ACTIVE user
      // across the organization, added by an actor with activity.edit in one
      // of the implementing departments (canAddActivityRelatedUser). Existing
      // Related Users are preserved as-is (including since-deactivated ones)
      // — never silently removed and never granted anything new; Resource
      // Planning keeps its own membership rules for its rows.
      const currentAssigneeIds = new Set(
        (await prisma.projectActivity.findUnique({ where: { id }, select: { assignedUsers: { select: { id: true } } } }))?.assignedUsers.map((u) => u.id) ?? []
      );
      for (const userId of Array.from(new Set(assignedUserIds)).filter((u) => !currentAssigneeIds.has(u))) {
        const assignable = await canAddActivityRelatedUser(actorRef, effectiveWorkspaceIds, userId);
        if (!assignable) {
          return NextResponse.json(
            { error: "One or more selected Related Users can't be added: they must be active users, added by someone who can edit activities in an implementing department.", code: "assignee_not_assignable" },
            { status: 400 }
          );
        }
      }
    }

    // Owner — same eligibility rule as assignedUsers above, enforced only
    // when the Owner actually CHANGES to a new user. The existing Owner is
    // preserved as-is (same retention rule as existing assignees/Members —
    // e.g. after a Project Workspace transfer, or a role change), so the
    // edit form re-sending the unchanged Owner never blocks a save.
    if (ownerId && ownerId !== existing.ownerId) {
      const ownerAssignable = await canAssignActivityUser(actorRef, effectiveWorkspaceIds, ownerId);
      if (!ownerAssignable) {
        return NextResponse.json(
          { error: "The selected Owner is not a valid user for Activities in this department.", code: "invalid_owner" },
          { status: 400 }
        );
      }
    }

    // Task Type (the NEW classification — see TaskType in
    // prisma/schema.prisma) — re-validated (must exist AND be active)
    // whenever a value is actually supplied; createActivitySchema's own
    // .min(1) already rejects an explicit empty string, so this can only
    // ever be a real, non-empty candidate id here. Has NO cost of its own
    // — nothing to snapshot.
    if (taskTypeId !== undefined) {
      const taskType = await prisma.taskType.findUnique({ where: { id: taskTypeId }, select: { id: true, isActive: true } });
      if (!taskType || !taskType.isActive) {
        return NextResponse.json(
          { error: "The selected Task Type does not exist or is not active.", code: "invalid_task_type" },
          { status: 400 }
        );
      }
    }

    // Task Sub Type (the RENAMED former "Task Type" — see TaskSubType in
    // prisma/schema.prisma) — only re-validated (must exist AND be active)
    // when GENUINELY changing to a different id, the same "re-saving an
    // already-set, since-deactivated reference value is fine; picking a
    // NEW one must be active" rule this repo's Project Expense Type PATCH
    // already established. Cost resolution is re-run either when the Sub
    // Type itself is changing, OR when the caller explicitly supplies a
    // NEW manualEstimatedCost for whichever Sub Type is currently
    // effective (letting a previously-entered manual estimate be
    // corrected later without also having to reselect the Sub Type) — in
    // BOTH cases, a configured cost on the resolved row always wins over
    // any submitted manualEstimatedCost, never overridable. Completely
    // unchanged (including resending the same taskSubTypeId with no
    // manualEstimatedCost, or omitting both) never touches
    // taskSubTypeCost's historical snapshot below. `null` cost + no
    // manual value on a genuine change -> rejected, NEVER coerced to 0.
    let newTaskSubTypeCost: number | null | undefined;
    const taskSubTypeChanging = taskSubTypeId !== undefined && taskSubTypeId !== existing.taskSubTypeId;
    const effectiveTaskSubTypeId = taskSubTypeId !== undefined ? taskSubTypeId : existing.taskSubTypeId;
    const costResolutionNeeded = taskSubTypeChanging || (manualEstimatedCost !== undefined && !!effectiveTaskSubTypeId);
    if (costResolutionNeeded && effectiveTaskSubTypeId) {
      const taskSubType = await prisma.taskSubType.findUnique({ where: { id: effectiveTaskSubTypeId }, select: { id: true, isActive: true, cost: true } });
      if (!taskSubType || !taskSubType.isActive) {
        return NextResponse.json(
          { error: "The selected Task Sub Type does not exist or is not active.", code: "invalid_task_sub_type" },
          { status: 400 }
        );
      }
      if (taskSubType.cost !== null) {
        newTaskSubTypeCost = Number(taskSubType.cost);
      } else if (manualEstimatedCost !== undefined) {
        newTaskSubTypeCost = manualEstimatedCost;
      } else {
        return NextResponse.json(
          { error: "Enter an Estimated Cost — the selected Task Sub Type has no fixed configured cost.", code: "estimated_cost_required" },
          { status: 400 }
        );
      }
    }

    // Expected Start/Finish — independently optional on edit (neither
    // forces the other), finish>=start enforced only once BOTH effective
    // values are real dates, exactly like Project's own
    // expectedFinishDate>=expectedStartDate edit-time rule.
    const effectiveExpectedStart =
      expectedStartDate !== undefined ? (expectedStartDate ? new Date(expectedStartDate) : null) : existing.expectedStartDate;
    const effectiveExpectedFinish =
      expectedFinishDate !== undefined ? (expectedFinishDate ? new Date(expectedFinishDate) : null) : existing.expectedFinishDate;
    if (effectiveExpectedStart && effectiveExpectedFinish && effectiveExpectedFinish < effectiveExpectedStart) {
      return NextResponse.json(
        { error: "Expected Finish cannot be before Expected Start.", code: "invalid_expected_dates" },
        { status: 400 }
      );
    }
    // Recomputed (working days, lib/date-only.ts) only when either date
    // ACTUALLY CHANGES — never merely because the edit form re-sent the same
    // dates. This keeps an unrelated save from silently rewriting a stored
    // historical value (and the Estimated Cost derived from it). Reuses the
    // same effective values the check above just computed.
    const expectedDatesChanging =
      (expectedStartDate !== undefined && !isSameDateOnly(effectiveExpectedStart, existing.expectedStartDate)) ||
      (expectedFinishDate !== undefined && !isSameDateOnly(effectiveExpectedFinish, existing.expectedFinishDate));
    // Expected Days — THE single backend rule for every caller and every
    // Activity origin (edit form, inline date edit, Project Gantt / Resource
    // Planning drag, API): a manual value (expectedDaysOverridden) survives
    // Expected date changes; an automatic one is recalculated when a date
    // changes; expectedDaysOverride sets (number) or resets (null) it.
    const expectedDaysResolution = resolveActivityExpectedDays({
      calendar: workingCalendar,
      override: expectedDaysOverride,
      expectedDatesChanged: expectedDatesChanging,
      start: effectiveExpectedStart,
      finish: effectiveExpectedFinish,
      current: { value: existing.expectedDays, overridden: existing.expectedDaysOverridden },
    });
    // Total Actual Days — the same contract on the Activity's OWN Start/Due
    // dates, for every caller (edit form, inline date edit, Actual-mode Gantt
    // / Resource Planning drag, API) and every status: a manual value
    // survives date changes; an automatic one is recalculated only when Start
    // or Due actually changed (an unrelated edit never recalculates it);
    // actualDaysOverride sets (number) or resets (null) it. Completing or
    // reopening never touches it.
    const actualDatesChanging =
      (startDate !== undefined && !isSameDateOnly(effectiveStart, existing.startDate)) ||
      (dueDate !== undefined && !isSameDateOnly(effectiveDue, existing.dueDate));
    const actualDaysResolution = resolveActivityActualDays({
      calendar: workingCalendar,
      override: actualDaysOverride,
      actualDatesChanged: actualDatesChanging,
      start: effectiveStart,
      finish: effectiveDue,
      current: { value: existing.actualDays, overridden: existing.actualDaysOverridden },
    });

    if (rest.subDepartmentId) {
      const valid = await validateSubDepartmentInDepartment(rest.subDepartmentId, effectiveDepartmentId);
      if (!valid) {
        return NextResponse.json(
          { error: "The selected sub-department does not belong to this activity's department.", code: "subdepartment_department_mismatch" },
          { status: 400 }
        );
      }
    }

    // Department changed but no explicit new sub-department was given — the
    // stale one (if any) can no longer be valid, so it's cleared.
    // (Moving OUT to standalone on the activity.department.manage path behaves
    // like a plain Belongs-to change: a now-incompatible sub-department is cleared.)
    const departmentChanging = (!projectChanged || (businessChangeViaPermission && data.projectId === null)) && data.departmentId !== undefined && data.departmentId !== existing.departmentId;
    const clearStaleSubDepartment = departmentChanging && rest.subDepartmentId === undefined;

    // Progress is always derived from status (per this department's own
    // configured percentages, see lib/activities/activity-progress.ts) —
    // never accepted from the client (the "progress" field was removed from
    // updateActivitySchema entirely; see lib/validations.ts). Recomputed on
    // every write, not just when status itself changes, so it can never
    // silently drift out of sync with the department's current config. A
    // missing/disabled config row for the target status/department rejects
    // the whole update (configuration_required) rather than persisting a
    // fabricated percentage — this also means a status can never be moved
    // INTO a gap through a normal edit, PATCH-driven Gantt drag, or
    // Resource Planning drag.
    const effectiveStatus = data.status ?? existing.status;
    let derivedProgress: number;
    try {
      derivedProgress = await getActivityProgressFromStatus(effectiveDepartmentId, effectiveStatus);
    } catch (err) {
      if (err instanceof ActivityProgressConfigurationError) {
        return NextResponse.json(
          { error: `No progress configuration exists for status "${effectiveStatus}" in this department. Ask an admin to configure it under Activity Progress before using this status.`, code: "configuration_required" },
          { status: 409 }
        );
      }
      throw err;
    }

    // THE authoritative COMPLETED-transition boundary — isCompleted and
    // completedAt are derived HERE from the real status transition, never
    // from the client-sent `isCompleted` flag (which updateActivitySchema
    // still accepts, for the consistency pre-check above, but this write
    // does not trust directly). Reopening (COMPLETED -> anything else)
    // clears completedAt; completing again records the new moment. Total
    // Actual Days is NOT part of this lifecycle (see actualDaysResolution):
    // reopening keeps it, and Actual Cost recognizes it only while the
    // Activity is COMPLETED (lib/services/project-financials-service.ts).
    const justCompleted = existing.status !== ActivityStatus.COMPLETED && effectiveStatus === ActivityStatus.COMPLETED;
    const justReopened = existing.status === ActivityStatus.COMPLETED && effectiveStatus !== ActivityStatus.COMPLETED;
    const completionDate = justCompleted ? new Date() : null;

    // Sequence — ONLY touched when the PROJECT itself is changing (a plain
    // field edit, status change, etc. never alters it; reordering within a
    // Project has its own dedicated PATCH /api/projects/[id]/activities/order
    // endpoint, never this route). Moving INTO a request-origin Project
    // appends to its end; moving OUT to Standalone or a manual Project
    // clears it (sequence is meaningless there). `undefined` leaves the
    // stored value untouched, matching every other field's convention on
    // this route.
    const newSequence: number | null | undefined = !projectChanged ? undefined : targetProjectIsRequestOrigin ? undefined : null;

    const activity = await prisma.$transaction(async (tx) => {
      // Task Sub Type cost: shared lock FIRST (lock order TaskSubType →
      // Project → Activity, lib/services/task-sub-type-cost-service.ts) on
      // the current and the effective Sub Type, so a concurrent master cost
      // change is either already committed (and read below) or waits.
      const masterCosts = await lockTaskSubTypeCostShared(tx, [existing.taskSubTypeId, effectiveTaskSubTypeId]);
      // Multi-Workspace: lock Project row(s) (id order) → Activity row, then
      // re-authorize against the CURRENT business Department and Workspace
      // associations (the checks above used a pre-transaction read; a
      // concurrent change or a permission revoked in between must not slip
      // through). Same centralized rules.
      for (const pid of Array.from(new Set([existing.projectId, projectChanged ? data.projectId : null].filter((x): x is string => !!x))).sort()) await lockProject(tx, pid);
      await lockActivity(tx, id);
      {
        const cur = await tx.projectActivity.findUniqueOrThrow({ where: { id }, select: { departmentId: true, ownerId: true, assignedUsers: { select: { id: true } } } });
        const curWs = (await tx.activityImplementationWorkspace.findMany({ where: { activityId: id }, select: { departmentId: true } })).map((w) => w.departmentId);
        const curRef = { id, departmentId: cur.departmentId, workspaceIds: curWs };
        if ((operationalKeys.length > 0 || touched.length === 0) && !(await canEditActivity(actorRef, curRef))) throw new WorkspaceAuthorizationError("Editing this activity requires activity edit rights in the department it belongs to or one of its implementing departments.");
        // activity.department.manage path: re-authorized against the CURRENT
        // (locked) Departments; a revoked grant or a concurrent change rolls back.
        if (businessChangeViaPermission && !(await canManageActivityDepartmentsViaPermission(actorRef, curRef, tx))) throw new WorkspaceAuthorizationError("Changing the department this activity belongs to requires activity edit rights and the permission to manage activity departments.");
        // Moving into a Project of ANOTHER Department: re-check activity.create
        // there against the CURRENT rows (destination Project locked above,
        // Activity locked) — through this transaction's client, permissions
        // read fresh (never the request memo). Throwing rolls back the whole
        // transaction: no partial update. (A Project deleted meanwhile is
        // reported by linkActivityToProject below.)
        if (projectChanged && data.projectId) {
          const dest = await tx.project.findUnique({ where: { id: data.projectId }, select: { departmentId: true } });
          if (dest && dest.departmentId !== cur.departmentId && !(await canCreateActivityInDepartment(actorRef, dest.departmentId, tx))) {
            throw new DestinationDepartmentAuthorizationError("You can't move this activity into a project of a department where you can't create activities.");
          }
        }
        if (costDriversChanging && !(await canEditActivityCostDrivers(actorRef, curRef))) throw new WorkspaceAuthorizationError("Changing cost drivers requires activity edit rights in one of the implementing departments.");
        const assignWs = requestedWorkspaces ? requestedWorkspaces.map((w) => w.departmentId) : curWs;
        const curAssignees = new Set(cur.assignedUsers.map((u) => u.id));
        for (const uid of Array.from(new Set(assignedUserIds ?? [])).filter((u) => !curAssignees.has(u))) {
          if (!(await canAddActivityRelatedUser(actorRef, assignWs, uid))) throw new WorkspaceAuthorizationError("One or more selected Related Users can't be added: they must be active users, added by someone who can edit activities in an implementing department.");
        }
        if (ownerId && ownerId !== cur.ownerId && !(await canAssignActivityUser(actorRef, assignWs, ownerId))) throw new WorkspaceAuthorizationError("The selected Owner is not a valid user for Activities in this department.");
      }
      // Resource Planning availability (Activity row locked above): reject a
      // move — new dates and/or Owner reassignment — that introduces a new
      // Out of Office conflict (another absence or another employee) or
      // increases an existing one's overlapping days. Removing or reducing a
      // conflict, or keeping it at the same severity, is allowed; nothing is
      // rescheduled. Dates are the board's own mode (lib/timeline-mode.ts),
      // before vs after this write — Expected and Actual alike. The board is
      // Owner-based (owner-approved 2026-12-24): availability is evaluated for
      // the Activity OWNER (the target Owner on a reassignment) only — an
      // unavailable Related User never blocks a Resource Planning move.
      if (resourcePlanningMode) {
        const before = await tx.projectActivity.findUniqueOrThrow({
          where: { id },
          select: { startDate: true, dueDate: true, expectedStartDate: true, expectedFinishDate: true, ownerId: true },
        });
        const after = {
          startDate: startDate !== undefined ? (startDate ? new Date(startDate) : null) : before.startDate,
          dueDate: dueDate !== undefined ? (dueDate ? new Date(dueDate) : null) : before.dueDate,
          expectedStartDate: expectedStartDate !== undefined ? effectiveExpectedStart : before.expectedStartDate,
          expectedFinishDate: expectedFinishDate !== undefined ? effectiveExpectedFinish : before.expectedFinishDate,
        };
        const beforeDates = resolveResourcePlanningActivityDates(before, resourcePlanningMode);
        const afterDates = resolveResourcePlanningActivityDates(after, resourcePlanningMode);
        const beforeOwner = before.ownerId ? [before.ownerId] : [];
        const afterOwnerId = ownerId !== undefined ? ownerId : before.ownerId;
        const introduced = await findIntroducedOutOfOfficeConflicts(
          tx,
          { userIds: beforeOwner, start: beforeDates.start, end: beforeDates.end },
          { userIds: afterOwnerId ? [afterOwnerId] : [], start: afterDates.start, end: afterDates.end }
        );
        if (introduced.length > 0) throw new OutOfOfficeConflictError(outOfOfficeConflictMessage(introduced));
      }
      // The lock + append-position computation happen in the SAME
      // transaction as the write below, so two concurrent moves into the
      // same Project can never land on the same position.
      const appendSequence = projectChanged && targetProjectIsRequestOrigin ? await getAppendSequenceLocked(tx, data.projectId!) : undefined;
      const actor = await auditActorFor(session.user.id);
      // Workspace changes first (independent of the Project's Workspaces;
      // the Project is locked only for a consistent lock order).
      if (requestedWorkspaces) {
        // Lock order everywhere: Project row(s) (id order) → Activity row.
        // Then re-read the CURRENT associations and authorize against them —
        // never the pre-transaction snapshot.
        for (const pid of Array.from(new Set([existing.projectId, projectChanged ? data.projectId : null].filter((x): x is string => !!x))).sort()) await lockProject(tx, pid);
        await lockActivity(tx, id);
        const { diff } = await diffActivityWorkspaces(tx, id, requestedWorkspaces);
        const lockedWorkspaceIds = (await tx.activityImplementationWorkspace.findMany({ where: { activityId: id }, select: { departmentId: true } })).map((w) => w.departmentId);
        const lockedRef = { id, departmentId: existing.departmentId, workspaceIds: lockedWorkspaceIds };
        const lockedViaPermission = await canManageActivityDepartmentsViaPermission(actorRef, lockedRef, tx);
        if (!lockedViaPermission) for (const a of diff.added) if (!(await canAddActivityWorkspace(actorRef, lockedRef, a.departmentId))) throw new WorkspaceAuthorizationError("Changing the implementing departments requires activity edit rights in the department the activity belongs to.");
        if (!lockedViaPermission) for (const r of diff.removed) if (!(await canRemoveActivityWorkspace(actorRef, lockedRef, r))) throw new WorkspaceAuthorizationError("Changing the implementing departments requires activity edit rights in the department the activity belongs to.");
        if (!lockedViaPermission) for (const c of diff.subDepartmentChanged) if (!(await canEditActivityWorkspaceSubDepartment(actorRef, lockedRef, c.departmentId))) throw new WorkspaceAuthorizationError("Changing an implementation sub-department requires activity edit rights in the department the activity belongs to.");
        await setActivityWorkspaces(tx, { id, title: data.title ?? (await tx.projectActivity.findUniqueOrThrow({ where: { id }, select: { title: true } })).title, projectId: projectChanged ? (data.projectId ?? null) : existing.projectId }, requestedWorkspaces, actor);
      }
      let linkedBusiness: { departmentId: string | null; subDepartmentId: string | null } | null = null;
      if (projectChanged && data.projectId) {
        const title = data.title ?? (await tx.projectActivity.findUniqueOrThrow({ where: { id }, select: { title: true } })).title;
        linkedBusiness = await linkActivityToProject(tx, { id, title }, data.projectId, rest.subDepartmentId, actor, businessChangeViaPermission ? data.departmentId : undefined);
      }
      // Cost snapshot to write (undefined = leave it):
      //  - Sub Type removed → null;
      //  - Sub Type changed / manual estimate supplied → the configured cost,
      //    re-read under the lock (else the validated manual value);
      //  - reopened (terminal → non-terminal) with a non-terminal Project, if
      //    any → the CURRENT configured cost (reopenedActivityCost).
      const lockedRow = await tx.projectActivity.findUniqueOrThrow({ where: { id }, select: { status: true, departmentId: true } });
      const lockedMaster = effectiveTaskSubTypeId ? masterCosts.get(effectiveTaskSubTypeId) : undefined;
      let costWrite = taskSubTypeId === null ? null : costResolutionNeeded ? (lockedMaster !== null && lockedMaster !== undefined ? lockedMaster : newTaskSubTypeCost) : undefined;
      // Historical (frozen) snapshot — the Activity, or its Project, is
      // terminal after this save (both rows are locked above): an ordinary
      // save re-sending the unchanged Sub Type (+ the form's manual estimate)
      // must never pick up the CURRENT master cost. Only an explicit Sub Type
      // change, or an explicit manual estimate for a Sub Type that has no
      // configured cost, may write it.
      if (costWrite !== undefined && costWrite !== null && !taskSubTypeChanging) {
        const explicitManual = manualEstimatedCost !== undefined && (lockedMaster === null || lockedMaster === undefined);
        if (!explicitManual && (await isCostSnapshotFrozen(tx, { departmentId: lockedRow.departmentId, status: effectiveStatus, projectId: projectChanged ? (data.projectId ?? null) : existing.projectId }))) {
          costWrite = undefined;
        }
      }
      if (costWrite === undefined) {
        costWrite = await reopenedActivityCost(
          tx,
          { departmentId: lockedRow.departmentId, fromStatus: lockedRow.status, toStatus: effectiveStatus, projectId: projectChanged ? (data.projectId ?? null) : existing.projectId, taskSubTypeId: effectiveTaskSubTypeId ?? null },
          masterCosts
        );
      }
      return tx.projectActivity.update({
        where: { id },
        data: {
          ...rest,
          ...(linkedBusiness ? { departmentId: linkedBusiness.departmentId, subDepartmentId: linkedBusiness.subDepartmentId } : {}),
          progress: derivedProgress,
          ...(linkedBusiness ? {} : { subDepartmentId: clearStaleSubDepartment ? null : rest.subDepartmentId }),
          startDate: startDate ? new Date(startDate) : startDate === null ? null : undefined,
          dueDate: dueDate ? new Date(dueDate) : dueDate === null ? null : undefined,
          isCompleted: effectiveStatus === ActivityStatus.COMPLETED,
          completedAt: justCompleted ? completionDate : justReopened ? null : undefined,
          actualDays: actualDaysResolution ? actualDaysResolution.value : undefined,
          actualDaysOverridden: actualDaysResolution ? actualDaysResolution.overridden : undefined,
          ownerId: ownerId !== undefined ? ownerId : undefined,
          taskTypeId: taskTypeId !== undefined ? taskTypeId : undefined,
          taskSubTypeId: taskSubTypeId !== undefined ? taskSubTypeId : undefined,
          taskSubTypeCost: costWrite,
          expectedStartDate: expectedStartDate !== undefined ? effectiveExpectedStart : undefined,
          expectedFinishDate: expectedFinishDate !== undefined ? effectiveExpectedFinish : undefined,
          expectedDays: expectedDaysResolution ? expectedDaysResolution.value : undefined,
          expectedDaysOverridden: expectedDaysResolution ? expectedDaysResolution.overridden : undefined,
          sequence: appendSequence ?? newSequence,
          ...(assignedUserIds !== undefined && {
            assignedUsers: { set: Array.from(new Set(assignedUserIds)).map((uid) => ({ id: uid })) },
          }),
        },
        include: {
          project: { select: { id: true, title: true } },
          assignedUsers: { select: { id: true, name: true, email: true, image: true } },
          owner: { select: { id: true, name: true, email: true, image: true } },
          taskType: { select: { id: true, name: true } },
          taskSubType: { select: { id: true, name: true } },
        },
      });
    });

    // The OLD Project's own sequence must never show a gap once this
    // Activity has moved out of it — normalized in its own transaction
    // (separately from the move itself; eventual-consistency here is fine,
    // same as the DELETE handler's own normalize-after-delete) right after
    // the move has committed.
    if (projectChanged && existing.projectId && (await isRequestOriginProject(existing.projectId))) {
      await prisma.$transaction((tx) => normalizeProjectSequenceLocked(tx, existing.projectId!));
    }

    // Roll the (now always in-sync) progress up into any affected project's
    // average — the old project (if the activity just moved out of it) and/or
    // the new/current one (status changed, or it moved into a project).
    //
    // AWAITED (not fire-and-forget): a previous fire-and-forget version of
    // this raced the client's own router.refresh(), which regularly won and
    // rendered stale Project progress. Awaiting means the rollup's own
    // prisma.project.update() has always committed before this route's
    // response is sent — and, now, its RESULT (not just the fact that it
    // ran) is returned in the response body below, so a caller never needs
    // a second round-trip (a refetch/refresh) just to learn what the rollup
    // produced. Still never allowed to fail the activity update itself — a
    // rollup error is caught and logged, not thrown; a settled-but-failed
    // rollup is simply omitted from `projectRollups` rather than silently
    // treated as if it had produced a value.
    //
    // An Activity belongs to at most one Project (`projectId` is a single
    // optional FK, not a many-to-many relation) — so at most the OLD and
    // NEW project (when this same request also reassigns projectId) are
    // ever affected by one call, never more. Both are collected into a
    // single array so the response shape stays correct regardless of how
    // many projects end up affected.
    const statusChanged = data.status !== undefined && data.status !== existing.status;
    const rollups: Promise<ProjectRollupResult | null>[] = [];
    if (projectChanged && existing.projectId) {
      rollups.push(
        recalculateProjectRollup(existing.projectId).catch((err) => {
          console.error("[progress-rollup] old project recalculation failed:", err);
          return null;
        })
      );
    }
    if ((statusChanged || projectChanged) && activity.project?.id) {
      rollups.push(
        recalculateProjectRollup(activity.project.id).catch((err) => {
          console.error("[progress-rollup] activity change recalculation failed:", err);
          return null;
        })
      );
    }
    const settledRollups = rollups.length > 0 ? await Promise.all(rollups) : [];
    const projectRollups: ProjectRollupResult[] = settledRollups.filter((r): r is ProjectRollupResult => r !== null);

    // Published only after the update AND every awaited rollup above has
    // actually committed — never before. One coalesced publish per request
    // regardless of how many list-relevant fields changed together.
    if (ACTIVITY_LIST_RELEVANT_FIELDS.some((field) => (data as Record<string, unknown>)[field] !== undefined)) {
      publishActivityListInvalidation();
    }
    // Cross-entity: `rollups` was only ever populated when this update
    // actually affected a project's aggregate — either its visible
    // _count.activities (a reassignment: old and/or new project) or its
    // progress rollup (a status/completion change on an activity that
    // belongs to a project). Reusing that SAME condition here means this
    // publish fires in exactly the cases that genuinely changed something
    // the Project list (specifically /my-projects, which renders progress)
    // depends on — never on an unrelated field edit.
    if (rollups.length > 0) {
      publishProjectListInvalidation();
    }

    const statusDisplay = await getActivityStatusDisplay(effectiveDepartmentId, effectiveStatus);
    const { estimatedCost, actualCost } = computeActivityFinancials(activity);
    return NextResponse.json({ ...activity, estimatedCost: estimatedCost.toString(), actualCost: actualCost.toString(), statusLabel: statusDisplay.label, statusColor: statusDisplay.color, projectRollups });
  } catch (error: any) {
    // requireAuth() is the only source of these two: no session → 401
    // (previously fell through to 500). Authorization itself is unchanged.
    if (error instanceof SessionExpiredError) return sessionExpiredResponse();
    if (error?.message === "Unauthorized") return unauthorizedResponse();
    if (error instanceof DestinationDepartmentAuthorizationError) return NextResponse.json({ error: error.message, code: "forbidden_department", field: "projectId" }, { status: 403 });
    if (error instanceof WorkspaceAuthorizationError) return NextResponse.json({ error: error.message, code: "forbidden_workspace" }, { status: 403 });
    if (error instanceof OutOfOfficeConflictError) return NextResponse.json({ error: error.message, code: "out_of_office_conflict" }, { status: 409 });
    if (error instanceof WorkspaceRuleError) {
      return NextResponse.json({ error: error.message, code: error.code, field: "implementationWorkspaces", details: error.details }, { status: 400 });
    }
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const activity = await prisma.projectActivity.findUnique({
      where: { id },
      select: { id: true, departmentId: true, projectId: true },
    });
    if (!activity) {
      return NextResponse.json({ error: "Activity not found" }, { status: 404 });
    }

    // Department-scoped, same resolver as GET/PATCH above — activity.delete
    // is its own permission (DEPARTMENT_ADMIN has it granted independently
    // of activity.edit; see prisma/seed.ts), never inferred from
    // activity.edit and never requiring global Role.ADMIN. canActOnEntity's
    // own canViewAllDepartments(role) bypass keeps a real System Admin's
    // behavior exactly as it was.
    // Delete: activity.delete in the business Department (approved matrix).
    const canDelete = await hasEffectiveEntityPermission(session.user.id, session.user.role, session.user.customRoleId, activity.departmentId, "activity.delete");
    if (!canDelete) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Safe cascade behaviour (no migration needed):
    //   Ticket.activityId           → nullable, DB SetNull default
    //   _ActivityAssignees join rows → DB CASCADE (implicit M2M)
    //
    // Sequence renormalization (request-origin Projects only) happens in
    // the SAME transaction as the delete — the remaining Activities must
    // never show a gap (e.g. 1, 3, 4 after #2 is removed); locking the
    // Project row first serializes this against a concurrent reorder/
    // create/another delete on the same Project.
    const deletedProjectWasRequestOrigin = activity.projectId ? await isRequestOriginProject(activity.projectId) : false;
    await prisma.$transaction(async (tx) => {
      // Re-authorized under the locks against the CURRENT business Department.
      if (activity.projectId) await lockProject(tx, activity.projectId);
      await lockActivity(tx, id);
      const current = await tx.projectActivity.findUnique({ where: { id }, select: { departmentId: true } });
      if (!current) throw new WorkspaceRuleError("activity_not_found", "Activity not found.");
      if (!(await canDeleteActivity({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, { id, departmentId: current.departmentId, workspaceIds: [] }))) {
        throw new WorkspaceAuthorizationError("Deleting this activity requires activity delete rights in the department it belongs to.");
      }
      await tx.projectActivity.delete({ where: { id } });
      if (activity.projectId && deletedProjectWasRequestOrigin) {
        await normalizeProjectSequenceLocked(tx, activity.projectId);
      }
    });

    // AWAITED — same rationale as the create/PATCH rollup calls above: the
    // realtime publish below (and the router.refresh() it triggers) must
    // never race ahead of the parent project's own progress recalculation.
    // Deleting an activity changes that project's activity count/average
    // immediately, previously left stale here until some unrelated rollup.
    if (activity.projectId) {
      await recalculateProjectRollup(activity.projectId).catch((err) => {
        console.error("[progress-rollup] activity delete recalculation failed:", err);
        return null;
      });
    }

    // Published only after the delete (and, if applicable, the project
    // rollup) has actually committed above. The deleted activity disappears
    // from every Activity list.
    publishActivityListInvalidation();
    // Cross-entity: deleting an activity that belonged to a project changes
    // that project's visible _count.activities (and, now recalculated,
    // progress) — refresh the Project list too.
    if (activity.projectId) {
      publishProjectListInvalidation();
    }

    return new NextResponse(null, { status: 204 });
  } catch (error: any) {
    if (error.message === "Unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (error.message === "Forbidden") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    if (error instanceof WorkspaceAuthorizationError) return NextResponse.json({ error: error.message, code: "forbidden" }, { status: 403 });
    if (error instanceof WorkspaceRuleError && error.code === "activity_not_found") return NextResponse.json({ error: "Activity not found" }, { status: 404 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
