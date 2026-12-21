import { auth } from "@/lib/auth";
import { getShareDepartmentChoices } from "@/lib/services/ticket-share-department-service";
import { prisma } from "@/lib/prisma";
import { hasPermission } from "@/lib/permissions";
import {
  canActOnEntity,
  canViewTicket,
  buildCategoryWhere,
  buildPriorityWhere,
  buildStatusWhere,
  buildCancelReasonWhere,
  getAccessibleDepartmentSummaries,
  hasEffectiveEntityPermission,
  hasEffectiveModulePermission,
} from "@/lib/services/department-scope-service";
import { getDefaultLegacyDepartmentId } from "@/lib/services/department-service";
import { ORDINARY_STATUS_WHERE } from "@/lib/services/ticket-merge-status";
import { getMergedParentSummary, getVisibleMergedChildren } from "@/lib/services/ticket-merge-service";
import { MergedChildBanner } from "@/components/tickets/merged-child-banner";
import { MergedTicketsSection } from "@/components/tickets/merged-tickets-section";
import { getAssignableUsersForTicket } from "@/lib/services/assignment-eligibility-service";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { formatTicketNumber } from "@/lib/utils";
import { Role } from "@prisma/client";
import {
  TicketDetailClient,
  type TicketDetailClientProps,
} from "@/components/tickets/ticket-detail-client";

export default async function TicketDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const session = await auth();
  if (!session?.user) redirect("/login");

  const ticket = await prisma.ticket.findUnique({
    where: { id },
    include: {
      requester: { select: { id: true, name: true, email: true, image: true } },
      assignedAgent: { select: { id: true, name: true, email: true, image: true } },
      status: true,
      priority: true,
      category: true,
      department: { select: { id: true, name: true } },
      sharedWithDepartment: { select: { id: true, name: true, company: { select: { name: true } } } },
      subDepartment: { select: { id: true, name: true } },
      project: { select: { id: true, title: true } },
      activity: { select: { id: true, title: true } },
      integration: { select: { id: true, name: true } },
      cancelReason: true,
      messages: {
        orderBy: { createdAt: "asc" },
        include: {
          author: { select: { id: true, name: true, email: true, image: true, role: true } },
          attachments: true,
          mentions: { include: { user: { select: { id: true, name: true, email: true } } } },
        },
      },
      attachments: {
        where: { messageId: null },
        orderBy: { createdAt: "asc" },
        include: {
          uploadedBy: { select: { id: true, name: true, email: true } },
        },
      },
      history: {
        orderBy: { createdAt: "desc" },
        include: {
          changedBy: { select: { id: true, name: true, image: true } },
        },
      },
    },
  });

  if (!ticket) notFound();

  const role = session.user.role;
  const customRoleId = session.user.customRoleId;
  const isAdminUser = role === Role.ADMIN;
  const isRequester = ticket.requesterId === session.user.id;

  // Gate: can view this specific ticket — department-scoped (plus the
  // shareWithDepartment/shareWithSubDepartment widening), not a global
  // "sees every department's tickets" role check. This page queries Prisma
  // directly rather than going through GET /api/tickets/[id], so it needs
  // the same canViewTicket check that route uses, not just canActOnEntity.
  const canView = await canViewTicket(session.user.id, role, ticket);
  if (!canView) redirect("/dashboard");

  // Categories/Priorities/Statuses are now strictly department-owned (no
  // more global fallback) — a legacy ticket with no department (ticket.
  // departmentId: null) falls back to the same default legacy department
  // used elsewhere for this exact case (see canActOnEntity above).
  const effectiveDeptId = ticket.departmentId ?? (await getDefaultLegacyDepartmentId());

  // Resolve fine-grained permissions in parallel. ticket.reply/internalNote
  // stay global (not department-scoped in Phase 2A — they gate what a
  // viewer of this ticket can additionally do, not whether they can view
  // it at all); changeStatus/assign/department.change are department-scoped
  // to match the actual backend gate on the PATCH/assign/status/department
  // routes, so the UI never shows a control that would just 403.
  const [canReplyPerm, canInternalNote, canChangeStatus, canAssign, canChangeDepartment] =
    await Promise.all([
      hasPermission(role, "ticket.reply", customRoleId),
      hasPermission(role, "ticket.internalNote", customRoleId),
      canActOnEntity(session.user.id, role, ticket.departmentId, "ticket.changeStatus", isRequester),
      canActOnEntity(session.user.id, role, ticket.departmentId, "ticket.assign"),
      canActOnEntity(session.user.id, role, ticket.departmentId, "ticket.department.change", false),
    ]);

  const [canShareDepartmentPerm, canShareSubDepartmentPerm, allDepartments] = await Promise.all([
    hasPermission(role, "ticket.share.department", customRoleId),
    hasPermission(role, "ticket.share.subdepartment", customRoleId),
    canChangeDepartment ? getAccessibleDepartmentSummaries(session.user.id, role, "ticket.department.change") : Promise.resolve([]),
  ]);
  const canShareDepartment = isRequester || canShareDepartmentPerm;
  const canShareSubDepartment = isRequester || canShareSubDepartmentPerm;

  // Same permission as Create Ticket and the generic PATCH route (see
  // app/api/tickets/route.ts / app/api/tickets/[id]/route.ts) —
  // ticket.linkProjectActivity, DEPARTMENT-SCOPED to THIS ticket's own
  // department (via hasEffectiveEntityPermission — the union of a global
  // grant and an active DepartmentMembership/custom Department role grant
  // FOR ticket.departmentId specifically). A plain global hasPermission()
  // check used to be the only path (and before that, a hardcoded
  // role===ADMIN check) — that wrongly hid/rejected the link action for a
  // user whose ONLY grant came from a department-scoped custom role
  // assigned via their DepartmentMembership in this ticket's own
  // department, even though the PATCH route independently re-checks the
  // identical union
  // server-side. This is only ever a UI hint. Project/Activity OPTIONS
  // themselves are no longer loaded here — TicketActions fetches them
  // client-side, scoped to `effectiveDeptId` via the same GET /api/projects
  // / GET /api/activities the standalone list pages use, never an unbounded
  // "every project/activity in the system" query (see ticket-actions.tsx).
  // Only the two booleans below (can the user ALSO create a Project/
  // Activity in this specific department — reusing canActOnEntity, the
  // same department-permission primitive used throughout this file) are
  // resolved here.
  const canLinkProjectActivity = await hasEffectiveEntityPermission(
    session.user.id,
    role,
    customRoleId,
    ticket.departmentId,
    "ticket.linkProjectActivity"
  );
  // Standalone Resolution Time edits — dedicated permission, department-
  // scoped exactly like the PATCH /api/tickets/[id]/resolution-time route
  // (which re-checks it server-side). Resolving WITH a duration only needs
  // canChangeStatus.
  const canEditResolutionTime = await hasEffectiveEntityPermission(
    session.user.id,
    role,
    customRoleId,
    ticket.departmentId,
    "ticket.resolutionTime.edit"
  );
  const [canCreateProjectInDept, canCreateActivityInDept] = await Promise.all([
    canLinkProjectActivity && effectiveDeptId
      ? canActOnEntity(session.user.id, role, effectiveDeptId, "project.create")
      : Promise.resolve(false),
    canLinkProjectActivity && effectiveDeptId
      ? canActOnEntity(session.user.id, role, effectiveDeptId, "activity.create")
      : Promise.resolve(false),
  ]);
  // Project-linked Activity creation (owner-approved relaxation): Project
  // access + activity.create in ANY authorized scope — not necessarily in
  // this ticket's department. Without activity.create HERE the inline dialog
  // still opens, but only for a Project-linked Activity (requireProject);
  // POST /api/activities (canCreateActivityInProject) re-checks regardless.
  const canCreateProjectActivityInDept =
    canLinkProjectActivity && !!effectiveDeptId && (canCreateActivityInDept ||
      (await hasEffectiveModulePermission(session.user.id, role, customRoleId, "activity.create")));
  // project.create/activity.create never imply project.edit/activity.edit
  // (independently grantable — see app/(main)/projects/new/page.tsx's
  // identical comment). This gates whether the inline Project/Activity
  // create dialogs launched from THIS ticket offer attachment selection at
  // all — hasEffectiveEntityPermission (global grant OR effectiveDeptId's
  // own grant), the same union every other entity-edit gate in this app
  // uses, never active workspace, never assumed from create.
  const [canEditProjectInDept, canEditActivityInDept] = await Promise.all([
    canCreateProjectInDept && effectiveDeptId
      ? hasEffectiveEntityPermission(session.user.id, role, customRoleId, effectiveDeptId, "project.edit")
      : Promise.resolve(false),
    canCreateActivityInDept && effectiveDeptId
      ? hasEffectiveEntityPermission(session.user.id, role, customRoleId, effectiveDeptId, "activity.edit")
      : Promise.resolve(false),
  ]);

  // Requesters can always reply to their own ticket (even without ticket.reply perm)
  // Ticket Merge: a merged child is read-only for EVERY viewer (lifecycle
  // invariant, privileged roles included) — every mutation capability is
  // forced off here; the API routes enforce the same (lib/ticket-merge-guards.ts).
  // Viewing (comments, attachments, history) is unchanged.
  // The `writable` mask below is applied where the client props are built,
  // so view-side decisions (history, internal-note visibility) are unchanged.
  const isMergedChildTicket = !!ticket.mergedIntoId;
  const writable = !isMergedChildTicket;

  const canReply = canReplyPerm || isRequester;
  const canViewHistory = canChangeStatus || canInternalNote || canAssign;
  const needsAdminData = canChangeStatus || canAssign;

  // Filter internal notes for users without internalNote permission
  const visibleMessages = canInternalNote
    ? ticket.messages
    : ticket.messages.filter((m) => !m.isInternal);

  // Fetch option lists only for users who can act on them
  const [[statuses, priorities, categories, agents], cancelReasons] = await Promise.all([
    needsAdminData
      ? Promise.all([
          canChangeStatus && effectiveDeptId
            ? prisma.ticketStatus.findMany({
                // Never the system-managed Merged status (merge-only).
                where: { AND: [{ isActive: true }, ORDINARY_STATUS_WHERE, buildStatusWhere(effectiveDeptId)] },
                orderBy: { order: "asc" },
              })
            : Promise.resolve([]),
          canChangeStatus && effectiveDeptId
            ? prisma.ticketPriority.findMany({
                where: { AND: [{ isActive: true }, buildPriorityWhere(effectiveDeptId)] },
                orderBy: { level: "desc" },
              })
            : Promise.resolve([]),
          canChangeStatus && effectiveDeptId
            ? prisma.ticketCategory.findMany({
                where: { AND: [{ isActive: true }, buildCategoryWhere(effectiveDeptId)] },
                orderBy: { name: "asc" },
              })
            : Promise.resolve([]),
          canAssign
            ? getAssignableUsersForTicket(ticket.departmentId)
            : Promise.resolve([]),
        ])
      : Promise.resolve([[], [], [], []]),
    // Cancel reasons needed by both admins and requesters (who can cancel their own tickets)
    isAdminUser || isRequester
      ? prisma.ticketCancelReason.findMany({
          where: { AND: [{ isActive: true }, buildCancelReasonWhere(ticket.departmentId)] },
          orderBy: { name: "asc" },
        })
      : Promise.resolve([]),
  ]);

  // Ticket Merge read models — only what THIS viewer may see: the parent's
  // number/status (always safe on a child) plus subject/link only with
  // independent parent access; on a parent, only the children the viewer
  // can access (the list IS the visible set — no count of hidden ones).
  const mergeViewer = { userId: session.user.id, role };
  const [mergedParent, mergedChildren, totalMergedChildren] = await Promise.all([
    ticket.mergedIntoId ? getMergedParentSummary(mergeViewer, ticket.mergedIntoId) : Promise.resolve(null),
    ticket.mergedIntoId ? Promise.resolve([]) : getVisibleMergedChildren(mergeViewer, ticket.id),
    ticket.mergedIntoId ? Promise.resolve(0) : prisma.ticket.count({ where: { mergedIntoId: ticket.id } }),
  ]);

  const props: TicketDetailClientProps = {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    ticketTitle: ticket.title,
    ticketDescription: ticket.description,
    ticketSource: ticket.source,
    integration: ticket.integration ? { name: ticket.integration.name } : null,
    externalReferenceId: ticket.externalReferenceId,
    sourceUrl: ticket.sourceUrl,
    externalMetadata: (ticket.externalMetadata as Record<string, unknown> | null) ?? null,
    isAdmin: isAdminUser,
    // Either side of a merge is protected from deletion (API returns 409 too).
    canDelete: writable && totalMergedChildren === 0,
    isRequester,
    initialCancelReasonId: ticket.cancelReasonId,
    cancelReasons: (cancelReasons as Array<{ id: string; name: string }>).map((r) => ({ id: r.id, name: r.name })),
    ticketCreatedAt: ticket.createdAt.toISOString(),
    requester: {
      id: ticket.requester.id,
      name: ticket.requester.name,
      email: ticket.requester.email,
      image: ticket.requester.image,
    },
    department: ticket.department
      ? { id: ticket.department.id, name: ticket.department.name }
      : null,
    subDepartment: ticket.subDepartment
      ? { id: ticket.subDepartment.id, name: ticket.subDepartment.name }
      : null,
    allDepartments: allDepartments.map((d) => ({ id: d.id, name: d.name })),
    canChangeDepartment: writable && canChangeDepartment,
    shareWithDepartment: ticket.shareWithDepartment,
    // Who the "Share with my department" share reaches: the requester's
    // Department it was shared with, or — historical shares made before that
    // rule — the ticket's own Department (unchanged legacy behaviour).
    sharedWithDepartmentLabel: !ticket.shareWithDepartment
      ? null
      : ticket.sharedWithDepartment
        ? (ticket.sharedWithDepartment.company?.name ? `${ticket.sharedWithDepartment.name} · ${ticket.sharedWithDepartment.company.name}` : ticket.sharedWithDepartment.name)
        : ticket.department
          ? `${ticket.department.name} (shared under the earlier rule)`
          : null,
    // Choices come from the REQUESTER's memberships, not the viewer's.
    shareDepartmentChoices: writable && canShareDepartment ? await getShareDepartmentChoices(ticket.requesterId) : null,
    shareWithSubDepartment: ticket.shareWithSubDepartment,
    canShareDepartment: writable && canShareDepartment,
    canShareSubDepartment: writable && canShareSubDepartment,
    project: ticket.project
      ? { id: ticket.project.id, title: ticket.project.title }
      : null,
    activity: ticket.activity
      ? { id: ticket.activity.id, title: ticket.activity.title }
      : null,
    canLinkProjectActivity: writable && canLinkProjectActivity,
    effectiveDepartmentId: effectiveDeptId ?? null,
    canCreateProjectInDept,
    canCreateActivityInDept,
    canCreateProjectActivityInDept,
    canEditProjectInDept,
    canEditActivityInDept,
    initialStatus: {
      id: ticket.status.id,
      name: ticket.status.name,
      color: ticket.status.color,
      isClosed: ticket.status.isClosed,
    },
    initialPriority: ticket.priority
      ? {
          id: ticket.priority.id,
          name: ticket.priority.name,
          color: ticket.priority.color,
          level: ticket.priority.level,
        }
      : null,
    initialCategory: ticket.category
      ? {
          id: ticket.category.id,
          name: ticket.category.name,
          color: ticket.category.color,
        }
      : null,
    initialAssignedAgent: ticket.assignedAgent
      ? {
          id: ticket.assignedAgent.id,
          name: ticket.assignedAgent.name,
          email: ticket.assignedAgent.email,
          image: ticket.assignedAgent.image,
        }
      : null,
    initialClosedAt: ticket.closedAt?.toISOString() ?? null,
    initialMessages: visibleMessages.map((m) => ({
      id: m.id,
      body: m.body,
      direction: m.direction,
      isInternal: m.isInternal,
      createdAt: m.createdAt.toISOString(),
      fromEmail: m.fromEmail,
      fromName: m.fromName,
      author: m.author
        ? {
            id: m.author.id,
            name: m.author.name,
            email: m.author.email,
            image: m.author.image,
            role: m.author.role,
          }
        : null,
      attachments: m.attachments.map((a) => ({
        id: a.id,
        filename: a.filename,
        originalName: a.originalName,
        mimeType: a.mimeType,
        size: a.size,
        path: a.path,
      })),
      mentions: m.mentions.map((mm) => ({ userId: mm.user.id, name: mm.user.name, email: mm.user.email })),
    })),
    ticketAttachments: ticket.attachments.map((a) => ({
      id: a.id,
      filename: a.filename,
      originalName: a.originalName,
      mimeType: a.mimeType,
      size: a.size,
      path: a.path,
      createdAt: a.createdAt.toISOString(),
      uploadedBy: a.uploadedBy
        ? { id: a.uploadedBy.id, name: a.uploadedBy.name, email: a.uploadedBy.email }
        : null,
    })),
    initialHistory: ticket.history.map((h) => ({
      id: h.id,
      type: h.type,
      oldValue: h.oldValue,
      newValue: h.newValue,
      description: h.description,
      createdAt: h.createdAt.toISOString(),
      changedBy: h.changedBy
        ? { id: h.changedBy.id, name: h.changedBy.name, image: h.changedBy.image }
        : null,
    })),
    currentUserId: session.user.id,
    userRole: role,
    canReply: writable && canReply,
    canInternalNote: writable && canInternalNote,
    canChangeStatus: writable && canChangeStatus,
    canAssign: writable && canAssign,
    canViewHistory,
    initialResolutionTimeMinutes: ticket.resolutionTimeMinutes,
    canEditResolutionTime: writable && canEditResolutionTime,
    statuses: statuses.map((s) => ({ id: s.id, name: s.name, color: s.color })),
    priorities: priorities.map((p) => ({
      id: p.id,
      name: p.name,
      color: p.color,
      level: p.level,
    })),
    categories: categories.map((c) => ({ id: c.id, name: c.name })),
    agents: agents.map((a) => ({
      id: a.id,
      name: a.name,
      email: a.email,
      image: a.image,
    })),
  };

  return (
    <div className="space-y-6 max-w-6xl">
      {/* Breadcrumb */}
      <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <Link href="/tickets" className="hover:text-foreground">
          Tickets
        </Link>
        <ChevronRight className="h-4 w-4" />
        <span className="text-foreground font-mono font-medium">
          {formatTicketNumber(ticket.ticketNumber)}
        </span>
      </div>

      {ticket.mergedIntoId && mergedParent && (
        <MergedChildBanner
          ticketId={ticket.id}
          mergedAt={ticket.mergedAt?.toISOString() ?? null}
          parent={mergedParent}
        />
      )}

      <TicketDetailClient {...props} />

      {mergedChildren.length > 0 && (
        <MergedTicketsSection
          parentId={ticket.id}
          tickets={mergedChildren.map((c) => ({
            id: c.id,
            ticketNumber: c.ticketNumber,
            title: c.title,
            requesterName: c.requester.name ?? c.requester.email,
            status: c.status,
            mergedAt: c.mergedAt?.toISOString() ?? null,
            mergedByName: c.mergedBy ? c.mergedBy.name ?? c.mergedBy.email : null,
          }))}
        />
      )}
    </div>
  );
}
