import type { Role } from "@prisma/client";
import { canViewAllDepartments } from "@/lib/permissions";
import { getUserDepartmentMemberships } from "@/lib/services/department-membership-service";
import { hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";

/**
 * "Create Tickets to Own Department" (ticket.createOwnDepartment).
 *
 * By default a user may NOT address a ticket to any department in which they
 * hold an ACTIVE DepartmentMembership (in an active department) — every
 * active membership counts, regardless of the currently selected workspace.
 * Holding ticket.createOwnDepartment lifts that restriction, resolved with
 * the standard entity rule (hasEffectiveEntityPermission): a global grant
 * covers every own department, a department-scoped grant covers only the
 * department it was granted in — a grant in IT never unlocks Data Analytics.
 *
 * ADMIN and DIRECTOR (canViewAllDepartments) are never restricted.
 *
 * This is a restriction ON TOP of the existing creation rules
 * (resolveTicketDestinationDepartment) — it never grants ticket creation by
 * itself. Applies to the authenticated web/API flow only (POST /api/tickets);
 * inbound email ingestion (PendingTicket accept), the API-key integration
 * endpoint and legacy imports are deliberately NOT routed through it.
 *
 * Always evaluated from authoritative server-side data at the moment of the
 * request — never from client-provided memberships or the active workspace.
 */
export const OWN_DEPARTMENT_DENIAL_CODE = "own_department_ticket_creation_not_allowed";
export const OWN_DEPARTMENT_DENIAL_MESSAGE =
  "You can't create a ticket addressed to your own department. Choose a different destination department, or ask an administrator for the \"Create Tickets to Own Department\" permission.";
export const OWN_DEPARTMENT_PERMISSION_KEY = "ticket.createOwnDepartment";

export async function isOwnDepartmentTicketCreationAllowed(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined,
  destinationDepartmentId: string
): Promise<boolean> {
  if (canViewAllDepartments(role)) return true;
  const memberships = await getUserDepartmentMemberships(userId);
  if (!memberships.some((m) => m.departmentId === destinationDepartmentId)) return true;
  return hasEffectiveEntityPermission(userId, role, customRoleId, destinationDepartmentId, OWN_DEPARTMENT_PERMISSION_KEY);
}

/** The caller's own (active-membership) departments they may NOT currently address a ticket to — used to filter the New Ticket destination list. The server re-checks at submission. */
export async function getRestrictedOwnDepartmentIds(
  userId: string,
  role: Role,
  customRoleId: string | null | undefined
): Promise<string[]> {
  if (canViewAllDepartments(role)) return [];
  const memberships = await getUserDepartmentMemberships(userId);
  const restricted: string[] = [];
  for (const m of memberships) {
    if (!(await hasEffectiveEntityPermission(userId, role, customRoleId, m.departmentId, OWN_DEPARTMENT_PERMISSION_KEY))) {
      restricted.push(m.departmentId);
    }
  }
  return restricted;
}
