"use client";

import { useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Merge } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge } from "@/components/tickets/ticket-badge";
import { useTicketRealtime } from "@/hooks/use-ticket-realtime";
import type { TicketRealtimeEvent } from "@/lib/realtime/types";
import { formatTicketNumber, formatDateTime } from "@/lib/utils";

export interface MergedChildRow {
  id: string;
  ticketNumber: number;
  title: string;
  requesterName: string;
  status: { name: string; color: string };
  mergedAt: string | null;
  mergedByName: string | null;
}

/**
 * "Merged Tickets" on a PARENT ticket. `tickets` is already filtered
 * server-side to the children THIS viewer may access (getVisibleMergedChildren);
 * the count shown is that visible count — hidden children are never
 * disclosed. Refreshes when another merge adds children to this parent.
 */
export function MergedTicketsSection({ parentId, tickets }: { parentId: string; tickets: MergedChildRow[] }) {
  const router = useRouter();
  const handleEvent = useCallback(
    (event: TicketRealtimeEvent) => {
      if (event.type === "TICKET_UPDATED" && (event.payload as { merge?: unknown } | null)?.merge) router.refresh();
    },
    [router]
  );
  useTicketRealtime(parentId, handleEvent);

  return (
    <Card data-testid="merged-tickets-section">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Merge className="h-4 w-4 text-violet-600 dark:text-violet-300" aria-hidden />
          Merged Tickets
          <span className="rounded-full bg-violet-100 px-2 py-0.5 text-xs font-medium text-violet-800 dark:bg-violet-900/40 dark:text-violet-200" data-testid="merged-tickets-count">
            {tickets.length}
          </span>
        </CardTitle>
        <p className="text-xs text-muted-foreground">Open a merged ticket to review its original comments, attachments and history.</p>
      </CardHeader>
      <CardContent className="overflow-x-auto p-0">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/50">
              <TableHead className="w-28">Ticket #</TableHead>
              <TableHead>Subject</TableHead>
              <TableHead>Requester</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Merged</TableHead>
              <TableHead>Merged by</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tickets.map((t) => (
              <TableRow key={t.id}>
                <TableCell>
                  <Link href={`/tickets/${t.id}`} className="font-mono text-xs font-medium text-primary hover:underline">
                    {formatTicketNumber(t.ticketNumber)}
                  </Link>
                </TableCell>
                <TableCell className="max-w-[18rem]">
                  <Link href={`/tickets/${t.id}`} className="line-clamp-1 hover:text-primary">
                    {t.title}
                  </Link>
                </TableCell>
                <TableCell className="text-sm">{t.requesterName}</TableCell>
                <TableCell>
                  <StatusBadge name={t.status.name} color={t.status.color} />
                </TableCell>
                <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{t.mergedAt ? formatDateTime(t.mergedAt) : "—"}</TableCell>
                <TableCell className="text-xs text-muted-foreground">{t.mergedByName ?? "—"}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  );
}
