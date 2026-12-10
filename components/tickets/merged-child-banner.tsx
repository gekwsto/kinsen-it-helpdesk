"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { Merge } from "lucide-react";
import { StatusBadge } from "@/components/tickets/ticket-badge";
import { useTicketRealtime } from "@/hooks/use-ticket-realtime";
import type { TicketRealtimeEvent } from "@/lib/realtime/types";
import { formatTicketNumber, formatDateTime } from "@/lib/utils";

interface MergedChildBannerProps {
  ticketId: string;
  mergedAt: string | null;
  parent: {
    ticketNumber: number;
    status: { name: string; color: string; isClosed: boolean };
    /** Only true when the viewer can independently access the parent — a merge never grants access. */
    canAccess: boolean;
    id: string | null;
    title: string | null;
  };
}

/**
 * Persistent banner on a merged CHILD ticket. Shows only safe parent
 * information (number + live status); the parent's subject and a link appear
 * only when the viewer already has access to the parent. The parent status
 * updates live: parent status changes publish a TICKET_UPDATED event with
 * `mergeParentStatus` on this child's own realtime channel
 * (publishParentStatusToChildren) — no polling.
 */
export function MergedChildBanner({ ticketId, mergedAt, parent }: MergedChildBannerProps) {
  const [parentStatus, setParentStatus] = useState(parent.status);

  const handleEvent = useCallback((event: TicketRealtimeEvent) => {
    if (event.type !== "TICKET_UPDATED") return;
    const next = (event.payload as { mergeParentStatus?: { name: string; color: string; isClosed: boolean } } | null)?.mergeParentStatus;
    if (next) setParentStatus(next);
  }, []);
  useTicketRealtime(ticketId, handleEvent);

  const parentRef = formatTicketNumber(parent.ticketNumber);
  const resolvedOrClosed = parentStatus.isClosed;

  return (
    <section
      role="status"
      aria-label="This ticket has been merged"
      className="rounded-lg border border-violet-300 bg-violet-50 px-4 py-3 text-sm text-violet-950 dark:border-violet-800 dark:bg-violet-950/40 dark:text-violet-100"
      data-testid="merged-child-banner"
    >
      <div className="flex items-start gap-3">
        <Merge className="mt-0.5 h-5 w-5 shrink-0 text-violet-600 dark:text-violet-300" aria-hidden />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-semibold">This ticket has been merged</p>
          <p>
            This issue is being handled through parent ticket{" "}
            {parent.canAccess && parent.id ? (
              <Link href={`/tickets/${parent.id}`} className="font-mono font-medium underline underline-offset-2 hover:no-underline" data-testid="merged-parent-link">
                {parentRef}
              </Link>
            ) : (
              <span className="font-mono font-medium" data-testid="merged-parent-ref">{parentRef}</span>
            )}
            {parent.canAccess && parent.title ? <span className="text-violet-800 dark:text-violet-200"> — {parent.title}</span> : null}.
          </p>
          <p className="flex flex-wrap items-center gap-2">
            <span>Parent status:</span>
            <span data-testid="merged-parent-status">
              <StatusBadge name={parentStatus.name} color={parentStatus.color} />
            </span>
          </p>
          <p className="text-violet-800 dark:text-violet-200">
            {resolvedOrClosed
              ? "The related issue has been closed on the parent ticket."
              : "You will be notified when the issue is resolved."}{" "}
            This ticket is read-only; its original comments, attachments and history remain available below.
            {mergedAt ? <span className="block text-xs opacity-80">Merged {formatDateTime(mergedAt)}</span> : null}
          </p>
        </div>
      </div>
    </section>
  );
}
