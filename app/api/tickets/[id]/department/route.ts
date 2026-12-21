import { NextRequest, NextResponse } from "next/server";
import { isMergedChild, mergedChildReadOnlyResponse, countMergedChildren, mergeGroupProtectedResponse } from "@/lib/ticket-merge-guards";
import { prisma } from "@/lib/prisma";
import { requireAuth, hasDepartmentPermission } from "@/lib/permissions";
import { canActOnEntity, canViewTicket, resolveDefaultStatusId, findEquivalentDepartmentConfig, viewAllRoleCovers } from "@/lib/services/department-scope-service";
import { getMembership } from "@/lib/services/department-membership-service";
import { validateSubDepartmentInDepartment } from "@/lib/services/sub-department-service";
import { changeTicketDepartmentSchema } from "@/lib/validations";
import { publishTicketEvent } from "@/lib/realtime/publisher";

/**
 * The one audited path for moving a Ticket's Department/SubDepartment —
 * ticket-only (never Project/Activity), gated by ticket.department.change
 * rather than the ticket.changeStatus the generic PATCH uses. Kept separate
 * from PATCH /api/tickets/[id] so the department-move permission logic and
 * audit trail live in exactly one place.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const ticket = await prisma.ticket.findUnique({
      where: { id },
      select: {
        id: true,
        departmentId: true,
        subDepartmentId: true,
        shareWithSubDepartment: true, sharedWithDepartmentId: true,
        shareWithDepartment: true,
        requesterId: true,
        assignedAgentId: true,
        categoryId: true,
        priorityId: true,
        statusId: true,
        cancelReasonId: true,
        projectId: true,
        activityId: true,
        mergedIntoId: true,
      },
    });
    if (!ticket) {
      return NextResponse.json({ error: "Ticket not found", code: "ticket_not_found" }, { status: 404 });
    }

    // Read precondition (owner decision, Option B): a ticket the caller
    // cannot open (canViewTicket — the list-based read policy) is never
    // mutated or echoed back. Visibility alone grants nothing: the action
    // permission below is still required.
    if (!(await canViewTicket(session.user.id, session.user.role, ticket))) return NextResponse.json({ error: "Forbidden", code: "ticket_access_denied" }, { status: 403 });

    const canChange = await canActOnEntity(
      session.user.id,
      session.user.role,
      ticket.departmentId,
      "ticket.department.change",
      false // owner does NOT bypass — only real permission holders may move a ticket
    );
    if (!canChange) {
      return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }

    // Ticket Merge: a merged child is read-only; a parent cannot move away
    // from its merged children (merges are same-department only).
    if (isMergedChild(ticket)) return mergedChildReadOnlyResponse();
    if ((await countMergedChildren(ticket.id)) > 0) {
      return mergeGroupProtectedResponse("This ticket has merged tickets and cannot be moved to another department.");
    }

    const body = await req.json();
    const data = changeTicketDepartmentSchema.parse(body);

    const departmentChanging = data.departmentId !== ticket.departmentId;

    // The target check is skipped only where the caller genuinely holds
    // ticket.department.change in EVERY department (viewAllRoleCovers: a
    // view-all role actually granted it) — never for visibility alone.
    if (departmentChanging && !(await viewAllRoleCovers(session.user.id, session.user.role, "ticket.department.change", session.user.customRoleId))) {
      const targetMembership = await getMembership(session.user.id, data.departmentId);
      const allowedInTarget = targetMembership
        ? await hasDepartmentPermission(targetMembership.role, "ticket.department.change", targetMembership.customRoleId)
        : false;
      if (!allowedInTarget) {
        return NextResponse.json(
          { error: "You don't have access to move tickets into the target department", code: "invalid_department" },
          { status: 403 }
        );
      }
    }

    const targetDepartment = await prisma.department.findUnique({ where: { id: data.departmentId }, select: { id: true, name: true } });
    if (!targetDepartment) {
      return NextResponse.json({ error: "Department not found", code: "invalid_department" }, { status: 404 });
    }

    // Resolution order: explicit subDepartmentId (including explicit null,
    // i.e. "clear it") wins; otherwise, a department change invalidates
    // whatever sub-department was set (it belonged to the old department),
    // so it's cleared; otherwise nothing about the sub-department changes.
    const resolvedSubDepartmentId =
      data.subDepartmentId !== undefined ? data.subDepartmentId : departmentChanging ? null : ticket.subDepartmentId;

    if (resolvedSubDepartmentId) {
      const valid = await validateSubDepartmentInDepartment(resolvedSubDepartmentId, data.departmentId);
      if (!valid) {
        return NextResponse.json(
          { error: "The selected sub-department does not belong to the target department.", code: "subdepartment_department_mismatch" },
          { status: 400 }
        );
      }
    }

    // Department changed -> re-validate the ticket's category/priority/
    // status/cancel reason still belong to the target department (or are
    // global) — never silently keep a config value scoped to the OLD
    // department. A stale category/priority/status is first remapped to the
    // TARGET department's own same-named equivalent (findEquivalentDepartmentConfig
    // — every department shares the same starter name set, so this resolves
    // deterministically for the common case); only when no equivalent exists
    // there does it fall back to clearing (category/priority, both
    // nullable) or the target department's own default status (status is a
    // required field, so it can never simply clear). This is the actual
    // "remap, don't just null" behavior required to avoid silently losing a
    // ticket's real status/priority/category identity on a department move
    // — see scripts/repair-ticket-config-department-mismatch.ts for the
    // same remap logic applied retroactively to pre-existing data.
    let resolvedCategoryId = ticket.categoryId;
    let resolvedPriorityId = ticket.priorityId;
    let resolvedStatusId = ticket.statusId;
    let resolvedCancelReasonId = ticket.cancelReasonId;
    let resolvedProjectId = ticket.projectId;
    let resolvedActivityId = ticket.activityId;

    if (departmentChanging) {
      const [category, priority, status, cancelReason, project, activity] = await Promise.all([
        ticket.categoryId ? prisma.ticketCategory.findUnique({ where: { id: ticket.categoryId }, select: { departmentId: true, name: true } }) : Promise.resolve(null),
        ticket.priorityId ? prisma.ticketPriority.findUnique({ where: { id: ticket.priorityId }, select: { departmentId: true, name: true } }) : Promise.resolve(null),
        prisma.ticketStatus.findUnique({ where: { id: ticket.statusId }, select: { departmentId: true, name: true } }),
        ticket.cancelReasonId ? prisma.ticketCancelReason.findUnique({ where: { id: ticket.cancelReasonId }, select: { departmentId: true } }) : Promise.resolve(null),
        ticket.projectId ? prisma.project.findUnique({ where: { id: ticket.projectId }, select: { departmentId: true } }) : Promise.resolve(null),
        ticket.activityId ? prisma.projectActivity.findUnique({ where: { id: ticket.activityId }, select: { departmentId: true, projectId: true } }) : Promise.resolve(null),
      ]);

      const stillValid = (rowDepartmentId: string | null | undefined) =>
        rowDepartmentId == null || rowDepartmentId === data.departmentId;

      if (ticket.categoryId && category && !stillValid(category.departmentId)) {
        const equivalent = await findEquivalentDepartmentConfig("ticketCategory", data.departmentId, category.name);
        resolvedCategoryId = equivalent?.id ?? null;
      }
      if (ticket.priorityId && priority && !stillValid(priority.departmentId)) {
        const equivalent = await findEquivalentDepartmentConfig("ticketPriority", data.departmentId, priority.name);
        resolvedPriorityId = equivalent?.id ?? null;
      }
      if (ticket.cancelReasonId && !stillValid(cancelReason?.departmentId)) resolvedCancelReasonId = null;
      if (status && !stillValid(status.departmentId)) {
        const equivalent = await findEquivalentDepartmentConfig("ticketStatus", data.departmentId, status.name);
        resolvedStatusId = equivalent?.id ?? (await resolveDefaultStatusId(data.departmentId)) ?? resolvedStatusId;
      }
      // Project/Activity — same leniency, plus the activity must still
      // belong to whichever project survives (if it belonged to one at all).
      if (ticket.projectId && !stillValid(project?.departmentId)) resolvedProjectId = null;
      if (ticket.activityId && !stillValid(activity?.departmentId)) resolvedActivityId = null;
      if (resolvedActivityId && activity?.projectId && activity.projectId !== resolvedProjectId) resolvedActivityId = null;
    }

    const subDepartmentChanging = resolvedSubDepartmentId !== ticket.subDepartmentId;
    if (!departmentChanging && !subDepartmentChanging) {
      // No-op: nothing actually moved — return the ticket as-is, no audit noise.
      const unchanged = await prisma.ticket.findUnique({ where: { id }, include: { department: { select: { id: true, name: true } } } });
      return NextResponse.json(unchanged);
    }

    // Clearing the sub-department also clears "share with my subdepartment"
    // — there's no subdepartment left to share with.
    const clearingSubDepartment = !resolvedSubDepartmentId;

    const [oldDepartment, newSubDepartment, oldSubDepartment] = await Promise.all([
      ticket.departmentId ? prisma.department.findUnique({ where: { id: ticket.departmentId }, select: { name: true } }) : null,
      resolvedSubDepartmentId ? prisma.subDepartment.findUnique({ where: { id: resolvedSubDepartmentId }, select: { name: true } }) : null,
      ticket.subDepartmentId ? prisma.subDepartment.findUnique({ where: { id: ticket.subDepartmentId }, select: { name: true } }) : null,
    ]);

    const describe = (deptName: string | undefined | null, subDeptName: string | undefined | null) =>
      subDeptName ? `${deptName ?? "—"} / ${subDeptName}` : deptName ?? "—";
    const oldDescription = describe(oldDepartment?.name, oldSubDepartment?.name);
    const newDescription = describe(targetDepartment.name, newSubDepartment?.name);

    const now = new Date();
    const updatedTicket = await prisma.ticket.update({
      where: { id },
      data: {
        departmentId: data.departmentId,
        subDepartmentId: resolvedSubDepartmentId,
        shareWithSubDepartment: clearingSubDepartment ? false : ticket.shareWithSubDepartment,
        departmentChangedById: session.user.id,
        departmentChangedAt: now,
        categoryId: resolvedCategoryId,
        priorityId: resolvedPriorityId,
        statusId: resolvedStatusId,
        cancelReasonId: resolvedCancelReasonId,
        projectId: resolvedProjectId,
        activityId: resolvedActivityId,
      },
      include: {
        department: { select: { id: true, name: true } },
        subDepartment: { select: { id: true, name: true } },
        departmentChangedBy: { select: { id: true, name: true, email: true } },
      },
    });

    await prisma.ticketHistory.create({
      data: {
        ticketId: id,
        changedById: session.user.id,
        type: "DEPARTMENT_CHANGE",
        oldValue: oldDescription,
        newValue: newDescription,
        description: `Department changed from "${oldDescription}" to "${newDescription}"`,
      },
    });

    // A department (or sub-department) move is exactly the kind of change
    // that can move a ticket into or out of a list's scope for every
    // viewer, not just this ticket's own detail page — see publisher.ts's
    // doc comment. This route previously published nothing at all.
    publishTicketEvent("TICKET_UPDATED", id, session.user.id, {
      departmentId: updatedTicket.departmentId,
      subDepartmentId: updatedTicket.subDepartmentId,
    });

    return NextResponse.json(updatedTicket);
  } catch (error: any) {
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    if (error.message === "Unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
