/**
 * The ONLY place Project Audience (individual OR organizational) and
 * Owner(s) membership has any effect on authorization — extends read
 * ("project.view"-equivalent) access beyond the normal Department-scoped
 * grant. Two independent extensions live here, with two different scopes:
 *
 *   1. AUDIENCE (individual Users, Departments, Business Units) — see
 *      buildProjectAudienceWhere in project-audience-service.ts for the
 *      ONE canonical predicate, shared verbatim with the list/Gantt/
 *      dashboard/search side (buildProjectListWhere in
 *      department-scope-service.ts) so record-level and list-level
 *      visibility can never disagree. Available on EVERY Project, manual
 *      or request-origin (as of Phase 1.1 — individual Audience was
 *      request-origin-only in Phase 1; Departments/Business Units always
 *      were universal). Resolved DYNAMICALLY against the current,
 *      currently-active DepartmentMembership graph — an org-chart change
 *      takes effect immediately, with nothing stored on the Project itself
 *      to go stale or need re-syncing.
 *   2. Owner(s) (owners User[]) — the pre-existing, UNCHANGED restriction:
 *      only ever consulted for a request-origin Project (see that
 *      relation's own schema doc comment). Phase 1.1 explicitly does NOT
 *      touch Project Owner semantics; this stays exactly as it was, and is
 *      deliberately NOT part of buildProjectAudienceWhere (so it is also,
 *      correctly, still absent from every list/Gantt/dashboard consumer).
 *
 * Deliberately NOT folded into the generic, widely-shared
 * hasEffectiveEntityPermission (department-scope-service.ts) — that
 * function is also used by Tickets and Activities, which have no concept
 * of Audience/Owner(s) at all; baking Project-specific logic into it would
 * be exactly the kind of "page-specific permission bypass hack" this
 * feature's own spec forbids, just smuggled into a shared function
 * instead of a page. This wraps it instead: the existing Department-scoped
 * check always runs first (organization-wide scope OR the Project's own Department
 * grant — completely unchanged, still the ONLY path to project.edit/
 * project.delete for ANY Project).
 *
 * NEVER used for project.edit/project.delete — every Audience/Owner path
 * here grants read access only. Audience membership does NOT automatically
 * grant edit/delete/ownership/membership/Project Request/Ticket/Activity
 * access (see this feature's own spec).
 */
import { prisma } from "@/lib/prisma";
import { Role } from "@prisma/client";
import { canViewProjectByDepartment, getProjectWorkspaceIds } from "@/lib/services/workspace-authorization-service";
import { buildProjectAudienceWhere } from "@/lib/services/project-audience-service";
import { buildProjectListWhere, hasEffectiveModulePermission } from "@/lib/services/department-scope-service";

export async function hasProjectViewAccess(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  project: { id: string; departmentId: string | null; projectRequestId: string | null }
): Promise<boolean> {
  // Multi-Workspace: project.view in the business Department OR in any of
  // the Project's implementation Workspaces (workspace-authorization-service).
  const departmental = await canViewProjectByDepartment(
    { userId, role, customRoleId },
    { id: project.id, departmentId: project.departmentId, workspaceIds: await getProjectWorkspaceIds(project.id) }
  );
  if (departmental) return true;

  // Audience (individual Users, Departments, Business Units) — the SAME
  // where-fragment the list/Gantt/dashboard/search side ORs into its own
  // query (see buildProjectListWhere), just scoped down to this one
  // already-identified Project via `id` instead of applied across a list.
  const audienceMatch = await prisma.project.findFirst({
    where: { id: project.id, ...buildProjectAudienceWhere(userId) },
    select: { id: true },
  });
  if (audienceMatch) return true;

  // Owner(s) only ever matter for a request-origin Project — a manual
  // Project's `owners` relation just mirrors the single creator/owner
  // already covered by the Department check above, so this lookup is
  // skipped entirely rather than running a pointless extra query.
  // UNCHANGED by Phase 1.1 (Project Owner semantics are explicitly out of
  // scope for this task).
  if (!project.projectRequestId) return false;

  const ownerMatch = await prisma.project.findFirst({
    where: { id: project.id, owners: { some: { id: userId } } },
    select: { id: true },
  });
  return !!ownerMatch;
}

export type ProjectActivityCreateDenial = "project_access" | "activity_create";

/**
 * Creating an Activity INSIDE a Project (approved relaxation, Project-linked
 * creation only):
 *   1. authorized access to the Project — hasProjectViewAccess above, the
 *      same rule the Project detail page and GET /api/projects/[id] use
 *      (department scope, Audience, request-origin Owners); and
 *   2. activity.create held at all — an effective global grant OR a grant
 *      through any of the user's ACTIVE memberships in ACTIVE Departments
 *      (hasEffectiveModulePermission: the same union that shows the "New
 *      Activity" entry point).
 * NOT required: activity.create in the Project's own Department, membership
 * in that Department or its Company, the matching active workspace,
 * activity.scope.all, or project.edit. Everything is resolved server-side
 * from the session and the Project row — never from client-sent ids or the
 * selected workspace. Standalone Activity creation keeps its own rule
 * (resolveDepartmentForCreate); this grants nothing beyond the creation
 * itself (no Project edit, no Activity edit/delete, no wider visibility).
 */
export async function canCreateActivityInProject(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  project: { id: string; departmentId: string | null; projectRequestId: string | null }
): Promise<{ ok: true } | { ok: false; denied: ProjectActivityCreateDenial }> {
  if (!(await hasProjectViewAccess(userId, role, customRoleId, project))) return { ok: false, denied: "project_access" };
  if (!(await hasEffectiveModulePermission(userId, role, customRoleId, "activity.create"))) return { ok: false, denied: "activity_create" };
  return { ok: true };
}

// ─── Project discovery for Activity creation (owner-approved, Phase D) ─────

export type CreatableActivityProject = {
  id: string;
  title: string;
  status: string;
  projectRequestId: string | null;
  endDate: Date | null;
  departmentId: string | null;
  department: { id: string; name: string; isActive: boolean } | null;
  companyName: string | null;
  implementationWorkspaces: { departmentId: string; department: { id: string; name: string; isActive: boolean; company: { name: string } | null } }[];
};

export const CREATABLE_PROJECTS_MAX_TAKE = 200;

/**
 * Projects in which the user may create an Activity — the SAME semantics as
 * canCreateActivityInProject, evaluated as ONE set-based query instead of
 * per Project:
 *   - effective activity.create (global/custom role or any active
 *     membership) — without it, nothing is creatable;
 *   - OPERATIONAL Project access: the unscoped buildProjectListWhere (owning /
 *     implementing Department permissions, global scope, view-all roles,
 *     Audience, request-origin Owners) — exactly the relationships
 *     hasProjectViewAccess accepts at record level.
 * Read-only Project Management visibility grants are deliberately NOT part of
 * this predicate, so a Project visible only through a grant is never
 * offered. Never narrowed by the header's workspace. Projects without a
 * "Department Belongs to" are excluded (POST /api/activities rejects them).
 * The final POST revalidates everything regardless.
 */
export async function listCreatableActivityProjects(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  opts: { q?: string | null; take?: number; cursor?: string | null; projectId?: string | null } = {}
): Promise<{ canCreate: boolean; projects: CreatableActivityProject[]; nextCursor: string | null }> {
  if (!(await hasEffectiveModulePermission(userId, role, customRoleId, "activity.create"))) {
    return { canCreate: false, projects: [], nextCursor: null };
  }
  const scope = await buildProjectListWhere(userId, role);
  if ("denied" in scope) return { canCreate: true, projects: [], nextCursor: null };
  const take = Math.min(Math.max(opts.take ?? 50, 1), CREATABLE_PROJECTS_MAX_TAKE);
  const q = opts.q?.trim();
  const where = {
    AND: [
      scope as Record<string, unknown>,
      { departmentId: { not: null } },
      ...(opts.projectId ? [{ id: opts.projectId }] : []),
      ...(q ? [{ title: { contains: q, mode: "insensitive" as const } }] : []),
    ],
  };
  const rows = await prisma.project.findMany({
    where: where as any,
    orderBy: [{ title: "asc" }, { id: "asc" }],
    take: take + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      title: true,
      status: true,
      projectRequestId: true,
      endDate: true,
      departmentId: true,
      department: { select: { id: true, name: true, isActive: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } } },
      implementationWorkspaces: { select: { departmentId: true, department: { select: { id: true, name: true, isActive: true, company: { select: { name: true } } } } } },
    },
  });
  const page = rows.slice(0, take);
  return {
    canCreate: true,
    nextCursor: rows.length > take ? page[page.length - 1].id : null,
    projects: page.map((p) => ({
      id: p.id,
      title: p.title,
      status: p.status,
      projectRequestId: p.projectRequestId,
      endDate: p.endDate,
      departmentId: p.departmentId,
      department: p.department ? { id: p.department.id, name: p.department.name, isActive: p.department.isActive } : null,
      companyName: p.department?.company?.name ?? p.department?.businessUnit?.company?.name ?? null,
      implementationWorkspaces: p.implementationWorkspaces,
    })),
  };
}
