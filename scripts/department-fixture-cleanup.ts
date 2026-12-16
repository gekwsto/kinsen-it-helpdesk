/**
 * Removes test Departments created through createDepartment(), together with
 * the per-Department starter configuration it provisions automatically
 * (ticket statuses / priorities / categories, Project and Activity status /
 * priority / progress configs; each priority's SLA policy cascades).
 *
 * Those starter rows reference Department with RESTRICT, so a bare
 * department.deleteMany() fails and silently leaves the fixture Department
 * behind (it then shows up as an active Department in every picker).
 *
 * Only call this with ids of Departments the test itself created. Business
 * rows the test created in them (tickets, projects, memberships, requests…)
 * must already be deleted; if any remain, the delete fails and the error is
 * rethrown so the leak is reported instead of hidden.
 */
import { prisma } from "@/lib/prisma";

export async function deleteTestDepartments(departmentIds: string[]): Promise<void> {
  if (departmentIds.length === 0) return;
  const where = { departmentId: { in: departmentIds } };
  await prisma.$transaction([
    prisma.ticketCategory.deleteMany({ where }),
    prisma.ticketStatus.deleteMany({ where }),
    prisma.ticketPriority.deleteMany({ where }),
    prisma.projectStatusConfig.deleteMany({ where }),
    prisma.activityStatusConfig.deleteMany({ where }),
    prisma.activityPriorityConfig.deleteMany({ where }),
    prisma.activityProgressConfig.deleteMany({ where }),
    prisma.department.deleteMany({ where: { id: { in: departmentIds } } }),
  ]);
}
