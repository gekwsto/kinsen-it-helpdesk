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
 * Protected operations stay on the owning Department
 * (canManageProjectDepartments = project.edit@B) — or, additionally, any
 * normal editor who also holds project.department.manage at the Project's
 * persisted Departments (canManageProjectDepartmentsViaPermission): changing "Department
 * Belongs to" (plus the existing destination rule, see
 * canChangeProjectBusinessDepartment), its business Sub-department, adding /
 * removing / re-sub-departmenting "Implemented by" Departments. Deleting stays
 * project.delete@B (canDeleteProject). Implementing-Department project.edit
 * alone never reaches them.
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
import { permAt, projectPermAt, holdsDepartmentManagePermission, PROJECT_DEPARTMENT_MANAGE, type Actor } from "@/lib/services/workspace-authorization-service";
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
  // Read-only manual-Project ownership never counts toward editing.
  return hasProjectReadAccess(a.userId, a.role, a.customRoleId ?? null, { id: p.id, departmentId: p.departmentId, projectRequestId: p.projectRequestId }, { includeManualOwnership: false });
}

/**
 * The project.department.manage path (owner-approved, ADDITIONAL to
 * canManageProjectDepartments): canEditProject (unchanged) AND
 * project.department.manage held globally or Department-scoped in the
 * Project's PERSISTED "Belongs to" or one of its persisted "Implemented by"
 * Departments. On this path changing "Department Belongs to" needs nothing
 * in the destination (no membership, no project.create, any Company, no
 * project.scope.all) — the legacy path keeps its destination rule
 * (canChangeProjectBusinessDepartment). Grants no read/edit by itself.
 */
export async function canManageProjectDepartmentsViaPermission(a: Actor, p: ProjectEditRef, db?: Db): Promise<boolean> {
  if (!(await holdsDepartmentManagePermission(a, [p.departmentId, ...p.workspaceIds], PROJECT_DEPARTMENT_MANAGE, db))) return false;
  return canEditProject(a, p, db);
}

/**
 * Loads the persisted associations and answers the questions at once (pages /
 * GET). canManageDepartments = either path (owning-Department project.edit,
 * or canEdit + project.department.manage); canManageDepartmentsViaPermission
 * tells the edit page that destination rights are not required.
 */
export async function getProjectEditCapabilities(a: Actor, projectId: string): Promise<{ canEdit: boolean; canManageDepartments: boolean; canManageDepartmentsViaPermission: boolean }> {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, departmentId: true, projectRequestId: true, implementationWorkspaces: { select: { departmentId: true } } } });
  if (!project) return { canEdit: false, canManageDepartments: false, canManageDepartmentsViaPermission: false };
  const ref: ProjectEditRef = { id: project.id, departmentId: project.departmentId, projectRequestId: project.projectRequestId, workspaceIds: project.implementationWorkspaces.map((w) => w.departmentId) };
  const legacyManage = await canManageProjectDepartments(a, project);
  const canEdit = legacyManage || (await canEditProject(a, ref));
  const viaPermission = canEdit && (await holdsDepartmentManagePermission(a, [ref.departmentId, ...ref.workspaceIds], PROJECT_DEPARTMENT_MANAGE));
  return { canEdit, canManageDepartments: legacyManage || viaPermission, canManageDepartmentsViaPermission: viaPermission };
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
