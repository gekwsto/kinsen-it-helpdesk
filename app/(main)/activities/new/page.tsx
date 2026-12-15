import { auth } from "@/lib/auth";
import { listActiveDepartmentPickerOptions } from "@/lib/services/department-service";
import { hasProjectViewAccess } from "@/lib/services/project-access-service";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getModuleWorkspace } from "@/lib/services/workspace-service";
import { buildProjectListWhere, canActOnEntity, getCreatableDepartmentOptions, getNavVisibilityFlags, hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import { ActivityNewForm } from "@/components/activities/activity-new-form";
import { listProjectRequestDestinationDepartments } from "@/lib/services/project-request-service";

export default async function NewActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ projectId?: string }>;
}) {
  const { projectId: requestedProjectId } = await searchParams;
  const session = await auth();
  if (!session?.user) redirect("/login");

  // This page previously had NO activity.create check at all — it rendered
  // the create form (and POST /api/activities was the only real gate,
  // correctly enforced there via resolveDepartmentForCreate) for ANY
  // authenticated user, including one with only activity.view. Same union
  // sidebar's "New Activity" link uses (navFlags.canCreateActivities) —
  // department-scoped OR global activity.create, never derived from
  // activity.view.
  const canCreate = (
    await getNavVisibilityFlags(session.user.id, session.user.role, session.user.customRoleId)
  ).canCreateActivities;
  if (!canCreate) redirect("/activities");

  // Resolve + VALIDATE the incoming ?projectId= server-side — never trusted
  // blindly. Existence and project.view (the same gate the Project detail
  // page itself uses) are both re-checked here; a missing/forged/
  // unauthorized id silently falls back to "no preselection" rather than an
  // error page, so a stale/bad link never breaks the create form itself.
  // request-origin detection is NEVER decided from this — only
  // `project.id`/`project.title` are used for prefill; projectRequestId is
  // reloaded straight from this same row and handed to the client purely as
  // data (ActivityNewForm derives isRequestOrigin from it the same way it
  // already does for every other project in the dropdown), and POST
  // /api/activities independently re-resolves the Project from the DB
  // again at submit time regardless of what this page rendered.
  let preselectedProject: { id: string; departmentId: string | null } | null = null;
  if (requestedProjectId) {
    const project = await prisma.project.findUnique({
      where: { id: requestedProjectId },
      select: { id: true, departmentId: true, projectRequestId: true },
    });
    if (project) {
      // The SAME Project access rule as the Project detail page and
      // POST /api/activities (canCreateActivityInProject): department scope,
      // Audience or request-origin Owner — a Project the user can open is
      // preselected even when it belongs to another Department/Company.
      const canViewProject = await hasProjectViewAccess(session.user.id, session.user.role, session.user.customRoleId, project);
      if (canViewProject) preselectedProject = { id: project.id, departmentId: project.departmentId };
    }
  }

  const activeWorkspace = await getModuleWorkspace(session.user.id, session.user.role, "activity.create");

  const creatableDepartments = await getCreatableDepartmentOptions(session.user.id, session.user.role, "activity.create");
  // "Department Belongs to" options — every ACTIVE Department across all
  // Companies, the SAME source as the Project forms
  // (listProjectRequestDestinationDepartments: same-named departments carry
  // "Name · Company"). Listing grants nothing: POST /api/activities still
  // authorizes the chosen department (resolveDepartmentForCreate).
  const belongsToOptions: { id: string; name: string }[] = await listProjectRequestDestinationDepartments();
  // "Implemented by" — every ACTIVE Department of every Company, independent
  // of the user's memberships and of a parent Project's own Workspaces
  // (implementation needs no permission in the implementing Department).
  const implementationOptions = await listActiveDepartmentPickerOptions();

  // Preselection mirrors New Project (app/(main)/projects/new/page.tsx): the
  // validated Project's own department when arriving from a Project (an
  // Activity under a Project INHERITS it — fixed in the form); otherwise
  // the active Workspace when it's an allowed choice, or the only allowed
  // department; under "All Workspaces" with several choices, nothing — the
  // form requires an explicit pick.
  const activeIsAllowed = activeWorkspace.departmentId != null && creatableDepartments.some((d) => d.id === activeWorkspace.departmentId);
  const defaultDepartmentId = preselectedProject
    ? preselectedProject.departmentId ?? undefined
    : activeIsAllowed
    ? (activeWorkspace.departmentId as string)
    : creatableDepartments.length === 1
    ? creatableDepartments[0].id
    : undefined;
  // Kept as the form's `departmentId` for a preselected Project (scopes the
  // Project list so the preselection is guaranteed present) — null otherwise.
  const departmentId = preselectedProject ? preselectedProject.departmentId : null;
  // A preselected Project's department stays displayable even if it is not
  // in the active list (e.g. deactivated since) — the server decides.
  if (preselectedProject?.departmentId && !belongsToOptions.some((d) => d.id === preselectedProject!.departmentId)) {
    const dept = await prisma.department.findUnique({ where: { id: preselectedProject.departmentId }, select: { id: true, name: true } });
    if (dept) belongsToOptions.push(dept);
  }

  // Server-computed capabilities per candidate department (the form only
  // checks membership in these sets, same pattern as New Project's
  // editableDepartmentIds — never decides a permission itself):
  //  - activity.edit  -> Attachments section (an upload is authorized by
  //    activity.edit in the business Department OR any implementation
  //    Workspace — canEditActivity — re-checked by the attachments route);
  //  - project.create -> "+ New Project" (the nested dialog creates into the
  //    Activity's business Department; POST /api/projects re-checks);
  //  - project.edit   -> that nested dialog's own Attachments section.
  // activity.create never implies activity.edit; project.create never implies project.edit.
  const candidateIds = [...new Set([...creatableDepartments.map((d) => d.id), ...(preselectedProject?.departmentId ? [preselectedProject.departmentId] : [])])];
  const idsWhere = async (check: (deptId: string) => Promise<boolean>) =>
    (await Promise.all(candidateIds.map(async (id) => ((await check(id)) ? id : null)))).filter((id): id is string => id !== null);
  const [editableDepartmentIds, projectCreateDepartmentIds, projectEditDepartmentIds] = await Promise.all([
    idsWhere((id) => hasEffectiveEntityPermission(session.user.id, session.user.role, session.user.customRoleId, id, "activity.edit")),
    idsWhere((id) => canActOnEntity(session.user.id, session.user.role, id, "project.create")),
    idsWhere((id) => hasEffectiveEntityPermission(session.user.id, session.user.role, session.user.customRoleId, id, "project.edit")),
  ]);

  // A Project reached through Audience/Owner access may belong to a
  // Department whose Project LIST this user can't read (project.view there
  // is a separate, unchanged rule). The form then loads only the
  // preselected Project (GET /api/projects/[id], access-checked) instead of
  // requesting a list the server would refuse.
  const projectListUnavailable =
    !!preselectedProject?.departmentId &&
    "denied" in (await buildProjectListWhere(session.user.id, session.user.role, preselectedProject.departmentId));

  return (
    <ActivityNewForm
      projectListUnavailable={projectListUnavailable}
      departmentId={departmentId}
      preselectedProjectId={preselectedProject?.id ?? null}
      belongsToOptions={belongsToOptions}
      defaultDepartmentId={defaultDepartmentId}
      implementationOptions={implementationOptions}
      editableDepartmentIds={editableDepartmentIds}
      projectCreateDepartmentIds={projectCreateDepartmentIds}
      projectEditDepartmentIds={projectEditDepartmentIds}
      // Standalone Activities need activity.create in their own Department
      // (unchanged rule); elsewhere the form requires a Project.
      standaloneDepartmentIds={creatableDepartments.map((d) => d.id)}
    />
  );
}
