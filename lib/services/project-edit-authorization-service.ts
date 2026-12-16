/**
 * Project EDIT authorization — the one server-side rule for normal Project
 * editing, kept separate from the protected Department-structure operations.
 *
 * Normal editing (General Information, Status, Owners, Responsible People,
 * Timeline, Financial Information — every PATCH /api/projects/[id] field
 * except the protected ones below) is allowed when EITHER:
 *   - project.edit in the Department the Project belongs to (perm@B — the
 *     pre-existing rule, unchanged: ADMIN, Director view-all, organization-
 *     wide scope and membership-based grants apply exactly as before); OR
 *   - project.edit in at least one of the Project's PERSISTED "Implemented
 *     by" Departments (perm@W), AND the user already has record access to
 *     the Project (hasProjectReadAccess — the existing read rule, unchanged).
 *
 * Protected operations stay on the owning Department only
 * (canManageProjectDepartments = project.edit@B): changing "Department
 * Belongs to" (plus the existing destination rule, see
 * canChangeProjectBusinessDepartment), its business Sub-department, adding /
 * removing / re-sub-departmenting "Implemented by" Departments. Deleting stays
 * project.delete@B (canDeleteProject). Implementing-Department authority never
 * reaches them.
 *
 * Department ids are always read from the database by the caller (the
 * persisted Project / its implementation Workspace rows) — never from an
 * update payload. Nothing here grants memberships, permissions, Activity,
 * Ticket, approval, transfer or delete rights.
 *
 * Project collaboration uses the same normal-editing rule: Notes (POST
 * /api/projects/[id]/notes), Attachments upload / delete, Related Links
 * add / edit / delete (related-links-service) and Mention Reminder
 * note-eligibility (mention-reminder-service; view eligibility unchanged).
 * Parent linking keeps its owning-Department project.edit rule.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasProjectReadAccess } from "@/lib/services/pm-visibility-service";
import { permAt, projectPermAt, type Actor } from "@/lib/services/workspace-authorization-service";
import { getAccessibleDepartmentSummaries, hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import type { ProjectCollaborationDepartments } from "@/lib/project-collaboration-shared";

type Db = Prisma.TransactionClient | typeof prisma;

export interface ProjectEditRef {
  id: string;
  /** Persisted "Department Belongs to". */
  departmentId: string | null;
  /** Persisted "Implemented by" Department ids. */
  workspaceIds: string[];
  projectRequestId: string | null;
}

/** Protected Department-structure operations: project.edit in the Department the Project belongs to. */
export const canManageProjectDepartments = (a: Actor, p: { departmentId: string | null }) => projectPermAt(a, p.departmentId, "project.edit");

/** project.edit in at least one persisted "Implemented by" Department (no record-access check — see canEditProject). */
export async function hasProjectEditInImplementingDepartment(a: Actor, workspaceIds: string[], db?: Db): Promise<boolean> {
  for (const d of new Set(workspaceIds)) if (await permAt(a, d, "project.edit", db)) return true;
  return false;
}

/** Normal Project editing (see the module comment). */
export async function canEditProject(a: Actor, p: ProjectEditRef, db?: Db): Promise<boolean> {
  if (await canManageProjectDepartments(a, p)) return true;
  if (!(await hasProjectEditInImplementingDepartment(a, p.workspaceIds, db))) return false;
  return hasProjectReadAccess(a.userId, a.role, a.customRoleId ?? null, { id: p.id, departmentId: p.departmentId, projectRequestId: p.projectRequestId });
}

/** Loads the persisted associations and answers both questions at once (pages / GET). */
export async function getProjectEditCapabilities(a: Actor, projectId: string): Promise<{ canEdit: boolean; canManageDepartments: boolean }> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, departmentId: true, projectRequestId: true, implementationWorkspaces: { select: { departmentId: true } } } });
  if (!project) return { canEdit: false, canManageDepartments: false };
  const canManageDepartments = await canManageProjectDepartments(a, project);
  const canEdit = canManageDepartments || (await canEditProject(a, { id: project.id, departmentId: project.departmentId, projectRequestId: project.projectRequestId, workspaceIds: project.implementationWorkspaces.map((w) => w.departmentId) }));
  return { canEdit, canManageDepartments };
}

/**
 * The server-resolved Department sets the create forms feed into
 * canUploadToNewProject (lib/project-collaboration-shared.ts): every
 * Department where project.edit applies — candidates from
 * getAccessibleDepartmentSummaries(project.edit) plus any extra candidates
 * (e.g. the creatable Departments, or a fixed Ticket / Activity Department),
 * each confirmed by hasEffectiveEntityPermission (the resolver the upload
 * route enforces) — and every Department where project.view applies.
 */
export async function getProjectCollaborationDepartmentIds(a: Actor, extraCandidateIds: string[] = []): Promise<ProjectCollaborationDepartments> {
  const [editSummaries, viewSummaries] = await Promise.all([
    getAccessibleDepartmentSummaries(a.userId, a.role, "project.edit"),
    getAccessibleDepartmentSummaries(a.userId, a.role, "project.view"),
  ]);
  const candidates = Array.from(new Set([...extraCandidateIds, ...editSummaries.map((d) => d.id)]));
  const editDepartmentIds = (
    await Promise.all(candidates.map(async (id) => ((await hasEffectiveEntityPermission(a.userId, a.role, a.customRoleId, id, "project.edit")) ? id : null)))
  ).filter((id): id is string => id !== null);
  return { editDepartmentIds, viewDepartmentIds: viewSummaries.map((d) => d.id) };
}
