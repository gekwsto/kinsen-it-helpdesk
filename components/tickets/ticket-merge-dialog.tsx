"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, Merge } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { StatusBadge } from "@/components/tickets/ticket-badge";
import { cn, formatTicketNumber } from "@/lib/utils";

export interface MergeDialogTicket {
  id: string;
  ticketNumber: number;
  title: string;
  requesterName: string;
  departmentName: string | null;
  status: { name: string; color: string };
}

interface TicketMergeDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tickets: MergeDialogTicket[];
  /** Called after a successful merge (the caller clears its selection and refreshes). */
  onMerged: () => void;
}

/**
 * Merge confirmation. The operator must explicitly pick exactly one parent
 * (nothing is pre-selected); every other ticket is shown as a child. Confirm
 * is disabled until a parent is chosen and while the request is in flight
 * (duplicate submissions are impossible from here; the server is idempotent
 * on top — a repeated merge of the same children returns 409 with no side
 * effects). API errors are shown inline and the selection is kept.
 */
export function TicketMergeDialog({ open, onOpenChange, tickets, onMerged }: TicketMergeDialogProps) {
  const [parentId, setParentId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{ message: string; ticketNumbers: number[] } | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    if (open) {
      setParentId(null);
      setError(null);
    }
  }, [open]);

  // A parent that is no longer part of the selection is dropped.
  useEffect(() => {
    if (parentId && !tickets.some((t) => t.id === parentId)) setParentId(null);
  }, [tickets, parentId]);

  const parent = tickets.find((t) => t.id === parentId) ?? null;
  const children = tickets.filter((t) => t.id !== parentId);

  const confirm = async () => {
    if (!parent || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch("/api/tickets/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentTicketId: parent.id, childTicketIds: children.map((c) => c.id) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError({ message: typeof data?.error === "string" ? data.error : "The tickets could not be merged.", ticketNumbers: Array.isArray(data?.ticketNumbers) ? data.ticketNumbers : [] });
        return;
      }
      toast.success(`${children.length} ticket${children.length === 1 ? "" : "s"} merged into ${formatTicketNumber(parent.ticketNumber)}`);
      onOpenChange(false);
      onMerged();
    } catch {
      setError({ message: "Network error — the merge was not confirmed. Check the tickets before trying again.", ticketNumbers: [] });
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl" data-testid="merge-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Merge className="h-5 w-5 text-violet-600 dark:text-violet-300" aria-hidden />
            Merge {tickets.length} tickets
          </DialogTitle>
          <DialogDescription>Choose the parent ticket. It stays the single operational ticket for this issue; the others become its merged children.</DialogDescription>
        </DialogHeader>

        <fieldset className="space-y-2" disabled={submitting}>
          <legend className="mb-1 text-sm font-medium">
            Parent ticket <span className="text-destructive">*</span>
          </legend>
          <div role="radiogroup" aria-label="Parent ticket" className="divide-y rounded-lg border">
            {tickets.map((t) => {
              const isParent = t.id === parentId;
              const flagged = error?.ticketNumbers.includes(t.ticketNumber);
              return (
                <label
                  key={t.id}
                  className={cn(
                    "flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm transition-colors hover:bg-muted/50",
                    isParent && "bg-primary/5",
                    flagged && "bg-destructive/5"
                  )}
                  data-testid={`merge-option-${t.ticketNumber}`}
                >
                  <input
                    type="radio"
                    name="merge-parent"
                    value={t.id}
                    checked={isParent}
                    onChange={() => setParentId(t.id)}
                    className="mt-1 h-4 w-4 shrink-0 accent-primary"
                    aria-describedby={`merge-role-${t.id}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-medium">{formatTicketNumber(t.ticketNumber)}</span>
                      <span className="line-clamp-1 font-medium">{t.title}</span>
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span>Requester: {t.requesterName}</span>
                      <span>Department: {t.departmentName ?? "—"}</span>
                      <StatusBadge name={t.status.name} color={t.status.color} />
                    </span>
                  </span>
                  <span
                    id={`merge-role-${t.id}`}
                    className={cn(
                      "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide",
                      parentId === null ? "invisible" : isParent ? "bg-primary text-primary-foreground" : "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200"
                    )}
                  >
                    {isParent ? "Parent" : "Child"}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="space-y-1.5 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm text-muted-foreground">
          <p>
            {parent ? (
              <>
                <strong className="text-foreground">{children.length}</strong> child ticket{children.length === 1 ? "" : "s"} will be merged into{" "}
                <strong className="font-mono text-foreground">{formatTicketNumber(parent.ticketNumber)}</strong> and receive the <strong className="text-foreground">Merged</strong> status.
              </>
            ) : (
              "Select a parent ticket above — it is never chosen automatically."
            )}
          </p>
          <p>The original records, comments, attachments and history of every ticket are preserved and remain available on each ticket.</p>
          <p>The requesters of all affected tickets will be notified.</p>
          <p className="flex items-start gap-1.5 font-medium text-amber-700 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            This operation cannot be undone in this version.
          </p>
        </div>

        {error && (
          <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="merge-error">
            {error.message}
            {error.ticketNumbers.length > 0 && <span className="block text-xs">Affected: {error.ticketNumbers.map(formatTicketNumber).join(", ")}</span>}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button type="button" onClick={confirm} disabled={!parent || submitting} data-testid="merge-confirm">
            {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
            Confirm Merge
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
