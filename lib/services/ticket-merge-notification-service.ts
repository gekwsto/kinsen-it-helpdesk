import { PushNotificationType, EmailNotificationType, type Prisma, type PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { microsoftGraph } from "@/lib/microsoft-graph";
import { buildTicketMergeUpdateNotificationHtml } from "@/lib/email-ticket-parser";
import {
  APP_URL,
  LOOP_PREVENTION_HEADERS,
  claimEvent,
  claimPushEvent,
  deliverRequesterPush,
  isNotifiableEmail,
  resolveClaim,
} from "@/lib/ticket-notification-service";
import { isResolutionStatus } from "@/lib/resolution-time";
import { publishTicketEvent } from "@/lib/realtime/publisher";
import { formatTicketNumber } from "@/lib/utils";
import { SYSTEM_COMMENT_FROM_NAME } from "@/lib/services/ticket-merge-service";

/**
 * Ticket Merge notifications — built entirely on the existing reliable
 * infrastructure (no parallel system):
 *   - in-app bell + Web Push: claimPushEvent/deliverRequesterPush
 *     (PushNotificationLog eventKey claim, type MERGE_UPDATE);
 *   - email: claimEvent/resolveClaim (EmailNotificationLog eventKey claim,
 *     type MERGE_UPDATE) + the shared Graph sender and loop-prevention headers.
 * Every function is only ever scheduled with next/server's after() once the
 * triggering transaction has COMMITTED — a rolled-back merge or status change
 * never notifies. Every function swallows its own errors: a delivery failure
 * can never make a committed merge look failed.
 *
 * Deduplication: recipients are grouped by USER (groupMergeRecipients), so a
 * person owning several affected tickets (or the parent and children) gets
 * ONE notification per logical event that names all of their ticket numbers.
 * The eventKey is (logical event × recipient), so a retry/duplicate dispatch
 * of the same event collapses onto the same claim row.
 *
 * Privacy: content only ever contains ticket numbers and a lifecycle
 * sentence — never another requester's identity, parent comments, internal
 * notes or attachments. Links always point at the recipient's OWN ticket.
 */

export type ParentLifecycleEvent = "IN_PROGRESS" | "ON_HOLD" | "RESOLVED" | "CLOSED" | "REOPENED" | "CANCELLED";

type StatusLike = { name: string; isClosed: boolean };

/**
 * Maps a parent status transition to a lifecycle event using the existing
 * lifecycle semantics: isClosed (closed/reopened), the cancel flow, the
 * canonical "Resolved" status (isResolutionStatus, lib/resolution-time.ts)
 * and the same name-contains signals the dashboard status groups already use
 * for "In Progress" (lib/services/ticket-status-groups.ts) and "On Hold".
 * Returns null for transitions that propagate nothing (e.g. Open -> Pending User).
 */
export function classifyParentLifecycle(oldStatus: StatusLike | null, newStatus: StatusLike | null, opts: { cancelled?: boolean } = {}): ParentLifecycleEvent | null {
  if (!newStatus) return null;
  if (opts.cancelled) return "CANCELLED";
  if (oldStatus && oldStatus.name === newStatus.name && oldStatus.isClosed === newStatus.isClosed) return null;
  if (!oldStatus?.isClosed && newStatus.isClosed) return /cancel/i.test(newStatus.name) ? "CANCELLED" : "CLOSED";
  if (newStatus.isClosed) return null; // closed -> closed: nothing new for requesters
  if (isResolutionStatus(newStatus)) return "RESOLVED";
  if (oldStatus && (oldStatus.isClosed || isResolutionStatus(oldStatus))) return "REOPENED";
  if (/progress/i.test(newStatus.name)) return "IN_PROGRESS";
  if (/hold/i.test(newStatus.name)) return "ON_HOLD";
  return null;
}

/** Events that also leave a public system update + history entry on every child (the child itself stays Merged). */
export const CHILD_RECORDED_EVENTS: ReadonlySet<ParentLifecycleEvent> = new Set(["RESOLVED", "CLOSED", "REOPENED", "CANCELLED"]);

/** Events the parent requester ALREADY receives through the existing close notifications — never duplicated here. */
const PARENT_REQUESTER_ALREADY_NOTIFIED: ReadonlySet<ParentLifecycleEvent> = new Set(["CLOSED", "CANCELLED"]);

const LIFECYCLE_PHRASE: Record<ParentLifecycleEvent, { subject: string; sentence: string; statusWord: string }> = {
  IN_PROGRESS: { subject: "Your issue is in progress", sentence: "is now being worked on", statusWord: "in progress" },
  ON_HOLD: { subject: "Your issue is on hold", sentence: "is currently on hold", statusWord: "on hold" },
  RESOLVED: { subject: "Your issue has been resolved", sentence: "has now been resolved", statusWord: "resolved" },
  CLOSED: { subject: "Your issue has been closed", sentence: "has now been closed", statusWord: "closed" },
  REOPENED: { subject: "Your issue has been reopened", sentence: "has been reopened and is being worked on again", statusWord: "reopened" },
  CANCELLED: { subject: "Your issue has been cancelled", sentence: "has been cancelled", statusWord: "cancelled" },
};

function refList(numbers: number[]): string {
  const refs = numbers.map(formatTicketNumber);
  if (refs.length <= 1) return refs.join("");
  return `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}`;
}

/** Public system update written on each child for CHILD_RECORDED_EVENTS. Safe for the child's requester: parent number + lifecycle only. */
export function childLifecycleCommentBody(event: ParentLifecycleEvent, parentTicketNumber: number): string {
  const p = LIFECYCLE_PHRASE[event];
  return `The issue this ticket was merged into (ticket ${formatTicketNumber(parentTicketNumber)}) ${p.sentence}. This ticket remains merged; no further action is needed on it.`;
}

/**
 * Records a parent lifecycle event on every merged child: one public,
 * system-generated comment (authorId null — the operator is kept in the
 * history entry's changedById) + one PARENT_LIFECYCLE_UPDATE history entry.
 * The child's status is NOT changed (stays Merged). Pass the same transaction
 * as the parent status change so both commit (or roll back) together.
 * Returns the affected child ids (for realtime refresh).
 */
export async function recordParentLifecycleOnChildren(
  db: PrismaClient | Prisma.TransactionClient,
  params: { parentId: string; parentTicketNumber: number; event: ParentLifecycleEvent; statusName: string; actorId: string }
): Promise<string[]> {
  const children = await db.ticket.findMany({ where: { mergedIntoId: params.parentId }, select: { id: true } });
  if (children.length === 0 || !CHILD_RECORDED_EVENTS.has(params.event)) return children.map((c) => c.id);
  const parentRef = formatTicketNumber(params.parentTicketNumber);
  for (const child of children) {
    await db.ticketHistory.create({
      data: {
        ticketId: child.id,
        changedById: params.actorId,
        type: "PARENT_LIFECYCLE_UPDATE",
        newValue: params.statusName,
        description: `Parent ticket ${parentRef} ${LIFECYCLE_PHRASE[params.event].statusWord} (${params.statusName})`,
      },
    });
    await db.ticketMessage.create({
      data: {
        ticketId: child.id,
        authorId: null,
        fromName: SYSTEM_COMMENT_FROM_NAME,
        body: childLifecycleCommentBody(params.event, params.parentTicketNumber),
        direction: "OUTBOUND",
        isInternal: false,
      },
    });
  }
  return children.map((c) => c.id);
}

/** Realtime: tell every open child page (and lists) that the parent changed — payload is only the parent's public status. */
export function publishParentStatusToChildren(childIds: string[], actorId: string, parentStatus: { name: string; color: string; isClosed: boolean }): void {
  for (const id of childIds) {
    publishTicketEvent("TICKET_UPDATED", id, actorId, { mergeParentStatus: parentStatus });
  }
}

// ── Recipient grouping (pure) ──────────────────────────────────────────────

export interface MergeRecipient {
  userId: string;
  ownsParent: boolean;
  childTicketNumbers: number[];
  childTicketIds: string[];
  /** The recipient's own ticket the notification links to — the parent if they own it, else their first child. */
  linkTicketId: string;
  linkTicketNumber: number;
}

export function groupMergeRecipients(
  parent: { id: string; ticketNumber: number; requesterId: string },
  children: Array<{ id: string; ticketNumber: number; requesterId: string }>
): MergeRecipient[] {
  const byUser = new Map<string, MergeRecipient>();
  const get = (userId: string) => {
    let r = byUser.get(userId);
    if (!r) {
      r = { userId, ownsParent: false, childTicketNumbers: [], childTicketIds: [], linkTicketId: "", linkTicketNumber: 0 };
      byUser.set(userId, r);
    }
    return r;
  };
  get(parent.requesterId).ownsParent = true;
  for (const c of [...children].sort((a, b) => a.ticketNumber - b.ticketNumber)) {
    const r = get(c.requesterId);
    r.childTicketNumbers.push(c.ticketNumber);
    r.childTicketIds.push(c.id);
  }
  for (const r of byUser.values()) {
    if (r.ownsParent) {
      r.linkTicketId = parent.id;
      r.linkTicketNumber = parent.ticketNumber;
    } else {
      r.linkTicketId = r.childTicketIds[0];
      r.linkTicketNumber = r.childTicketNumbers[0];
    }
  }
  return [...byUser.values()];
}

export interface MergeMessage {
  subject: string;
  heading: string;
  paragraphs: string[];
  pushTitle: string;
  pushBody: string;
}

export function buildMergeCompletedMessage(r: MergeRecipient, parentTicketNumber: number, totalChildren: number): MergeMessage {
  const parentRef = formatTicketNumber(parentTicketNumber);
  if (r.ownsParent) {
    const others = totalChildren - r.childTicketNumbers.length;
    const paragraphs = [
      `${totalChildren} related ticket${totalChildren === 1 ? " has" : "s have"} been merged into your ticket ${parentRef} because the reported issues are being handled together. Your ticket remains the main ticket for this issue.`,
    ];
    if (r.childTicketNumbers.length > 0) {
      paragraphs.push(`This includes your ticket${r.childTicketNumbers.length === 1 ? "" : "s"} ${refList(r.childTicketNumbers)}${others > 0 ? ` and ${others} other ticket${others === 1 ? "" : "s"}` : ""}.`);
    }
    paragraphs.push("You will continue to receive relevant updates regarding the resolution of your issue.");
    return {
      subject: `Ticket ${parentRef} — Related tickets have been merged into your ticket`,
      heading: "Related tickets have been merged into your ticket",
      paragraphs,
      pushTitle: "Tickets merged into your ticket",
      pushBody: `${totalChildren} related ticket${totalChildren === 1 ? "" : "s"} merged into ${parentRef}`,
    };
  }
  const plural = r.childTicketNumbers.length > 1;
  const mine = refList(r.childTicketNumbers);
  return {
    subject: `${plural ? "Tickets" : "Ticket"} ${mine} — Your ${plural ? "tickets have" : "ticket has"} been merged`,
    heading: `Your ${plural ? "tickets have" : "ticket has"} been merged`,
    paragraphs: [
      `Your ${plural ? "tickets" : "ticket"} ${mine} ${plural ? "have" : "has"} been merged with ticket ${parentRef} because the reported issues are being handled together.`,
      "You will continue to receive relevant updates regarding the resolution of your issue.",
    ],
    pushTitle: plural ? "Your tickets have been merged" : "Your ticket has been merged",
    pushBody: `${mine} merged with ${parentRef}`,
  };
}

export function buildLifecycleMessage(r: MergeRecipient, parentTicketNumber: number, event: ParentLifecycleEvent): MergeMessage {
  const parentRef = formatTicketNumber(parentTicketNumber);
  const p = LIFECYCLE_PHRASE[event];
  if (r.ownsParent) {
    const extra = r.childTicketNumbers.length > 0 ? ` This also covers your merged ticket${r.childTicketNumbers.length === 1 ? "" : "s"} ${refList(r.childTicketNumbers)}.` : "";
    return {
      subject: `Ticket ${parentRef} — ${p.subject}`,
      heading: p.subject,
      paragraphs: [`Your ticket ${parentRef} ${p.sentence}.${extra}`],
      pushTitle: p.subject,
      pushBody: `${parentRef} ${p.sentence}`,
    };
  }
  const plural = r.childTicketNumbers.length > 1;
  const mine = refList(r.childTicketNumbers);
  const closing = event === "RESOLVED" ? "We are pleased to inform you that the related issue has now been resolved." : `The related issue ${p.sentence}.`;
  return {
    subject: `${plural ? "Tickets" : "Ticket"} ${mine} — ${p.subject}`,
    heading: p.subject,
    paragraphs: [`Your ${plural ? "tickets" : "ticket"} ${mine} ${plural ? "were" : "was"} previously merged with ticket ${parentRef}. ${closing}`],
    pushTitle: p.subject,
    pushBody: `${mine} (merged with ${parentRef}): ${p.statusWord}`,
  };
}

export function buildPublicReplyUpdateMessage(r: MergeRecipient, parentTicketNumber: number): MergeMessage {
  const parentRef = formatTicketNumber(parentTicketNumber);
  const mine = refList(r.childTicketNumbers);
  return {
    subject: `Ticket ${mine} — New update on your issue`,
    heading: "New update on your issue",
    paragraphs: [`There is a new update on ticket ${parentRef}, which your ticket ${mine} was merged with.`],
    pushTitle: "New update on your issue",
    pushBody: `New update on ${parentRef} (your ticket ${mine} was merged into it)`,
  };
}

// ── Delivery ───────────────────────────────────────────────────────────────

async function deliver(params: {
  eventKey: string;
  recipient: MergeRecipient;
  message: MergeMessage;
  /** In-app + push are skipped for the user who caused the event (same convention as the existing terminal push). */
  actorId: string | null;
  email: boolean;
}): Promise<void> {
  const { recipient: r, message: m } = params;
  const link = `/tickets/${r.linkTicketId}`;

  if (params.actorId !== r.userId) {
    try {
      const claim = await claimPushEvent({ eventKey: `${params.eventKey}:inapp`, ticketId: r.linkTicketId, messageId: null, userId: r.userId, type: PushNotificationType.MERGE_UPDATE });
      if (claim.claimed) {
        await deliverRequesterPush({ logId: claim.logId, userId: r.userId, title: m.pushTitle, body: m.pushBody, link, ticketId: r.linkTicketId });
      }
    } catch (err) {
      console.error(`[merge-notification] in-app/push failed for ${params.eventKey}:`, err);
    }
  }

  if (!params.email) return;
  try {
    const user = await prisma.user.findUnique({ where: { id: r.userId }, select: { email: true, name: true } });
    if (!user?.email) return;
    const claim = await claimEvent({ eventKey: `${params.eventKey}:email`, ticketId: r.linkTicketId, messageId: null, recipientEmail: user.email, type: EmailNotificationType.MERGE_UPDATE });
    if (!claim.claimed) return;
    if (!isNotifiableEmail(user.email)) {
      await resolveClaim(claim.logId, "SKIPPED");
      return;
    }
    const ref = formatTicketNumber(r.linkTicketNumber);
    try {
      await microsoftGraph.sendMail({
        message: {
          subject: m.subject,
          body: {
            contentType: "HTML",
            content: buildTicketMergeUpdateNotificationHtml({ heading: m.heading, paragraphs: m.paragraphs, ticketUrl: `${APP_URL}${link}`, appUrl: APP_URL }),
          },
          toRecipients: [{ emailAddress: { address: user.email, name: user.name ?? undefined } }],
          internetMessageHeaders: LOOP_PREVENTION_HEADERS(ref),
        },
      });
      await resolveClaim(claim.logId, "SENT");
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[merge-notification] email failed for ${params.eventKey}:`, error);
      await resolveClaim(claim.logId, "FAILED", error);
    }
  } catch (err) {
    console.error(`[merge-notification] email crashed for ${params.eventKey}:`, err);
  }
}

async function loadGroup(parentId: string, onlyChildIds?: string[]) {
  const parent = await prisma.ticket.findUnique({ where: { id: parentId }, select: { id: true, ticketNumber: true, requesterId: true } });
  if (!parent) return null;
  const children = await prisma.ticket.findMany({
    where: { mergedIntoId: parentId, ...(onlyChildIds ? { id: { in: onlyChildIds } } : {}) },
    select: { id: true, ticketNumber: true, requesterId: true },
  });
  return { parent, children };
}

/** Merge completed: parent requester + every NEWLY merged child's requester, one notification per person. */
export async function notifyMergeCompleted(params: { parentId: string; childIds: string[]; mergedAt: Date; actorId: string }): Promise<void> {
  try {
    const group = await loadGroup(params.parentId, params.childIds);
    if (!group || group.children.length === 0) return;
    const recipients = groupMergeRecipients(group.parent, group.children);
    for (const r of recipients) {
      await deliver({
        eventKey: `ticket-merge:${params.parentId}:${params.mergedAt.toISOString()}:${r.userId}`,
        recipient: r,
        message: buildMergeCompletedMessage(r, group.parent.ticketNumber, group.children.length),
        actorId: params.actorId,
        email: true,
      });
    }
  } catch (err) {
    console.error(`[merge-notification] notifyMergeCompleted crashed for ${params.parentId}:`, err);
  }
}

/**
 * Parent lifecycle propagation. Child requesters always; the parent
 * requester only for events the existing notifications don't already cover
 * (CLOSED/CANCELLED already send the existing close email/push to them).
 * No-op for a ticket without merged children (existing behavior unchanged).
 * `instanceKey` must be unique per transition (e.g. the history row id).
 */
export async function notifyParentLifecycle(params: { parentId: string; event: ParentLifecycleEvent; instanceKey: string; actorId: string }): Promise<void> {
  try {
    const group = await loadGroup(params.parentId);
    if (!group || group.children.length === 0) return;
    const recipients = groupMergeRecipients(group.parent, group.children).filter(
      (r) => !(r.ownsParent && PARENT_REQUESTER_ALREADY_NOTIFIED.has(params.event))
    );
    for (const r of recipients) {
      await deliver({
        eventKey: `ticket-merge-lifecycle:${params.parentId}:${params.event}:${params.instanceKey}:${r.userId}`,
        recipient: r,
        message: buildLifecycleMessage(r, group.parent.ticketNumber, params.event),
        actorId: params.actorId,
        email: true,
      });
    }
  } catch (err) {
    console.error(`[merge-notification] notifyParentLifecycle crashed for ${params.parentId}:`, err);
  }
}

/**
 * A PUBLIC reply on a parent: child requesters get a SAFE generic update (no
 * reply content, no author) via in-app/push only. Internal notes never
 * notify anyone here. The parent requester keeps the existing reply
 * notifications unchanged and is excluded.
 */
export async function notifyParentPublicReply(params: { parentId: string; messageId: string }): Promise<void> {
  try {
    const msg = await prisma.ticketMessage.findUnique({ where: { id: params.messageId }, select: { isInternal: true, authorId: true, ticketId: true } });
    if (!msg || msg.isInternal || msg.ticketId !== params.parentId) return;
    const group = await loadGroup(params.parentId);
    if (!group || group.children.length === 0) return;
    const recipients = groupMergeRecipients(group.parent, group.children).filter((r) => !r.ownsParent && r.userId !== msg.authorId);
    for (const r of recipients) {
      await deliver({
        eventKey: `ticket-merge-reply:${params.parentId}:${params.messageId}:${r.userId}`,
        recipient: r,
        message: buildPublicReplyUpdateMessage(r, group.parent.ticketNumber),
        actorId: msg.authorId,
        email: false,
      });
    }
  } catch (err) {
    console.error(`[merge-notification] notifyParentPublicReply crashed for ${params.parentId}:`, err);
  }
}
