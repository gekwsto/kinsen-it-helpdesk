/**
 * Display value for a Project Request's "Team concerned" — client-safe.
 *
 * New requests store real Departments (ProjectRequest.teamConcernedDepartments),
 * shown as "Department · Company". Requests submitted before that keep their
 * historical free text (ProjectRequest.teamConcerned), shown as-is. Neither
 * is ever guessed: no value at all renders as "Not recorded".
 */
export interface TeamConcernedDepartment {
  name: string;
  company?: { name: string } | null;
  businessUnit?: { company?: { name: string } | null } | null;
}

/** Prisma `select` for the Departments, with the Company resolved the same way as listActiveDepartmentPickerOptions. */
export const TEAM_CONCERNED_DEPARTMENTS_SELECT = {
  select: { id: true, name: true, isActive: true, company: { select: { name: true } }, businessUnit: { select: { company: { select: { name: true } } } } },
  orderBy: { name: "asc" as const },
};

export function teamConcernedDepartmentLabel(d: TeamConcernedDepartment): string {
  const company = d.company?.name ?? d.businessUnit?.company?.name ?? null;
  return company ? `${d.name} · ${company}` : d.name;
}

export function formatTeamConcerned(departments: TeamConcernedDepartment[] | null | undefined, legacyText: string | null | undefined): string {
  if (departments && departments.length > 0) return departments.map(teamConcernedDepartmentLabel).join(", ");
  const text = legacyText?.trim();
  return text ? text : "Not recorded";
}
