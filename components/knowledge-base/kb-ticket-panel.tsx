"use client";

/**
 * "Related Knowledge Base Articles" on the Ticket detail page.
 * The server enforces Ticket view access before computing anything
 * (404 otherwise) and decides canLink; this card only reflects it.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { BookOpen, Link2, Loader2, Plus, Unlink } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { KbTypeIcon, kbFetch, type KbResult, type KbType } from "@/components/knowledge-base/kb-shared";

type Linked = { itemId: string; title: string; type: KbType; available: boolean; status: string; linkedAt: string; linkedBy: string | null; url: string | null };
type Panel = { linked: Linked[]; recommended: KbResult[]; hasMore: boolean; canLink: boolean; mergedChild: boolean; canCreateDraft: boolean };

export function KbTicketPanel({ ticketId, refreshKey }: { ticketId: string; refreshKey: string }) {
  const [data, setData] = useState<Panel | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<KbResult[]>([]);

  const load = useCallback(() => kbFetch<Panel>(`/api/tickets/${ticketId}/knowledge-base`).then((d) => { setData(d); setFailed(false); }).catch(() => setFailed(true)), [ticketId]);
  useEffect(() => { load(); }, [load, refreshKey]);

  useEffect(() => {
    if (!q.trim()) { setHits([]); return; }
    const t = setTimeout(() => {
      kbFetch<{ results: KbResult[] }>(`/api/knowledge-base/search?source=picker&pageSize=8&q=${encodeURIComponent(q.trim())}`).then((r) => setHits(r.results)).catch(() => setHits([]));
    }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const link = async (itemId: string) => {
    setBusy(itemId);
    try { await kbFetch(`/api/tickets/${ticketId}/knowledge-base`, { method: "POST", body: JSON.stringify({ itemId }) }); toast.success("Linked to ticket"); setQ(""); await load(); }
    catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };
  const unlink = async (itemId: string) => {
    setBusy(itemId);
    try { await kbFetch(`/api/tickets/${ticketId}/knowledge-base/${itemId}`, { method: "DELETE" }); toast.success("Link removed"); await load(); }
    catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };

  if (failed) return null;
  const linkedIds = new Set(data?.linked.map((l) => l.itemId));
  return (
    <Card data-testid="kb-ticket-panel">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-1.5 text-sm"><BookOpen className="h-3.5 w-3.5" />Related Knowledge Base Articles</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!data ? <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" aria-label="Loading" /> : (
          <>
            <div>
              <p className="mb-1 text-xs font-medium uppercase text-muted-foreground">Linked to this ticket</p>
              {data.linked.length === 0 ? <p className="text-xs text-muted-foreground">None.</p> : (
                <ul className="space-y-1.5" data-testid="kb-ticket-linked">
                  {data.linked.map((l) => (
                    <li key={l.itemId} className="flex items-start justify-between gap-2">
                      <span className="flex min-w-0 items-start gap-1.5">
                        <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden />
                        {l.url ? <Link href={l.url} target="_blank" className="break-words hover:underline">{l.title}</Link> : <span className="break-words text-muted-foreground">{l.title} <em>({l.status === "ARCHIVED" ? "archived" : "unavailable"})</em></span>}
                      </span>
                      {data.canLink && <Button size="icon" variant="ghost" className="h-6 w-6 shrink-0" aria-label={`Unlink ${l.title}`} disabled={busy === l.itemId} onClick={() => unlink(l.itemId)}><Unlink className="h-3.5 w-3.5" /></Button>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div>
              <p className="mb-1 text-xs font-medium uppercase text-muted-foreground">Suggested</p>
              {data.recommended.length === 0 ? <p className="text-xs text-muted-foreground">No relevant suggestions.</p> : (
                <ul className="space-y-1.5" data-testid="kb-ticket-recommended">
                  {data.recommended.map((r) => (
                    <li key={r.id} className="flex items-start justify-between gap-2">
                      <span className="flex min-w-0 items-start gap-1.5">
                        <KbTypeIcon type={r.type} className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0"><Link href={r.url} target="_blank" className="break-words hover:underline">{r.title}</Link>
                          {r.pageHits[0] && <Link href={`${r.url}?page=${r.pageHits[0].pageNumber}`} target="_blank" className="ml-1 text-xs text-primary hover:underline">p. {r.pageHits[0].pageNumber}</Link>}</span>
                      </span>
                      {data.canLink && <Button size="icon" variant="ghost" className="h-6 w-6 shrink-0" aria-label={`Link ${r.title}`} disabled={busy === r.id} onClick={() => link(r.id)}><Plus className="h-3.5 w-3.5" /></Button>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="space-y-1">
              <input className="h-8 w-full rounded-md border bg-background px-2 text-sm" placeholder="Search the Knowledge Base…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the Knowledge Base" />
              {hits.length > 0 && (
                <ul className="max-h-56 space-y-1 overflow-y-auto rounded-md border p-1">
                  {hits.map((h) => (
                    <li key={h.id} className="flex items-start justify-between gap-2 px-1">
                      <Link href={h.url} target="_blank" className="min-w-0 break-words text-sm hover:underline">{h.title}</Link>
                      {data.canLink && !linkedIds.has(h.id) && <Button size="sm" variant="ghost" className="h-6 shrink-0 px-2 text-xs" disabled={busy === h.id} onClick={() => link(h.id)}>Link</Button>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {data.canCreateDraft && (
              <Button asChild size="sm" variant="outline" className="w-full"><Link href={`/knowledge-base/manage/items/new?type=ARTICLE&fromTicket=${ticketId}`} data-testid="kb-create-from-ticket">Create Knowledge Base Article</Link></Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
