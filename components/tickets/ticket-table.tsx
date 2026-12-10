"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SortableTableHead } from "@/components/ui/sortable-table-head";
import { Button } from "@/components/ui/button";
import { PaginationControls } from "@/components/ui/pagination";
import type { PaginationMeta } from "@/lib/pagination";
import { StatusBadge, PriorityBadge, SourceBadge } from "@/components/tickets/ticket-badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { formatTicketNumber, formatDateTime, getInitials } from "@/lib/utils";
import { Paperclip, MessageSquare, Inbox, Merge, X } from "lucide-react";
import { TicketMergeDialog } from "@/components/tickets/ticket-merge-dialog";

interface Ticket {
  id: string;
  ticketNumber: number;
  title: string;
  source: string;
  createdAt: string;
  requester: { name?: string | null; email: string; image?: string | null };
  assignedAgent?: { name?: string | null; email: string; image?: string | null } | null;
  status: { id: string; name: string; color: string };
  priority?: { id: string; name: string; color: string; level: number } | null;
  category?: { id: string; name: string; color: string } | null;
  department?: { id: string; name: string } | null;
  project?: { id: string; title: string } | null;
  departmentChangedBy?: { id: string; name?: string | null; email: string } | null;
  departmentChangedAt?: string | null;
  _count: { messages: number; attachments: number };
}

interface TicketTableProps {
  tickets: Ticket[];
  /** Single source of truth for page/pageSize/total — see lib/pagination.ts. */
  pagination: PaginationMeta;
  showRequester?: boolean;
  emptyMessage?: string;
  /**
   * Ticket Merge multi-select (All Tickets only). Omitted = no selection UI
   * at all (the operator holds no merge capability in any listed
   * department). Per visible ticket id: null = selectable, string = why it
   * can't be merged (shown on its disabled checkbox). Computed server-side;
   * the merge API re-validates everything.
   */
  mergeEligibility?: Record<string, string | null>;
}

export function TicketTable({
  tickets,
  pagination,
  showRequester = true,
  emptyMessage = "No tickets match your filters.",
  mergeEligibility,
}: TicketTableProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // ── Ticket Merge selection (ids only; never carried across pages/filters) ──
  const selectable = !!mergeEligibility;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mergeOpen, setMergeOpen] = useState(false);
  const eligibleVisibleIds = useMemo(
    () => (mergeEligibility ? tickets.filter((t) => mergeEligibility[t.id] === null).map((t) => t.id) : []),
    [tickets, mergeEligibility]
  );
  // Prune anything no longer visible/eligible (pagination, filters, a
  // realtime refresh, another operator's merge) — a stale selection can
  // never silently act on a ticket that is not on screen.
  useEffect(() => {
    setSelectedIds((prev) => {
      const next = prev.filter((id) => eligibleVisibleIds.includes(id));
      return next.length === prev.length ? prev : next;
    });
  }, [eligibleVisibleIds]);
  const queryKey = searchParams.toString();
  useEffect(() => {
    setSelectedIds([]);
  }, [queryKey]);
  const selectedTickets = tickets.filter((t) => selectedIds.includes(t.id));
  const selectedDepartmentIds = new Set(selectedTickets.map((t) => t.department?.id ?? null));
  const mixedDepartments = selectedDepartmentIds.size > 1;
  const canOpenMerge = selectedTickets.length >= 2 && !mixedDepartments;
  const allEligibleSelected = eligibleVisibleIds.length > 0 && eligibleVisibleIds.every((id) => selectedIds.includes(id));
  const someSelected = selectedIds.length > 0 && !allEligibleSelected;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);
  const toggle = (id: string, on: boolean) => setSelectedIds((prev) => (on ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((x) => x !== id)));

  // Same convention as components/projects/project-pagination-bar.tsx /
  // components/activities/activity-pagination-bar.tsx: a page change
  // preserves every other URL param (filters, sort, pageSize); a page-size
  // change resets back to page 1, since the current page number may no
  // longer mean anything once the page size changes.
  const updateParams = useCallback(
    (updates: Record<string, string | null>, opts: { resetPage?: boolean } = {}) => {
      const params = new URLSearchParams(searchParams.toString());
      for (const [key, value] of Object.entries(updates)) {
        if (value === null) params.delete(key);
        else params.set(key, value);
      }
      if (opts.resetPage) params.delete("page");
      router.push(`${pathname}?${params.toString()}`);
    },
    [pathname, router, searchParams]
  );

  return (
    <div className="space-y-4">
      {selectable && (
        <div
          className="flex flex-col gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm sm:flex-row sm:items-center sm:justify-between"
          role="region"
          aria-label="Ticket selection"
          data-testid="ticket-selection-toolbar"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span aria-live="polite" data-testid="ticket-selection-count">
              {selectedIds.length === 0 ? "Select tickets to merge" : `${selectedIds.length} selected`}
            </span>
            {selectedIds.length > 0 && (
              <Button type="button" variant="ghost" size="sm" className="h-7 px-2" onClick={() => setSelectedIds([])} data-testid="ticket-selection-clear">
                <X className="mr-1 h-3.5 w-3.5" aria-hidden /> Clear selection
              </Button>
            )}
            {mixedDepartments && (
              <span className="text-xs text-destructive" role="alert" data-testid="ticket-selection-incompatible">
                Selected tickets belong to different departments — tickets can only be merged within the same department.
              </span>
            )}
          </div>
          <Button type="button" size="sm" disabled={!canOpenMerge} onClick={() => setMergeOpen(true)} data-testid="merge-tickets-button">
            <Merge className="mr-1.5 h-4 w-4" aria-hidden /> Merge Tickets
          </Button>
        </div>
      )}
      {selectable && (
        <TicketMergeDialog
          open={mergeOpen}
          onOpenChange={setMergeOpen}
          tickets={selectedTickets.map((t) => ({
            id: t.id,
            ticketNumber: t.ticketNumber,
            title: t.title,
            requesterName: t.requester.name ?? t.requester.email,
            departmentName: t.department?.name ?? null,
            status: { name: t.status.name, color: t.status.color },
          }))}
          onMerged={() => {
            setSelectedIds([]);
            router.refresh();
          }}
        />
      )}
      {/* Table */}
      <div className="rounded-lg border overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/50">
              {selectable && (
                <TableHead className="w-10">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    className="h-4 w-4 rounded accent-primary align-middle"
                    aria-label="Select all eligible tickets on this page"
                    checked={allEligibleSelected}
                    disabled={eligibleVisibleIds.length === 0}
                    onChange={(e) => setSelectedIds(e.target.checked ? eligibleVisibleIds : [])}
                    data-testid="ticket-select-all"
                  />
                </TableHead>
              )}
              <SortableTableHead sortKey="ticketNumber" className="w-32">Ticket #</SortableTableHead>
              <SortableTableHead sortKey="title">Title</SortableTableHead>
              {showRequester && <SortableTableHead sortKey="requester">Requester</SortableTableHead>}
              <TableHead className="w-24">Source</TableHead>
              <SortableTableHead sortKey="status">Status</SortableTableHead>
              <SortableTableHead sortKey="priority">Priority</SortableTableHead>
              <SortableTableHead sortKey="category">Category</SortableTableHead>
              <TableHead>Project</TableHead>
              <SortableTableHead sortKey="assignedAgent">Assigned To</SortableTableHead>
              <TableHead>Department</TableHead>
              <TableHead>Dept. changed by</TableHead>
              <SortableTableHead sortKey="createdAt">Created</SortableTableHead>
              <TableHead className="w-16"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tickets.length === 0 && (
              <TableRow>
                <TableCell
                  colSpan={(showRequester ? 13 : 12) + (selectable ? 1 : 0)}
                  className="py-20"
                >
                  <div className="flex flex-col items-center gap-2 text-muted-foreground">
                    <Inbox className="h-8 w-8" />
                    <p className="text-sm">{emptyMessage}</p>
                  </div>
                </TableCell>
              </TableRow>
            )}
            {tickets.map((ticket) => (
              <TableRow key={ticket.id} className="group" data-state={selectedIds.includes(ticket.id) ? "selected" : undefined}>
                {selectable && (
                  <TableCell>
                    <input
                      type="checkbox"
                      className="h-4 w-4 rounded accent-primary align-middle disabled:cursor-not-allowed disabled:opacity-40"
                      aria-label={`Select ${formatTicketNumber(ticket.ticketNumber)} for merging`}
                      checked={selectedIds.includes(ticket.id)}
                      disabled={mergeEligibility![ticket.id] !== null}
                      title={mergeEligibility![ticket.id] ?? undefined}
                      onChange={(e) => toggle(ticket.id, e.target.checked)}
                      data-testid={`ticket-select-${ticket.ticketNumber}`}
                    />
                  </TableCell>
                )}
                <TableCell>
                  <Link
                    href={`/tickets/${ticket.id}`}
                    className="font-mono text-xs font-medium text-primary hover:underline"
                  >
                    {formatTicketNumber(ticket.ticketNumber)}
                  </Link>
                </TableCell>
                <TableCell>
                  <Link
                    href={`/tickets/${ticket.id}`}
                    className="font-medium hover:text-primary line-clamp-1"
                  >
                    {ticket.title}
                  </Link>
                  <div className="flex items-center gap-2 mt-1">
                    {ticket._count.messages > 0 && (
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <MessageSquare className="h-3 w-3" />
                        {ticket._count.messages}
                      </span>
                    )}
                    {ticket._count.attachments > 0 && (
                      <span className="flex items-center gap-1 text-xs text-muted-foreground">
                        <Paperclip className="h-3 w-3" />
                        {ticket._count.attachments}
                      </span>
                    )}
                  </div>
                </TableCell>
                {showRequester && (
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Avatar className="h-6 w-6">
                        <AvatarImage src={ticket.requester.image ?? undefined} />
                        <AvatarFallback className="text-[10px]">
                          {getInitials(ticket.requester.name)}
                        </AvatarFallback>
                      </Avatar>
                      <span className="text-sm truncate max-w-[120px]">
                        {ticket.requester.name ?? ticket.requester.email}
                      </span>
                    </div>
                  </TableCell>
                )}
                <TableCell>
                  <SourceBadge source={ticket.source} />
                </TableCell>
                <TableCell>
                  {ticket.status && (
                    <StatusBadge name={ticket.status.name} color={ticket.status.color} />
                  )}
                </TableCell>
                <TableCell>
                  {ticket.priority && (
                    <PriorityBadge
                      name={ticket.priority.name}
                      color={ticket.priority.color}
                      level={ticket.priority.level}
                    />
                  )}
                </TableCell>
                <TableCell>
                  {ticket.category && (
                    <span className="text-sm text-muted-foreground">
                      {ticket.category.name}
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  {ticket.project ? (
                    <Link
                      href={`/projects/${ticket.project.id}`}
                      className="text-sm text-primary hover:underline truncate max-w-[100px] block"
                    >
                      {ticket.project.title}
                    </Link>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  {ticket.assignedAgent ? (
                    <div className="flex items-center gap-2">
                      <Avatar className="h-6 w-6">
                        <AvatarImage src={ticket.assignedAgent.image ?? undefined} />
                        <AvatarFallback className="text-[10px]">
                          {getInitials(ticket.assignedAgent.name)}
                        </AvatarFallback>
                      </Avatar>
                      <span className="text-sm truncate max-w-[100px]">
                        {ticket.assignedAgent.name}
                      </span>
                    </div>
                  ) : (
                    <span className="text-xs text-muted-foreground">Unassigned</span>
                  )}
                </TableCell>
                <TableCell>
                  {/* The Ticket's CURRENT department — independent of
                      Dept. changed by (history) and never derived from the
                      active Workspace, so it reads correctly in "All
                      Workspaces" too (see this component's own data
                      contract: `department` comes straight from the
                      server's Ticket query, same relation every list page
                      already selects). */}
                  <span className="text-sm text-muted-foreground truncate max-w-[120px] block">
                    {ticket.department?.name ?? "—"}
                  </span>
                </TableCell>
                <TableCell>
                  {ticket.departmentChangedBy ? (
                    <span className="text-xs text-muted-foreground" title={ticket.departmentChangedAt ? formatDateTime(ticket.departmentChangedAt) : undefined}>
                      {ticket.departmentChangedBy.name ?? ticket.departmentChangedBy.email}
                    </span>
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell>
                  <span className="text-xs text-muted-foreground">
                    {formatDateTime(ticket.createdAt)}
                  </span>
                </TableCell>
                <TableCell>
                  <Button size="sm" variant="ghost" asChild>
                    <Link href={`/tickets/${ticket.id}`}>View</Link>
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <PaginationControls
        pagination={pagination}
        onPageChange={(page) => updateParams({ page: page === 1 ? null : String(page) })}
        onPageSizeChange={(pageSize) => updateParams({ pageSize: pageSize === 20 ? null : String(pageSize) }, { resetPage: true })}
        itemLabel="tickets"
      />
    </div>
  );
}
