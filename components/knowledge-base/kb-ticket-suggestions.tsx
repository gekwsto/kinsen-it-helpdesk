"use client";

/**
 * "Suggested Knowledge Base Articles" on the Create Ticket form.
 * - Debounced (450 ms); every request carries a sequence number and an
 *   AbortController, so a slower, older response can never replace newer results.
 * - Items open in a new tab, so the unsaved ticket form is never lost.
 * - Failures only hide the card: ticket creation never depends on it.
 * - Unsaved title/description go only to our own recommendations endpoint
 *   (not logged or stored); analytics receive item ids only.
 */
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Lightbulb, Loader2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { KbResultCard, kbFetch, type KbResult } from "@/components/knowledge-base/kb-shared";

const INITIAL = 4;

export function KbTicketSuggestions({ departmentId, ticketCategoryId, title, description }: { departmentId?: string | null; ticketCategoryId?: string | null; title?: string; description?: string }) {
  const [results, setResults] = useState<KbResult[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [solved, setSolved] = useState<string | null>(null);
  const seq = useRef(0);
  const impressed = useRef(new Set<string>());

  const t = (title ?? "").trim().slice(0, 500);
  const d = (description ?? "").trim().slice(0, 5000);
  useEffect(() => {
    const my = ++seq.current;
    if (!ticketCategoryId && !departmentId && t.length < 3 && d.length < 3) { setResults([]); setHasMore(false); setLoading(false); return; }
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const r = await kbFetch<{ results: KbResult[]; hasMore: boolean }>("/api/knowledge-base/recommendations", {
          method: "POST", signal: ctrl.signal,
          body: JSON.stringify({ departmentId: departmentId || null, ticketCategoryId: ticketCategoryId || null, title: t || null, description: d || null, limit: 10 }),
        });
        if (my !== seq.current) return;
        setResults(r.results);
        setHasMore(r.hasMore);
        setFailed(false);
        const fresh = r.results.slice(0, INITIAL).map((x) => x.id).filter((id) => !impressed.current.has(id));
        if (fresh.length) {
          fresh.forEach((id) => impressed.current.add(id));
          kbFetch("/api/knowledge-base/usage", { method: "POST", body: JSON.stringify({ kind: "impression", itemIds: fresh }) }).catch(() => undefined);
        }
      } catch {
        if (my === seq.current && !ctrl.signal.aborted) { setFailed(true); setResults([]); }
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 450);
    return () => { clearTimeout(timer); ctrl.abort(); };
  }, [departmentId, ticketCategoryId, t, d]);

  if (failed || (results.length === 0 && !loading)) return null;
  const shown = expanded ? results : results.slice(0, INITIAL);
  const click = (r: KbResult) => kbFetch("/api/knowledge-base/usage", { method: "POST", body: JSON.stringify({ kind: "click", itemId: r.id }) }).catch(() => undefined);

  return (
    <Card data-testid="kb-ticket-suggestions">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base"><Lightbulb className="h-4 w-4 text-amber-500" aria-hidden />Suggested Knowledge Base Articles{loading && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Updating suggestions" />}</CardTitle>
        <p className="text-xs text-muted-foreground">These may solve your issue. They open in a new tab — your ticket stays here. You can still submit the ticket at any time.</p>
      </CardHeader>
      <CardContent className="space-y-3">
        {shown.map((r) => (
          <div key={r.id} className="space-y-1">
            <KbResultCard r={r} newTab onOpen={click} />
            {solved === r.id ? (
              <p className="flex items-center gap-1 text-xs text-emerald-600" role="status"><CheckCircle2 className="h-3.5 w-3.5" />Thanks! Glad it helped. If you no longer need help, you can leave this page without submitting.</p>
            ) : (
              <button type="button" className="text-xs text-muted-foreground hover:text-foreground hover:underline" onClick={() => { setSolved(r.id); kbFetch("/api/knowledge-base/usage", { method: "POST", body: JSON.stringify({ kind: "selfResolved", itemId: r.id }) }).catch(() => undefined); }}>
                This solved my issue
              </button>
            )}
          </div>
        ))}
        <div className="flex flex-wrap gap-2">
          {!expanded && (results.length > INITIAL || hasMore) && <Button type="button" variant="outline" size="sm" onClick={() => setExpanded(true)}>Show more suggestions</Button>}
          <Button asChild type="button" variant="ghost" size="sm"><Link href="/knowledge-base" target="_blank" rel="noopener">Search the Knowledge Base</Link></Button>
        </div>
      </CardContent>
    </Card>
  );
}
