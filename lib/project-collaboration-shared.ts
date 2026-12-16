/**
 * Client-safe, pure form of the Project collaboration rule for a Project that
 * is ABOUT TO BE CREATED (no record yet), used to decide whether the create
 * form offers its Attachments section — standalone New Project and the quick
 * Create Project dialog (Tickets / Activities) alike. Mirrors canEditProject
 * (lib/services/project-edit-authorization-service.ts): project.edit in the
 * Department the Project belongs to, OR project.edit in one of the selected
 * Implemented by Departments together with record access (project.view in
 * Belongs to or in one of them).
 *
 * Only a UI decision over server-resolved Department id sets — the upload
 * itself (POST /api/projects/[id]/attachments) re-checks canEditProject
 * against the persisted Project, so this can never widen access.
 */
export function canUploadToNewProject(
  departmentId: string | null | undefined,
  implementedBy: readonly string[],
  editDepartmentIds: readonly string[],
  viewDepartmentIds: readonly string[]
): boolean | null {
  if (!departmentId) return null;
  if (editDepartmentIds.includes(departmentId)) return true;
  return implementedBy.some((w) => editDepartmentIds.includes(w)) && (viewDepartmentIds.includes(departmentId) || implementedBy.some((w) => viewDepartmentIds.includes(w)));
}

export interface ProjectCollaborationDepartments {
  /** Departments where the user holds project.edit (hasEffectiveEntityPermission-confirmed). */
  editDepartmentIds: string[];
  /** Departments where the user holds project.view. */
  viewDepartmentIds: string[];
}
