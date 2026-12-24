import { resolveProjectStatusWrite } from "@/lib/services/project-status-service";
import { lockTaskSubTypeCostShared, refreshReopenedProjectCosts } from "@/lib/services/task-sub-type-cost-service";
import { getProjectTerminalConfigsForDepartments, resolveProjectTerminal } from "@/lib/status-terminal";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";
import { listActiveDepartmentPickerOptions } from "@/lib/services/department-service";
import type { Role } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/permissions";
import { hasEffectiveProjectPermission } from "@/lib/services/department-scope-service";
import { canEditProject, canManageProjectDepartments, canManageProjectDepartmentsViaPermission, getProjectEditCapabilities } from "@/lib/services/project-edit-authorization-service";
import { canDeleteProject, canChangeProjectBusinessDepartment, canAddProjectWorkspace, canRemoveProjectWorkspace, canEditProjectWorkspaceSubDepartment, getProjectWorkspaceIds } from "@/lib/services/workspace-authorization-service";
import { changeProjectBusinessDepartment, diffProjectWorkspaces, setProjectWorkspaces, auditActorFor, WorkspaceRuleError, previewProjectBusinessDepartmentChange, lockProject } from "@/lib/services/workspace-assignment-service";

/** Thrown inside the PATCH transaction when a Workspace change isn't authorized (rolls everything back). */
class WorkspaceAuthorizationError extends Error {}
import { hasProjectReadAccess } from "@/lib/services/pm-visibility-service";
import { userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { validateSubDepartmentInDepartment } from "@/lib/services/sub-department-service";
import { updateProjectSchema, updateProjectRequestOriginFieldsSchema, facilitiesProjectFieldsSchema } from "@/lib/validations";
import { publishProjectListInvalidation } from "@/lib/realtime/project-list-invalidation";
import { publishActivityListInvalidation } from "@/lib/realtime/activity-list-invalidation";
import { partitionProjectActivities, projectFinancialsForViewer } from "@/lib/services/project-activity-visibility-service";
import { resolveProjectDuration } from "@/lib/project-duration";
import { isSameDateOnly } from "@/lib/date-only";
import { notifyNewProjectFeedbackObligations, recordProjectFeedbackObligationsInTransaction } from "@/lib/services/project-feedback-service";
import {
  getFacilitiesServicesDepartmentId,
  hasFacilitiesFieldsPresent,
  resolveFacilitiesWrite,
  facilitiesResolutionErrorMessage,
  type ResolvedFacilitiesWrite,
} from "@/lib/services/project-facilities-service";
import { getFacilitiesImportanceGroupCounts, computeFacilitiesScorePercent } from "@/lib/services/project-scoring-service";
import { resolveProjectAudienceOrganizationalIds, resolveSystemWideActiveUserIds } from "@/lib/services/project-audience-service";
import {
  canTransferProjectToDepartment,
  getProjectWorkspaceOptions,
  getProjectWorkspaceTransferPreview,
  transferProjectActivitiesInTransaction,
} from "@/lib/services/project-workspace-transfer-service";

// Every field the Project List (table) or Grid (card) view actually
// renders, or that any real Project-list page's filters/sorting/scope
// keys off (see components/projects/project-list.tsx,
// app/(main)/my-projects/page.tsx, app/(main)/projects/page.tsx's
// PROJECT_SORT_KEYS and subDepartmentId filter). Deliberately excludes
// businessUnitId, successTarget and isGoal — none of those are rendered,
// filtered, or sorted on by any real Project list page today (confirmed by
// grep across project-list.tsx/my-projects/page.tsx/projects/page.tsx).
const PROJECT_LIST_RELEVANT_FIELDS = [
  "title",
  "description",
  "status",
  "statusDefinitionId",
  "priority",
  "departmentId",
  "subDepartmentId",
  "startDate",
  "endDate",
  // Shown on the Project list; written by an Expected-mode timeline drag.
  "expectedStartDate",
  "expectedFinishDate",
  "memberIds",
] as const;

const PROJECT_INCLUDE = {
  owner: { select: { id: true, name: true, email: true, image: true } },
  // "Implemented by" — the Project's implementation Workspaces.
  implementationWorkspaces: {
    select: {
      departmentId: true,
      department: { select: { id: true, name: true, isActive: true, company: { select: { name: true } } } },
      subDepartment: { select: { id: true, name: true } },
    },
    orderBy: { department: { name: "asc" as const } },
  },
  // The configured Project Status (label/color/active) — the canonical
  // lifecycle state is the scalar `status`.
  statusDefinition: { select: { id: true, key: true, label: true, color: true, isActive: true, canonicalStatus: true, isSystem: true } },
  // The full Owner set — needed by the Edit page's Owner(s) picker for a
  // Request-origin Project.
  owners: { select: { id: true, name: true, email: true, image: true } },
  department: { select: { id: true, name: true } },
  businessUnit: { select: { id: true, name: true } },
  members: { select: { id: true, name: true, email: true, image: true } },
  // Audience — available on every Project (Phase 1.1), needed here so the
  // Edit page can pre-populate all three picker groups (see
  // components/projects/project-form.tsx's "audience" state and the
  // standalone edit page's mirror of it).
  audience: { select: { id: true, name: true, email: true, image: true } },
  audienceDepartments: { select: { id: true, name: true } },
  audienceBusinessUnits: { select: { id: true, name: true } },
  // Responsible People (Phase 2) — its own, separate relation (never
  // Audience), needed here for the same Edit-page pre-population reason.
  responsiblePeople: { select: { id: true, name: true, email: true, image: true, isActive: true } },
  // Included unconditionally (even for a Project with no expenseTypeId at
  // all — Prisma simply returns null) so a now-INACTIVE type a
  // request-origin Project already references still displays by name
  // (never just its bare id) — see this feature's own "existing Project
  // continues displaying a now-inactive Expense Type" requirement.
  expenseType: { select: { id: true, name: true, isActive: true } },
  activities: {
    orderBy: { createdAt: "desc" as const },
    include: {
      assignedUser: { select: { id: true, name: true, image: true } },
    },
  },
};

// Project.budget/estimatedCost/actualCost no longer exist as DB columns —
// Estimated/Actual Cost are injected here instead, computed fresh from this
// SAME request's already-loaded `project.activities` via the single
// authoritative aggregation (lib/services/project-financials-service.ts).
// Activity visibility (lib/services/project-activity-visibility-service.ts):
// the response's `activities` holds only Activities this viewer may see, and
// the Project-wide rollup is returned only when that is every Activity of
// the Project (otherwise null, with financialsRestricted: true).
async function withViewerActivityData<T extends { id: string; activities: { id: string; status: string; taskSubTypeCost: any; expectedDays: number | null; actualDays: number | null }[] }>(
  userId: string,
  role: Role,
  project: T
): Promise<T & { estimatedCost: string | null; actualCost: string | null; financialsRestricted: boolean }> {
  const { visible, complete } = await partitionProjectActivities(userId, role, project.id, project.activities);
  return { ...project, activities: visible, ...projectFinancialsForViewer(project.activities, complete) };
}

// The DB integrity trigger (project_status_definition_sync) rejected a
// status write — only reachable on a race with a concurrent status remap /
// deactivation (the shared resolver validates everything first).
function projectStatusTriggerRejection(error: any) {
  const msg = String(error?.message ?? "");
  if (msg.includes("project_status_mismatch")) return NextResponse.json({ error: "The selected Project Status changed meanwhile — reload and try again.", code: "status_conflict" }, { status: 409 });
  if (msg.includes("project_status_no_active_definition")) return NextResponse.json({ error: "No active Project Status represents the requested state.", code: "inactive_status" }, { status: 409 });
  return null;
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    const project = await prisma.project.findUnique({
      where: { id },
      include: PROJECT_INCLUDE,
    });

    if (!project) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // Department-scoped, OR (request-origin only) an explicitly-selected
    // Owner/Audience user — see hasProjectViewAccess's own doc comment.
    // READ: operational access OR a read-only Project Management visibility grant.
    const canView = await hasProjectReadAccess(session.user.id, session.user.role, session.user.customRoleId, project);
    if (!canView) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Lets the client decide whether to show/edit the Facilities
    // Information section without re-deriving the Department identity
    // check itself (never display-name matching) — a UI hint only, the
    // real enforcement is in PATCH below. The raw facilitiesCompany/
    // Location/precision/quarter/year fields are still returned even when
    // this is false (e.g. a Project that USED to be Facilities Services —
    // see PATCH's own doc comment on why that history is never cleared);
    // the client is what hides them outside the workspace.
    const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();
    const isFacilitiesServicesWorkspace = !!facilitiesServicesDepartmentId && project.implementationWorkspaces.some((w) => w.departmentId === facilitiesServicesDepartmentId);

    // Computed fresh on every GET, never stored — see
    // lib/services/project-scoring-service.ts's own doc comment. Only
    // queried when actually needed (a non-Facilities Project has nothing
    // to compute).
    const facilitiesScorePercent = isFacilitiesServicesWorkspace
      ? computeFacilitiesScorePercent(project.facilitiesProjectImportanceOverall, project.facilitiesProjectScore, await getFacilitiesImportanceGroupCounts())
      : null;

    // Project Edit's Workspace picker + transfer confirmation — owning-
    // Department editors only (protected Department-structure operations).
    // viewerCanEditProject (normal editing: owning OR implementing Department
    // project.edit — project-edit-authorization-service) lets the Edit page
    // render; viewerCanManageProjectDepartments decides whether Department
    // Belongs to / its Sub-department / Implemented by are editable there.
    // UI hints only — PATCH re-checks both.
    const editCapabilities = await getProjectEditCapabilities({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, project.id);
    const canEditProject = editCapabilities.canManageDepartments;
    const workspaceTransfer = canEditProject
      ? {
          options: await getProjectWorkspaceOptions(project.department ? { id: project.department.id, name: project.department.name } : null),
          ...(await getProjectWorkspaceTransferPreview(project.id)),
          businessDepartmentChange: await previewProjectBusinessDepartmentChange(project.id),
        }
      : null;

    // "Implemented by" options for editors: every ACTIVE Department in every
    // Company (Department · Company). Choosing one grants nothing in that
    // Department; managing a Project's implementation Workspaces is a
    // Project-management action (project.edit where the Project belongs —
    // see canAddProjectWorkspace), re-checked on PATCH.
    const implementationOptions = canEditProject ? await listActiveDepartmentPickerOptions() : [];

    return NextResponse.json({ ...(await withViewerActivityData(session.user.id, session.user.role, project)), isFacilitiesServicesWorkspace, facilitiesScorePercent, workspaceTransfer, implementationOptions, facilitiesServicesDepartmentId, viewerCanEditProject: editCapabilities.canEdit, viewerCanManageProjectDepartments: editCapabilities.canManageDepartments, viewerCanManageProjectDepartmentsViaPermission: editCapabilities.canManageDepartmentsViaPermission });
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

    const existing = await prisma.project.findUnique({
      where: { id },
      select: {
        departmentId: true,
        subDepartmentId: true,
        status: true,
        statusDefinitionId: true,
        title: true,
        ownerId: true,
        owners: { select: { id: true } },
        expectedStartDate: true,
        expectedFinishDate: true,
        expectedTotalInitialDays: true,
        expectedTotalInitialDaysOverridden: true,
        actualTotalDays: true,
        actualTotalDaysOverridden: true,
        expenseTypeId: true,
        projectRequestId: true,
        startDate: true,
        endDate: true,
        facilitiesStartPrecision: true,
        facilitiesStartQuarter: true,
        facilitiesStartYear: true,
        facilitiesEndPrecision: true,
        facilitiesEndQuarter: true,
        facilitiesEndYear: true,
      },
    });
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const body = await req.json();
    // Merged with the request-origin-only editable fields (Expected
    // Start/Finish, Expected Total Initial Days override, Expense Type,
    // External) — expectedTotalInitialDays itself is never accepted raw;
    // it is resolved below via lib/project-duration.ts. Accepted for ANY Project being
    // edited, not just ones with projectRequestId set — the UI only ever
    // OFFERS this block for request-origin Projects (see
    // app/(main)/projects/[id]/edit/page.tsx), but there's no extra
    // security boundary being bypassed by also allowing it here: editing
    // these fields still requires the SAME project.edit this route already
    // re-checks above, on a real, already-existing Project. Facilities
    // Services fields are merged in the SAME way, but DO have an extra
    // boundary — see the isFacilitiesWorkspace check below, right after
    // effectiveDepartmentId is resolved.
    const data = updateProjectSchema.merge(updateProjectRequestOriginFieldsSchema).merge(facilitiesProjectFieldsSchema).parse(body);

    // Multi-Workspace authorization (workspace-authorization-service): each
    // kind of change is authorized separately —
    //  - shared Project fields / financial inputs / business Sub-department:
    //    project.edit in the business Department;
    //  - "Department Belongs to": + project.create in the new Department;
    //  - "Implemented by" add / remove / implementation Sub-department:
    //    authorized per Workspace INSIDE the transaction, against the locked,
    //    current associations (see setProjectWorkspaces below).
    const actorRef = { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId };
    const currentWorkspaceIds = await getProjectWorkspaceIds(id);
    const projectRef = { id, departmentId: existing.departmentId, workspaceIds: currentWorkspaceIds };
    const sharedFieldKeys = Object.keys(data).filter((k) => k !== "implementationWorkspaces" && k !== "departmentId" && (data as Record<string, unknown>)[k] !== undefined);
    const businessDepartmentChange = data.departmentId !== undefined && data.departmentId !== null && data.departmentId !== existing.departmentId;
    // Normal editing (project-edit-authorization-service): project.edit in the
    // Department it belongs to OR in one of its PERSISTED "Implemented by"
    // Departments (+ record access). Never derived from payload ids.
    const editRef = { ...projectRef, projectRequestId: existing.projectRequestId };
    if ((sharedFieldKeys.length > 0 || (!data.implementationWorkspaces && !businessDepartmentChange)) && !(await canEditProject(actorRef, editRef))) {
      return NextResponse.json({ error: "Editing this project requires project edit rights in the department it belongs to or in one of its implementing departments.", code: "forbidden" }, { status: 403 });
    }
    // Protected: the business Sub-department is part of the "Department
    // Belongs to" assignment — changing it needs the owning-Department rule.
    // Re-sending the CURRENT value (the edit form always does) is not a change.
    // (Changing Department Belongs to / Implemented by is guarded below.)
    const businessSubDepartmentChange = !businessDepartmentChange && data.subDepartmentId !== undefined && (data.subDepartmentId ?? null) !== (existing.subDepartmentId ?? null);
    // project.department.manage path (canManageProjectDepartmentsViaPermission):
    // canEditProject + the key at the PERSISTED Departments. Additional to the
    // owning-Department rule; on this path the destination needs nothing.
    // Evaluated lazily, once, only for a request that changes a protected value.
    let viaPermissionMemo: boolean | null = null;
    const viaPermission = async () => (viaPermissionMemo ??= await canManageProjectDepartmentsViaPermission(actorRef, editRef));
    const canManageDepartmentsAny = async () => (await canManageProjectDepartments(actorRef, projectRef)) || (await viaPermission());
    if (businessSubDepartmentChange && !(await canManageDepartmentsAny())) {
      return NextResponse.json({ error: "Changing the sub-department of the department this project belongs to requires project edit rights in that department.", code: "forbidden_protected_field" }, { status: 403 });
    }
    // Protected: "Implemented by". An unchanged selection (same Departments and
    // implementation Sub-departments as persisted) is not a change; any real
    // add / remove / sub-department change needs the owning-Department rule.
    // Checked here up front AND again per change inside the transaction.
    if (data.implementationWorkspaces) {
      const { diff } = await diffProjectWorkspaces(prisma, id, data.implementationWorkspaces);
      const implementationChange = diff.added.length > 0 || diff.removed.length > 0 || diff.subDepartmentChanged.length > 0;
      if (implementationChange && !(await canManageDepartmentsAny())) {
        return NextResponse.json({ error: "Changing the implementing departments requires project edit rights in the department the project belongs to.", code: "forbidden_protected_field" }, { status: 403 });
      }
    }

    // expectedStartDate/expectedFinishDate are now `string | null | undefined`
    // (see updateProjectRequestOriginFieldsSchema's doc comment): `undefined`
    // means "untouched, use whatever's already stored"; `null` (or an empty
    // string, belt-and-suspenders) means "explicitly cleared — there is no
    // date". `new Date(null)` would silently coerce to the 1970 epoch rather
    // than "no date", so that case is handled explicitly instead of ever
    // reaching `new Date(...)`. Both dates are independently optional on
    // edit — the finish>=start rule only applies once BOTH are non-null.
    const effectiveExpectedStart =
      data.expectedStartDate !== undefined ? (data.expectedStartDate ? new Date(data.expectedStartDate) : null) : existing.expectedStartDate;
    const effectiveExpectedFinish =
      data.expectedFinishDate !== undefined ? (data.expectedFinishDate ? new Date(data.expectedFinishDate) : null) : existing.expectedFinishDate;
    if (effectiveExpectedStart && effectiveExpectedFinish && effectiveExpectedFinish < effectiveExpectedStart) {
      return NextResponse.json(
        { error: "Expected Finish Date cannot be before Expected Start Date.", code: "invalid_expected_dates" },
        { status: 400 }
      );
    }

    // expenseTypeId is also `string | null | undefined` on edit — `null`
    // (explicitly cleared) or re-sending the SAME id already on this
    // Project skips validation entirely (the second case is what lets an
    // already-set, since-deactivated Expense Type remain settable/
    // re-settable — e.g. re-saving the edit form without touching this
    // field, or saving an unrelated field while it stays as-is). Only a
    // genuinely NEW selection (a different id than what's already stored)
    // is validated — and, unlike the old behavior, that validation now
    // matches creation time's own rule: it must exist AND be active. This
    // is what stops a since-deactivated Expense Type from being newly
    // chosen on a DIFFERENT Project (or re-chosen after having been
    // cleared) via edit, while still never blocking the Project that
    // already legitimately references it.
    if (data.expenseTypeId !== undefined && data.expenseTypeId !== null && data.expenseTypeId !== existing.expenseTypeId) {
      const expenseType = await prisma.projectExpenseType.findUnique({ where: { id: data.expenseTypeId }, select: { id: true, isActive: true } });
      if (!expenseType || !expenseType.isActive) {
        return NextResponse.json({ error: "The selected Expense Type does not exist or is not active.", code: "invalid_expense_type" }, { status: 400 });
      }
    }

    // Workspace transfer — destination authorization (the source's
    // project.edit was checked above). The previous department-move rule:
    // ADMIN exception, otherwise an active destination membership granting
    // project.create — see canTransferProjectToDepartment in
    // lib/services/project-workspace-transfer-service.ts.
    if (businessDepartmentChange) {
      if (!(await viaPermission()) && !(await canChangeProjectBusinessDepartment(actorRef, projectRef, data.departmentId!))) {
        return NextResponse.json({ error: "Changing the department this project belongs to requires project edit rights in its current department and project creation rights in the new one.", code: "forbidden_destination" }, { status: 403 });
      }
    }
    const effectiveWorkspaceIds = data.implementationWorkspaces ? data.implementationWorkspaces.map((w) => w.departmentId) : currentWorkspaceIds;

    const {
      memberIds,
      startDate,
      endDate,
      expectedStartDate,
      expectedFinishDate,
      expectedTotalInitialDaysOverride,
      actualTotalDaysOverride,
      ownerIds,
      status: requestedStatus,
      statusDefinitionId: requestedStatusDefinitionId,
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
      implementationWorkspaces: requestedWorkspaces,
      ...rest
    } = data;
    const effectiveDepartmentId = data.departmentId !== undefined ? data.departmentId : existing.departmentId;

    // Organizational Audience — available on every Project. `undefined`
    // (key omitted) leaves that set untouched; an explicit array (even
    // empty) REPLACES the full set — same "omitted vs. explicit" PATCH
    // convention as every other optional field on this route. Department
    // and Business Unit audience are independently omittable — resolving
    // BOTH together only when both are actually present would otherwise
    // wrongly treat an omitted one as "clear it".
    // Business Unit Audience is not available for Projects created from a
    // Project Request (persisted origin: projectRequestId), matching
    // createProjectFromRequestSchema at creation time. A PATCH may keep or
    // remove existing (historical) Business Unit associations but may never
    // ADD one — and since the edit page doesn't send this field for such a
    // Project, historical associations are never removed automatically.
    if (existing.projectRequestId && audienceBusinessUnitIds !== undefined) {
      const current = await prisma.project.findUnique({ where: { id }, select: { audienceBusinessUnits: { select: { id: true } } } });
      const currentIds = new Set((current?.audienceBusinessUnits ?? []).map((b) => b.id));
      if (audienceBusinessUnitIds.some((buId) => !currentIds.has(buId))) {
        return NextResponse.json(
          { error: "Business Units cannot be added to the Audience of a Project created from a Project Request.", code: "audience_business_units_not_allowed" },
          { status: 422 }
        );
      }
    }

    let resolvedAudienceDepartmentIds: string[] | undefined;
    let resolvedAudienceBusinessUnitIds: string[] | undefined;
    if (audienceDepartmentIds !== undefined || audienceBusinessUnitIds !== undefined) {
      const resolution = await resolveProjectAudienceOrganizationalIds(audienceDepartmentIds ?? [], audienceBusinessUnitIds ?? []);
      if (!resolution.ok) {
        const message =
          resolution.code === "invalid_audience_department"
            ? "One or more selected Audience Departments do not exist or are not active."
            : "One or more selected Audience Business Units do not exist.";
        return NextResponse.json({ error: message, code: resolution.code }, { status: 400 });
      }
      if (audienceDepartmentIds !== undefined) resolvedAudienceDepartmentIds = resolution.departmentIds;
      if (audienceBusinessUnitIds !== undefined) resolvedAudienceBusinessUnitIds = resolution.businessUnitIds;
    }

    // Owner(s) — Request-origin Projects only, same eligibility as Project
    // setup (resolveSystemWideActiveUserIds: real, active users,
    // system-wide; at least one). Authorization is this route's existing
    // project.edit gate above. The primary owner (ownerId) is kept when
    // still selected, otherwise the first selected owner becomes primary.
    // Ownership-derived access (hasProjectViewAccess, "My Projects") is
    // computed live from these relations, so it follows the change. The
    // Project Request (requester, approvals) and related Activities/Tickets
    // are never touched.
    //
    // Manual Projects (owner-approved 2026-12-22): same edit gate, same
    // "primary kept if still selected" rule, but with the Responsible-People
    // retention semantics — an owner ALREADY stored is kept even if since
    // deactivated (never silently removed; removing it is allowed), and only
    // NEWLY added owners must be real, active users.
    let ownerWrite: { ownerId: string; owners: { set: { id: string }[] } } | undefined;
    if (!existing.projectRequestId && ownerIds !== undefined) {
      const deduped = Array.from(new Set(ownerIds.map((oid) => oid.trim()).filter((oid) => oid.length > 0)));
      // The stored primary ownerId always counts as an existing Owner: legacy
      // manual Projects have it with an empty `owners` set, and it must be
      // retained (even if since deactivated) like any other stored Owner.
      const currentOwnerIds = new Set([...existing.owners.map((o) => o.id), existing.ownerId]);
      const added = deduped.filter((oid) => !currentOwnerIds.has(oid));
      const resolvedAdded = await resolveSystemWideActiveUserIds(added);
      if (deduped.length === 0 || resolvedAdded === null) {
        return NextResponse.json({ error: "Select at least one Owner — every newly added Owner must be a real, active user.", code: "invalid_project_owner", field: "ownerIds" }, { status: 400 });
      }
      const primary = deduped.includes(existing.ownerId) ? existing.ownerId : deduped[0];
      ownerWrite = { ownerId: primary, owners: { set: deduped.map((oid) => ({ id: oid })) } };
    }
    if (existing.projectRequestId && ownerIds !== undefined) {
      const resolvedOwners = await resolveSystemWideActiveUserIds(ownerIds);
      if (!resolvedOwners || resolvedOwners.length === 0) {
        return NextResponse.json({ error: "Select at least one Owner — every Owner must be a real, active user.", code: "invalid_project_owner" }, { status: 400 });
      }
      const primary = resolvedOwners.includes(existing.ownerId) ? existing.ownerId : resolvedOwners[0];
      ownerWrite = { ownerId: primary, owners: { set: resolvedOwners.map((oid) => ({ id: oid })) } };
    }

    // Individual Audience — available on every Project as of Phase 1.1,
    // same independent omit-vs-replace semantics as the Organizational
    // Audience fields above (omitted leaves it untouched; an explicit
    // array, even empty, replaces the full set).
    let resolvedAudienceUserIds: string[] | undefined;
    if (audienceIds !== undefined) {
      const resolved = await resolveSystemWideActiveUserIds(audienceIds);
      if (resolved === null) {
        return NextResponse.json({ error: "One or more selected Audience users are not real, active users.", code: "invalid_audience" }, { status: 400 });
      }
      resolvedAudienceUserIds = resolved;
    }

    // Responsible People (Phase 2) — same independent omit-vs-replace
    // semantics, own separate relation. Same retention semantics as Members:
    // EXISTING Responsible People are preserved even if they have since
    // become inactive (never silently removed; removing them is allowed);
    // system-wide active-user eligibility is enforced only for NEWLY added
    // ones — so adding or re-adding (after a saved removal) an inactive
    // user is rejected.
    let resolvedResponsiblePeopleIds: string[] | undefined;
    if (responsiblePeopleIds !== undefined) {
      const requested = Array.from(new Set(responsiblePeopleIds.map((rid) => rid.trim()).filter((rid) => rid.length > 0)));
      const currentResponsibleIds = new Set(
        (await prisma.project.findUnique({ where: { id }, select: { responsiblePeople: { select: { id: true } } } }))?.responsiblePeople.map((r) => r.id) ?? []
      );
      const newlyAdded = requested.filter((rid) => !currentResponsibleIds.has(rid));
      if ((await resolveSystemWideActiveUserIds(newlyAdded)) === null) {
        return NextResponse.json({ error: "One or more selected Responsible People are not real, active users.", code: "invalid_responsible_people" }, { status: 400 });
      }
      resolvedResponsiblePeopleIds = requested;
    }

    // Facilities Services-only metadata — rejected outright (requirement:
    // "prevent unauthorized changes") for a Project whose EFFECTIVE
    // department (after this same request's own possible departmentId
    // change) isn't Facilities Services. This is also what keeps a
    // Project's HISTORICAL Facilities metadata safe once it's been moved
    // out: nothing in this route ever clears those columns on a
    // department change away (see the data object built below — the
    // facilities keys are simply never touched when !isFacilitiesWorkspace,
    // left exactly as they were), and this same check stops anyone from
    // writing new values into them from that point on. Checked against the
    // RAW body, same reasoning as POST /api/projects.
    const facilitiesServicesDepartmentId = await getFacilitiesServicesDepartmentId();
    // Facilities-specific fields apply while Facilities Services is one of the
    // Project's IMPLEMENTATION Workspaces. Removing that Workspace never
    // erases already-stored Facilities data (it is simply no longer editable).
    const isFacilitiesWorkspace = !!facilitiesServicesDepartmentId && effectiveWorkspaceIds.includes(facilitiesServicesDepartmentId);
    if (!isFacilitiesWorkspace && hasFacilitiesFieldsPresent(body)) {
      return NextResponse.json(
        { error: "Facilities-specific fields can only be set for a Project in the Facilities Services department.", code: "facilities_fields_not_allowed" },
        { status: 400 }
      );
    }
    // Only recomputed when THIS request actually touches a date or a
    // facilities-only field — editing, say, just the title must never
    // silently re-persist (and re-derive) an unrelated Start/End.
    const facilitiesRelevantFieldsTouched =
      startDate !== undefined ||
      endDate !== undefined ||
      facilitiesStartPrecision !== undefined ||
      facilitiesStartQuarter !== undefined ||
      facilitiesStartYear !== undefined ||
      facilitiesEndPrecision !== undefined ||
      facilitiesEndQuarter !== undefined ||
      facilitiesEndYear !== undefined;
    let facilitiesWrite: ResolvedFacilitiesWrite | null = null;
    if (isFacilitiesWorkspace && facilitiesRelevantFieldsTouched) {
      const effectiveStartPrecision = facilitiesStartPrecision !== undefined ? facilitiesStartPrecision : existing.facilitiesStartPrecision;
      const effectiveEndPrecision = facilitiesEndPrecision !== undefined ? facilitiesEndPrecision : existing.facilitiesEndPrecision;
      const startSwitchedAwayFromQuarter = existing.facilitiesStartPrecision === "QUARTER" && effectiveStartPrecision !== "QUARTER" && startDate === undefined;
      const endSwitchedAwayFromQuarter = existing.facilitiesEndPrecision === "QUARTER" && effectiveEndPrecision !== "QUARTER" && endDate === undefined;
      const resolution = resolveFacilitiesWrite({
        startPrecision: effectiveStartPrecision,
        startQuarter: facilitiesStartQuarter !== undefined ? facilitiesStartQuarter : existing.facilitiesStartQuarter,
        startYear: facilitiesStartYear !== undefined ? facilitiesStartYear : existing.facilitiesStartYear,
        // Never fall back to the EXISTING startDate when this request is
        // switching Start away from QUARTER — that existing value IS the
        // old quarter-derived boundary, and falling back to it here would
        // silently re-persist it as if it had just been typed in as an
        // exact date (exactly what switchedAwayFromQuarter below exists
        // to reject instead).
        startExact: startDate !== undefined ? startDate : startSwitchedAwayFromQuarter ? null : existing.startDate ? existing.startDate.toISOString() : null,
        endPrecision: effectiveEndPrecision,
        endQuarter: facilitiesEndQuarter !== undefined ? facilitiesEndQuarter : existing.facilitiesEndQuarter,
        endYear: facilitiesEndYear !== undefined ? facilitiesEndYear : existing.facilitiesEndYear,
        endExact: endDate !== undefined ? endDate : endSwitchedAwayFromQuarter ? null : existing.endDate ? existing.endDate.toISOString() : null,
        switchedAwayFromQuarter: { start: startSwitchedAwayFromQuarter, end: endSwitchedAwayFromQuarter },
      });
      if (!resolution.ok) {
        return NextResponse.json({ error: facilitiesResolutionErrorMessage(resolution.error), code: resolution.error.code }, { status: 400 });
      }
      facilitiesWrite = resolution.value;
    }

    // Category/Estimated-Actual Cost/Notes: plain direct inputs, no
    // resolver/derivation involved (unlike Start/End) — computed once and
    // applied the same way regardless of whether this request also touched
    // a date field. `undefined` (key omitted) leaves the column untouched;
    // `null` explicitly clears it. Never touched at all when
    // !isFacilitiesWorkspace, which is what preserves a Project's
    // historical Facilities cost data once it's moved to another
    // department (same reasoning as facilitiesCompany/facilitiesLocation).
    const facilitiesDirectFields = isFacilitiesWorkspace
      ? {
          facilitiesCategory: facilitiesCategory !== undefined ? facilitiesCategory : undefined,
          facilitiesEstimatedCost: facilitiesEstimatedCost !== undefined ? facilitiesEstimatedCost : undefined,
          facilitiesEstimatedCostNotes: facilitiesEstimatedCostNotes !== undefined ? facilitiesEstimatedCostNotes : undefined,
          facilitiesActualCost: facilitiesActualCost !== undefined ? facilitiesActualCost : undefined,
          facilitiesActualCostNotes: facilitiesActualCostNotes !== undefined ? facilitiesActualCostNotes : undefined,
          // Plain booleans — `undefined` (key omitted) leaves the column
          // untouched; an explicit `false` is a real, intentional write
          // (there is no tri-state "clear" for a non-nullable Boolean
          // column), same "!== undefined" convention as every field above.
          facilitiesPlannedForAnnualTargets: facilitiesPlannedForAnnualTargets !== undefined ? facilitiesPlannedForAnnualTargets : undefined,
          facilitiesIsBigProject: facilitiesIsBigProject !== undefined ? facilitiesIsBigProject : undefined,
          // Project Scoring's two persisted inputs — same convention as
          // every field above: `undefined` leaves the column untouched,
          // `null` explicitly clears it. Importance Score/Score are
          // derived, never written here.
          facilitiesProjectImportanceOverall: facilitiesProjectImportanceOverall !== undefined ? facilitiesProjectImportanceOverall : undefined,
          facilitiesProjectScore: facilitiesProjectScore !== undefined ? facilitiesProjectScore : undefined,
        }
      : {};

    if (memberIds && memberIds.length > 0) {
      // Assignability is enforced for NEWLY added Members only (against the
      // Project's effective — possibly new — department). Existing Members
      // are preserved as-is, including across a Workspace transfer: never
      // silently removed, never granted any new membership/permission.
      const currentMemberIds = new Set(
        (await prisma.project.findUnique({ where: { id }, select: { members: { select: { id: true } } } }))?.members.map((m) => m.id) ?? []
      );
      for (const userId of memberIds.filter((m) => !currentMemberIds.has(m))) {
        let assignable = false;
        for (const w of effectiveWorkspaceIds) if (await userHasAssignablePermissionForEntity(userId, "project", w)) { assignable = true; break; }
        if (!assignable) {
          return NextResponse.json(
            { error: "One or more selected members cannot be assigned to projects in this department.", code: "assignee_not_assignable" },
            { status: 400 }
          );
        }
      }
    }

    if (rest.subDepartmentId) {
      const valid = await validateSubDepartmentInDepartment(rest.subDepartmentId, effectiveDepartmentId);
      if (!valid) {
        return NextResponse.json(
          { error: "The selected sub-department does not belong to this project's department.", code: "subdepartment_department_mismatch" },
          { status: 400 }
        );
      }
    }

    // Plain (non-Facilities-resolved) Start/End write: undefined (key
    // omitted) leaves the column untouched; null/"" (explicitly cleared)
    // persists NULL; a real value persists the parsed Date.
    const plainStartDateWrite = startDate === undefined ? undefined : startDate ? new Date(startDate) : null;
    const plainEndDateWrite = endDate === undefined ? undefined : endDate ? new Date(endDate) : null;

    // Durations — the ONE canonical resolver (lib/project-duration.ts),
    // in working days. Any other (unrelated) update leaves both the value
    // and its manual/automatic mode exactly as stored. In automatic mode a
    // date change recalculates; a manual override is kept until an explicit
    // reset (override = null). Durations never modify dates. The effective
    // dates are exactly the values persisted by this same update.
    const effectiveActualStart = facilitiesWrite ? facilitiesWrite.startDate : plainStartDateWrite !== undefined ? plainStartDateWrite : existing.startDate;
    const effectiveActualEnd = facilitiesWrite ? facilitiesWrite.endDate : plainEndDateWrite !== undefined ? plainEndDateWrite : existing.endDate;
    // Re-resolved only when this duration's dates ACTUALLY CHANGE (not merely
    // re-sent by the full-snapshot edit form), or when its mode is
    // explicitly switched: a numeric override, or a reset (null) of a
    // currently MANUAL value. A null for an already-automatic duration with
    // unchanged dates is a no-op — so an unrelated save never silently
    // rewrites a stored value (e.g. a historical calendar-day value from
    // before the working-day rule).
    // Working Days Calendar — loaded only when a duration is (re)calculated.
    let workingCalendar: Awaited<ReturnType<typeof loadWorkingCalendar>> | null = null;
    const calendar = async () => (workingCalendar ??= await loadWorkingCalendar());
    const actualDatesChanged = !isSameDateOnly(effectiveActualStart, existing.startDate) || !isSameDateOnly(effectiveActualEnd, existing.endDate);
    const actualDurationTouched =
      actualDatesChanged || typeof actualTotalDaysOverride === "number" || (actualTotalDaysOverride === null && existing.actualTotalDaysOverridden);
    const actualDuration = actualDurationTouched
      ? resolveProjectDuration({
          calendar: await calendar(),
          start: effectiveActualStart,
          finish: effectiveActualEnd,
          override: actualTotalDaysOverride,
          current: { value: existing.actualTotalDays, overridden: existing.actualTotalDaysOverridden },
        })
      : null;
    const expectedDatesChanged =
      !isSameDateOnly(effectiveExpectedStart, existing.expectedStartDate) || !isSameDateOnly(effectiveExpectedFinish, existing.expectedFinishDate);
    const expectedDurationTouched =
      expectedDatesChanged ||
      typeof expectedTotalInitialDaysOverride === "number" ||
      (expectedTotalInitialDaysOverride === null && existing.expectedTotalInitialDaysOverridden);
    const expectedDuration = expectedDurationTouched
      ? resolveProjectDuration({
          calendar: await calendar(),
          start: effectiveExpectedStart,
          finish: effectiveExpectedFinish,
          override: expectedTotalInitialDaysOverride,
          current: { value: existing.expectedTotalInitialDays, overridden: existing.expectedTotalInitialDaysOverridden },
        })
      : null;

    // Department changed but no explicit new sub-department was given — the
    // stale one (if any) can no longer be valid, so it's cleared.
    const departmentChanging = businessDepartmentChange;

    // A Workspace change moves the Project AND all its linked Activities in
    // ONE transaction (all-or-nothing) — the canonical transfer mechanism
    // (lib/services/project-workspace-transfer-service.ts). Without a
    // department change this is exactly the previous single update.
    // Project Status — the shared resolver against the CURRENT (definition,
    // canonical) pair: contradictory values / newly selected inactive
    // statuses are rejected; a legacy enum `status` equal to the current
    // canonical state never replaces a custom (or inactive) definition.
    const statusResolution = await resolveProjectStatusWrite(
      { status: requestedStatus, statusDefinitionId: requestedStatusDefinitionId },
      { status: existing.status, statusDefinitionId: existing.statusDefinitionId }
    );
    if (!statusResolution.ok) {
      return NextResponse.json({ error: statusResolution.error.message, code: statusResolution.error.code }, { status: statusResolution.error.code === "invalid_status_definition" ? 400 : 409 });
    }
    const statusWrite = statusResolution.write;
    // A status change may REOPEN a terminal Project, whose non-terminal
    // Activities then adopt the current master costs. Their Task Sub Types
    // are share-locked FIRST inside the transaction (global lock order:
    // TaskSubType → Project → Activity, same as the master-cost update).
    const reopenSubTypeIds = statusWrite
      ? (await prisma.projectActivity.findMany({ where: { projectId: id, taskSubTypeId: { not: null } }, select: { taskSubTypeId: true }, distinct: ["taskSubTypeId"] })).map((r) => r.taskSubTypeId)
      : [];

    let transferredActivityCount = 0;
    let feedbackNotifyUserIds: string[] = [];
    const project = await prisma.$transaction(async (tx) => {
      const masterCosts = statusWrite ? await lockTaskSubTypeCostShared(tx, reopenSubTypeIds) : new Map();
      // The Project's status as of THIS transaction, read under a row lock:
      // concurrent PATCHes serialize here, so exactly one of them observes
      // the genuine non-COMPLETED -> COMPLETED transition below.
      await lockProject(tx, id);
      const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM "Project" WHERE id = ${id} FOR UPDATE`;
      // Multi-Workspace: re-authorize against the CURRENT business Department
      // and Workspace associations under the row lock (the checks above ran on
      // a pre-transaction read; a concurrent change or a permission revoked in
      // between must not slip through). Same centralized rules.
      const current = await tx.project.findUniqueOrThrow({ where: { id }, select: { departmentId: true } });
      let lockedViaPermission = false;
      {
        const lockedRef = { id, departmentId: current.departmentId, workspaceIds: (await tx.projectImplementationWorkspace.findMany({ where: { projectId: id }, select: { departmentId: true } })).map((w) => w.departmentId) };
        if ((sharedFieldKeys.length > 0 || (!data.implementationWorkspaces && !businessDepartmentChange)) && !(await canEditProject(actorRef, { ...lockedRef, projectRequestId: existing.projectRequestId }, tx))) {
          throw new WorkspaceAuthorizationError("Editing this project requires project edit rights in the department it belongs to or in one of its implementing departments.");
        }
        // project.department.manage path, re-evaluated against the CURRENT
        // (locked, pre-change) associations — reused for "Implemented by" below.
        lockedViaPermission = (businessSubDepartmentChange || businessDepartmentChange || !!requestedWorkspaces)
          && (await canManageProjectDepartmentsViaPermission(actorRef, { ...lockedRef, projectRequestId: existing.projectRequestId }, tx));
        if (businessSubDepartmentChange && !lockedViaPermission && !(await canManageProjectDepartments(actorRef, lockedRef))) {
          throw new WorkspaceAuthorizationError("Changing the sub-department of the department this project belongs to requires project edit rights in that department.");
        }
        if (businessDepartmentChange && !lockedViaPermission && !(await canChangeProjectBusinessDepartment(actorRef, lockedRef, data.departmentId!))) {
          throw new WorkspaceAuthorizationError("Changing the department this project belongs to requires project edit rights in its current department and project creation rights in the new one.");
        }
      }
      const updated = await tx.project.update({
      where: { id },
      data: {
        ...rest,
        ...(statusWrite ? { status: statusWrite.status, statusDefinitionId: statusWrite.statusDefinitionId } : {}),
        // Business Department / Sub-department changes go through
        // changeProjectBusinessDepartment below (audited, inheriting
        // Activities follow, Workspaces untouched).
        departmentId: undefined,
        subDepartmentId: departmentChanging ? undefined : rest.subDepartmentId,
        // Facilities Services, and this request actually touched a
        // relevant field: the resolved write wins (already derived
        // startDate/endDate from whichever of Quarter/Exact applies).
        // Everything else (including a Facilities Project whose date
        // fields this particular request doesn't touch at all): the
        // exact, unmodified pre-existing behavior — `rest` never includes
        // the 8 facilities keys (destructured out above), so they're
        // simply left untouched here, which is also what preserves a
        // Project's HISTORICAL Facilities metadata once it's moved to a
        // different department (nothing in this branch ever clears it).
        ...(facilitiesWrite
          ? {
              ...facilitiesWrite,
              facilitiesCompany: facilitiesCompany !== undefined ? facilitiesCompany : undefined,
              facilitiesLocation: facilitiesLocation !== undefined ? facilitiesLocation : undefined,
              ...facilitiesDirectFields,
            }
          : {
              startDate: plainStartDateWrite,
              endDate: plainEndDateWrite,
              ...(isFacilitiesWorkspace
                ? { facilitiesCompany: facilitiesCompany !== undefined ? facilitiesCompany : undefined, facilitiesLocation: facilitiesLocation !== undefined ? facilitiesLocation : undefined }
                : {}),
              ...facilitiesDirectFields,
            }),
        // undefined (key omitted) -> leave untouched; null/"" (explicitly
        // cleared) -> persist NULL; a real value -> the parsed Date. Reuses
        // the exact same effective values already computed above for the
        // finish>=start check, so the two can never disagree.
        expectedStartDate: expectedStartDate === undefined ? undefined : effectiveExpectedStart,
        expectedFinishDate: expectedFinishDate === undefined ? undefined : effectiveExpectedFinish,
        ...(expectedDuration ? { expectedTotalInitialDays: expectedDuration.value, expectedTotalInitialDaysOverridden: expectedDuration.overridden } : {}),
        ...(actualDuration ? { actualTotalDays: actualDuration.value, actualTotalDaysOverridden: actualDuration.overridden } : {}),
        members: memberIds
          ? { set: memberIds.map((memberId) => ({ id: memberId })) }
          : undefined,
        audience: resolvedAudienceUserIds !== undefined ? { set: resolvedAudienceUserIds.map((id) => ({ id })) } : undefined,
        audienceDepartments: resolvedAudienceDepartmentIds !== undefined ? { set: resolvedAudienceDepartmentIds.map((id) => ({ id })) } : undefined,
        audienceBusinessUnits: resolvedAudienceBusinessUnitIds !== undefined ? { set: resolvedAudienceBusinessUnitIds.map((id) => ({ id })) } : undefined,
        responsiblePeople: resolvedResponsiblePeopleIds !== undefined ? { set: resolvedResponsiblePeopleIds.map((id) => ({ id })) } : undefined,
        ...(ownerWrite ?? {}),
      },
      include: PROJECT_INCLUDE,
      });
      const actor = await auditActorFor(session.user.id);
      if (departmentChanging && data.departmentId) {
        const change = await changeProjectBusinessDepartment(tx, { id, title: updated.title }, data.departmentId, rest.subDepartmentId ?? null, actor);
        transferredActivityCount = change.followed.length;
      }
      if (requestedWorkspaces) {
        // Re-authorize against the CURRENT associations under the Project's
        // row lock (already held above) — concurrent changes can't slip in.
        const { diff } = await diffProjectWorkspaces(tx, id, requestedWorkspaces);
        const lockedIds = (await tx.projectImplementationWorkspace.findMany({ where: { projectId: id }, select: { departmentId: true } })).map((w) => w.departmentId);
        const lockedRef = { id, departmentId: current.departmentId, workspaceIds: lockedIds };
        if (!lockedViaPermission) for (const a of diff.added) if (!(await canAddProjectWorkspace(actorRef, lockedRef, a.departmentId))) throw new WorkspaceAuthorizationError("Changing the implementing departments requires project edit rights in the department the project belongs to.");
        if (!lockedViaPermission) for (const r of diff.removed) if (!(await canRemoveProjectWorkspace(actorRef, lockedRef, r))) throw new WorkspaceAuthorizationError("Changing the implementing departments requires project edit rights in the department the project belongs to.");
        if (!lockedViaPermission) for (const c of diff.subDepartmentChanged) if (!(await canEditProjectWorkspaceSubDepartment(actorRef, lockedRef, c.departmentId))) throw new WorkspaceAuthorizationError("Changing an implementation sub-department requires project edit rights in the department the project belongs to.");
        await setProjectWorkspaces(tx, { id, title: updated.title }, requestedWorkspaces, actor);
      }
      // Reopen (terminal → non-terminal, configured flags): non-terminal
      // Activities adopt the current master costs; terminal ones keep theirs.
      if (statusWrite && locked && locked.status !== updated.status) {
        const terminal = await getProjectTerminalConfigsForDepartments(updated.departmentId ? [updated.departmentId] : []);
        if (resolveProjectTerminal(terminal, updated.departmentId, locked.status as typeof updated.status) && !resolveProjectTerminal(terminal, updated.departmentId, updated.status)) {
          const refreshed = await refreshReopenedProjectCosts(tx, id, masterCosts);
          // The response carries the Activities' cost figures — re-read them.
          if (refreshed.updated > 0) updated.activities = (await tx.project.findUniqueOrThrow({ where: { id }, include: PROJECT_INCLUDE })).activities;
        }
      }
      // Persisted Feedback obligations — atomic with the completion itself
      // (request-origin Projects only; see recordProjectFeedbackObligationsInTransaction).
      if (locked?.status !== "COMPLETED" && updated.status === "COMPLETED" && updated.projectRequestId) {
        feedbackNotifyUserIds = (await recordProjectFeedbackObligationsInTransaction(tx, id)).notifyUserIds;
      }
      return updated;
    });

    if (departmentChanging) {
      // No persistent Project/Activity audit table exists (only
      // TicketHistory) — recorded through the existing server logging.
      console.info("[project-workspace-transfer]", JSON.stringify({
        projectId: id,
        actorUserId: session.user.id,
        sourceDepartmentId: existing.departmentId,
        destinationDepartmentId: data.departmentId,
        transferredActivities: transferredActivityCount,
        at: new Date().toISOString(),
      }));
    }

    // Publish ONLY after the update has actually committed above — never
    // before. One coalesced publish per request regardless of how many
    // list-relevant fields changed together (a compound PATCH never fires
    // more than once here). Fire-and-forget/non-blocking: a realtime
    // publish failure must never fail (or even slow down) a mutation that
    // already succeeded. See lib/realtime/project-list-invalidation.ts's
    // doc comment for why this is a separate channel from tickets'/
    // activities', reusing the same established LISTEN/NOTIFY + SSE +
    // debounced router.refresh() mechanism.
    if (PROJECT_LIST_RELEVANT_FIELDS.some((field) => data[field] !== undefined)) {
      publishProjectListInvalidation();
    }

    // Cross-entity: the Activity List/Grid views render `activity.project.title`
    // for every linked activity — a rename must refresh those lists too, or
    // they'd keep showing the project's old name until an unrelated refresh.
    // Gated on an ACTUAL value change (not just "title present in the
    // payload") since this is the one cross-entity case cheap to diff
    // precisely against `existing` fetched above. Department/other Project
    // field changes are deliberately NOT propagated to the Activity list:
    // an Activity's own `departmentId` is an independent field, never
    // derived from its parent Project's, so moving a Project between
    // departments doesn't change anything the Activity list itself renders,
    // filters, or scopes on.
    // A Workspace transfer moves the Project's Activities too — Activity
    // lists (scoped by Activity department) must refresh in both the source
    // and destination Workspaces.
    if ((data.title !== undefined && data.title !== existing.title) || (departmentChanging && transferredActivityCount > 0)) {
      publishActivityListInvalidation();
    }

    // Notify + email ONLY the Feedback obligations this save just created
    // (in the transaction above, on the genuine non-COMPLETED -> COMPLETED
    // transition of a request-origin Project) — and only after commit. An
    // unrelated edit, a repeated/concurrent COMPLETED PATCH, or a
    // re-completion for already-requested users notifies nobody new.
    // notifyNewProjectFeedbackObligations never throws (in-app + email
    // failures are caught/logged inside it).
    if (feedbackNotifyUserIds.length > 0) {
      await notifyNewProjectFeedbackObligations({ id: project.id, title: project.title }, feedbackNotifyUserIds);
    }

    // Recomputed from the just-committed row, same as GET — a Save always
    // reflects the result of what was just saved, never a stale value
    // from before this request (see the "Edit" UX: the displayed Score
    // refreshes after Save).
    const facilitiesScorePercent = isFacilitiesWorkspace
      ? computeFacilitiesScorePercent(project.facilitiesProjectImportanceOverall, project.facilitiesProjectScore, await getFacilitiesImportanceGroupCounts())
      : null;

    return NextResponse.json({ ...(await withViewerActivityData(session.user.id, session.user.role, project)), isFacilitiesServicesWorkspace: isFacilitiesWorkspace, facilitiesScorePercent });
  } catch (error: any) {
    if (error instanceof WorkspaceAuthorizationError) return NextResponse.json({ error: error.message, code: "forbidden_workspace" }, { status: 403 });
    if (error instanceof WorkspaceRuleError) {
      return NextResponse.json({ error: error.message, code: error.code, field: "implementationWorkspaces", details: error.details }, { status: 400 });
    }
    const statusRejection = projectStatusTriggerRejection(error);
    if (statusRejection) return statusRejection;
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

    const project = await prisma.project.findUnique({
      where: { id },
      select: { id: true, departmentId: true, _count: { select: { activities: true } } },
    });
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    // Department-scoped, same resolver as GET/PATCH above — project.delete
    // is its own permission (DEPARTMENT_ADMIN has it granted independently
    // of project.edit; see prisma/seed.ts), never inferred from
    // project.edit and never requiring global Role.ADMIN. canActOnEntity's
    // own canViewAllDepartments(role) bypass keeps a real System Admin's
    // behavior exactly as it was.
    const canDelete = await hasEffectiveProjectPermission(session.user.id, session.user.role, session.user.customRoleId, project.departmentId, "project.delete");
    if (!canDelete) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Safe cascade behaviour (no migration needed):
    //   Ticket.projectId        → nullable, DB SetNull default
    //   ProjectActivity.projectId → onDelete: SetNull (explicit in schema)
    //   _ProjectMembers join rows → DB CASCADE (implicit M2M)
    //   _GoalProjects join rows   → DB CASCADE (implicit M2M)
    // Re-authorized under the Project row lock against its CURRENT business
    // Department (a concurrent change / revoked permission must not slip in).
    await prisma.$transaction(async (tx) => {
      await lockProject(tx, id);
      const current = await tx.project.findUnique({ where: { id }, select: { departmentId: true } });
      if (!current) throw new WorkspaceRuleError("project_not_found", "Project not found.");
      if (!(await canDeleteProject({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, { id, departmentId: current.departmentId, workspaceIds: [] }))) {
        throw new WorkspaceAuthorizationError("Deleting this project requires project delete rights in the department it belongs to.");
      }
      await tx.project.delete({ where: { id } });
    });

    // The deleted project disappears from every Project list.
    publishProjectListInvalidation();
    // Cross-entity: any activity that belonged to this project just had its
    // projectId SetNull'd (never cascade-deleted) — the Activity List's
    // "Project" column for each of them now shows "Standalone" instead of
    // this project's title, so those lists need refreshing too. Only
    // published when this project actually had linked activities.
    if (project._count.activities > 0) {
      publishActivityListInvalidation();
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
    if (error instanceof WorkspaceRuleError && error.code === "project_not_found") return NextResponse.json({ error: "Project not found" }, { status: 404 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
