import { canViewTicketLinkTargets } from "@/lib/services/ticket-link-access-service";
import { resolveShareDepartment } from "@/lib/services/ticket-share-department-service";
import { classifyParentLifecycle, recordParentLifecycleOnChildren, publishParentStatusToChildren, notifyParentLifecycle } from "@/lib/services/ticket-merge-notification-service";
import { isMergedChild, mergedChildReadOnlyResponse, isSystemManagedStatusId, systemStatusNotAssignableResponse, mergeGroupProtectedResponse } from "@/lib/ticket-merge-guards";
import { NextRequest, NextResponse } from "next/server";
import { after } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAuth, requireAdmin, hasPermission } from "@/lib/permissions";
import { canActOnEntity, canViewTicket, validateTicketProjectActivityLink, validateTicketConfigOwnership, hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import { getDefaultLegacyDepartmentId } from "@/lib/services/department-service";
import { userHasAssignablePermissionForEntity } from "@/lib/services/assignment-eligibility-service";
import { updateTicketSchema } from "@/lib/validations";
import { notifyRequesterClosed, notifyTicketRequesterTerminalTransition } from "@/lib/ticket-notification-service";
import { publishTicketEvent } from "@/lib/realtime/publisher";
import { publishTicketListInvalidation } from "@/lib/realtime/ticket-list-invalidation";
import path from "path";
import fs from "fs/promises";
import { UPLOAD_DIR } from "@/lib/attachment-policy";

const TICKET_INCLUDE = {
  requester: { select: { id: true, name: true, email: true, image: true } },
  assignedAgent: { select: { id: true, name: true, email: true, image: true } },
  status: true,
  priority: true,
  category: true,
  department: { select: { id: true, name: true } },
  cancelReason: true,
  messages: {
    orderBy: { createdAt: "asc" as const },
    include: {
      author: { select: { id: true, name: true, email: true, image: true, role: true } },
      attachments: true,
      mentions: { include: { user: { select: { id: true, name: true, email: true } } } },
    },
  },
  attachments: {
    orderBy: { createdAt: "asc" as const },
    include: {
      uploadedBy: { select: { id: true, name: true } },
    },
  },
  history: {
    orderBy: { createdAt: "desc" as const },
    include: {
      changedBy: { select: { id: true, name: true, image: true } },
    },
  },
};

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    const ticket = await prisma.ticket.findUnique({
      where: { id },
      include: TICKET_INCLUDE,
    });

    if (!ticket) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const canView = await canViewTicket(session.user.id, session.user.role, ticket);

    if (!canView) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Filter internal notes for users without the internalNote permission
    const canSeeInternal = await hasPermission(session.user.role, "ticket.internalNote", session.user.customRoleId);
    if (!canSeeInternal) {
      ticket.messages = ticket.messages.filter((m) => !m.isInternal) as any;
    }

    // Reshape each message's raw TicketMessageMention join rows into the
    // flat {userId,name,email}[] shape components/tickets/ticket-thread.tsx
    // (renderNoteBodyWithMentions) expects — same shape the Project/Activity
    // Notes routes already return.
    const messages = ticket.messages.map((m: any) => ({
      ...m,
      mentions: (m.mentions ?? []).map((mm: any) => ({ userId: mm.user.id, name: mm.user.name, email: mm.user.email })),
    }));

    return NextResponse.json({ ...ticket, messages });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAuth();

    const ticket = await prisma.ticket.findUnique({ where: { id } });
    if (!ticket) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const isOwner = ticket.requesterId === session.user.id;
    const canEdit = await canActOnEntity(
      session.user.id,
      session.user.role,
      ticket.departmentId,
      "ticket.changeStatus",
      isOwner
    );

    if (!canEdit) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

    // Ticket Merge: a merged child is read-only for everyone — see
    // lib/ticket-merge-guards.ts.
    if (isMergedChild(ticket)) return mergedChildReadOnlyResponse();

    const body = await req.json();
    const data = updateTicketSchema.parse(body);

    // The system-managed Merged status is applied only by the merge operation.
    if (data.statusId && (await isSystemManagedStatusId(data.statusId))) return systemStatusNotAssignableResponse();

    // Linking a ticket to a Project/Activity is its own, independently-
    // grantable permission (ticket.linkProjectActivity) — DEPARTMENT-SCOPED
    // to THIS ticket's own department (hasEffectiveEntityPermission: the
    // union of a global grant and an active DepartmentMembership/custom
    // Department role grant FOR ticket.departmentId specifically), never a
    // raw role===ADMIN comparison and never a plain global-only
    // hasPermission() check (that wrongly rejected a user whose ONLY grant
    // came from a department custom role scoped to this exact ticket's
    // department). ADMIN still has it unconditionally (hasPermission's own
    // Role.ADMIN bypass), so this is behavior-preserving for every existing
    // global grant, on top of the newly-honored department-scoped one.
    const projectChanging = data.projectId !== undefined && data.projectId !== ticket.projectId;
    const activityChanging = data.activityId !== undefined && data.activityId !== ticket.activityId;
    if (projectChanging || activityChanging) {
      const canLinkProjectActivity = await hasEffectiveEntityPermission(
        session.user.id,
        session.user.role,
        session.user.customRoleId,
        ticket.departmentId,
        "ticket.linkProjectActivity"
      );
      if (!canLinkProjectActivity) {
        return NextResponse.json(
          { error: "You don't have permission to link tickets to projects or activities.", code: "missing_permission" },
          { status: 403 }
        );
      }
    }

    // Legacy tickets with no department fall back to the same default
    // legacy department used elsewhere for this exact case (see
    // canActOnEntity in department-scope-service.ts) — computed once,
    // reused below both for the project/activity link check and for the
    // status/priority/category ownership check (this route never changes
    // a ticket's OWN department — that's PATCH /api/tickets/[id]/department
    // — so every config id submitted here must belong to this SAME
    // department, never silently accepted from a different one).
    const effectiveTicketDepartmentId = ticket.departmentId ?? (await getDefaultLegacyDepartmentId());

    if (projectChanging || activityChanging) {
      const effectiveProjectId = data.projectId !== undefined ? data.projectId : ticket.projectId;
      const effectiveActivityId = data.activityId !== undefined ? data.activityId : ticket.activityId;
      if (!effectiveTicketDepartmentId) {
        return NextResponse.json({ error: "This ticket has no department to validate the link against.", code: "invalid_project_scope" }, { status: 400 });
      }
      const linkValidation = await validateTicketProjectActivityLink(effectiveTicketDepartmentId, effectiveProjectId, effectiveActivityId);
      if (!linkValidation.ok) {
        return NextResponse.json(
          { error: linkValidation.message, code: linkValidation.code },
          { status: linkValidation.code === "project_not_found" || linkValidation.code === "activity_not_found" ? 404 : 400 }
        );
      }
      // Department matching never bypasses record visibility: every NEWLY
      // linked target must be viewable by the caller.
      const canSeeTargets = await canViewTicketLinkTargets(
        { userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId },
        projectChanging ? effectiveProjectId : null,
        activityChanging ? effectiveActivityId : null
      );
      if (!canSeeTargets) {
        return NextResponse.json({ error: "You can't link this ticket to a project or activity you don't have access to.", code: "forbidden_link_target" }, { status: 403 });
      }
    }

    if (data.statusId || data.priorityId || data.categoryId) {
      if (!effectiveTicketDepartmentId) {
        return NextResponse.json({ error: "This ticket has no department to validate the selection against.", code: "invalid_department_scope" }, { status: 400 });
      }
      const ownership = await validateTicketConfigOwnership(effectiveTicketDepartmentId, {
        statusId: data.statusId,
        priorityId: data.priorityId,
        categoryId: data.categoryId,
      });
      if (!ownership.ok) {
        return NextResponse.json({ error: ownership.message, code: `${ownership.field}_department_mismatch` }, { status: 400 });
      }
    }

    if (data.assignedAgentId) {
      const assignable = await userHasAssignablePermissionForEntity(data.assignedAgentId, "ticket", ticket.departmentId);
      if (!assignable) {
        return NextResponse.json(
          { error: "This user cannot be assigned to tickets in this department.", code: "assignee_not_assignable" },
          { status: 400 }
        );
      }
    }

    // Share flags: the requester/creator can always set these on their own
    // ticket (owner bypass); anyone else needs the matching ticket.share.*
    // permission. shareWithSubDepartment additionally requires the ticket to
    // already have a subDepartmentId (set via PATCH /api/tickets/[id]/department).
    if (data.shareWithDepartment !== undefined && data.shareWithDepartment !== ticket.shareWithDepartment && !isOwner) {
      const allowed = await hasPermission(session.user.role, "ticket.share.department", session.user.customRoleId);
      if (!allowed) return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
    }
    // "Share with my department": turning it ON resolves the REQUESTER's own
    // Department (never the destination); turning it OFF clears it, which
    // revokes only the access this share granted. Re-sending the current
    // value changes nothing — an existing share (including a historical one
    // with no sharedWithDepartmentId) is never silently re-pointed.
    const { shareDepartmentId, ...updateFields } = data;
    let shareUpdate: { sharedWithDepartmentId: string | null } | Record<string, never> = {};
    if (data.shareWithDepartment !== undefined && data.shareWithDepartment !== ticket.shareWithDepartment) {
      if (data.shareWithDepartment) {
        const share = await resolveShareDepartment(ticket.requesterId, shareDepartmentId);
        if (!share.ok) return NextResponse.json({ error: share.error, code: share.code, options: share.options }, { status: share.status });
        shareUpdate = { sharedWithDepartmentId: share.departmentId };
      } else {
        shareUpdate = { sharedWithDepartmentId: null };
      }
    }
    if (data.shareWithSubDepartment !== undefined && data.shareWithSubDepartment !== ticket.shareWithSubDepartment) {
      if (!isOwner) {
        const allowed = await hasPermission(session.user.role, "ticket.share.subdepartment", session.user.customRoleId);
        if (!allowed) return NextResponse.json({ error: "Forbidden", code: "missing_permission" }, { status: 403 });
      }
      if (data.shareWithSubDepartment && !ticket.subDepartmentId) {
        return NextResponse.json(
          { error: "Select a sub-department before sharing with it.", code: "subdepartment_required_for_share" },
          { status: 400 }
        );
      }
    }

    // Track changes for history
    const historyEntries: Array<{
      type: string;
      oldValue?: string;
      newValue?: string;
      description: string;
    }> = [];

    // Hoisted out of the `if` below (rather than a block-scoped const) so
    // the closedAt computation and the closed-notification gate further
    // down can reuse the exact same fetch instead of re-querying — and so
    // the notification gate can compare the REAL old/new isClosed values,
    // not just "the new status happens to be closed" (see that comment).
    let oldStatus: { name: string; isClosed: boolean } | null = null;
    let newStatus: { name: string; isClosed: boolean } | null = null;

    if (data.statusId && data.statusId !== ticket.statusId) {
      [oldStatus, newStatus] = await Promise.all([
        prisma.ticketStatus.findUnique({ where: { id: ticket.statusId } }),
        prisma.ticketStatus.findUnique({ where: { id: data.statusId } }),
      ]);
      historyEntries.push({
        type: newStatus?.isClosed ? "CLOSED" : "STATUS_CHANGE",
        oldValue: oldStatus?.name,
        newValue: newStatus?.name,
        description: `Status changed from "${oldStatus?.name}" to "${newStatus?.name}"`,
      });
    }

    if (data.priorityId !== undefined && data.priorityId !== ticket.priorityId) {
      const [oldP, newP] = await Promise.all([
        ticket.priorityId ? prisma.ticketPriority.findUnique({ where: { id: ticket.priorityId } }) : null,
        data.priorityId ? prisma.ticketPriority.findUnique({ where: { id: data.priorityId } }) : null,
      ]);
      historyEntries.push({
        type: "PRIORITY_CHANGE",
        oldValue: oldP?.name,
        newValue: newP?.name,
        description: `Priority changed from "${oldP?.name ?? "None"}" to "${newP?.name ?? "None"}"`,
      });
    }

    if (data.assignedAgentId !== undefined && data.assignedAgentId !== ticket.assignedAgentId) {
      const [oldAgent, newAgent] = await Promise.all([
        ticket.assignedAgentId ? prisma.user.findUnique({ where: { id: ticket.assignedAgentId } }) : null,
        data.assignedAgentId ? prisma.user.findUnique({ where: { id: data.assignedAgentId } }) : null,
      ]);
      historyEntries.push({
        type: "ASSIGNMENT_CHANGE",
        oldValue: oldAgent?.name ?? undefined,
        newValue: newAgent?.name ?? undefined,
        description: `Assigned to ${newAgent?.name ?? "Unassigned"}`,
      });
    }

    const updatedTicket = await prisma.ticket.update({
      where: { id: id },
      data: {
        ...updateFields,
        ...shareUpdate,
        closedAt: newStatus?.isClosed ? new Date() : undefined,
      },
      include: TICKET_INCLUDE,
    });

    // Record history
    if (historyEntries.length > 0) {
      await prisma.ticketHistory.createMany({
        data: historyEntries.map((e) => ({
          ticketId: id,
          changedById: session.user.id,
          type: e.type as any,
          oldValue: e.oldValue,
          newValue: e.newValue,
          description: e.description,
        })),
      });
    }

    // Publish granular real-time events for each changed field
    if (data.priorityId !== undefined && data.priorityId !== ticket.priorityId) {
      publishTicketEvent("TICKET_PRIORITY_CHANGED", id, session.user.id, {
        priority: updatedTicket.priority,
      });
    }
    if (data.statusId && data.statusId !== ticket.statusId) {
      publishTicketEvent("TICKET_STATUS_CHANGED", id, session.user.id, {
        status: updatedTicket.status,
        closedAt: updatedTicket.closedAt?.toISOString() ?? null,
      });
      // Ticket Merge: propagate a PARENT's lifecycle change to its merged
      // children (this route's writes are not transactional; the child
      // records follow the same write order as the history above).
      const lifecycleEvent = classifyParentLifecycle(oldStatus, newStatus);
      const childIds = lifecycleEvent && newStatus
        ? await recordParentLifecycleOnChildren(prisma, { parentId: id, parentTicketNumber: ticket.ticketNumber, event: lifecycleEvent, statusName: newStatus.name, actorId: session.user.id })
        : (await prisma.ticket.findMany({ where: { mergedIntoId: id }, select: { id: true } })).map((c) => c.id);
      if (childIds.length > 0) {
        publishParentStatusToChildren(childIds, session.user.id, { name: updatedTicket.status.name, color: updatedTicket.status.color, isClosed: updatedTicket.status.isClosed });
        if (lifecycleEvent) {
          const instanceKey = updatedTicket.updatedAt.toISOString();
          after(() => notifyParentLifecycle({ parentId: id, event: lifecycleEvent, instanceKey, actorId: session.user.id }));
        }
      }
    }
    if (data.assignedAgentId !== undefined && data.assignedAgentId !== ticket.assignedAgentId) {
      publishTicketEvent("TICKET_ASSIGNEE_CHANGED", id, session.user.id, {
        assignedAgent: updatedTicket.assignedAgent,
      });
    }

    // Unconditional, generic list-invalidation pulse — covers every OTHER
    // field this same endpoint can change that also affects list membership
    // (categoryId, shareWithDepartment/shareWithSubDepartment, project/
    // activity link) but has no dedicated event above. A no-op/no-actual-
    // change PATCH still fires this once; harmless, since every SSE
    // subscriber coalesces/debounces bursts anyway (see
    // ticket-list-change-hub.ts and use-ticket-list-realtime.ts) — cheaper
    // and simpler than enumerating every remaining field individually.
    // publishTicketEvent already calls this for the 3 branches above too;
    // redundant calls collapse into the same coalescing window.
    publishTicketListInvalidation();

    // This generic edit endpoint can also move a ticket into a closed
    // status (e.g. an admin "Edit Ticket" form), same as the dedicated
    // /status and /cancel routes — only a real open->closed transition
    // triggers the notification, never merely "the new status happens to
    // be closed". Deferred via after(); see the /status route for the same
    // reasoning.
    if (oldStatus && !oldStatus.isClosed && newStatus?.isClosed) {
      after(() =>
        notifyRequesterClosed({
          ticketId: id,
          statusName: newStatus.name,
          closingMessage: updatedTicket.cancelReason?.name,
        })
      );
      after(() =>
        notifyTicketRequesterTerminalTransition({
          ticketId: id,
          actorId: session.user.id,
          statusName: newStatus.name,
        })
      );
    }

    return NextResponse.json(updatedTicket);
  } catch (error: any) {
    if (error.name === "ZodError") {
      return NextResponse.json({ error: error.errors }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const session = await requireAdmin();

    const ticket = await prisma.ticket.findUnique({
      where: { id },
      select: { id: true, ticketNumber: true, mergedIntoId: true, _count: { select: { mergedTickets: true } } },
    });

    if (!ticket) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // Ticket Merge: deleting either side of a merge would destroy the
    // relationship and the consolidated history (the FK also refuses a
    // parent with children) — refused with a clear conflict instead.
    if (ticket.mergedIntoId) {
      return mergeGroupProtectedResponse("This ticket has been merged into another ticket and cannot be deleted.");
    }
    if (ticket._count.mergedTickets > 0) {
      return mergeGroupProtectedResponse("This ticket has merged tickets and cannot be deleted.");
    }

    // Remove physical attachment files stored under UPLOAD_DIR/{ticketId}/
    // — must use the SAME UPLOAD_DIR constant every attachment write site
    // uses (lib/attachment-policy.ts), not its own re-declared default, or
    // a deployment where UPLOAD_DIR differs from that stale hardcoded
    // fallback would silently fail to clean up files on ticket deletion.
    const ticketDir = path.join(UPLOAD_DIR, id);
    try {
      await fs.rm(ticketDir, { recursive: true, force: true });
    } catch {
      // Directory may not exist — safe to ignore
    }

    // Cascade in schema: TicketMessage, TicketAttachment, TicketHistory all have onDelete: Cascade
    await prisma.ticket.delete({ where: { id } });

    // A deleted ticket must disappear from every list showing it too — a
    // direct list-invalidation call (not publishTicketEvent, which is
    // shaped around a still-existing ticketId for the per-ticket detail
    // stream).
    publishTicketListInvalidation();

    console.log(`[ticket-delete] #${ticket.ticketNumber} (${id}) deleted by ${session.user.email}`);

    return new NextResponse(null, { status: 204 });
  } catch (error: any) {
    if (error.message === "Unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (error.message === "Forbidden") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
