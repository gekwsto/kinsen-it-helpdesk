import type { Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hasProjectViewAccess } from "@/lib/services/project-access-service";
import { activityAccess } from "@/lib/services/workspace-authorization-service";

/**
 * Ticket → Project/Activity linking (Multi-Workspace Decision 1).
 *
 * validateTicketProjectActivityLink decides whether the Ticket's Department
 * may reference the target (Department Belongs to OR an implementation
 * Workspace). That department match is a SCOPE rule only — it must never
 * stand in for record visibility. This check additionally requires the
 * caller to be able to VIEW every newly linked target under the normal
 * rules (hasProjectViewAccess / canViewActivity), on top of the existing
 * ticket.linkProjectActivity permission checked by the routes.
 */
export async function canViewTicketLinkTargets(
  actor: { userId: string; role: Role; customRoleId: string | null | undefined },
  projectId: string | null,
  activityId: string | null
): Promise<boolean> {
  if (projectId) {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, departmentId: true, projectRequestId: true } });
    if (!project || !(await hasProjectViewAccess(actor.userId, actor.role, actor.customRoleId, project))) return false;
  }
  if (activityId) {
    const activity = await prisma.projectActivity.findUnique({ where: { id: activityId }, select: { id: true, departmentId: true } });
    if (!activity || !(await activityAccess({ userId: actor.userId, role: actor.role, customRoleId: actor.customRoleId ?? null }, activity, "activity.view"))) return false;
  }
  return true;
}
