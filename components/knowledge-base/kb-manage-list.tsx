"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KbStatusBadge, KbTypeBadge, kbFetch, type KbType } from "@/components/knowledge-base/kb-shared";

type Row = {
  id: string; type: KbType; status: string; title: string; categoryPath: string[]; owningDepartment: string | null; responsible: string | null;
  publishedVersionNumber: number | null; openVersion: { id: string; versionNumber: number; status: string; extractionStatus: string } | null;
  nextReviewAt: string | null; updatedAt: string; sourceOriginalName: string | null;
};
type ListResponse = { total: number; page: number; pageSize: number; items: Row[] };
const SELECT = "h-9 rounded-md border bg-background px-2 text-sm";
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) : "—");

export function KbManageList({ mine = false, canCreate }: { mine?: boolean; canCreate: boolean }) {
  const router = useRouter();
  const sp = useSearchParams();
  const [qInput, setQInput] = useState(sp.get("q") ?? "");
  const [data, setData] = useState<ListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const key = sp.toString();

  useEffect(() => {
    const my = ++seq.current;
    const params = new URLSearchParams(key);
    if (mine) params.set("mine", "1");
    setLoading(true);
    kbFetch<ListResponse>(`/api/knowledge-base/manage/items?${params}`)
      .then((d) => { if (my === seq.current) { setData(d); setError(null); } })
      .catch((e) => { if (my === seq.current) setError(e.message); })
      .finally(() => { if (my === seq.current) setLoading(false); });
  }, [key, mine]);

  const setParam = (k: string, v: string) => {
    const next = new URLSearchParams(sp.toString());
    if (v) next.set(k, v); else next.delete(k);
    if (k !== "page") next.delete("page");
    router.replace(`?${next}`, { scroll: false });
  };
  const page = data?.page ?? 1;
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
        <form className="flex gap-2 md:w-72" onSubmit={(e) => { e.preventDefault(); setParam("q", qInput.trim()); }}>
          <Input aria-label="Search by title" placeholder="Search by title" value={qInput} onChange={(e) => setQInput(e.target.value)} maxLength={200} />
        </form>
        <select aria-label="Status" className={SELECT} value={sp.get("status") ?? ""} onChange={(e) => setParam("status", e.target.value)}>
          <option value="">All statuses</option><option value="DRAFT">Draft</option><option value="IN_REVIEW">In review</option><option value="PUBLISHED">Published</option><option value="ARCHIVED">Archived</option>
        </select>
        <select aria-label="Type" className={SELECT} value={sp.get("type") ?? ""} onChange={(e) => setParam("type", e.target.value)}>
          <option value="">All types</option><option value="DOCUMENT">Documents</option><option value="ARTICLE">Articles</option><option value="FAQ">FAQs</option>
        </select>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={sp.get("reviewDue") === "1"} onChange={(e) => setParam("reviewDue", e.target.checked ? "1" : "")} />Review overdue</label>
        {canCreate && (
          <div className="flex gap-2 md:ml-auto">
            <Button asChild size="sm"><Link href="/knowledge-base/manage/items/new?type=DOCUMENT"><Plus className="mr-1 h-4 w-4" />Document</Link></Button>
            <Button asChild size="sm" variant="outline"><Link href="/knowledge-base/manage/items/new?type=ARTICLE"><Plus className="mr-1 h-4 w-4" />Article</Link></Button>
            <Button asChild size="sm" variant="outline"><Link href="/knowledge-base/manage/items/new?type=FAQ"><Plus className="mr-1 h-4 w-4" />FAQ</Link></Button>
          </div>
        )}
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[720px] text-sm" data-testid="kb-manage-table">
          <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
            <tr><th className="px-3 py-2">Title</th><th className="px-3 py-2">Type</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Category</th><th className="px-3 py-2">Versions</th><th className="px-3 py-2">Owner</th><th className="px-3 py-2">Updated</th></tr>
          </thead>
          <tbody className="divide-y">
            {loading && !data ? (
              <tr><td colSpan={7} className="py-8 text-center"><Loader2 className="inline h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading" /></td></tr>
            ) : data && data.items.length === 0 ? (
              <tr><td colSpan={7} className="py-8 text-center text-muted-foreground">{mine ? "You have no Knowledge Base items yet." : "No items match these filters."}</td></tr>
            ) : data?.items.map((r) => (
              <tr key={r.id} className={loading ? "opacity-60" : "hover:bg-muted/30"}>
                <td className="max-w-sm px-3 py-2"><Link href={`/knowledge-base/manage/items/${r.id}`} className="font-medium hover:underline break-words">{r.title || "(untitled)"}</Link>{r.sourceOriginalName && <div className="truncate text-xs text-muted-foreground" title={r.sourceOriginalName}>Imported: {r.sourceOriginalName}</div>}</td>
                <td className="px-3 py-2"><KbTypeBadge type={r.type} /></td>
                <td className="px-3 py-2"><KbStatusBadge status={r.status} /></td>
                <td className="px-3 py-2 text-muted-foreground">{r.categoryPath.join(" › ")}</td>
                <td className="px-3 py-2 text-xs">
                  {r.publishedVersionNumber ? <div>Published v{r.publishedVersionNumber}</div> : null}
                  {r.openVersion && <div className="text-amber-700 dark:text-amber-400">v{r.openVersion.versionNumber} {r.openVersion.status === "IN_REVIEW" ? "in review" : "draft"}{["FAILED", "EMPTY", "PENDING"].includes(r.openVersion.extractionStatus) ? ` · text ${r.openVersion.extractionStatus.toLowerCase()}` : ""}</div>}
                </td>
                <td className="px-3 py-2 text-xs text-muted-foreground">{r.owningDepartment ?? "—"}{r.responsible && <div>{r.responsible}</div>}</td>
                <td className="px-3 py-2 text-xs text-muted-foreground">{fmt(r.updatedAt)}{r.nextReviewAt && <div className={new Date(r.nextReviewAt) <= new Date() ? "text-destructive" : ""}>Review {fmt(r.nextReviewAt)}</div>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data && pages > 1 && (
        <nav className="flex items-center justify-center gap-2" aria-label="Pagination">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setParam("page", String(page - 1))}>Previous</Button>
          <span className="text-sm text-muted-foreground">Page {page} of {pages} · {data.total} items</span>
          <Button variant="outline" size="sm" disabled={page >= pages} onClick={() => setParam("page", String(page + 1))}>Next</Button>
        </nav>
      )}
    </div>
  );
}
