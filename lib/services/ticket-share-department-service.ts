import { prisma } from "@/lib/prisma";

/**
 * "Share with my department" — which Department a ticket is shared with.
 *
 * Owner decision: the audience is the REQUESTER's own Department, never the
 * ticket's destination Department. Resolved server-side, from the requester's
 * ACTIVE memberships in ACTIVE Departments, at the moment sharing is turned on
 * (ticket creation or PATCH). The result is persisted on
 * Ticket.sharedWithDepartmentId and never recomputed automatically: a ticket
 * transfer or a later change of the requester's memberships leaves it as is.
 *
 * Resolution, without guessing:
 *  - one active membership → that Department;
 *  - several → the unique active PRIMARY membership;
 *  - several and no unique primary → the caller must pick one explicitly
 *    (`share_department_required`, with the choices);
 *  - an explicit pick must be one of the requester's active memberships.
 */
export interface ShareDepartmentChoice {
  id: string;
  name: string;
  companyName: string | null;
  isPrimary: boolean;
}

export interface ShareDepartmentChoices {
  options: ShareDepartmentChoice[];
  /** The Department used when none is picked explicitly; null = explicit pick required (or no options). */
  defaultId: string | null;
}

export async function getShareDepartmentChoices(requesterId: string): Promise<ShareDepartmentChoices> {
  const rows = await prisma.departmentMembership.findMany({
    where: { userId: requesterId, isActive: true, department: { isActive: true } },
    select: { isPrimary: true, department: { select: { id: true, name: true, company: { select: { name: true } } } } },
    orderBy: { department: { name: "asc" } },
  });
  const options = rows.map((r) => ({ id: r.department.id, name: r.department.name, companyName: r.department.company?.name ?? null, isPrimary: r.isPrimary }));
  let defaultId: string | null = null;
  if (options.length === 1) defaultId = options[0].id;
  else {
    const primaries = options.filter((o) => o.isPrimary);
    if (primaries.length === 1) defaultId = primaries[0].id;
  }
  return { options, defaultId };
}

export type ShareDepartmentResolution =
  | { ok: true; departmentId: string }
  | { ok: false; status: 400 | 422; code: "share_department_required" | "share_department_invalid" | "share_department_unavailable"; error: string; options?: ShareDepartmentChoice[] };

export async function resolveShareDepartment(requesterId: string, explicitDepartmentId?: string | null): Promise<ShareDepartmentResolution> {
  const { options, defaultId } = await getShareDepartmentChoices(requesterId);
  if (options.length === 0) {
    return { ok: false, status: 422, code: "share_department_unavailable", error: "The requester has no active Department to share this ticket with." };
  }
  if (explicitDepartmentId) {
    if (!options.some((o) => o.id === explicitDepartmentId)) {
      return { ok: false, status: 422, code: "share_department_invalid", error: "The selected Department is not one of the requester's active Departments.", options };
    }
    return { ok: true, departmentId: explicitDepartmentId };
  }
  if (defaultId) return { ok: true, departmentId: defaultId };
  return { ok: false, status: 422, code: "share_department_required", error: "Select which of your Departments to share this ticket with.", options };
}
