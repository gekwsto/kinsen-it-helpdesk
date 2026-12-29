import { auth } from "@/lib/auth";
import { listActiveDepartmentPickerOptions } from "@/lib/services/department-service";
import { TEAM_CONCERNED_DEPARTMENTS_SELECT, teamConcernedDepartmentLabel } from "@/lib/project-request-team-concerned";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { getAccessibleDepartmentSummaries, getNavVisibilityFlags, hasEffectiveEntityPermission, hasEffectiveProjectPermission } from "@/lib/services/department-scope-service";
import { hasPermission } from "@/lib/permissions";
import { getModuleWorkspace } from "@/lib/services/workspace-service";
import { getFacilitiesServicesDepartmentId } from "@/lib/services/project-facilities-service";
import { Button } from "@/components/ui/button";
import { ProjectForm } from "@/components/projects/project-form";
import { ChevronLeft } from "lucide-react";
import Link from "next/link";

export default async function NewProjectPage({
  searchParams,
}: {
  searchParams: Promise<{ projectRequestId?: string }>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  const { projectRequestId } = await searchParams;

  // ─── Request-origin mode — a DIFFERENT authorization path from manual
  // creation entirely (see createProjectFromApprovedRequest's own doc
  // comment). The query param only tells us WHICH request to look up; every
  // actual decision below is re-resolved server-side from the real
  // database row, never trusted from the URL itself. This deliberately
  // bypasses the `canCreate` (project.create) gate below — anyone who
  // currently holds effective projectRequest.approve for this request's own
  // department must never be blocked from completing setup just because
  // they don't separately hold generic project.create there (that would be
  // a real regression: approve succeeds, then setup is refused). ───
  if (projectRequestId) {
    const request = await prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      select: {
        id: true,
        title: true,
        description: true,
        importance: true,
        status: true,
        approverId: true,
        departmentId: true,
        department: { select: { id: true, name: true } },
        project: { select: { id: true } },
        teamConcernedDepartments: TEAM_CONCERNED_DEPARTMENTS_SELECT,
      },
    });

    // Doesn't exist, isn't APPROVED yet, or the viewer doesn't currently
    // hold projectRequest.approve for this request's own department — same
    // permission createProjectFromApprovedRequest itself re-checks, not
    // tied to whoever originally clicked Approve. Never a distinguishable
    // error state here; just send them back to the request itself, where
    // canViewProjectRequest decides what (if anything) they're allowed to see.
    // A department-less request (HISTORICAL_IMPORT only) is never set up here.
    const canCompleteSetup =
      !!request?.departmentId &&
      (await hasEffectiveEntityPermission(session.user.id, session.user.role, session.user.customRoleId, request.departmentId, "projectRequest.approve"));
    if (!request || !request.department || request.status !== "APPROVED" || !canCompleteSetup) {
      redirect(`/project-requests/${projectRequestId}`);
    }

    // Already set up — resumability resolves straight to the existing
    // Project, never a second create, never a confusing "start over" form.
    if (request.project) {
      redirect(`/projects/${request.project.id}`);
    }

    // Destination Workspace options: the request's own department (always
    // allowed — the previous behaviour) plus every Workspace where the user
    // may create Projects (same source as the New Project picker). The same
    // rule is re-enforced server-side in createProjectFromApprovedRequest.
    const [facilitiesServicesDepartmentId, creatableDepartments] = await Promise.all([
      getFacilitiesServicesDepartmentId(),
      getAccessibleDepartmentSummaries(session.user.id, session.user.role, "project.create"),
    ]);
    const setupDepartments = creatableDepartments.map((d) => ({ id: d.id, name: d.name }));
    // "Department Belongs to" (the destination): the request's own Department
    // (projectRequest.approve authority) plus every Department where the user
    // holds project.create — the same rule createProjectFromApprovedRequest
    // enforces. "Implemented by": every ACTIVE Department of every Company
    // (implementation needs no project.create).
    const belongsToOptions = [
      { id: request.department.id, name: request.department.name },
      ...setupDepartments.filter((d) => d.id !== request.department!.id),
    ];
    const implementationOptions = await listActiveDepartmentPickerOptions();
    // Team Concerned -> initial "Implemented by" (editable): EVERY active Team
    // Concerned Department, regardless of the user's memberships or
    // permissions. A since-deactivated one can't be newly implemented by
    // (server rule) — it stays on the request and is named, never dropped.
    const activeIds = new Set(implementationOptions.map((d) => d.id));
    const initialImplementedBy = request.teamConcernedDepartments.filter((d) => activeIds.has(d.id)).map((d) => d.id);
    const teamConcernedNotSelectable = request.teamConcernedDepartments.filter((d) => !activeIds.has(d.id)).map(teamConcernedDepartmentLabel);
    // Optional Project Parent: the "Department Belongs to" options where the
    // user holds effective project.edit — the same rule
    // createProjectFromApprovedRequest enforces for parentId (and Project
    // Details' "Link to Parent"). projectRequest.approve alone never grants it.
    const projectParentDepartmentIds = (
      await Promise.all(
        belongsToOptions.map(async (d) =>
          (await hasEffectiveProjectPermission(session.user.id, session.user.role, session.user.customRoleId, d.id, "project.edit")) ? d.id : null
        )
      )
    ).filter((id): id is string => id !== null);

    return (
      // No max-width cap (previously max-w-2xl, then max-w-4xl) — a fixed
      // Tailwind cap always clamps at SOME fixed px value regardless of how
      // much room <main> actually has (measured: 896px of unused width at a
      // 1920px viewport, 1536px at 2560px). Fills whatever <main> gives it
      // instead (page padding is <main>'s own p-4 sm:p-6 in
      // app/(main)/layout.tsx, untouched here) — ProjectForm's own internal
      // grids distribute that width proportionally on their own.
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <Button variant="ghost" size="sm" asChild>
            <Link href={`/project-requests/${request.id}`}>
              <ChevronLeft className="h-4 w-4" />
            </Link>
          </Button>
          <div>
            <h1 className="text-2xl font-bold">Set Up Project</h1>
            <p className="text-muted-foreground mt-1">From the approved Project Request &quot;{request.title}&quot;</p>
          </div>
        </div>

        {/* request.importance is nullable as of Phase 4.1 (HISTORICAL_IMPORT
            rows only) but this branch is only ever reached for an APPROVED
            STANDARD request (status check above already excludes
            IMPORTED) — STANDARD always has a real importance. `?? 2` is
            the exact same column default Project.priority itself falls
            back to, never a fabricated historical fact. */}
        <ProjectForm
          departments={setupDepartments}
          businessDepartments={belongsToOptions}
          implementationOptions={implementationOptions}
          editableDepartmentIds={[]}
          mode="fromRequest"
          fromRequestId={request.id}
          fixedDepartmentId={request.department.id}
          fixedDepartmentName={request.department.name}
          fromRequestPrefill={{ title: request.title, description: request.description, priority: request.importance ?? 2 }}
          facilitiesServicesDepartmentId={facilitiesServicesDepartmentId}
          initialImplementedBy={initialImplementedBy}
          teamConcernedNotSelectable={teamConcernedNotSelectable}
          projectParentDepartmentIds={projectParentDepartmentIds}
        />
      </div>
    );
  }

  // Same union sidebar's "New Project" link uses (navFlags.canCreateProjects)
  // — department-scoped OR global project.create, never derived from
  // project.view. A raw hasPermission(...) call here only sees GLOBAL
  // grants and would wrongly deny a user whose project.create comes solely
  // from a department built-in/custom role. The actual per-department
  // eligibility (getAccessibleDepartmentSummaries below, and
  // resolveDepartmentForCreate in POST /api/projects) remains the
  // authoritative, workspace-aware check this page-level gate only mirrors.
  const canCreate = (
    await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId)
  ).canCreateProjects;
  if (!canCreate) redirect("/projects");

  // Only departments this user can actually create a project in — the same
  // set resolveDepartmentForCreate (lib/services/department-scope-service.ts)
  // validates against on submit, so the dropdown never offers a choice the
  // API would reject.
  // `departments` (where the user's own project.create applies) still drives
  // the default selection below, exactly as before. "Department Belongs to"
  // itself offers every ACTIVE Department of every Company — the same list
  // "Implemented by" uses: an authorized Project creator (canCreate above)
  // may choose any active destination; POST /api/projects re-checks only
  // that authorization plus the Department being real and active.
  const [departments, activeWorkspace, facilitiesServicesDepartmentId, activeDepartmentOptions, projectEditDepartments, projectViewDepartments] = await Promise.all([
    getAccessibleDepartmentSummaries(session.user.id, session.user.role, "project.create"),
    getModuleWorkspace(session.user.id, session.user.role, "project.create"),
    getFacilitiesServicesDepartmentId(),
    listActiveDepartmentPickerOptions(),
    getAccessibleDepartmentSummaries(session.user.id, session.user.role, "project.edit"),
    getAccessibleDepartmentSummaries(session.user.id, session.user.role, "project.view"),
  ]);

  // project.create never implies project.edit — they're independently
  // grantable (see prisma/seed.ts; a role can hold one without the other,
  // same as project.edit/project.delete elsewhere in this app). Computed
  // per offered department via the SAME hasEffectiveEntityPermission union
  // (global grant OR that department's own grant) every other entity-edit
  // gate in this app uses — getAccessibleDepartmentSummaries alone isn't
  // enough here because its ADMIN/"canViewAllDepartments" fast path aside,
  // it only ever walks real DepartmentMemberships, so it would wrongly omit
  // a department for a user whose project.edit comes from a GLOBAL custom
  // role with no membership anywhere. This is the "canonical server-
  // computed capability" the Attachments section's visibility is gated on —
  // ProjectForm only ever checks membership in this pre-computed set, it
  // never decides the permission itself.
  //
  // Belongs to may now be any active Department, so the candidates are the
  // creatable Departments plus every Department where project.edit applies
  // (getAccessibleDepartmentSummaries: organization-wide coverage or a
  // granting membership) — a complete superset of where
  // hasEffectiveEntityPermission(project.edit) can be true for this
  // scope-covered key; each is still confirmed by that exact resolver
  // (the one the attachments upload route enforces).
  // Optional Project Parent on a manual Project: the same GLOBAL
  // projectParent.manage permission as Administration -> Project Parent
  // (re-checked by POST /api/projects).
  const canAssociateProjectParent = await hasPermission(session.user.role, "projectParent.manage", session.user.customRoleId);

  const editCandidateIds = Array.from(new Set([...departments.map((d) => d.id), ...projectEditDepartments.map((d) => d.id)]));
  const editableDepartmentIds = (
    await Promise.all(
      editCandidateIds.map(async (id) =>
        (await hasEffectiveEntityPermission(session.user.id, session.user.role, session.user.customRoleId, id, "project.edit")) ? id : null
      )
    )
  ).filter((id): id is string => id !== null);

  // Preselect the active workspace if it's actually allowed; if there's
  // exactly one allowed department, that's the obvious choice regardless of
  // workspace state. Otherwise (multiple choices, or "All Workspaces"
  // selected) leave it unselected — the form requires an explicit pick.
  const activeIsAllowed =
    activeWorkspace.departmentId != null && departments.some((d) => d.id === activeWorkspace.departmentId);
  const defaultDepartmentId = activeIsAllowed
    ? (activeWorkspace.departmentId as string)
    : departments.length === 1
    ? departments[0].id
    : undefined;

  return (
    // No max-width cap — see the fromRequest branch above's own comment;
    // same rationale, applied consistently to the standalone (manual
    // creation) variant of this same page/form.
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" asChild>
          <Link href="/projects">
            <ChevronLeft className="h-4 w-4" />
          </Link>
        </Button>
        <div>
          <h1 className="text-2xl font-bold">New Project</h1>
          <p className="text-muted-foreground mt-1">Create a new IT project</p>
        </div>
      </div>

      <ProjectForm
        departments={departments}
        // Belongs to = the destination: every ACTIVE Department of every
        // Company, the same list (and "Department · Company" presentation)
        // as Implemented by. POST /api/projects re-checks the user's Project
        // creation authorization and that the Department exists and is active.
        businessDepartments={activeDepartmentOptions}
        implementationOptions={activeDepartmentOptions}
        editableDepartmentIds={editableDepartmentIds}
        // With editableDepartmentIds, mirrors canEditProject for the
        // attachments upload that follows creation: project.edit in Belongs to,
        // OR project.edit in a selected Implemented by Department plus record
        // access (project.view in Belongs to or one of them). A UI hint — the
        // upload route re-checks.
        viewableDepartmentIds={projectViewDepartments.map((d) => d.id)}
        defaultDepartmentId={defaultDepartmentId}
        facilitiesServicesDepartmentId={facilitiesServicesDepartmentId}
        projectParentDepartmentIds={canAssociateProjectParent ? "any" : undefined}
      />
    </div>
  );
}
