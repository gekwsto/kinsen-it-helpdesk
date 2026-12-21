"use client";

/**
 * "Insert Knowledge Base Article" for the ticket reply box. Only PUBLISHED
 * items are searchable/insertable. It only edits the text in the box — the
 * agent still reviews and sends the reply through the normal flow.
 */
import { useEffect, useState } from "react";
import { BookOpen, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { KbTypeBadge, kbFetch, type KbResult } from "@/components/knowledge-base/kb-shared";

export function KbReplyInsertButton({ onInsert, disabled }: { onInsert: (text: string) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<KbResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [withSummary, setWithSummary] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !q.trim()) { setResults([]); return; }
    const t = setTimeout(() => {
      setLoading(true);
      kbFetch<{ results: KbResult[] }>(`/api/knowledge-base/search?source=picker&pageSize=10&q=${encodeURIComponent(q.trim())}`).then((r) => setResults(r.results)).catch(() => setResults([])).finally(() => setLoading(false));
    }, 300);
    return () => clearTimeout(t);
  }, [q, open]);

  const insert = async (r: KbResult) => {
    setBusy(r.id);
    try {
      const item = await kbFetch<{ title: string; summary: string | null; canonicalUrl: string }>(`/api/knowledge-base/items/${r.id}`);
      const text = `${item.title}\n${item.canonicalUrl}${withSummary && item.summary ? `\n${item.summary}` : ""}`;
      onInsert(text);
      kbFetch("/api/knowledge-base/usage", { method: "POST", body: JSON.stringify({ kind: "replyInsert", itemId: r.id }) }).catch(() => undefined);
      setOpen(false);
      setQ("");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setOpen(true)} data-testid="kb-reply-insert">
        <BookOpen className="mr-1.5 h-3.5 w-3.5" />Insert Knowledge Base Article
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle>Insert Knowledge Base Article</DialogTitle></DialogHeader>
          <p className="text-xs text-muted-foreground">Inserts the title and link into your reply. Nothing is sent until you send the reply; the PDF is not attached. Readers need to sign in to open the link.</p>
          <input autoFocus className="h-9 w-full rounded-md border bg-background px-3 text-sm" placeholder="Search published articles, documents and FAQs…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search the Knowledge Base" />
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={withSummary} onChange={(e) => setWithSummary(e.target.checked)} />Also insert the item’s published summary</label>
          <div className="max-h-80 space-y-1 overflow-y-auto">
            {loading && <Loader2 className="h-4 w-4 animate-spin" aria-label="Searching" />}
            {!loading && q.trim() && results.length === 0 && <p className="text-sm text-muted-foreground">No published items found.</p>}
            {results.map((r) => (
              <button key={r.id} type="button" disabled={busy === r.id} onClick={() => insert(r)} className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted">
                <KbTypeBadge type={r.type} /><span className="min-w-0"><span className="block break-words font-medium">{r.title}</span>{r.categoryPath.length > 0 && <span className="text-xs text-muted-foreground">{r.categoryPath.join(" › ")}</span>}</span>
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
