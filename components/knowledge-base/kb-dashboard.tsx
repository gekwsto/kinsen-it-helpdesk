"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { FileText, Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { kbFetch } from "@/components/knowledge-base/kb-shared";

type Stats = {
  total: number;
  counts: Record<string, number>;
  pendingExtraction: number;
  extractionIssues: Array<{ id: string; title: string; extractionStatus: string; extractionError: string | null; itemId: string; versionNumber: number }>;
  reviewDue: Array<{ id: string; title: string; nextReviewAt: string | null; responsible: string | null }>;
  inReview: Array<{ id: string; title: string; itemId: string; submittedAt: string | null }>;
  recent: Array<{ id: string; action: string; entityType: string; itemId: string | null; createdAt: string; actor: string | null }>;
};
type Caps = { create: { global: boolean; departmentIds: string[] } };

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");

export function KbDashboard() {
  const [data, setData] = useState<{ stats: Stats; capabilities: Caps } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { kbFetch<{ stats: Stats; capabilities: Caps }>("/api/knowledge-base/manage/dashboard").then(setData).catch((e) => setError(e.message)); }, []);
  if (error) return <p className="text-destructive">{error}</p>;
  if (!data) return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>;
  const s = data.stats;
  const canCreate = data.capabilities.create.global || data.capabilities.create.departmentIds.length > 0;
  const tiles: Array<[string, number, string]> = [
    ["Total items", s.total, "/knowledge-base/manage/items"],
    ["Published", s.counts.PUBLISHED, "/knowledge-base/manage/items?status=PUBLISHED"],
    ["Drafts", s.counts.DRAFT, "/knowledge-base/manage/items?status=DRAFT"],
    ["In review", s.counts.IN_REVIEW, "/knowledge-base/manage/items?status=IN_REVIEW"],
    ["Archived", s.counts.ARCHIVED, "/knowledge-base/manage/items?status=ARCHIVED"],
    ["Pending extraction", s.pendingExtraction, "/knowledge-base/manage/items"],
    ["Extraction problems", s.extractionIssues.length, "#extraction"],
    ["Review overdue", s.reviewDue.length, "/knowledge-base/manage/items?reviewDue=1"],
  ];
  return (
    <div className="space-y-6" data-testid="kb-dashboard">
      {canCreate && (
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm"><Link href="/knowledge-base/manage/items/new?type=DOCUMENT"><Plus className="mr-1 h-4 w-4" />New Document</Link></Button>
          <Button asChild size="sm" variant="outline"><Link href="/knowledge-base/manage/items/new?type=ARTICLE"><Plus className="mr-1 h-4 w-4" />New Article</Link></Button>
          <Button asChild size="sm" variant="outline"><Link href="/knowledge-base/manage/items/new?type=FAQ"><Plus className="mr-1 h-4 w-4" />New FAQ</Link></Button>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {tiles.map(([label, n, href]) => (
          <Link key={label} href={href} className="rounded-lg border bg-card p-4 hover:shadow-sm">
            <div className="text-2xl font-semibold tabular-nums">{n}</div>
            <div className="text-sm text-muted-foreground">{label}</div>
          </Link>
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Waiting for review">
          {s.inReview.length === 0 ? <Empty /> : s.inReview.map((v) => <Row key={v.id} href={`/knowledge-base/manage/items/${v.itemId}`} title={v.title} meta={`Submitted ${fmt(v.submittedAt)}`} />)}
        </Panel>
        <Panel title="Review overdue">
          {s.reviewDue.length === 0 ? <Empty /> : s.reviewDue.map((v) => <Row key={v.id} href={`/knowledge-base/manage/items/${v.id}`} title={v.title} meta={`Due ${fmt(v.nextReviewAt)}${v.responsible ? ` · ${v.responsible}` : ""}`} />)}
        </Panel>
        <Panel title="Extraction problems" id="extraction">
          {s.extractionIssues.length === 0 ? <Empty /> : s.extractionIssues.map((v) => <Row key={v.id} href={`/knowledge-base/manage/items/${v.itemId}`} title={`${v.title} (v${v.versionNumber})`} meta={`${v.extractionStatus}${v.extractionError ? ` — ${v.extractionError}` : ""}`} />)}
        </Panel>
        <Panel title="Recent activity">
          {s.recent.length === 0 ? <Empty /> : s.recent.map((a) => <Row key={a.id} href={a.itemId ? `/knowledge-base/manage/items/${a.itemId}` : undefined} title={a.action.replace(/_/g, " ").toLowerCase()} meta={`${a.actor ?? "System"} · ${fmt(a.createdAt)}`} />)}
        </Panel>
      </div>
    </div>
  );
}

function Panel({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return <section id={id} className="rounded-lg border"><h2 className="border-b px-4 py-2 text-sm font-semibold">{title}</h2><div className="max-h-80 divide-y overflow-y-auto">{children}</div></section>;
}
function Empty() { return <p className="px-4 py-3 text-sm text-muted-foreground">Nothing here.</p>; }
function Row({ href, title, meta }: { href?: string; title: string; meta: string }) {
  const inner = <><div className="flex items-center gap-2 text-sm font-medium"><FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden /><span className="truncate">{title}</span></div><div className="ml-6 text-xs text-muted-foreground">{meta}</div></>;
  return href ? <Link href={href} className="block px-4 py-2 hover:bg-muted/50">{inner}</Link> : <div className="px-4 py-2">{inner}</div>;
}
