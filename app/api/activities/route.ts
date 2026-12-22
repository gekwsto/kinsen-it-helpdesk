import { NextRequest, NextResponse } from "next/server";
import { lockTaskSubTypeCostShared } from "@/lib/services/task-sub-type-cost-service";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";
import { areActiveRelatedUsers, isAssignableInAnyWorkspace } from "@/lib/services/workspace-authorization-service";
import { canCreateActivityInProject } from "@/lib/services/project-access-service";
import { canReadActivity, hasProjectReadAccess, manualActivityOwnerWhere, restrictedProjectActivityIds, RESTRICTED_PROJECT_TITLE } from "@/lib/services/pm-visibility-service";
import { initializeActivityWorkspaces, auditActorFor, WorkspaceRuleError } from "@/lib/services/workspace-assignment-service";
import { prisma } from "@/lib/prisma";
import { requireAuth, SessionExpiredError } from "@/lib/permissions";
import {
  buildActivityListWhere,
  resolveDepartmentForCreate,
  hasEffectiveModulePermission,
  departmentDenialMessage,
  departmentDenialStatus,
} from "@/lib/services/department-scope-service";
import { getModuleWorkspace } from "@/lib/services/workspace-service";
import { userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { validateSubDepartmentInDepartment } from "@/lib/services/sub-department-service";
import { createActivitySchema, requestOriginActivityMissingFields } from "@/lib/validations";
import { getActivityProgressFromStatus, ActivityProgressConfigurationError } from "@/lib/activities/activity-progress";
import { recalculateProjectRollup } from "@/lib/projects/progress-rollup";
import { publishActivityListInvalidation } from "@/lib/realtime/activity-list-invalidation";
import { publishProjectListInvalidation } from "@/lib/realtime/project-list-invalidation";
import { actualDaysFromCompletion } from "@/lib/date-only";
import { resolveActivityExpectedDays } from "@/lib/project-duration";
import { computeActivityFinancials } from "@/lib/services/project-financials-service";
import { getAppendSequenceLocked } from "@/lib/services/activity-sequence-service";
import { ActivityStatus } from "@prisma/client";

export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const { searchParams } = new URL(req.url);

    const projectId = searchParams.get("projectId");
    const status = searchParams.get("status");
    const assignedUserId = searchParams.get("assignedUserId");
    const departmentId = searchParams.get("departmentId");
    const subDepartmentId = searchParams.get("subDepartmentId");

    const scope = await buildActivityListWhere(session.user.id, session.user.role, departmentId);
    if ("denied" in scope) {
      return NextResponse.json({ error: "You don't have access to this department" }, { status: 403 });
    }

    // Read-only ownership of manual Activities (owner-approved 2026-12-22):
    // the unscoped list also returns Activities the caller owns. An explicit
    // Department filter (Ticket / link pickers) is never widened. Listing
    // grants nothing operational — linking/editing is re-checked server-side.
    const readScope = departmentId || Object.keys(scope).length === 0 ? scope : { OR: [scope, manualActivityOwnerWhere(session.user.id)] };
    const andConditions: any[] = [readScope];
    if (subDepartmentId) andConditions.push({ subDepartmentId });
    if (projectId) andConditions.push({ projectId });
    const validStatuses = Object.values(ActivityStatus) as string[];
    if (status && validStatuses.includes(status)) andConditions.push({ status: status as ActivityStatus });
    if (assignedUserId) andConditions.push({ assignedUsers: { some: { id: assignedUserId } } });
    // Classification filters — same "yes" / "no" contract as the /activities page.
    const extraRequirement = searchParams.get("extraRequirement");
    const dayToDayTask = searchParams.get("dayToDayTask");
    if (extraRequirement === "yes" || extraRequirement === "no") andConditions.push({ isExtraRequirement: extraRequirement === "yes" });
    if (dayToDayTask === "yes" || dayToDayTask === "no") andConditions.push({ isDayToDayTask: dayToDayTask === "yes" });

    const where: any = { AND: andConditions };

    const activities = await prisma.projectActivity.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: {
        project: { select: { id: true, title: true } },
        assignedUsers: { select: { id: true, name: true, email: true, image: true } },
        department: { select: { id: true, name: true } },
      },
    });

    // A parent Project the caller cannot read (Activity visible only through a
    // read-only relationship) is returned with a neutral title, as on the
    // /activities and /my-activities pages; operational rows are unchanged.
    const restricted = await restrictedProjectActivityIds(session.user.id, session.user.role, activities.map((a) => ({ id: a.id, projectId: a.projectId })));
    return NextResponse.json(
      restricted.size === 0
        ? activities
        : activities.map((a) => (restricted.has(a.id) && a.project ? { ...a, project: { id: a.project.id, title: RESTRICTED_PROJECT_TITLE, restricted: true } } : a))
    );
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await requireAuth();

    const body = await req.json();
    const data = createActivitySchema.parse(body);

    // Multi-Workspace: "Implemented by" is explicit and REQUIRED — any ACTIVE
    // Department of any Company, independent of a parent Project's own
    // Workspaces (inactive / unknown ones are rejected by
    // initializeActivityWorkspaces). Authorization (below): a standalone
    // Activity needs activity.create in the Department it BELONGS TO; a
    // Project Activity needs access to the Project + activity.create held at
    // all (canCreateActivityInProject). Nothing is required in the
    // implementing Departments.
    if (!data.implementationWorkspaces?.length) {
      return NextResponse.json({ error: "Select at least one implementing department.", code: "workspace_required", field: "implementationWorkspaces" }, { status: 400 });
    }
    const workspaceIds = data.implementationWorkspaces.map((w) => w.departmentId);

    // An activity under a project must live in that project's department —
    // inherit it if the caller didn't specify one, reject a mismatch if
    // they did (same rule as ticket -> project).
    let effectiveRequestedDepartmentId = data.departmentId;
    // The authoritative, server-resolved provenance check this entire
    // feature hinges on — NEVER a client flag. Every Activity creation path
    // goes through this one route (see lib/validations.ts's
    // createActivitySchema doc comment), so this is the single place the
    // rule needs to live.
    let isRequestOriginProject = false;
    let inheritedBusinessDepartmentId: string | null = null;
    if (data.projectId) {
      const project = await prisma.project.findUnique({
        where: { id: data.projectId },
        select: { departmentId: true, projectRequestId: true },
      });
      if (!project) {
        return NextResponse.json({ error: "Project not found" }, { status: 404 });
      }
      // Project-linked creation (approved relaxation): access to THIS Project
      // + activity.create held globally or through any active membership —
      // NOT required in the Project's own Department, nor membership in its
      // Department/Company, nor the matching active workspace. Resolved from
      // the session and the Project row only (canCreateActivityInProject).
      const projectCreate = await canCreateActivityInProject(session.user.id, session.user.role, session.user.customRoleId, { id: data.projectId, departmentId: project.departmentId, projectRequestId: project.projectRequestId });
      if (!projectCreate.ok) {
        return projectCreate.denied === "project_access"
          ? NextResponse.json({ error: "You don't have access to this project.", code: "forbidden_project", field: "projectId" }, { status: 403 })
          : NextResponse.json({ error: "You don't have permission to create activities.", code: "forbidden_activity_create" }, { status: 403 });
      }
      // A Project with no "Department Belongs to" (historical import only)
      // gets no Activities until one is assigned — an Activity must never
      // inherit a missing department (that would fall back to the legacy one).
      if (!project.departmentId) {
        return NextResponse.json(
          { error: "Assign this project's Department Belongs to before adding activities.", code: "project_department_required" },
          { status: 400 }
        );
      }
      // A new Project Activity INHERITS the Project's "Department Belongs to"
      // by default; an EXPLICIT different selection (owner-approved) is kept —
      // any ACTIVE Department of any Company, with no destination membership
      // / activity.create (the authorization above is the whole gate). The
      // Project itself is never modified.
      if (data.departmentId && data.departmentId !== project.departmentId) {
        const explicit = await prisma.department.findUnique({ where: { id: data.departmentId }, select: { isActive: true } });
        if (!explicit?.isActive) {
          return NextResponse.json({ error: "Select an active department this activity belongs to.", code: "department_inactive", field: "departmentId" }, { status: 409 });
        }
        inheritedBusinessDepartmentId = data.departmentId;
      } else {
        inheritedBusinessDepartmentId = project.departmentId;
      }
      effectiveRequestedDepartmentId = inheritedBusinessDepartmentId ?? undefined;
      isRequestOriginProject = project.projectRequestId !== null;
    }

    // Task Type (see TaskType in prisma/schema.prisma) is REQUIRED for
    // EVERY Activity, manual or request-origin alike — enforced by
    // createActivitySchema itself (a missing/empty taskTypeId already
    // fails .parse() above with a 422, before this line is ever reached).
    // Task Sub Type/Owner/dates remain conditionally required ONLY for
    // request-origin Activities, via requestOriginActivityMissingFields
    // below. Related Users are optional (may be empty, added later).
    if (isRequestOriginProject) {
      const missing = requestOriginActivityMissingFields(data);
      if (missing.length > 0) {
        return NextResponse.json(
          {
            error: "This Activity's parent Project originates from a Project Request — Expected Start, Expected Finish, Task Sub Type and Owner are required.",
            code: "request_origin_fields_required",
            missingFields: missing,
          },
          { status: 400 }
        );
      }
    }

    // Still nothing explicit — fall back to the caller's active workspace
    // (Phase 2B) before resolveDepartmentForCreate's own fallback.
    if (!effectiveRequestedDepartmentId) {
      const activeWorkspace = await getModuleWorkspace(session.user.id, session.user.role, "activity.create");
      effectiveRequestedDepartmentId = activeWorkspace.departmentId ?? undefined;
    }

    // Business Department: inherited for Project Activities (authorized above
    // by canCreateActivityInProject); a standalone Activity keeps the existing
    // rule (activity.create in its own business Department).
    let deptResolution: Awaited<ReturnType<typeof resolveDepartmentForCreate>> = inheritedBusinessDepartmentId
      ? { departmentId: inheritedBusinessDepartmentId }
      : await resolveDepartmentForCreate(session.user.id, session.user.role, effectiveRequestedDepartmentId, "activity.create");
    // Standalone, EXPLICIT "Department Belongs to" outside the user's own
    // activity.create Departments (owner-approved): any ACTIVE Department of
    // any Company is accepted from a user who holds activity.create at all
    // (globally or through any active membership — the same "held at all"
    // rule as Project-linked creation). No destination membership,
    // activity.create there, or activity.scope.all. Every other denial
    // (inactive department, no activity.create anywhere) is unchanged.
    if (!inheritedBusinessDepartmentId && data.departmentId && "denied" in deptResolution && deptResolution.denied === "invalid_department") {
      const [explicit, holdsCreate] = await Promise.all([
        prisma.department.findUnique({ where: { id: data.departmentId }, select: { isActive: true } }),
        hasEffectiveModulePermission(session.user.id, session.user.role, session.user.customRoleId, "activity.create"),
      ]);
      if (holdsCreate && explicit?.isActive) deptResolution = { departmentId: data.departmentId };
    }
    if ("denied" in deptResolution) {
      // No explicit "Department Belongs to" and no single resolvable one
      // (e.g. "All Workspaces" with several departments) — ask for the
      // field, same shape as POST /api/projects' department_required.
      if (deptResolution.denied === "workspace_required" && !data.departmentId) {
        return NextResponse.json(
          { error: "Select the department this activity belongs to.", code: "department_required", field: "departmentId" },
          { status: 400 }
        );
      }
      return NextResponse.json(
        { error: departmentDenialMessage(deptResolution.denied) },
        { status: departmentDenialStatus(deptResolution.denied) }
      );
    }

    const {
      dueDate,
      startDate,
      assignedUserIds,
      departmentId: _ignoredDepartmentId,
      implementationWorkspaces: _implementationWorkspaces,
      isCompleted: _ignoredIsCompleted,
      expectedStartDate,
      expectedFinishDate,
      ownerId,
      taskTypeId,
      taskSubTypeId,
      manualEstimatedCost,
      expectedDaysOverride,
      ...rest
    } = data;

    if (rest.subDepartmentId) {
      const valid = await validateSubDepartmentInDepartment(rest.subDepartmentId, deptResolution.departmentId);
      if (!valid) {
        return NextResponse.json(
          { error: "The selected sub-department does not belong to this activity's department.", code: "subdepartment_department_mismatch" },
          { status: 400 }
        );
      }
    }

    if (assignedUserIds.length > 0) {
      // Deduplicated server-side — the dropdown already prevents picking the
      // same user twice, but a caller going around the UI must not be able
      // to send e.g. the same id 3 times and have it connect() 3 times (a
      // no-op for a many-to-many relation, but validated here regardless so
      // the eligibility loop below never does redundant work).
      // Related Users: any ACTIVE user across the organization (no Company/
      // Department/membership filter) — areActiveRelatedUsers. Creating the
      // Activity itself is still authorized above (activity.create in every
      // implementation Workspace); Owner keeps its own rule below.
      if (!(await areActiveRelatedUsers(assignedUserIds))) {
        return NextResponse.json(
          { error: "One or more selected Related Users are not active users.", code: "assignee_not_assignable", field: "assignedUserIds" },
          { status: 400 }
        );
      }
    }

    // Owner — the SAME eligibility rule as assignedUsers/Related Users
    // above (userHasAssignablePermissionForEntity), never a bare id lookup.
    // Validated whenever supplied, not only for a request-origin Project —
    // a manual Project's Activity may optionally set it too, with the same
    // server-side guarantee.
    if (ownerId) {
      const ownerAssignable = await isAssignableInAnyWorkspace(ownerId, workspaceIds);
      if (!ownerAssignable) {
        return NextResponse.json(
          { error: "The selected Owner is not a valid user for Activities in the selected implementing departments.", code: "invalid_owner" },
          { status: 400 }
        );
      }
    }

    // Task Type (the NEW classification — see TaskType in
    // prisma/schema.prisma) — REQUIRED (createActivitySchema already
    // guarantees a non-empty string reached this line), must exist AND be
    // currently active. Never trusted from the client beyond its id. Has
    // NO cost of its own — nothing to snapshot here.
    const taskType = await prisma.taskType.findUnique({ where: { id: taskTypeId }, select: { id: true, isActive: true } });
    if (!taskType || !taskType.isActive) {
      return NextResponse.json(
        { error: "The selected Task Type does not exist or is not active.", code: "invalid_task_type" },
        { status: 400 }
      );
    }

    // Task Sub Type (the RENAMED former "Task Type" — see TaskSubType in
    // prisma/schema.prisma) — must exist AND be currently active, same
    // creation-time rule as Project's own Expense Type at setup time (see
    // createProjectFromApprovedRequest). Cost resolution: when the
    // resolved row has a CONFIGURED cost, that value is always what gets
    // snapshotted — never a client-submitted value, never overridable via
    // manualEstimatedCost (silently ignored in that case). When the
    // resolved row has NO configured cost (cost === null — e.g. "Others"/
    // "External"), a manualEstimatedCost is REQUIRED and becomes this
    // Activity's own snapshot instead — validated as a real, non-negative
    // Decimal by createActivitySchema already, never trusted beyond that.
    // This manual value is NEVER written back to TaskSubType.cost — it
    // belongs only to this Activity.
    let taskSubTypeCostSnapshot: number | null | undefined;
    if (taskSubTypeId) {
      const taskSubType = await prisma.taskSubType.findUnique({ where: { id: taskSubTypeId }, select: { id: true, isActive: true, cost: true } });
      if (!taskSubType || !taskSubType.isActive) {
        return NextResponse.json(
          { error: "The selected Task Sub Type does not exist or is not active.", code: "invalid_task_sub_type" },
          { status: 400 }
        );
      }
      if (taskSubType.cost !== null) {
        taskSubTypeCostSnapshot = Number(taskSubType.cost);
      } else if (manualEstimatedCost !== undefined) {
        taskSubTypeCostSnapshot = manualEstimatedCost;
      } else {
        return NextResponse.json(
          { error: "Enter an Estimated Cost — the selected Task Sub Type has no fixed configured cost.", code: "estimated_cost_required" },
          { status: 400 }
        );
      }
    }

    if (expectedStartDate && expectedFinishDate && new Date(expectedFinishDate) < new Date(expectedStartDate)) {
      return NextResponse.json(
        { error: "Expected Finish cannot be before Expected Start.", code: "invalid_expected_dates" },
        { status: 400 }
      );
    }

    // Expected Days — the shared rule (resolveActivityExpectedDays, same as
    // PATCH): automatic = the server's own working-day count of the Expected
    // dates (null unless BOTH are present); an explicit expectedDaysOverride
    // number makes it MANUAL (persisted, survives later date changes).
    // Working Days Calendar: one query for every duration of this request.
    const workingCalendar = await loadWorkingCalendar();
    const expectedDaysResolution = resolveActivityExpectedDays({
      calendar: workingCalendar,
      override: expectedDaysOverride,
      expectedDatesChanged: true,
      start: expectedStartDate ?? null,
      finish: expectedFinishDate ?? null,
      current: null,
    })!;
    const expectedDays = expectedDaysResolution.value;

    // Computed BEFORE the create, and never caught-and-substituted: a
    // missing/disabled ActivityProgressConfig row for this department+status
    // rejects the whole request (configuration_required) rather than
    // persisting an activity with a fabricated progress percentage.
    let progress: number;
    try {
      progress = await getActivityProgressFromStatus(deptResolution.departmentId, rest.status);
    } catch (err) {
      if (err instanceof ActivityProgressConfigurationError) {
        return NextResponse.json(
          { error: `No progress configuration exists for status "${rest.status}" in this department. Ask an admin to configure it under Activity Progress before creating activities with this status.`, code: "configuration_required" },
          { status: 409 }
        );
      }
      throw err;
    }

    // isCompleted/completedAt/actualDays are derived HERE from `rest.status`
    // alone — never from a client-sent isCompleted (which createActivitySchema
    // still accepts but this route now ignores for this purpose; see
    // PATCH /api/activities/[id]'s own identical fix for why: a client flag
    // and the real status could otherwise silently drift apart). An Activity
    // CAN be created directly in COMPLETED status (e.g. logging already-done
    // work) — this is the authoritative transition boundary for that case
    // too, not just for a later PATCH.
    const createdAsCompleted = rest.status === ActivityStatus.COMPLETED;
    const completionDate = createdAsCompleted ? new Date() : null;
    // Actual Days start reference (same rule as PATCH /api/activities/[id]):
    //  - request-origin Activity: Expected Start (the planning baseline) wins
    //    when present, else Actual Start — unchanged existing behaviour;
    //  - any other Activity: Actual Start ONLY. Expected dates are optional
    //    planning data there and never substitute for a missing Actual Start
    //    (no Actual Start → Actual Days stays null).
    const actualDaysStartReference = isRequestOriginProject
      ? expectedStartDate ? new Date(expectedStartDate) : startDate ? new Date(startDate) : null
      : startDate ? new Date(startDate) : null;
    const actualDays =
      createdAsCompleted && actualDaysStartReference ? actualDaysFromCompletion(actualDaysStartReference, completionDate!, workingCalendar) : null;

    // Sequence (request-origin Projects only) — the server-derived APPEND
    // position, never client-authoritative (createActivitySchema doesn't
    // even accept a sequence field). Locking the Project row and computing
    // the append position happen in the SAME transaction as the create
    // itself, so two concurrent creates under the same Project can never
    // both land on the same position — the second always sees the first's
    // already-committed row once its own lock is granted. A Standalone
    // Activity or one under a manual Project simply never gets a sequence
    // at all (stays null, exactly like today).
    const actor = await auditActorFor(session.user.id);
    const activity = await prisma.$transaction(async (tx) => {
      // Lock order: TaskSubType (shared) → Project → Activity. The configured
      // cost is re-read under the lock, so a master cost change committing
      // concurrently is never missed (lib/services/task-sub-type-cost-service.ts).
      const lockedMaster = taskSubTypeId ? (await lockTaskSubTypeCostShared(tx, [taskSubTypeId])).get(taskSubTypeId) : undefined;
      const costSnapshot = lockedMaster !== null && lockedMaster !== undefined ? lockedMaster : taskSubTypeCostSnapshot;
      const sequence = isRequestOriginProject && data.projectId ? await getAppendSequenceLocked(tx, data.projectId) : undefined;
      const created = await tx.projectActivity.create({
        data: {
          ...rest,
          progress,
          departmentId: deptResolution.departmentId,
          startDate: startDate ? new Date(startDate) : undefined,
          dueDate: dueDate ? new Date(dueDate) : undefined,
          createdById: session.user.id,
          ownerId: ownerId || undefined,
          taskTypeId,
          taskSubTypeId: taskSubTypeId || undefined,
          taskSubTypeCost: costSnapshot,
          expectedStartDate: expectedStartDate ? new Date(expectedStartDate) : undefined,
          expectedFinishDate: expectedFinishDate ? new Date(expectedFinishDate) : undefined,
          expectedDays,
          expectedDaysOverridden: expectedDaysResolution.overridden,
          isCompleted: createdAsCompleted,
          completedAt: completionDate,
          actualDays,
          sequence,
          assignedUsers: assignedUserIds.length
            ? { connect: Array.from(new Set(assignedUserIds)).map((id) => ({ id })) }
            : undefined,
        },
        include: {
          project: { select: { id: true, title: true } },
          assignedUsers: { select: { id: true, name: true, email: true, image: true } },
          owner: { select: { id: true, name: true, email: true, image: true } },
          taskType: { select: { id: true, name: true } },
          taskSubType: { select: { id: true, name: true } },
        },
      });
      await initializeActivityWorkspaces(tx, { id: created.id, title: created.title, projectId: created.projectId }, data.implementationWorkspaces!, actor);
      return created;
    });

    // AWAITED (not fire-and-forget) — same fix/rationale as PATCH
    // /api/activities/[id]'s own rollup call: a fire-and-forget version here
    // could let the realtime publish below (and the client's own
    // router.refresh() it triggers) race ahead of the rollup's
    // prisma.project.update(), rendering a stale Project.progress in
    // /my-projects. Never allowed to fail the activity create itself — a
    // rollup error is caught and logged, not thrown.
    if (activity.projectId) {
      await recalculateProjectRollup(activity.projectId).catch((err) => {
        console.error("[progress-rollup] activity create recalculation failed:", err);
        return null;
      });
    }

    // Published only after the create (and, if applicable, the project
    // rollup) has actually committed above. The new activity needs to
    // appear in every open, matching Activity list.
    publishActivityListInvalidation();
    // Cross-entity: a new activity under a project changes that project's
    // visible `_count.activities` (and, once resolved.length > 0, its
    // progress rollup) — refresh the Project list too.
    if (activity.projectId) {
      publishProjectListInvalidation();
    }

    // Post-create navigation: never send the creator to a page they cannot
    // open. READ access (operational ∪ grants ∪ Creator with an effective
    // activity.view) → the Activity; otherwise its Project when readable;
    // otherwise the dashboard. Nothing is assigned to manufacture access.
    const viewerActor = { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId };
    const viewerCanView = await canReadActivity(viewerActor, { id: activity.id, departmentId: activity.departmentId, createdById: session.user.id });
    let nextHref = `/activities/${activity.id}`;
    if (!viewerCanView) {
      const parent = activity.projectId ? await prisma.project.findUnique({ where: { id: activity.projectId }, select: { id: true, departmentId: true, projectRequestId: true } }) : null;
      nextHref = parent && (await hasProjectReadAccess(session.user.id, session.user.role, session.user.customRoleId, parent)) ? `/projects/${parent.id}` : "/dashboard";
    }

    const { estimatedCost, actualCost } = computeActivityFinancials(activity);
    return NextResponse.json({ ...activity, estimatedCost: estimatedCost.toString(), actualCost: actualCost.toString(), viewerCanView, nextHref }, { status: 201 });
  } catch (error: any) {
    // Authentication failures (requireAuth): 401, never 500. Same convention
    // as the other admin/API routes — only these two exact error kinds, so a
    // real database/application failure is still a 500.
    if (error instanceof SessionExpiredError) {
      return NextResponse.json({ error: "Your session has expired. Please sign in again.", code: "SESSION_EXPIRED" }, { status: 401 });
    }
    if (error instanceof Error && error.message === "Unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (error instanceof WorkspaceRuleError) {
      return NextResponse.json({ error: error.message, code: error.code, field: "implementationWorkspaces", details: error.details }, { status: 400 });
    }
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
