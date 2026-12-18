"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { kbFetch } from "@/components/knowledge-base/kb-shared";

type ItemRow = { itemId: string; title: string; type: string; value: number };
type Fb = { itemId: string; title: string; up: number; down: number; ratio: number };
type Search = { queryKey: string; searches: number; zeroResults: number };
type Report = {
  days: number; totals: Record<string, number>;
  mostViewed: ItemRow[]; mostDownloaded: ItemRow[]; mostUsedInTickets: ItemRow[]; selfResolved: ItemRow[];
  mostHelpful: Fb[]; leastHelpful: Fb[]; topSearches: Search[]; zeroResultSearches: Search[];
  coverage: Array<{ id: string; name: string; department: string; company: string | null; direct: number; viaCategory: number }>;
};

export function KbAnalytics() {
  const [days, setDays] = useState(90);
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setR(null); kbFetch<Report>(`/api/knowledge-base/manage/analytics?days=${days}`).then(setR).catch((e) => setError(e.message)); }, [days]);
  if (error) return <p className="text-destructive">{error}</p>;
  const uncovered = r?.coverage.filter((c) => c.direct + c.viaCategory === 0) ?? [];
  return (
    <div className="space-y-6" data-testid="kb-analytics">
      <div className="flex flex-wrap items-center gap-3">
        <select aria-label="Period" className="h-9 rounded-md border bg-background px-2 text-sm" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={30}>Last 30 days</option><option value={90}>Last 90 days</option><option value={365}>Last 365 days</option>
        </select>
        <p className="text-xs text-muted-foreground">Counts are activity totals. Views are not evidence that a ticket was avoided; “self-service resolutions” count only explicit “This solved my issue” confirmations. Search terms are stored normalized and without user identity, for 180 days.</p>
      </div>
      {!r ? <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /> : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[["Views", "views"], ["Unique daily viewers", "uniqueViews"], ["PDF downloads", "downloads"], ["Suggestion impressions", "impressions"], ["Suggestion clicks", "clicks"], ["Ticket links", "ticketLinks"], ["Inserted in replies", "replyInserts"], ["Self-service resolutions (confirmed)", "selfResolved"]].map(([l, k]) => (
              <div key={k} className="rounded-lg border bg-card p-3"><div className="text-xl font-semibold tabular-nums">{r.totals[k] ?? 0}</div><div className="text-xs text-muted-foreground">{l}</div></div>
            ))}
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <ItemTable title="Most viewed" rows={r.mostViewed} unit="views" />
            <ItemTable title="Most downloaded" rows={r.mostDownloaded} unit="downloads" />
            <ItemTable title="Most used in ticket handling" rows={r.mostUsedInTickets} unit="links + reply inserts" />
            <ItemTable title="Confirmed self-service resolutions" rows={r.selfResolved} unit="confirmations" />
            <FbTable title="Most helpful (≥3 responses)" rows={r.mostHelpful} />
            <FbTable title="Least helpful (≥3 responses)" rows={r.leastHelpful} />
            <SearchTable title="Most searched terms" rows={r.topSearches} />
            <SearchTable title="Searches without results" rows={r.zeroResultSearches} />
          </div>
          <section className="rounded-lg border">
            <h3 className="border-b px-4 py-2 text-sm font-semibold">Coverage by Ticket Category — {uncovered.length} of {r.coverage.length} active categories have no published content</h3>
            <div className="max-h-96 overflow-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead className="sticky top-0 bg-muted text-left text-xs uppercase text-muted-foreground"><tr><th className="px-3 py-2">Ticket category</th><th className="px-3 py-2">Direct</th><th className="px-3 py-2">Via KB category</th></tr></thead>
                <tbody className="divide-y">
                  {[...r.coverage].sort((a, b) => a.direct + a.viaCategory - (b.direct + b.viaCategory)).map((c) => (
                    <tr key={c.id} className={c.direct + c.viaCategory === 0 ? "text-destructive" : ""}><td className="px-3 py-1.5">{[c.name, c.department, c.company].filter(Boolean).join(" · ")}</td><td className="px-3 py-1.5 tabular-nums">{c.direct}</td><td className="px-3 py-1.5 tabular-nums">{c.viaCategory}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function Box({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="rounded-lg border"><h3 className="border-b px-4 py-2 text-sm font-semibold">{title}</h3><div className="divide-y text-sm">{children}</div></section>;
}
const None = () => <p className="px-4 py-2 text-muted-foreground">No data for this period.</p>;
function ItemTable({ title, rows, unit }: { title: string; rows: ItemRow[]; unit: string }) {
  return <Box title={title}>{rows.length === 0 ? <None /> : rows.map((x) => <div key={x.itemId} className="flex justify-between gap-2 px-4 py-1.5"><Link href={`/knowledge-base/manage/items/${x.itemId}`} className="truncate hover:underline">{x.title}</Link><span className="shrink-0 tabular-nums text-muted-foreground" title={unit}>{x.value}</span></div>)}</Box>;
}
function FbTable({ title, rows }: { title: string; rows: Fb[] }) {
  return <Box title={title}>{rows.length === 0 ? <None /> : rows.map((x) => <div key={x.itemId} className="flex justify-between gap-2 px-4 py-1.5"><Link href={`/knowledge-base/manage/items/${x.itemId}`} className="truncate hover:underline">{x.title}</Link><span className="shrink-0 tabular-nums text-muted-foreground">{Math.round(x.ratio * 100)}% · {x.up}👍 {x.down}👎</span></div>)}</Box>;
}
function SearchTable({ title, rows }: { title: string; rows: Search[] }) {
  return <Box title={title}>{rows.length === 0 ? <None /> : rows.map((x) => <div key={x.queryKey} className="flex justify-between gap-2 px-4 py-1.5"><span className="truncate">{x.queryKey}</span><span className="shrink-0 tabular-nums text-muted-foreground">{x.searches} searches{x.zeroResults ? ` · ${x.zeroResults} empty` : ""}</span></div>)}</Box>;
}
