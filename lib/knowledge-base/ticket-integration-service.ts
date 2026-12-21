/**
 * Knowledge Base ↔ Ticket integration. NEVER an alternative Ticket access
 * path: every function that touches a Ticket first applies the canonical
 * Ticket read rule (canViewTicket) and returns not-found otherwise, before
 * any Ticket content is read or used for recommendations. Mutations
 * (link/unlink) additionally require knowledgeBase.linkTicket at the
 * Ticket's Department and respect the merged-child read-only invariant.
 * Opening a Knowledge Base item never reveals the Tickets it is linked to.
 */
import "server-only";
import { prisma } from "@/lib/prisma";
import { canViewTicket } from "@/lib/services/department-scope-service";
import { hasEffectiveEntityPermission } from "@/lib/services/department-scope-service";
import { isMergedChild } from "@/lib/ticket-merge-guards";
import { publishTicketEvent } from "@/lib/realtime/publisher";
import { type KbActor, KB_PERMISSION, kbScopeFor, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { recommend, type KbResult } from "@/lib/knowledge-base/search-service";
import { KbError, kbAudit } from "@/lib/knowledge-base/item-service";
import { recordUsage } from "@/lib/knowledge-base/analytics-service";
import { isResolutionStatus } from "@/lib/resolution-time";
import { isMergedStatus } from "@/lib/services/ticket-merge-status";

const ticketSelect = {
  id: true,
  ticketNumber: true,
  title: true,
  description: true,
  departmentId: true,
  subDepartmentId: true,
  requesterId: true,
  assignedAgentId: true,
  shareWithDepartment: true,
  shareWithSubDepartment: true, sharedWithDepartmentId: true,
  categoryId: true,
  mergedIntoId: true,
  cancelReasonId: true,
  status: { select: { isClosed: true, name: true, systemKey: true } },
  category: { select: { id: true, name: true, departmentId: true, department: { select: { name: true } } } },
} as const;

async function loadViewableTicket(actor: KbActor, ticketId: string) {
  const ticket = await prisma.ticket.findUnique({ where: { id: ticketId }, select: ticketSelect });
  // Same response for "missing" and "not allowed": no existence oracle.
  if (!ticket || !(await canViewTicket(actor.id, actor.role, ticket))) throw new KbError("not_found", "Ticket not found.", 404);
  return ticket;
}

async function canLinkOnTicket(actor: KbActor, ticket: { departmentId: string | null; mergedIntoId: string | null }): Promise<boolean> {
  if (isMergedChild(ticket)) return false;
  return hasEffectiveEntityPermission(actor.id, actor.role, actor.customRoleId ?? null, ticket.departmentId, KB_PERMISSION.linkTicket);
}

export type TicketKbLink = {
  itemId: string;
  title: string;
  type: "DOCUMENT" | "ARTICLE" | "FAQ";
  available: boolean;
  status: string;
  linkedAt: string;
  linkedBy: string | null;
  url: string | null;
};

export type TicketKbPanel = { linked: TicketKbLink[]; recommended: KbResult[]; hasMore: boolean; canLink: boolean; mergedChild: boolean; canCreateDraft: boolean };

export async function getTicketKnowledgeBasePanel(actor: KbActor, ticketId: string): Promise<TicketKbPanel> {
  const ticket = await loadViewableTicket(actor, ticketId);
  const links = await prisma.knowledgeBaseTicketLink.findMany({
    where: { ticketId },
    orderBy: { createdAt: "asc" },
    select: {
      itemId: true,
      createdAt: true,
      linkedBy: { select: { name: true, email: true } },
      version: { select: { title: true } },
      item: { select: { type: true, status: true, archivedAt: true, publishedVersion: { select: { title: true } } } },
    },
  });
  const linked: TicketKbLink[] = links.map((l) => {
    const available = l.item.status === "PUBLISHED" && !l.item.archivedAt;
    return {
      itemId: l.itemId,
      // The title that was published when linked (or the current published one) — never unpublished draft content.
      title: l.item.publishedVersion?.title ?? l.version?.title ?? "Knowledge Base item",
      type: l.item.type,
      available,
      status: available ? "PUBLISHED" : l.item.archivedAt ? "ARCHIVED" : "UNAVAILABLE",
      linkedAt: l.createdAt.toISOString(),
      linkedBy: l.linkedBy?.name ?? l.linkedBy?.email ?? null,
      url: available ? `/knowledge-base/items/${l.itemId}` : null,
    };
  });
  let recommended: KbResult[] = [];
  let hasMore = false;
  try {
    const rec = await recommend({
      departmentId: ticket.departmentId,
      ticketCategoryId: ticket.categoryId,
      title: ticket.title,
      description: ticket.description,
      limit: 5,
      excludeItemIds: links.map((l) => l.itemId),
    });
    recommended = rec.results;
    hasMore = rec.hasMore;
  } catch (err) {
    console.error("[knowledge-base] ticket recommendations failed", err instanceof Error ? err.message : err);
  }
  const canCreateDraft = isTicketEligibleForKbDraft(ticket) && !scopeIsEmpty(await kbScopeFor(actor, KB_PERMISSION.create));
  return { linked, recommended, hasMore, canLink: await canLinkOnTicket(actor, ticket), mergedChild: isMergedChild(ticket), canCreateDraft };
}

export async function linkItemToTicket(actor: KbActor, ticketId: string, itemId: string): Promise<void> {
  const ticket = await loadViewableTicket(actor, ticketId);
  if (isMergedChild(ticket)) throw new KbError("ticket_merged_read_only", "This ticket has been merged into another ticket and is read-only.", 409);
  if (!(await canLinkOnTicket(actor, ticket))) throw new KbError("forbidden", "You do not have permission to link Knowledge Base items to this ticket.", 403);
  const item = await prisma.knowledgeBaseItem.findUnique({ where: { id: itemId }, select: { id: true, status: true, archivedAt: true, publishedVersionId: true, publishedVersion: { select: { title: true } } } });
  if (!item || item.status !== "PUBLISHED" || item.archivedAt || !item.publishedVersionId) throw new KbError("item_not_published", "Only published Knowledge Base items can be linked.", 422);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.knowledgeBaseTicketLink.create({ data: { ticketId, itemId, versionId: item.publishedVersionId, linkedById: actor.id } });
      await tx.ticketHistory.create({
        data: { ticketId, changedById: actor.id, type: "KNOWLEDGE_BASE_LINKED", newValue: item.publishedVersion?.title ?? itemId, description: `Linked Knowledge Base item "${item.publishedVersion?.title ?? itemId}"` },
      });
      await kbAudit(tx, { entityType: "ticketLink", entityId: `${ticketId}:${itemId}`, itemId, action: "linked_to_ticket", actorId: actor.id });
    });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "P2002") throw new KbError("already_linked", "This item is already linked to the ticket.", 409);
    throw err;
  }
  await recordUsage(actor.id, itemId, "ticketLink").catch(() => undefined);
  publishTicketEvent("TICKET_UPDATED", ticketId, actor.id, { knowledgeBase: "linked" });
}

export async function unlinkItemFromTicket(actor: KbActor, ticketId: string, itemId: string): Promise<void> {
  const ticket = await loadViewableTicket(actor, ticketId);
  if (isMergedChild(ticket)) throw new KbError("ticket_merged_read_only", "This ticket has been merged into another ticket and is read-only.", 409);
  if (!(await canLinkOnTicket(actor, ticket))) throw new KbError("forbidden", "You do not have permission to unlink Knowledge Base items from this ticket.", 403);
  const link = await prisma.knowledgeBaseTicketLink.findUnique({
    where: { ticketId_itemId: { ticketId, itemId } },
    select: { id: true, version: { select: { title: true } }, item: { select: { publishedVersion: { select: { title: true } } } } },
  });
  if (!link) throw new KbError("not_linked", "This item is not linked to the ticket.", 404);
  const title = link.item.publishedVersion?.title ?? link.version?.title ?? itemId;
  await prisma.$transaction(async (tx) => {
    const deleted = await tx.knowledgeBaseTicketLink.deleteMany({ where: { id: link.id } });
    if (deleted.count !== 1) throw new KbError("not_linked", "This item is not linked to the ticket.", 404);
    await tx.ticketHistory.create({ data: { ticketId, changedById: actor.id, type: "KNOWLEDGE_BASE_UNLINKED", oldValue: title, description: `Unlinked Knowledge Base item "${title}"` } });
    await kbAudit(tx, { entityType: "ticketLink", entityId: `${ticketId}:${itemId}`, itemId, action: "unlinked_from_ticket", actorId: actor.id });
  });
  publishTicketEvent("TICKET_UPDATED", ticketId, actor.id, { knowledgeBase: "unlinked" });
}

// ─── Draft from a resolved/closed Ticket ─────────────────────────────────────

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?<![\p{L}\p{N}])(?:\+?\d[\d\s-]{8,}\d)(?![\p{L}\p{N}])/gu;
const SECRET_RE = /\b(pass(?:word)?|pwd|κωδικ[οό]ς?|token|api[-_ ]?key|secret)\s*[:=]\s*\S+/giu;

/** Removes the obvious identifying/confidential patterns from SUGGESTED text. The author still reviews everything manually. */
export function redactSuggestedText(text: string): string {
  return text
    .replace(SECRET_RE, (_m, k: string) => `${k}: [removed]`)
    .replace(EMAIL_RE, "[email removed]")
    .replace(PHONE_RE, "[phone removed]");
}

/**
 * Eligibility for "Create Knowledge Base Article", from the EXISTING Ticket
 * conventions (Resolved and Closed are different states here):
 *   - Resolved = the status named "Resolved" (isResolutionStatus,
 *     lib/resolution-time.ts — the same rule the Resolve action, dashboard and
 *     Ticket Merge use); that status is NOT isClosed.
 *   - Closed   = status.isClosed.
 * Never eligible, even though terminal/closed:
 *   - cancelled: cancelReasonId set (the Cancel action), or a closed status
 *     named like "Cancelled" (same heuristic as classifyParentLifecycle in
 *     ticket-merge-notification-service.ts);
 *   - merged: a merged child (mergedIntoId) or the system Merged status.
 */
export function isTicketEligibleForKbDraft(ticket: { status: { isClosed: boolean; name: string; systemKey?: string | null }; cancelReasonId: string | null; mergedIntoId: string | null }): boolean {
  if (ticket.mergedIntoId || isMergedStatus(ticket.status)) return false;
  if (ticket.cancelReasonId || (ticket.status.isClosed && /cancel/i.test(ticket.status.name))) return false;
  return isResolutionStatus(ticket.status) || ticket.status.isClosed;
}

export type TicketDraftSource = {
  ticketId: string;
  ticketNumber: number;
  eligible: boolean;
  suggestedTitle: string;
  problem: string;
  ticketCategory: { id: string; label: string } | null;
  /** PUBLIC (non-internal) messages only, redacted — the author picks what (if anything) to use. */
  messages: Array<{ id: string; createdAt: string; authorLabel: string; text: string }>;
};

export async function getTicketDraftSource(actor: KbActor, ticketId: string): Promise<TicketDraftSource> {
  const ticket = await loadViewableTicket(actor, ticketId);
  const create = await kbScopeFor(actor, KB_PERMISSION.create);
  if (scopeIsEmpty(create)) throw new KbError("forbidden", "You do not have permission to create Knowledge Base content.", 403);
  // Ticket content is offered only for eligible (resolved/closed, not cancelled/merged) tickets.
  if (!isTicketEligibleForKbDraft(ticket)) throw new KbError("ticket_not_eligible", "Knowledge Base drafts can only be created from resolved or closed tickets (not cancelled or merged).", 422);
  const messages = await prisma.ticketMessage.findMany({
    where: { ticketId, isInternal: false },
    orderBy: { createdAt: "asc" },
    take: 50,
    select: { id: true, body: true, createdAt: true, direction: true, author: { select: { role: true } } },
  });
  return {
    ticketId: ticket.id,
    ticketNumber: ticket.ticketNumber,
    eligible: isTicketEligibleForKbDraft(ticket),
    suggestedTitle: redactSuggestedText(ticket.title).slice(0, 300),
    problem: redactSuggestedText(ticket.description).slice(0, 8000),
    ticketCategory: ticket.category ? { id: ticket.category.id, label: `${ticket.category.name} · ${ticket.category.department?.name ?? ""}`.trim() } : null,
    // Author identities are deliberately not carried over — only whether a message came in or went out.
    messages: messages.map((m) => ({ id: m.id, createdAt: m.createdAt.toISOString(), authorLabel: m.direction === "INBOUND" ? "Incoming message" : "Reply", text: redactSuggestedText(m.body).slice(0, 8000) })),
  };
}

/** Throws unless the actor may start a draft from this ticket (visibility + eligibility). Never changes the ticket. */
export async function assertTicketDraftAllowed(actor: KbActor, ticketId: string): Promise<void> {
  const ticket = await loadViewableTicket(actor, ticketId);
  if (!isTicketEligibleForKbDraft(ticket)) throw new KbError("ticket_not_eligible", "Knowledge Base drafts can only be created from resolved or closed tickets (not cancelled or merged).", 422);
}

/** Can the actor see this ticket (for showing a source-ticket reference)? Never throws. */
export async function canSeeTicketReference(actor: KbActor, ticketId: string | null): Promise<{ id: string; ticketNumber: number; title: string } | null> {
  if (!ticketId) return null;
  try {
    const t = await loadViewableTicket(actor, ticketId);
    return { id: t.id, ticketNumber: t.ticketNumber, title: t.title };
  } catch {
    return null;
  }
}
