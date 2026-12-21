"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ExternalLink, FileText, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateInput } from "@/components/ui/date-input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { KbStatusBadge, KbTypeBadge, kbFetch, type KbType } from "@/components/knowledge-base/kb-shared";
import { KbContentFields, contentPayload, type KbContentDraft } from "@/components/knowledge-base/kb-item-form";
import { KbCategorySelect, KbItemSearch, KbUserPicker, KB_SELECT, TicketCategoryMultiPicker, useKbDepartments, useTicketCategoryOptions } from "@/components/knowledge-base/kb-pickers";

type Version = {
  id: string; versionNumber: number; status: string; title: string; summary: string | null; tags: string[]; keywords: string[]; bodyHtml: string | null; articleKind: string | null;
  pageCount: number | null; extractionStatus: string; extractionError: string | null; changeSummary: string | null; createdAt: string; updatedAt: string; submittedAt: string | null;
  reviewDecision: string | null; reviewNote: string | null; reviewedAt: string | null; publishedAt: string | null; supersededAt: string | null;
  author: { id: string; name: string | null; email: string } | null;
  file: { id: string; originalFilename: string; sizeBytes: number; sha256: string; createdAt: string } | null;
};
type View = {
  item: {
    id: string; type: KbType; status: string; categoryId: string; categoryPath: string[]; owningDepartment: { id: string; name: string } | null;
    responsibleUser: { id: string; name: string | null; email: string } | null; createdBy: { id: string; name: string | null; email: string } | null;
    publishedVersionId: string | null; archivedAt: string | null; lastReviewedAt: string | null; nextReviewAt: string | null; sourceOriginalName: string | null; createdAt: string;
  };
  sourceTicket: { id: string; ticketNumber: number; title: string } | null;
  derivedFromTicket: boolean;
  versions: Version[];
  ticketCategoryMappings: Array<{ ticketCategoryId: string; label: string; isActive: boolean }>;
  related: Array<{ id: string; type: string; title: string }>;
  audit: Array<{ id: string; action: string; createdAt: string; actor: string | null }>;
  permissions: { canEdit: boolean; canReview: boolean; canPublish: boolean; canArchive: boolean; canMap: boolean; canCreate: boolean; canMapGlobal: boolean };
};

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const fmtSize = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const dateInput = (iso: string | null) => (iso ? iso.slice(0, 10) : "");

export function KbItemManage({ itemId, currentUserId }: { itemId: string; currentUserId: string }) {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => kbFetch<View>(`/api/knowledge-base/manage/items/${itemId}`).then((v) => { setView(v); setError(null); }).catch((e) => setError(e.message)), [itemId]);
  useEffect(() => { load(); }, [load]);
  if (error) return <p className="text-destructive">{error}</p>;
  if (!view) return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>;

  const { item, permissions: p } = view;
  const open = view.versions.find((v) => v.status === "DRAFT" || v.status === "IN_REVIEW") ?? null;
  const published = view.versions.find((v) => v.status === "PUBLISHED") ?? null;
  const title = open?.title ?? published?.title ?? view.versions[0]?.title ?? "";

  return (
    <div className="space-y-6" data-testid="kb-item-manage">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2"><KbTypeBadge type={item.type} /><KbStatusBadge status={item.status} />{item.categoryPath.length > 0 && <span className="text-sm text-muted-foreground">{item.categoryPath.join(" › ")}</span>}</div>
          <h2 className="mt-1 text-xl font-semibold break-words" data-testid="kb-manage-title">{title}</h2>
          {item.sourceOriginalName && <p className="text-xs text-muted-foreground">Imported from: {item.sourceOriginalName}</p>}
          {view.sourceTicket && <p className="text-sm">Created from ticket <Link className="text-primary hover:underline" href={`/tickets/${view.sourceTicket.id}`}>#{view.sourceTicket.ticketNumber}</Link></p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {item.status === "PUBLISHED" && <Button asChild variant="outline" size="sm"><Link href={`/knowledge-base/items/${item.id}`}><ExternalLink className="mr-2 h-4 w-4" />View published</Link></Button>}
          <ArchiveButton view={view} onDone={load} />
        </div>
      </div>

      {open ? (
        <OpenVersionPanel key={open.id + open.updatedAt} view={view} version={open} currentUserId={currentUserId} onDone={load} />
      ) : (
        item.status !== "ARCHIVED" && p.canEdit && <NewVersionPanel view={view} onDone={load} />
      )}

      <div className="grid gap-6 lg:grid-cols-2">
        <MetadataPanel view={view} onDone={load} />
        <MappingsPanel view={view} onDone={load} />
        <RelatedPanel view={view} onDone={load} />
        <section className="rounded-lg border">
          <h3 className="border-b px-4 py-2 text-sm font-semibold">Activity</h3>
          <ul className="max-h-72 divide-y overflow-y-auto text-sm">
            {view.audit.length === 0 ? <li className="px-4 py-2 text-muted-foreground">No activity.</li> : view.audit.map((a) => (
              <li key={a.id} className="px-4 py-1.5"><span className="font-medium">{a.action.replace(/_/g, " ").toLowerCase()}</span><span className="ml-2 text-xs text-muted-foreground">{a.actor ?? "System"} · {fmt(a.createdAt)}</span></li>
            ))}
          </ul>
        </section>
      </div>

      <VersionHistory view={view} />
    </div>
  );
}

function ArchiveButton({ view, onDone }: { view: View; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  if (!view.permissions.canArchive) return null;
  const archived = view.item.status === "ARCHIVED";
  const run = async () => {
    setBusy(true);
    try {
      await kbFetch(`/api/knowledge-base/manage/items/${view.item.id}/archive`, { method: "POST", body: JSON.stringify(archived ? { action: "restore" } : { action: "archive", reason: reason.trim() || null }) });
      toast.success(archived ? "Item restored" : "Item archived");
      setOpen(false);
      onDone();
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  if (archived) return <Button size="sm" variant="outline" onClick={run} disabled={busy}><RotateCcw className="mr-2 h-4 w-4" />Restore</Button>;
  return (
    <>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Archive</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Archive this item?</DialogTitle></DialogHeader>
          <p className="text-sm text-muted-foreground">It disappears from browsing, search and ticket suggestions. Nothing is deleted: versions and ticket links are kept, and it can be restored.</p>
          <Label htmlFor="kb-arch-reason">Reason (optional)</Label>
          <Textarea id="kb-arch-reason" rows={2} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
          <DialogFooter><Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button><Button onClick={run} disabled={busy}>Archive</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function NewVersionPanel({ view, onDone }: { view: View; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const isDoc = view.item.type === "DOCUMENT";
  const run = async () => {
    setBusy(true);
    try {
      if (file) {
        const fd = new FormData();
        fd.append("file", file);
        fd.append("changeSummary", summary);
        await kbFetch(`/api/knowledge-base/manage/items/${view.item.id}/versions`, { method: "POST", body: fd });
      } else {
        await kbFetch(`/api/knowledge-base/manage/items/${view.item.id}/versions`, { method: "POST", body: JSON.stringify({ changeSummary: summary }) });
      }
      toast.success("New draft version created");
      onDone();
    } catch (e) { toast.error((e as Error).message); setBusy(false); }
  };
  return (
    <section className="rounded-lg border p-4" data-testid="kb-new-version">
      <h3 className="text-sm font-semibold">{isDoc ? "Upload new version" : "Create a new version"}</h3>
      <p className="mt-1 text-sm text-muted-foreground">The current published version stays visible until the new version is reviewed and published. The item keeps its link, mappings and ticket links.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        {isDoc && <div className="space-y-1"><Label htmlFor="kb-nv-file">Replacement PDF (optional)</Label><Input id="kb-nv-file" type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>}
        <div className="space-y-1"><Label htmlFor="kb-nv-sum">Change summary</Label><Input id="kb-nv-sum" value={summary} onChange={(e) => setSummary(e.target.value)} maxLength={2000} /></div>
        <Button onClick={run} disabled={busy}>{busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Create draft version</Button>
      </div>
    </section>
  );
}

function OpenVersionPanel({ view, version, currentUserId, onDone }: { view: View; version: Version; currentUserId: string; onDone: () => void }) {
  const p = view.permissions;
  const type = view.item.type;
  const isDraft = version.status === "DRAFT";
  const canEditDraft = isDraft && (p.canEdit || (p.canCreate && version.author?.id === currentUserId));
  const [content, setContent] = useState<KbContentDraft>({
    title: version.title, summary: version.summary ?? "", tags: version.tags.join(", "), keywords: version.keywords.join(", "),
    bodyHtml: version.bodyHtml ?? "", articleKind: version.articleKind ?? "GENERAL", changeSummary: version.changeSummary ?? "",
  });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [note, setNote] = useState("");

  const call = async (label: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(label);
    try { await fn(); toast.success(ok); onDone(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(null); }
  };
  const save = () => call("save", async () => {
    const data = contentPayload(type, content);
    if (file) {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("data", JSON.stringify(data));
      await kbFetch(`/api/knowledge-base/manage/versions/${version.id}`, { method: "PATCH", body: fd });
    } else {
      await kbFetch(`/api/knowledge-base/manage/versions/${version.id}`, { method: "PATCH", body: JSON.stringify(data) });
    }
  }, "Draft saved");
  const transition = (action: string, extra: Record<string, unknown> = {}, ok = "Done") => call(action, () => kbFetch(`/api/knowledge-base/manage/versions/${version.id}/transition`, { method: "POST", body: JSON.stringify({ action, ...extra }) }), ok);
  const upload = async (f: File) => {
    const fd = new FormData();
    fd.append("file", f);
    return kbFetch<{ fileId: string; url: string; kind: string; originalFilename: string }>(`/api/knowledge-base/manage/items/${view.item.id}/assets`, { method: "POST", body: fd });
  };
  const extractionBlocks = type === "DOCUMENT" && version.extractionStatus !== "SUCCEEDED" && version.extractionStatus !== "EMPTY";

  return (
    <section className="space-y-4 rounded-lg border p-4" data-testid="kb-open-version">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold">Version {version.versionNumber}</h3>
        <KbStatusBadge status={version.status} />
        {version.author && <span className="text-xs text-muted-foreground">by {version.author.name ?? version.author.email} · updated {fmt(version.updatedAt)}</span>}
      </div>
      {view.item.publishedVersionId && <p className="text-sm text-muted-foreground">Readers keep seeing the currently published version until this one is published.</p>}
      {version.reviewDecision === "RETURNED" && version.reviewNote && <p className="rounded-md bg-amber-50 p-3 text-sm dark:bg-amber-950/30"><b>Returned for changes:</b> {version.reviewNote}</p>}

      {type === "DOCUMENT" && (
        <div className="rounded-md bg-muted/40 p-3 text-sm">
          {version.file ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <a className="inline-flex items-center gap-1 text-primary hover:underline" href={`/api/knowledge-base/files/${version.file.id}`} target="_blank" rel="noopener"><FileText className="h-4 w-4" />{version.file.originalFilename}</a>
              <span>{fmtSize(version.file.sizeBytes)}</span><span>{version.pageCount ?? "?"} pages</span>
              <span>Text: <b className={version.extractionStatus === "SUCCEEDED" ? "" : "text-destructive"}>{version.extractionStatus.toLowerCase()}</b>{version.extractionError ? ` — ${version.extractionError}` : ""}</span>
              {(p.canEdit || p.canPublish) && version.extractionStatus !== "SUCCEEDED" && <Button size="sm" variant="outline" disabled={!!busy} onClick={() => call("reextract", () => kbFetch(`/api/knowledge-base/manage/versions/${version.id}/reextract`, { method: "POST" }), "Text extraction re-run")}>Re-extract text</Button>}
            </div>
          ) : <span className="text-destructive">No PDF attached.</span>}
          {version.extractionStatus === "EMPTY" && <p className="mt-1 text-xs">No text could be extracted (e.g. a scanned document). It can be published, but its contents will not be searchable.</p>}
        </div>
      )}

      {canEditDraft ? (
        <div className="space-y-3">
          {type === "DOCUMENT" && <div className="space-y-1"><Label htmlFor="kb-rep-file">Replace PDF in this draft</Label><Input id="kb-rep-file" type="file" accept="application/pdf,.pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>}
          <KbContentFields type={type} value={content} onChange={setContent} onUpload={upload} />
          <Button onClick={save} disabled={!!busy} variant="outline">{busy === "save" && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save draft</Button>
        </div>
      ) : (
        <div className="space-y-2">
          <p className="font-medium">{version.title}</p>
          {version.summary && <p className="text-sm text-muted-foreground">{version.summary}</p>}
          {type !== "DOCUMENT" && <div className="kb-prose rounded-md border p-3" dangerouslySetInnerHTML={{ __html: version.bodyHtml ?? "" }} />}
          {version.changeSummary && <p className="text-sm"><b>Change summary:</b> {version.changeSummary}</p>}
        </div>
      )}

      <div className="space-y-3 border-t pt-3">
        {isDraft && canEditDraft && <Button onClick={() => transition("submit", {}, "Submitted for review")} disabled={!!busy}>Submit for review</Button>}
        {(p.canPublish || p.canReview) && (
          <div className="space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">Review</p>
            {view.derivedFromTicket && <p className="rounded-md bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-950/30 dark:text-amber-200" data-testid="kb-derived-from-ticket">This content was started from a support ticket. Once published it is visible to every employee — check it carefully for customer names, personal data, credentials and confidential business details. Automatic masking is not complete.</p>}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} data-testid="kb-confirm-reviewed" />
              I have reviewed this content and confirmed it contains no confidential information, credentials or personal data (names, emails, phone numbers, customer details).
            </label>
            <Textarea rows={2} placeholder="Review note (optional; required context when returning for changes)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={4000} aria-label="Review note" />
            <div className="flex flex-wrap gap-2">
              {p.canPublish && <Button disabled={!!busy || !confirm || extractionBlocks} onClick={() => transition("publish", { confirmReviewed: confirm, note: note.trim() || null }, "Published")} data-testid="kb-publish">Approve and publish</Button>}
              {p.canReview && version.status === "IN_REVIEW" && <Button variant="outline" disabled={!!busy} onClick={() => transition("return", { note: note.trim() || null }, "Returned for changes")}>Return for changes</Button>}
            </div>
            {extractionBlocks && <p className="text-xs text-destructive">Text extraction must finish successfully before this document can be published.</p>}
          </div>
        )}
        {(canEditDraft || p.canEdit) && <Button variant="ghost" size="sm" className="text-destructive" disabled={!!busy} onClick={() => transition("discard", {}, "Version discarded")}><Trash2 className="mr-2 h-4 w-4" />Discard this version</Button>}
      </div>
    </section>
  );
}

function MetadataPanel({ view, onDone }: { view: View; onDone: () => void }) {
  const { item, permissions: p } = view;
  const departments = useKbDepartments();
  const [categoryId, setCategoryId] = useState(item.categoryId);
  const [dept, setDept] = useState(item.owningDepartment?.id ?? "");
  const [resp, setResp] = useState<{ id: string; label: string } | null>(item.responsibleUser ? { id: item.responsibleUser.id, label: item.responsibleUser.name ?? item.responsibleUser.email } : null);
  const [last, setLast] = useState(dateInput(item.lastReviewedAt));
  const [next, setNext] = useState(dateInput(item.nextReviewAt));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await kbFetch(`/api/knowledge-base/manage/items/${item.id}`, { method: "PATCH", body: JSON.stringify({ categoryId, owningDepartmentId: dept || null, responsibleUserId: resp?.id ?? null, lastReviewedAt: last || null, nextReviewAt: next || null }) });
      toast.success("Details saved");
      onDone();
    } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const overdue = item.nextReviewAt && new Date(item.nextReviewAt) <= new Date();
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h3 className="text-sm font-semibold">Details</h3>
      <fieldset disabled={!p.canEdit} className="space-y-3">
        <div className="space-y-1"><Label htmlFor="kb-m-cat">Category</Label><KbCategorySelect id="kb-m-cat" value={categoryId} onChange={setCategoryId} /></div>
        <div className="space-y-1">
          <Label htmlFor="kb-m-dept">Owning Department</Label>
          <select id="kb-m-dept" className={KB_SELECT} value={dept} onChange={(e) => setDept(e.target.value)}>
            <option value="">None (managed centrally)</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
          <p className="text-xs text-muted-foreground">Ownership controls who maintains the item — never who can read it.</p>
        </div>
        <div className="space-y-1"><Label htmlFor="kb-m-resp">Responsible user</Label><KbUserPicker id="kb-m-resp" value={resp} onChange={setResp} /></div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1"><Label htmlFor="kb-m-last">Last reviewed</Label><DateInput id="kb-m-last" value={last} onChange={(e) => setLast(e.target.value)} /></div>
          <div className="space-y-1"><Label htmlFor="kb-m-next">Next review</Label><DateInput id="kb-m-next" value={next} onChange={(e) => setNext(e.target.value)} /></div>
        </div>
        {overdue && <p className="text-sm text-destructive">Review is overdue.</p>}
        {p.canEdit && <Button size="sm" onClick={save} disabled={busy}>Save details</Button>}
      </fieldset>
      <p className="text-xs text-muted-foreground">Created {fmt(item.createdAt)}{item.createdBy ? ` by ${item.createdBy.name ?? item.createdBy.email}` : ""}</p>
    </section>
  );
}

function MappingsPanel({ view, onDone }: { view: View; onDone: () => void }) {
  const p = view.permissions;
  const options = useTicketCategoryOptions();
  const [adding, setAdding] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const run = async (body: unknown, ok: string) => {
    setBusy(true);
    try { await kbFetch("/api/knowledge-base/manage/mappings", { method: "POST", body: JSON.stringify(body) }); toast.success(ok); setAdding([]); onDone(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <section className="space-y-3 rounded-lg border p-4" data-testid="kb-item-mappings">
      <h3 className="text-sm font-semibold">Ticket Categories</h3>
      <p className="text-xs text-muted-foreground">Direct associations. Category-level associations are managed under Ticket Category Mapping. Associations affect suggestion ranking only — never who can read the item.</p>
      {view.ticketCategoryMappings.length === 0 ? <p className="text-sm text-muted-foreground">No direct associations.</p> : (
        <ul className="space-y-1 text-sm">
          {view.ticketCategoryMappings.map((m) => (
            <li key={m.ticketCategoryId} className="flex items-center justify-between gap-2">
              <span>{m.label}{!m.isActive && <span className="ml-1 text-xs text-muted-foreground">(inactive)</span>}</span>
              {p.canMap && <Button size="sm" variant="ghost" disabled={busy} aria-label={`Remove ${m.label}`} onClick={() => run({ op: "removeItem", pairs: [{ itemId: view.item.id, ticketCategoryId: m.ticketCategoryId }] }, "Association removed")}><Trash2 className="h-4 w-4" /></Button>}
            </li>
          ))}
        </ul>
      )}
      {p.canMap && (
        <div className="space-y-2">
          <TicketCategoryMultiPicker options={options.filter((o) => !view.ticketCategoryMappings.some((m) => m.ticketCategoryId === o.id))} selected={adding} onChange={setAdding} />
          <Button size="sm" disabled={busy || adding.length === 0} onClick={() => run({ op: "addItem", itemIds: [view.item.id], ticketCategoryIds: adding }, "Associations added")}>Add {adding.length || ""} association{adding.length === 1 ? "" : "s"}</Button>
        </div>
      )}
    </section>
  );
}

function RelatedPanel({ view, onDone }: { view: View; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const save = async (ids: string[]) => {
    setBusy(true);
    try { await kbFetch(`/api/knowledge-base/manage/items/${view.item.id}/related`, { method: "PUT", body: JSON.stringify({ itemIds: ids }) }); toast.success("Related items saved"); onDone(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const ids = view.related.map((r) => r.id);
  return (
    <section className="space-y-3 rounded-lg border p-4">
      <h3 className="text-sm font-semibold">Related items</h3>
      {view.related.length === 0 ? <p className="text-sm text-muted-foreground">None.</p> : (
        <ul className="space-y-1 text-sm">
          {view.related.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-2">
              <Link href={`/knowledge-base/manage/items/${r.id}`} className="hover:underline">{r.title}</Link>
              {view.permissions.canEdit && <Button size="sm" variant="ghost" disabled={busy} aria-label={`Remove ${r.title}`} onClick={() => save(ids.filter((x) => x !== r.id))}><Trash2 className="h-4 w-4" /></Button>}
            </li>
          ))}
        </ul>
      )}
      {view.permissions.canEdit && <KbItemSearch excludeIds={[view.item.id, ...ids]} onPick={(o) => save([...ids, o.id])} placeholder="Add a related item…" />}
    </section>
  );
}

function VersionHistory({ view }: { view: View }) {
  return (
    <section className="rounded-lg border" data-testid="kb-version-history">
      <h3 className="border-b px-4 py-2 text-sm font-semibold">Version history</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground"><tr><th className="px-3 py-2">Version</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Title</th><th className="px-3 py-2">File</th><th className="px-3 py-2">Author</th><th className="px-3 py-2">Created</th><th className="px-3 py-2">Published</th><th className="px-3 py-2">Change summary</th></tr></thead>
          <tbody className="divide-y">
            {view.versions.map((v) => (
              <tr key={v.id}>
                <td className="px-3 py-2">v{v.versionNumber}</td>
                <td className="px-3 py-2"><KbStatusBadge status={v.status} /></td>
                <td className="px-3 py-2">{v.title}</td>
                <td className="px-3 py-2 text-xs">{v.file ? <><a href={`/api/knowledge-base/files/${v.file.id}`} target="_blank" rel="noopener" className="text-primary hover:underline">{v.file.originalFilename}</a><div className="text-muted-foreground">{fmtSize(v.file.sizeBytes)} · {v.pageCount ?? "?"} p · sha256 {v.file.sha256.slice(0, 10)}…</div></> : "—"}</td>
                <td className="px-3 py-2 text-xs">{v.author ? v.author.name ?? v.author.email : "—"}</td>
                <td className="px-3 py-2 text-xs">{fmt(v.createdAt)}</td>
                <td className="px-3 py-2 text-xs">{fmt(v.publishedAt)}{v.supersededAt && <div className="text-muted-foreground">superseded {fmt(v.supersededAt)}</div>}</td>
                <td className="px-3 py-2 text-xs">{v.changeSummary ?? "—"}{v.reviewNote && <div className="text-muted-foreground">Review: {v.reviewNote}</div>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
