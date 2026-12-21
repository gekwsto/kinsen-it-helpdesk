import { Prisma, type Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canViewAllDepartments, type PermissionDb } from "@/lib/permissions";
import { canActOnEntity, canViewTicket, hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import { ensureMergedStatusForDepartment, isMergedStatus } from "@/lib/services/ticket-merge-status";
import { isResolutionStatus } from "@/lib/resolution-time";
import { publishTicketListInvalidationInTransaction } from "@/lib/realtime/ticket-list-invalidation";
import { formatTicketNumber } from "@/lib/utils";

/**
 * Ticket Merge — permanent, single-level parent/child consolidation.
 *
 * Children keep every original record (comments, attachments, history,
 * requester, project/activity links, ticket id/number): nothing is copied or
 * moved. A child gets mergedIntoId/mergedAt/mergedById, its department's
 * system-managed Merged status (closedAt is NOT set — no fabricated
 * resolution time), one public system comment and a TICKET_MERGED history
 * entry; the parent gets one TICKETS_MERGED_IN history entry and is
 * otherwise untouched (status, priority, category, assignee, requester, SLA
 * policy, links all unchanged).
 *
 * Authorization (every selected ticket, parent included):
 *   - the operator can view the ticket (canViewTicket — the existing rule);
 *   - ticket.merge in the ticket's department (hasEffectiveEntityPermission:
 *     global grant or that department's grant). ADMIN and DIRECTOR are
 *     exempt from needing an explicit ticket.merge grant (owner decision);
 *     every other requirement below still applies to them;
 *   - the existing modification permission ticket.changeStatus in the
 *     ticket's department (canActOnEntity — exactly what the status route
 *     checks, without the requester-owner shortcut).
 * ticket.merge never grants access to a ticket by itself.
 *
 * Concurrency: every selected row is locked (SELECT … FOR UPDATE, id order)
 * and re-read inside the transaction; all rules and authorization are
 * re-validated against the locked rows before any write. Any two merges that
 * could conflict share at least one locked row, so they serialize. The
 * "Ticket_merge_integrity" trigger is the database backstop. A repeated
 * submission finds its children already merged and fails with 409 — no
 * duplicate comments, history or notifications.
 */

export type MergeErrorCode =
  | "invalid_payload"
  | "minimum_two_tickets"
  | "duplicate_ticket_ids"
  | "self_merge"
  | "ticket_not_found"
  | "ticket_access_denied"
  | "merge_permission_denied"
  | "cross_department_merge"
  | "ticket_department_missing"
  | "parent_is_merged"
  | "parent_not_active"
  | "ticket_already_merged"
  | "child_has_merged_tickets"
  | "child_not_active"
  | "merge_conflict";

export class TicketMergeError extends Error {
  constructor(
    public readonly status: 400 | 403 | 404 | 409,
    public readonly code: MergeErrorCode,
    message: string,
    /** Ticket numbers the error is about — safe to show (the operator selected them). */
    public readonly ticketNumbers: number[] = []
  ) {
    super(message);
    this.name = "TicketMergeError";
  }
}

export interface MergeActor {
  userId: string;
  role: Role;
  customRoleId: string | null | undefined;
}

export interface MergeInput {
  parentTicketId: string;
  childTicketIds: string[];
}

export const MERGE_PERMISSION_KEY = "ticket.merge";
export const MAX_MERGE_CHILDREN = 50;

/** The fields every merge rule/authorization decision reads. */
export interface MergeCandidate {
  id: string;
  ticketNumber: number;
  departmentId: string | null;
  subDepartmentId: string | null;
  requesterId: string;
  assignedAgentId: string | null;
  shareWithDepartment: boolean;
  shareWithSubDepartment: boolean;
  sharedWithDepartmentId: string | null;
  cancelReasonId: string | null;
  mergedIntoId: string | null;
  status: { name: string; isClosed: boolean; systemKey: string | null };
  _count: { mergedTickets: number };
}

const CANDIDATE_SELECT = {
  id: true,
  ticketNumber: true,
  departmentId: true,
  subDepartmentId: true,
  requesterId: true,
  assignedAgentId: true,
  shareWithDepartment: true,
  shareWithSubDepartment: true, sharedWithDepartmentId: true,
  cancelReasonId: true,
  mergedIntoId: true,
  status: { select: { name: true, isClosed: true, systemKey: true } },
  _count: { select: { mergedTickets: true } },
} as const;

/** Operationally active = not closed, not cancelled, not Resolved, not Merged. The single definition used for both parent and child eligibility (and by the list UI). */
export function isOperationallyActive(t: Pick<MergeCandidate, "cancelReasonId" | "mergedIntoId" | "status">): boolean {
  return !t.status.isClosed && t.cancelReasonId === null && t.mergedIntoId === null && !isResolutionStatus(t.status) && !isMergedStatus(t.status);
}

/** Input shape checks (no database). */
export function validateMergeInput(input: unknown): MergeInput {
  const body = input as Partial<MergeInput> | null;
  if (!body || typeof body.parentTicketId !== "string" || !body.parentTicketId || !Array.isArray(body.childTicketIds) || body.childTicketIds.some((id) => typeof id !== "string" || !id)) {
    throw new TicketMergeError(400, "invalid_payload", "Provide parentTicketId and a non-empty childTicketIds list.");
  }
  if (body.childTicketIds.length === 0) {
    throw new TicketMergeError(400, "minimum_two_tickets", "Select at least two tickets: one parent and at least one child.");
  }
  if (body.childTicketIds.length > MAX_MERGE_CHILDREN) {
    throw new TicketMergeError(400, "invalid_payload", `At most ${MAX_MERGE_CHILDREN} tickets can be merged at once.`);
  }
  if (new Set(body.childTicketIds).size !== body.childTicketIds.length) {
    throw new TicketMergeError(400, "duplicate_ticket_ids", "The same ticket was selected more than once.");
  }
  if (body.childTicketIds.includes(body.parentTicketId)) {
    throw new TicketMergeError(400, "self_merge", "A ticket cannot be merged into itself.");
  }
  return { parentTicketId: body.parentTicketId, childTicketIds: [...body.childTicketIds] };
}

/** Business rules on already-loaded rows (no database, no authorization). Throws the first violation. */
export function validateMergeRules(parent: MergeCandidate, children: MergeCandidate[]): void {
  const all = [parent, ...children];
  const missingDept = all.filter((t) => !t.departmentId);
  if (missingDept.length > 0) {
    throw new TicketMergeError(409, "ticket_department_missing", "Tickets without a department cannot be merged.", missingDept.map((t) => t.ticketNumber));
  }
  const crossDept = children.filter((c) => c.departmentId !== parent.departmentId);
  if (crossDept.length > 0) {
    throw new TicketMergeError(409, "cross_department_merge", "All tickets must belong to the same department as the parent ticket.", crossDept.map((t) => t.ticketNumber));
  }
  if (parent.mergedIntoId) {
    throw new TicketMergeError(409, "parent_is_merged", `${formatTicketNumber(parent.ticketNumber)} has already been merged into another ticket and cannot become a parent.`, [parent.ticketNumber]);
  }
  if (!isOperationallyActive(parent)) {
    throw new TicketMergeError(409, "parent_not_active", `${formatTicketNumber(parent.ticketNumber)} is ${parent.status.name} — a closed, cancelled, resolved or merged ticket cannot be the parent.`, [parent.ticketNumber]);
  }
  const alreadyMerged = children.filter((c) => c.mergedIntoId);
  if (alreadyMerged.length > 0) {
    throw new TicketMergeError(409, "ticket_already_merged", "Some selected tickets have already been merged and cannot be merged again.", alreadyMerged.map((t) => t.ticketNumber));
  }
  const hasChildren = children.filter((c) => c._count.mergedTickets > 0);
  if (hasChildren.length > 0) {
    throw new TicketMergeError(409, "child_has_merged_tickets", "A ticket that already has merged tickets can only be the parent — two parent tickets cannot be consolidated.", hasChildren.map((t) => t.ticketNumber));
  }
  const inactive = children.filter((c) => !isOperationallyActive(c));
  if (inactive.length > 0) {
    throw new TicketMergeError(409, "child_not_active", "Only open, active tickets can be merged as children (closed, cancelled or resolved tickets cannot).", inactive.map((t) => t.ticketNumber));
  }
}

/**
 * ticket.merge in this department. ADMIN and DIRECTOR never need an explicit
 * grant of this key (owner decision — same exemption as
 * ticket.createOwnDepartment). Everyone else: the standard entity rule
 * (global grant ∪ the caller's membership grant in THIS department).
 * Only the ticket.merge key is exempted — canMergeTicket still requires
 * ticket visibility and ticket.changeStatus, and every merge invariant
 * (same department, eligibility, read-only children) applies to all callers.
 */
export async function hasMergePermissionInDepartment(actor: MergeActor, departmentId: string, db?: PermissionDb): Promise<boolean> {
  if (canViewAllDepartments(actor.role)) return true; // ADMIN or DIRECTOR
  return hasEffectiveEntityPermission(actor.userId, actor.role, actor.customRoleId, departmentId, MERGE_PERMISSION_KEY, db);
}

/** Can this operator include this ticket in a merge (view + ticket.merge + ticket.changeStatus in its department)? */
export async function canMergeTicket(actor: MergeActor, ticket: MergeCandidate, db?: PermissionDb): Promise<"ok" | "no_access" | "no_permission"> {
  if (!(await canViewTicket(actor.userId, actor.role, ticket))) return "no_access";
  if (!ticket.departmentId) return "no_permission";
  if (!(await hasMergePermissionInDepartment(actor, ticket.departmentId, db))) return "no_permission";
  if (!(await canActOnEntity(actor.userId, actor.role, ticket.departmentId, "ticket.changeStatus", false, db))) return "no_permission";
  return "ok";
}

async function authorizeAll(actor: MergeActor, tickets: MergeCandidate[], db?: PermissionDb): Promise<void> {
  const noAccess: number[] = [];
  const noPermission: number[] = [];
  for (const t of tickets) {
    const result = await canMergeTicket(actor, t, db);
    if (result === "no_access") noAccess.push(t.ticketNumber);
    else if (result === "no_permission") noPermission.push(t.ticketNumber);
  }
  if (noAccess.length > 0) {
    // Never echo numbers of tickets the operator cannot see.
    throw new TicketMergeError(403, "ticket_access_denied", "You don't have access to one or more of the selected tickets.");
  }
  if (noPermission.length > 0) {
    throw new TicketMergeError(403, "merge_permission_denied", "You don't have permission to merge one or more of the selected tickets.", noPermission);
  }
}

function orderLike(ids: string[], rows: MergeCandidate[]): MergeCandidate[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is MergeCandidate => !!r);
}

export function mergedChildCommentBody(parentTicketNumber: number): string {
  return `This ticket has been merged into ticket ${formatTicketNumber(parentTicketNumber)}. Further updates regarding this issue will be managed through the parent ticket. You will be notified when the issue is resolved.`;
}

/** Sender shown on system-generated public comments (authorId stays null; the operator is recorded in TicketHistory.changedById). */
export const SYSTEM_COMMENT_FROM_NAME = "IT Helpdesk";

export interface MergeResult {
  parent: { id: string; ticketNumber: number; requesterId: string; departmentId: string };
  children: Array<{ id: string; ticketNumber: number; requesterId: string }>;
  mergedAt: Date;
}

export async function mergeTickets(actor: MergeActor, rawInput: unknown): Promise<MergeResult> {
  const input = validateMergeInput(rawInput);
  const ids = [input.parentTicketId, ...input.childTicketIds];

  // ── Pre-check outside the transaction (fast, clean errors) ──
  const preRows = (await prisma.ticket.findMany({ where: { id: { in: ids } }, select: CANDIDATE_SELECT })) as MergeCandidate[];
  if (preRows.length !== ids.length) {
    throw new TicketMergeError(404, "ticket_not_found", "One or more selected tickets no longer exist.");
  }
  const [preParent, ...preChildren] = orderLike(ids, preRows);
  await authorizeAll(actor, [preParent, ...preChildren]);
  validateMergeRules(preParent, preChildren);

  // ── Authoritative pass: lock, re-read, re-validate, write ──
  try {
    return await prisma.$transaction(
      async (tx) => {
        const sortedIds = [...ids].sort();
        await tx.$queryRaw`SELECT "id" FROM "Ticket" WHERE "id" IN (${Prisma.join(sortedIds)}) ORDER BY "id" FOR UPDATE`;

        const rows = (await tx.ticket.findMany({ where: { id: { in: ids } }, select: CANDIDATE_SELECT })) as MergeCandidate[];
        if (rows.length !== ids.length) {
          throw new TicketMergeError(404, "ticket_not_found", "One or more selected tickets no longer exist.");
        }
        const [parent, ...children] = orderLike(ids, rows);
        await authorizeAll(actor, [parent, ...children], tx);
        validateMergeRules(parent, children);

        const departmentId = parent.departmentId!;
        const mergedStatus = await ensureMergedStatusForDepartment(tx, departmentId);
        const mergedAt = new Date();
        const parentRef = formatTicketNumber(parent.ticketNumber);

        for (const child of children) {
          // Conditional update: only a not-yet-merged row can be claimed.
          const claimed = await tx.ticket.updateMany({
            where: { id: child.id, mergedIntoId: null },
            data: { mergedIntoId: parent.id, mergedAt, mergedById: actor.userId, statusId: mergedStatus.id },
          });
          if (claimed.count !== 1) {
            throw new TicketMergeError(409, "merge_conflict", "The selection changed while merging. Refresh and try again.", [child.ticketNumber]);
          }
          await tx.ticketHistory.create({
            data: {
              ticketId: child.id,
              changedById: actor.userId,
              type: "TICKET_MERGED",
              oldValue: child.status.name,
              newValue: parentRef,
              description: `Merged into ${parentRef}`,
            },
          });
          await tx.ticketMessage.create({
            data: {
              ticketId: child.id,
              authorId: null,
              fromName: SYSTEM_COMMENT_FROM_NAME,
              body: mergedChildCommentBody(parent.ticketNumber),
              direction: "OUTBOUND",
              isInternal: false,
            },
          });
        }

        const childRefs = children.map((c) => formatTicketNumber(c.ticketNumber));
        await tx.ticketHistory.create({
          data: {
            ticketId: parent.id,
            changedById: actor.userId,
            type: "TICKETS_MERGED_IN",
            newValue: childRefs.join(", "),
            description: `${children.length} ticket${children.length === 1 ? "" : "s"} merged into this ticket: ${childRefs.join(", ")}`,
          },
        });

        await publishTicketListInvalidationInTransaction(tx);

        return {
          parent: { id: parent.id, ticketNumber: parent.ticketNumber, requesterId: parent.requesterId, departmentId },
          children: children.map((c) => ({ id: c.id, ticketNumber: c.ticketNumber, requesterId: c.requesterId })),
          mergedAt,
        };
      },
      { timeout: 20_000 }
    );
  } catch (err) {
    if (err instanceof TicketMergeError) throw err;
    // Database backstop (trigger / FK) firing means a concurrent change slipped
    // between our checks — surface it as a clean conflict, never a 500.
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("ticket_merge_integrity")) {
      throw new TicketMergeError(409, "merge_conflict", "These tickets can no longer be merged in this way. Refresh and try again.");
    }
    throw err;
  }
}

// ── Read helpers for the detail pages ──────────────────────────────────────

/**
 * Children of a parent ticket that THIS viewer may see — counts and metadata
 * of children the viewer cannot access are never returned (no disclosure by
 * count either): the returned list IS the visible set.
 */
export async function getVisibleMergedChildren(viewer: { userId: string; role: Role }, parentId: string) {
  const rows = await prisma.ticket.findMany({
    where: { mergedIntoId: parentId },
    orderBy: { ticketNumber: "asc" },
    select: {
      id: true,
      ticketNumber: true,
      title: true,
      departmentId: true,
      subDepartmentId: true,
      requesterId: true,
      assignedAgentId: true,
      shareWithDepartment: true,
      shareWithSubDepartment: true, sharedWithDepartmentId: true,
      mergedAt: true,
      requester: { select: { name: true, email: true } },
      mergedBy: { select: { name: true, email: true } },
      status: { select: { name: true, color: true } },
    },
  });
  const visible = [];
  for (const r of rows) {
    if (await canViewTicket(viewer.userId, viewer.role, r)) visible.push(r);
  }
  return visible;
}

/**
 * The parent reference shown on a merged child. Ticket number and current
 * status are always safe to show to anyone who can see the child; the
 * subject and a link are only provided when the viewer can independently
 * access the parent (a merge never grants access to it).
 */
export async function getMergedParentSummary(viewer: { userId: string; role: Role }, parentId: string) {
  const parent = await prisma.ticket.findUnique({
    where: { id: parentId },
    select: {
      id: true,
      ticketNumber: true,
      title: true,
      departmentId: true,
      subDepartmentId: true,
      requesterId: true,
      assignedAgentId: true,
      shareWithDepartment: true,
      shareWithSubDepartment: true, sharedWithDepartmentId: true,
      status: { select: { name: true, color: true, isClosed: true } },
    },
  });
  if (!parent) return null;
  const canAccess = await canViewTicket(viewer.userId, viewer.role, parent);
  return {
    ticketNumber: parent.ticketNumber,
    status: parent.status,
    canAccess,
    id: canAccess ? parent.id : null,
    title: canAccess ? parent.title : null,
  };
}
