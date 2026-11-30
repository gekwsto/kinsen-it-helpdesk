"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowRight, Check, Loader2, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type ParentOption = { id: string; name: string; description: string | null };

interface ProjectParentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  /** The association as rendered on the page — sent back as expectedCurrentParentId (stale-write guard). */
  currentParent: { id: string; name: string } | null;
}

const SEARCH_DEBOUNCE_MS = 275;

/**
 * Project Details -> "Link to Parent" (request-origin Projects, project.edit).
 * Same shape as LinkExistingTicketDialog: server-side search, and an
 * explicit "move from A to B?" confirmation before replacing an existing
 * Parent. The picker only ever lists Parent names/descriptions — never
 * other Projects. On success the page re-renders (router.refresh()), so the
 * Overview's Project Parent field updates without navigating away.
 */
export function ProjectParentDialog({ open, onOpenChange, projectId, currentParent }: ProjectParentDialogProps) {
  const router = useRouter();
  const [search, setSearch] = useState("");
  const [options, setOptions] = useState<ParentOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState<ParentOption | null>(null);
  // What the server last told us the association is (starts as the page's value).
  const [known, setKnown] = useState(currentParent);

  useEffect(() => {
    if (open) {
      setKnown(currentParent);
      setSearch("");
      setConfirmTarget(null);
    }
  }, [open, currentParent]);

  const load = useCallback(async (q: string) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/project-parents${q.trim() ? `?search=${encodeURIComponent(q.trim())}` : ""}`);
      setOptions(res.ok ? await res.json() : []);
    } finally {
      setLoading(false);
    }
  }, []);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!open) return;
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => load(search), search ? SEARCH_DEBOUNCE_MS : 0);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [open, search, load]);

  const submit = async (parentId: string | null, confirmReassign: boolean) => {
    setSaving(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/parent`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentId, expectedCurrentParentId: known?.id ?? null, confirmReassign }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (body?.code === "stale_parent_association" || body?.code === "reassign_requires_confirmation") {
          setKnown(body.currentParent ?? null);
          setConfirmTarget(null);
          router.refresh();
        }
        toast.error(body?.error ?? "Failed to update the Project Parent");
        return;
      }
      toast.success(parentId ? `Linked to ${body.parent?.name ?? "Parent"}` : "Removed from Parent");
      onOpenChange(false);
      router.refresh();
    } finally {
      setSaving(false);
    }
  };

  const choose = (p: ParentOption) => {
    if (p.id === known?.id) return;
    if (known) setConfirmTarget(p);
    else submit(p.id, false);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !saving && onOpenChange(o)}>
      <DialogContent>
        {confirmTarget ? (
          <>
            <DialogHeader>
              <DialogTitle>Move to another Parent?</DialogTitle>
              <DialogDescription>This Project is already linked to a Parent.</DialogDescription>
            </DialogHeader>
            <div className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="rounded-md border px-2 py-1">{known?.name}</span>
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
              <span className="rounded-md border border-primary px-2 py-1 font-medium">{confirmTarget.name}</span>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirmTarget(null)} disabled={saving}>
                Cancel
              </Button>
              <Button onClick={() => submit(confirmTarget.id, true)} disabled={saving}>
                {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Move Project
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Link to Parent</DialogTitle>
              <DialogDescription>
                {known ? (
                  <>
                    Currently linked to <span className="font-medium text-foreground">{known.name}</span>.
                  </>
                ) : (
                  "This Project is not linked to a Parent."
                )}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-2 min-w-0">
              <Input placeholder="Search Project Parents…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search Project Parents" autoFocus />
              <div className="max-h-64 overflow-y-auto rounded-md border divide-y" data-testid="parent-options">
                {loading && options.length === 0 ? (
                  <p className="p-3 text-sm text-muted-foreground">Loading…</p>
                ) : options.length === 0 ? (
                  <p className="p-3 text-sm text-muted-foreground">No Project Parents found.</p>
                ) : (
                  options.map((p) => {
                    const isCurrent = p.id === known?.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        disabled={saving || isCurrent}
                        onClick={() => choose(p)}
                        className="flex w-full items-start justify-between gap-2 p-2.5 text-left text-sm hover:bg-muted/60 disabled:cursor-default disabled:hover:bg-transparent"
                        data-parent-option={p.name}
                      >
                        <span className="min-w-0">
                          <span className="block truncate font-medium">{p.name}</span>
                          {p.description && <span className="block truncate text-xs text-muted-foreground">{p.description}</span>}
                        </span>
                        {isCurrent && <Check className="h-4 w-4 shrink-0 text-primary" aria-label="Current Parent" />}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
            <DialogFooter className="gap-2 sm:justify-between">
              {known ? (
                <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => submit(null, false)} disabled={saving}>
                  {saving ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Unlink className="h-4 w-4 mr-2" />}
                  Remove from Parent
                </Button>
              ) : (
                <span />
              )}
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                Cancel
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
