"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Loader2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateInput } from "@/components/ui/date-input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { KbRichEditor } from "@/components/knowledge-base/kb-rich-editor";
import { KbCategorySelect, KbUserPicker, KB_SELECT, parseList, useKbDepartments } from "@/components/knowledge-base/kb-pickers";
import { kbFetch, type KbType } from "@/components/knowledge-base/kb-shared";

export const ARTICLE_KINDS = [
  ["GENERAL", "General"], ["HOW_TO", "How-to guide"], ["TROUBLESHOOTING", "Troubleshooting"], ["KNOWN_ISSUE", "Known issue"], ["WORKAROUND", "Workaround"], ["PROCEDURE", "Procedure"],
] as const;

export type KbContentDraft = { title: string; summary: string; tags: string; keywords: string; bodyHtml: string; articleKind: string; changeSummary: string };

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function textToHtml(s: string) {
  return s.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("");
}

/** Content fields shared by "new item" and "edit draft". */
export function KbContentFields({ type, value, onChange, onUpload, uploadHint }: {
  type: KbType; value: KbContentDraft; onChange: (v: KbContentDraft) => void;
  onUpload?: (f: File) => Promise<{ fileId: string; url: string; kind: string; originalFilename: string }>; uploadHint?: string;
}) {
  const set = (k: keyof KbContentDraft, v: string) => onChange({ ...value, [k]: v });
  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="kb-title">{type === "FAQ" ? "Question" : "Title"} *</Label>
        <Input id="kb-title" value={value.title} onChange={(e) => set("title", e.target.value)} maxLength={300} required />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="kb-summary">{type === "FAQ" ? "Short answer (optional)" : "Summary"}</Label>
        <Textarea id="kb-summary" rows={2} value={value.summary} onChange={(e) => set("summary", e.target.value)} maxLength={2000} />
      </div>
      {type === "ARTICLE" && (
        <div className="space-y-1.5">
          <Label htmlFor="kb-kind">Article type</Label>
          <select id="kb-kind" className={KB_SELECT} value={value.articleKind} onChange={(e) => set("articleKind", e.target.value)}>
            {ARTICLE_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
      )}
      {type !== "DOCUMENT" && (
        <div className="space-y-1.5">
          <Label>{type === "FAQ" ? "Answer" : "Content"}</Label>
          <KbRichEditor value={value.bodyHtml} onChange={(h) => set("bodyHtml", h)} onUpload={onUpload} uploadHint={uploadHint} ariaLabel={type === "FAQ" ? "Answer" : "Content"} />
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="kb-tags">Tags</Label>
          <Input id="kb-tags" value={value.tags} onChange={(e) => set("tags", e.target.value)} placeholder="Comma separated, e.g. D365, Backorder" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="kb-keywords">Alternate search terms</Label>
          <Input id="kb-keywords" value={value.keywords} onChange={(e) => set("keywords", e.target.value)} placeholder="Comma separated, other words people search for" />
        </div>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="kb-change">Change summary</Label>
        <Input id="kb-change" value={value.changeSummary} onChange={(e) => set("changeSummary", e.target.value)} maxLength={2000} placeholder="What is new in this version?" />
      </div>
    </div>
  );
}

export function contentPayload(type: KbType, v: KbContentDraft) {
  return {
    title: v.title.trim(),
    summary: v.summary.trim() || null,
    tags: parseList(v.tags),
    keywords: parseList(v.keywords),
    bodyHtml: type === "DOCUMENT" ? null : v.bodyHtml || "",
    articleKind: type === "ARTICLE" ? v.articleKind || "GENERAL" : null,
    changeSummary: v.changeSummary.trim() || null,
  };
}

type DraftSource = {
  ticketId: string; ticketNumber: number; eligible: boolean; suggestedTitle: string; problem: string;
  ticketCategory: { id: string; label: string } | null;
  messages: Array<{ id: string; createdAt: string; authorLabel: string; text: string }>;
};

/** New Document / Article / FAQ. Always created as Draft. */
export function KbNewItemForm({ type, fromTicket, canMap }: { type: KbType; fromTicket?: string; canMap: boolean }) {
  const router = useRouter();
  const departments = useKbDepartments();
  const [categoryId, setCategoryId] = useState("");
  const [owningDepartmentId, setOwningDepartmentId] = useState("");
  const [responsible, setResponsible] = useState<{ id: string; label: string } | null>(null);
  const [nextReviewAt, setNextReviewAt] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [content, setContent] = useState<KbContentDraft>({ title: "", summary: "", tags: "", keywords: "", bodyHtml: "", articleKind: "GENERAL", changeSummary: "" });
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<DraftSource | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [useCategory, setUseCategory] = useState(true);
  const [pickTitle, setPickTitle] = useState(false);
  const [pickProblem, setPickProblem] = useState(false);
  const [reviewedTicketContent, setReviewedTicketContent] = useState(false);
  const [pickedMsgs, setPickedMsgs] = useState<Set<string>>(new Set());
  const [editorKey, setEditorKey] = useState(0);

  useEffect(() => {
    if (!fromTicket) return;
    kbFetch<DraftSource>(`/api/tickets/${fromTicket}/knowledge-base/draft-source`)
      .then((s) => setSource(s))
      .catch((e) => setSourceError(e.message));
  }, [fromTicket]);

  const insertFromTicket = () => {
    if (!source) return;
    if (pickTitle && source.suggestedTitle) { setContent((c) => ({ ...c, title: source.suggestedTitle })); setReviewedTicketContent(false); }
    let html = "";
    if (pickProblem && source.problem.trim()) html += `<h2>Problem</h2>${textToHtml(source.problem)}`;
    const msgs = source.messages.filter((m) => pickedMsgs.has(m.id));
    if (msgs.length) html += `<h2>Solution</h2>${msgs.map((m) => textToHtml(m.text)).join("")}`;
    if (!html) return;
    setReviewedTicketContent(false);
    setContent((c) => ({ ...c, bodyHtml: (c.bodyHtml || "") + html }));
    setEditorKey((k) => k + 1);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!categoryId) { toast.error("Select a Knowledge Base category."); return; }
    if (type === "DOCUMENT" && !file) { toast.error("Select a PDF file."); return; }
    if (fromTicket && !reviewedTicketContent) { toast.error("Confirm that you reviewed the content for personal or confidential information."); return; }
    setBusy(true);
    try {
      const data = {
        type, categoryId,
        owningDepartmentId: owningDepartmentId || null,
        responsibleUserId: responsible?.id ?? null,
        nextReviewAt: nextReviewAt || null,
        ...contentPayload(type, content),
        sourceTicketId: source?.ticketId ?? null,
        ticketCategoryIds: canMap && useCategory && source?.ticketCategory ? [source.ticketCategory.id] : [],
      };
      let res: { itemId: string };
      if (type === "DOCUMENT") {
        const fd = new FormData();
        fd.append("file", file!);
        fd.append("data", JSON.stringify(data));
        res = await kbFetch("/api/knowledge-base/manage/items", { method: "POST", body: fd });
      } else {
        res = await kbFetch("/api/knowledge-base/manage/items", { method: "POST", body: JSON.stringify(data) });
      }
      toast.success("Draft created");
      router.push(`/knowledge-base/manage/items/${res.itemId}`);
    } catch (err) {
      toast.error((err as Error).message);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-6 lg:grid-cols-[1fr_320px]" data-testid="kb-new-item-form">
      <div className="space-y-4">
        {fromTicket && (
          <section className="space-y-3 rounded-lg border border-amber-300/60 bg-amber-50/50 p-4 dark:bg-amber-950/20" data-testid="kb-from-ticket">
            <div className="flex items-start gap-2 text-sm"><ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden />
              <p>Nothing from the ticket is copied automatically. Published Knowledge Base content is visible to <b>every employee</b>. Choose only what is useful, then edit out any personal data, customer details, credentials or confidential information. Obvious emails, phone numbers and passwords are masked automatically, but this masking is <b>not complete</b> — you are responsible for reviewing the text. Internal notes, attachments and people’s identities are never offered.</p></div>
            {sourceError ? <p className="text-sm text-destructive">{sourceError}</p> : !source ? <Loader2 className="h-4 w-4 animate-spin" aria-label="Loading" /> : (
              <>
                <p className="text-sm font-medium">From ticket #{source.ticketNumber}{!source.eligible && <span className="ml-2 text-destructive">— not resolved/closed</span>}</p>
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={pickTitle} onChange={(e) => setPickTitle(e.target.checked)} className="mt-1" data-testid="kb-pick-title" /><span><b>Ticket title</b><span className="block text-muted-foreground">{source.suggestedTitle}</span></span></label>
                <label className="flex items-start gap-2 text-sm"><input type="checkbox" data-testid="kb-pick-problem" checked={pickProblem} onChange={(e) => setPickProblem(e.target.checked)} className="mt-1" /><span><b>Problem description</b><span className="line-clamp-3 whitespace-pre-wrap text-muted-foreground">{source.problem}</span></span></label>
                {source.messages.length > 0 && <p className="text-xs font-medium uppercase text-muted-foreground">Public messages</p>}
                <div className="max-h-64 space-y-2 overflow-y-auto">
                  {source.messages.map((m) => (
                    <label key={m.id} className="flex items-start gap-2 text-sm">
                      <input type="checkbox" className="mt-1" data-testid="kb-pick-message" checked={pickedMsgs.has(m.id)} onChange={(e) => setPickedMsgs((s) => { const n = new Set(s); if (e.target.checked) n.add(m.id); else n.delete(m.id); return n; })} />
                      <span><span className="text-xs text-muted-foreground">{m.authorLabel} · {new Date(m.createdAt).toLocaleDateString("en-GB")}</span><span className="line-clamp-4 block whitespace-pre-wrap">{m.text}</span></span>
                    </label>
                  ))}
                </div>
                {type !== "DOCUMENT" && <Button type="button" size="sm" variant="outline" onClick={insertFromTicket} disabled={!pickTitle && !pickProblem && pickedMsgs.size === 0} data-testid="kb-insert-from-ticket">Insert selected into the content</Button>}
                <label className="flex items-start gap-2 rounded-md border border-amber-300/60 p-2 text-sm"><input type="checkbox" className="mt-1" checked={reviewedTicketContent} onChange={(e) => setReviewedTicketContent(e.target.checked)} data-testid="kb-ticket-content-reviewed" /><span>I reviewed and edited the title and content below and removed any personal, customer or confidential information.</span></label>
                {source.ticketCategory && canMap && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={useCategory} onChange={(e) => setUseCategory(e.target.checked)} />Associate with ticket category: {source.ticketCategory.label}</label>}
              </>
            )}
          </section>
        )}
        {type === "DOCUMENT" && (
          <div className="space-y-1.5">
            <Label htmlFor="kb-file">PDF file *</Label>
            <Input id="kb-file" type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            <p className="text-xs text-muted-foreground">The original file is kept exactly as uploaded (max 50 MB). Its text is extracted for search.</p>
          </div>
        )}
        <KbContentFields key={editorKey} type={type} value={content} onChange={setContent} uploadHint="Save the draft first to add images or attachments." />
      </div>
      <aside className="space-y-4">
        <div className="space-y-1.5"><Label htmlFor="kb-cat">Knowledge Base category *</Label><KbCategorySelect id="kb-cat" value={categoryId} onChange={setCategoryId} /></div>
        <div className="space-y-1.5">
          <Label htmlFor="kb-dept">Owning Department</Label>
          <select id="kb-dept" className={KB_SELECT} value={owningDepartmentId} onChange={(e) => setOwningDepartmentId(e.target.value)}>
            <option value="">None (managed centrally)</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
          <p className="text-xs text-muted-foreground">For maintenance only — published content is visible to every employee.</p>
        </div>
        <div className="space-y-1.5"><Label htmlFor="kb-resp">Responsible user</Label><KbUserPicker id="kb-resp" value={responsible} onChange={setResponsible} /></div>
        <div className="space-y-1.5"><Label htmlFor="kb-next">Next review date</Label><DateInput id="kb-next" value={nextReviewAt} onChange={(e) => setNextReviewAt(e.target.value)} /></div>
        <Button type="submit" className="w-full" disabled={busy}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Create draft</Button>
        <p className="text-xs text-muted-foreground">New content always starts as a Draft. It becomes visible only after review and publication.</p>
      </aside>
    </form>
  );
}
