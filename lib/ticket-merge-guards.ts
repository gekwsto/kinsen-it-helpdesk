import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { MERGED_STATUS_SYSTEM_KEY } from "@/lib/services/ticket-merge-status";

/**
 * Route-level Ticket Merge invariants, shared by every ticket mutation entry
 * point (PATCH/DELETE /api/tickets/[id], status, assign, cancel, department,
 * reply, attachments, resolution-time, the integration attachment API) so
 * they can never disagree. A merged child is read-only for EVERYONE,
 * privileged roles included — a lifecycle invariant, not an RBAC rule; only
 * the merge service and parent-lifecycle propagation (system-generated)
 * write to it. The "Ticket_merge_integrity" trigger backs these up.
 */

export const MERGED_READ_ONLY_CODE = "ticket_merged_read_only";
export const MERGED_READ_ONLY_MESSAGE = "This ticket has been merged into another ticket and is read-only. Further updates are handled on the parent ticket.";

export function isMergedChild(ticket: { mergedIntoId?: string | null }): boolean {
  return !!ticket.mergedIntoId;
}

export function mergedChildReadOnlyResponse(): NextResponse {
  return NextResponse.json({ error: MERGED_READ_ONLY_MESSAGE, code: MERGED_READ_ONLY_CODE }, { status: 409 });
}

export const SYSTEM_STATUS_NOT_ASSIGNABLE_CODE = "system_status_not_assignable";

/** True when `statusId` is a system-managed status (e.g. Merged) — never applicable through a generic update. */
export async function isSystemManagedStatusId(statusId: string | null | undefined): Promise<boolean> {
  if (!statusId) return false;
  const row = await prisma.ticketStatus.findUnique({ where: { id: statusId }, select: { systemKey: true } });
  return !!row?.systemKey;
}

export function systemStatusNotAssignableResponse(): NextResponse {
  return NextResponse.json(
    { error: "This status is managed by the system and can only be applied by merging tickets.", code: SYSTEM_STATUS_NOT_ASSIGNABLE_CODE },
    { status: 400 }
  );
}

export async function countMergedChildren(ticketId: string): Promise<number> {
  return prisma.ticket.count({ where: { mergedIntoId: ticketId } });
}

export const MERGE_GROUP_PROTECTED_CODE = "merge_relationship_protected";

export function mergeGroupProtectedResponse(message: string): NextResponse {
  return NextResponse.json({ error: message, code: MERGE_GROUP_PROTECTED_CODE }, { status: 409 });
}

export { MERGED_STATUS_SYSTEM_KEY };
