"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { kbFetch } from "@/components/knowledge-base/kb-shared";
import { MAX_BROWSER_IMPORT_ARCHIVE_BYTES, browserImportTooLargeMessage, formatImportMb } from "@/lib/knowledge-base/import-limits";

type Summary = {
  totalEntries: number; directories: number; validPdfs: number; totalPages: number; totalBytes: number;
  categories: Array<{ name: string; files: number }>; categoryCount: number; subcategories: string[];
  actions: Record<string, number>; extraction: { SUCCEEDED: number; EMPTY: number }; decomposedNames: number; byteIdenticalDuplicates: number;
  versionFamilies: Array<{ category: string; files: string[] }>;
  progress?: Record<string, number>;
};
type Run = { id: string; status: string; sourceFilename: string; sourceSize: number; sourceSha256: string; publishOnImport: boolean; createdAt: string; previewedAt: string | null; finishedAt: string | null; error: string | null; summary: Summary | null; createdBy: { name: string | null; email: string } | null; hasArchive?: boolean };
type Entry = {
  id: string; entryIndex: number; sourcePath: string; relativePath: string | null; fileName: string | null; title: string | null; categoryPath: string[]; proposedAction: string;
  mimeType: string | null; sizeBytes: number | null; sha256: string | null; pageCount: number | null; extractionStatus: string; extractionError: string | null; matchItemId: string | null;
  notes: string[]; validationErrors: string[]; confirmNewVersion: boolean; outcome: string; outcomeMessage: string | null; itemId: string | null; wasDecomposed: boolean;
};

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`;
const ACTION_LABEL: Record<string, string> = { CREATE: "Create new item", SKIP_DUPLICATE: "Skip (already imported)", POTENTIAL_NEW_VERSION: "Potential new version — needs confirmation", CONFLICT: "Conflict — needs review", INVALID: "Invalid file", IGNORED_METADATA: "Ignored (system metadata)" };
const ACTION_STYLE: Record<string, string> = { CREATE: "text-emerald-700 dark:text-emerald-400", SKIP_DUPLICATE: "text-muted-foreground", POTENTIAL_NEW_VERSION: "text-amber-700 dark:text-amber-400", CONFLICT: "text-amber-700 dark:text-amber-400", INVALID: "text-destructive", IGNORED_METADATA: "text-muted-foreground" };

export function KbImportsList() {
  const router = useRouter();
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const tooLarge = !!file && file.size > MAX_BROWSER_IMPORT_ARCHIVE_BYTES;
  useEffect(() => { kbFetch<{ runs: Run[] }>("/api/knowledge-base/manage/imports").then((d) => setRuns(d.runs)).catch((e) => toast.error(e.message)); }, []);
  const upload = async () => {
    if (!file) return;
    if (file.size > MAX_BROWSER_IMPORT_ARCHIVE_BYTES) { toast.error(browserImportTooLargeMessage(file.size)); return; }
    setBusy(true);
    try {
      const r = await kbFetch<{ id: string }>(`/api/knowledge-base/manage/imports?filename=${encodeURIComponent(file.name)}`, { method: "POST", body: file, headers: { "Content-Type": "application/zip" } });
      await kbFetch(`/api/knowledge-base/manage/imports/${r.id}`, { method: "POST", body: JSON.stringify({ action: "preview" }) });
      router.push(`/knowledge-base/manage/imports/${r.id}`);
    } catch (e) { toast.error((e as Error).message); setBusy(false); }
  };
  return (
    <div className="space-y-6">
      <section className="space-y-3 rounded-lg border p-4" data-testid="kb-import-upload">
        <h2 className="font-semibold">Start an import</h2>
        <p className="text-sm text-muted-foreground">Upload a .zip archive whose top-level folders are categories (nested folders become sub-categories) containing PDF files. A preview is produced first — nothing is created until you approve it. Re-importing the same files creates no duplicates.</p>
        <p className="text-sm text-muted-foreground" data-testid="kb-import-size-limit">Maximum archive size for browser upload: {formatImportMb(MAX_BROWSER_IMPORT_ARCHIVE_BYTES)}. Larger archives must be imported with the command-line import (kb-import).</p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input type="file" accept=".zip,application/zip" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="ZIP archive" className="sm:max-w-md" />
          <Button onClick={upload} disabled={!file || busy || tooLarge}>{busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Upload className="mr-2 h-4 w-4" />}Upload and preview</Button>
        </div>
        {tooLarge && <p role="alert" className="text-sm text-destructive" data-testid="kb-import-too-large">{browserImportTooLargeMessage(file!.size)}</p>}
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold">Import history</h2>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[640px] text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground"><tr><th className="px-3 py-2">Archive</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">PDFs</th><th className="px-3 py-2">By</th><th className="px-3 py-2">Created</th></tr></thead>
            <tbody className="divide-y">
              {!runs ? <tr><td colSpan={5} className="py-6 text-center"><Loader2 className="inline h-5 w-5 animate-spin" /></td></tr> : runs.length === 0 ? <tr><td colSpan={5} className="py-6 text-center text-muted-foreground">No imports yet.</td></tr> : runs.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2"><Link href={`/knowledge-base/manage/imports/${r.id}`} className="font-medium hover:underline">{r.sourceFilename}</Link><div className="text-xs text-muted-foreground">{mb(r.sourceSize)}</div></td>
                  <td className="px-3 py-2">{r.status.replace(/_/g, " ").toLowerCase()}</td>
                  <td className="px-3 py-2 tabular-nums">{r.summary?.validPdfs ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">{r.createdBy?.name ?? r.createdBy?.email ?? "—"}</td>
                  <td className="px-3 py-2 text-xs">{fmt(r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <MaintenancePanel />
    </div>
  );
}

function MaintenancePanel() {
  const [res, setRes] = useState<{ orphanFiles: string[]; missingFiles: Array<{ id: string; storedPath: string; originalFilename: string }>; fileRows: number; filesOnDisk: number } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <section className="space-y-2 rounded-lg border p-4">
      <h2 className="font-semibold">Reconcile files and search index</h2>
      <p className="text-sm text-muted-foreground">Checks stored files against database records (nothing is deleted automatically) and can rebuild the search index.</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={async () => { setBusy(true); try { setRes(await kbFetch("/api/knowledge-base/manage/maintenance")); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); } }}>Check files</Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={async () => { setBusy(true); try { const r = await kbFetch<{ reindexed: number }>("/api/knowledge-base/manage/maintenance", { method: "POST", body: JSON.stringify({ action: "reindex" }) }); toast.success(`Re-indexed ${r.reindexed} versions`); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); } }}>Rebuild search index</Button>
      </div>
      {res && (
        <div className="text-sm">
          <p>{res.fileRows} file records · {res.filesOnDisk} files on disk · {res.missingFiles.length} missing · {res.orphanFiles.length} unreferenced</p>
          {res.missingFiles.length > 0 && <ul className="mt-1 list-disc pl-5 text-destructive">{res.missingFiles.map((m) => <li key={m.id}>{m.originalFilename} ({m.storedPath})</li>)}</ul>}
          {res.orphanFiles.length > 0 && <ul className="mt-1 list-disc pl-5 text-muted-foreground">{res.orphanFiles.map((o) => <li key={o}>{o}</li>)}</ul>}
        </div>
      )}
    </section>
  );
}

export function KbImportDetail({ id, canPublish }: { id: string; canPublish: boolean }) {
  const [run, setRun] = useState<Run | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [confirmIds, setConfirmIds] = useState<Set<string>>(new Set());
  const [publish, setPublish] = useState(false);
  const [ack, setAck] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await kbFetch<{ run: Run; entries: Entry[] }>(`/api/knowledge-base/manage/imports/${id}`);
      setRun(d.run);
      setEntries(d.entries);
      if (["APPLYING", "PREVIEWING"].includes(d.run.status)) timer.current = setTimeout(load, 2500);
    } catch (e) { toast.error((e as Error).message); }
  }, [id]);
  useEffect(() => { load(); return () => { if (timer.current) clearTimeout(timer.current); }; }, [load]);

  const act = async (body: Record<string, unknown>, ok: string) => {
    setBusy(true);
    try { await kbFetch(`/api/knowledge-base/manage/imports/${id}`, { method: "POST", body: JSON.stringify(body) }); toast.success(ok); if (timer.current) clearTimeout(timer.current); await load(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };

  const shown = useMemo(() => entries.filter((e) => (filter ? e.proposedAction === filter || e.outcome === filter : e.proposedAction !== "IGNORED_METADATA" || filter === "IGNORED_METADATA")), [entries, filter]);
  if (!run) return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>;
  const s = run.summary;
  const outcomes = entries.reduce<Record<string, number>>((a, e) => { if (e.proposedAction !== "IGNORED_METADATA") a[e.outcome] = (a[e.outcome] ?? 0) + 1; return a; }, {});
  const applicable = entries.filter((e) => e.proposedAction === "CREATE" || (e.proposedAction === "POTENTIAL_NEW_VERSION" && confirmIds.has(e.id))).length;
  const done = (outcomes.CREATED ?? 0) + (outcomes.NEW_VERSION ?? 0) + (outcomes.SKIPPED ?? 0) + (outcomes.FAILED ?? 0) + (outcomes.NOT_APPLICABLE ?? 0);
  const total = entries.filter((e) => e.proposedAction !== "IGNORED_METADATA").length;

  return (
    <div className="space-y-5" data-testid="kb-import-detail">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm"><Link href="/knowledge-base/manage/imports" className="text-muted-foreground hover:underline">Imports</Link></p>
          <h2 className="text-lg font-semibold break-all">{run.sourceFilename}</h2>
          <p className="text-xs text-muted-foreground">{mb(run.sourceSize)} · sha256 {run.sourceSha256.slice(0, 16)}… · status <b data-testid="kb-import-status">{run.status}</b>{run.publishOnImport ? " · import and publish" : ""}</p>
          {run.error && <p className="mt-1 text-sm text-destructive">{run.error}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {["UPLOADED", "PREVIEWED"].includes(run.status) && <Button size="sm" variant="outline" disabled={busy} onClick={() => act({ action: "preview" }, "Preview refreshed")}>{run.status === "UPLOADED" ? "Run preview" : "Re-run preview"}</Button>}
          {run.status === "COMPLETED_WITH_ERRORS" && <Button size="sm" disabled={busy} onClick={() => act({ action: "retry" }, "Retrying failed entries")}>Retry failed</Button>}
          {["UPLOADED", "PREVIEWED", "APPLYING", "COMPLETED_WITH_ERRORS"].includes(run.status) && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act({ action: "cancel" }, "Import cancelled")}>Cancel import</Button>}
        </div>
      </div>

      {s && (
        <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="kb-import-summary">
          <Stat label="Valid PDF documents" value={s.validPdfs} />
          <Stat label="Pages" value={s.totalPages} />
          <Stat label="Categories" value={s.categoryCount} />
          <Stat label="Total PDF size" value={mb(s.totalBytes)} />
          <Stat label="Ignored metadata entries" value={s.actions.IGNORED_METADATA} />
          <Stat label="Byte-identical duplicates" value={s.byteIdenticalDuplicates} />
          <Stat label="Names normalized (NFC)" value={s.decomposedNames} />
          <Stat label="Text extracted" value={`${s.extraction.SUCCEEDED}${s.extraction.EMPTY ? ` · ${s.extraction.EMPTY} without text` : ""}`} />
        </section>
      )}
      {s && (
        <div className="grid gap-4 lg:grid-cols-2">
          <section className="rounded-lg border p-3 text-sm">
            <h3 className="mb-1 font-semibold">Categories</h3>
            <ul className="grid grid-cols-2 gap-x-4">{s.categories.map((c) => <li key={c.name} className="flex justify-between"><span>{c.name}</span><span className="tabular-nums">{c.files}</span></li>)}</ul>
            {s.subcategories.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Sub-categories: {s.subcategories.join(", ")}</p>}
          </section>
          <section className="rounded-lg border p-3 text-sm">
            <h3 className="mb-1 font-semibold">Proposed actions</h3>
            <ul>{Object.entries(s.actions).map(([k, n]) => <li key={k} className="flex justify-between"><button type="button" className={`hover:underline ${ACTION_STYLE[k]}`} onClick={() => setFilter(filter === k ? "" : k)}>{ACTION_LABEL[k]}</button><span className="tabular-nums">{n}</span></li>)}</ul>
            {s.versionFamilies.length > 0 && (
              <div className="mt-2 rounded-md bg-amber-50 p-2 text-xs dark:bg-amber-950/30" data-testid="kb-version-families">
                <b>Possibly related versions (both kept, not merged):</b>
                <ul className="mt-1 list-disc pl-4">{s.versionFamilies.map((f, i) => <li key={i}>{f.category}: {f.files.join(" ↔ ")}</li>)}</ul>
              </div>
            )}
          </section>
        </div>
      )}

      {run.status === "PREVIEWED" && (
        <section className="space-y-3 rounded-lg border border-primary/40 p-4" data-testid="kb-import-apply">
          <h3 className="font-semibold">Approve import</h3>
          <p className="text-sm">{applicable} item{applicable === 1 ? "" : "s"} will be created. Skipped, conflicting and invalid entries are not imported. The archive is re-verified before anything is written.</p>
          <div className="space-y-1 text-sm">
            <label className="flex items-center gap-2"><input type="radio" checked={!publish} onChange={() => setPublish(false)} />Import as Draft (review and publish individually)</label>
            <label className={`flex items-center gap-2 ${canPublish ? "" : "opacity-50"}`}><input type="radio" disabled={!canPublish} checked={publish} onChange={() => setPublish(true)} />Import and Publish — visible to every employee immediately{!canPublish && " (requires global publish permission)"}</label>
          </div>
          <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" checked={ack} onChange={(e) => setAck(e.target.checked)} />I have reviewed this preview{publish ? " and confirm these documents may be published to all employees" : ""}.</label>
          <Button disabled={busy || !ack || applicable === 0} onClick={() => act({ action: "apply", publish, confirmNewVersionEntryIds: [...confirmIds] }, "Import started")} data-testid="kb-import-approve">Approve and run import</Button>
        </section>
      )}

      {["APPLYING", "COMPLETED", "COMPLETED_WITH_ERRORS", "CANCELLED"].includes(run.status) && (
        <section className="rounded-lg border p-3 text-sm" data-testid="kb-import-progress">
          <div className="flex items-center gap-2">{run.status === "APPLYING" && <Loader2 className="h-4 w-4 animate-spin" />}<b>Progress:</b> {done} / {total} processed</div>
          <div className="mt-2 h-2 overflow-hidden rounded bg-muted"><div className="h-full bg-primary transition-all" style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div>
          <p className="mt-2 text-xs text-muted-foreground">{Object.entries(outcomes).map(([k, n]) => `${k.toLowerCase().replace("_", " ")}: ${n}`).join(" · ")}</p>
        </section>
      )}

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">Entries ({shown.length})</h3>
          <select aria-label="Filter entries" className="h-8 rounded-md border bg-background px-2 text-sm" value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All files</option>
            {Object.keys(ACTION_LABEL).map((k) => <option key={k} value={k}>{ACTION_LABEL[k]}</option>)}
            <option value="FAILED">Failed</option>
            <option value="CREATED">Created</option>
          </select>
        </div>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[900px] text-sm" data-testid="kb-import-entries">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground"><tr><th className="px-2 py-2">#</th><th className="px-2 py-2">Source</th><th className="px-2 py-2">Title / category</th><th className="px-2 py-2">Size · pages</th><th className="px-2 py-2">Text</th><th className="px-2 py-2">Proposed action</th><th className="px-2 py-2">Outcome</th></tr></thead>
            <tbody className="divide-y">
              {shown.map((e) => (
                <tr key={e.id} className="align-top">
                  <td className="px-2 py-1.5 text-xs text-muted-foreground">{e.entryIndex + 1}</td>
                  <td className="max-w-[260px] px-2 py-1.5 text-xs break-words">{e.relativePath ?? e.sourcePath}{e.wasDecomposed && <div className="text-muted-foreground">name normalized</div>}{e.sha256 && <div className="font-mono text-[10px] text-muted-foreground">{e.sha256.slice(0, 12)}…</div>}</td>
                  <td className="max-w-[280px] px-2 py-1.5">{e.title ?? "—"}<div className="text-xs text-muted-foreground">{e.categoryPath.join(" › ")}</div></td>
                  <td className="px-2 py-1.5 text-xs tabular-nums">{e.sizeBytes != null ? `${Math.round(e.sizeBytes / 1024)} KB` : "—"}{e.pageCount != null ? ` · ${e.pageCount} p` : ""}</td>
                  <td className="px-2 py-1.5 text-xs">{e.extractionStatus === "NOT_APPLICABLE" ? "—" : e.extractionStatus.toLowerCase()}{e.extractionError && <div className="text-destructive">{e.extractionError}</div>}</td>
                  <td className={`px-2 py-1.5 text-xs ${ACTION_STYLE[e.proposedAction]}`}>
                    {ACTION_LABEL[e.proposedAction]}
                    {e.notes.map((n, i) => <div key={i} className="text-muted-foreground">{n}</div>)}
                    {e.validationErrors.map((n, i) => <div key={i} className="text-destructive">{n}</div>)}
                    {e.matchItemId && <div><Link href={`/knowledge-base/manage/items/${e.matchItemId}`} className="text-primary hover:underline">Existing item</Link></div>}
                    {e.proposedAction === "POTENTIAL_NEW_VERSION" && run.status === "PREVIEWED" && <label className="mt-1 flex items-center gap-1 text-foreground"><input type="checkbox" checked={confirmIds.has(e.id)} onChange={(ev) => setConfirmIds((s) => { const n = new Set(s); if (ev.target.checked) n.add(e.id); else n.delete(e.id); return n; })} />Import as new version</label>}
                  </td>
                  <td className="px-2 py-1.5 text-xs">{e.outcome === "PENDING" ? "—" : e.outcome.toLowerCase().replace("_", " ")}{e.outcomeMessage && <div className="text-muted-foreground">{e.outcomeMessage}</div>}{e.itemId && <div><Link href={`/knowledge-base/manage/items/${e.itemId}`} className="text-primary hover:underline">Open</Link></div>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return <div className="rounded-lg border bg-card p-3"><div className="text-xl font-semibold tabular-nums">{value}</div><div className="text-xs text-muted-foreground">{label}</div></div>;
}
