"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Loader2, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { KbSearchBox } from "@/components/knowledge-base/kb-search-box";
import { KbResultCard, kbFetch, type KbResult } from "@/components/knowledge-base/kb-shared";

type Category = { id: string; name: string; parentId: string | null; counts: { DOCUMENT: number; ARTICLE: number; FAQ: number } };
type SearchResponse = { results: KbResult[]; total: number; page: number; pageSize: number; usedFallback: boolean };

const SELECT = "h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring sm:w-auto";

function flatten(cats: Category[]): Array<Category & { depth: number }> {
  const out: Array<Category & { depth: number }> = [];
  const walk = (parent: string | null, depth: number) => {
    for (const c of cats.filter((x) => x.parentId === parent)) {
      out.push({ ...c, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function KbBrowseClient({ defaultType }: { defaultType?: "FAQ" }) {
  const router = useRouter();
  const sp = useSearchParams();
  const q = sp.get("q") ?? "";
  const categoryId = sp.get("categoryId") ?? "";
  const type = sp.get("type") ?? defaultType ?? "";
  const tag = sp.get("tag") ?? "";
  const sort = sp.get("sort") ?? "";
  const page = Number(sp.get("page") ?? "1") || 1;
  const [cats, setCats] = useState<Category[]>([]);
  const [data, setData] = useState<SearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  useEffect(() => {
    kbFetch<{ categories: Category[] }>("/api/knowledge-base/categories").then((d) => setCats(d.categories)).catch(() => setCats([]));
  }, []);

  useEffect(() => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ source: "kb", page: String(page), pageSize: "20" });
    if (q) params.set("q", q);
    if (categoryId) params.set("categoryId", categoryId);
    if (type) params.set("type", type);
    if (tag) params.set("tag", tag);
    if (sort) params.set("sort", sort);
    kbFetch<SearchResponse>(`/api/knowledge-base/search?${params}`)
      .then((d) => { if (my === seq.current) setData(d); })
      .catch((e) => { if (my === seq.current) setError(e.message); })
      .finally(() => { if (my === seq.current) setLoading(false); });
  }, [q, categoryId, type, tag, sort, page]);

  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(sp.toString());
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== "page") next.delete("page");
    router.replace(`?${next.toString()}`, { scroll: false });
  };
  const flat = useMemo(() => flatten(cats), [cats]);
  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const selectedCategory = cats.find((c) => c.id === categoryId);

  return (
    <div className="space-y-4">
      <KbSearchBox key={q} initial={q} action={defaultType === "FAQ" ? "/knowledge-base/faq" : "/knowledge-base/browse"} />
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <label className="sr-only" htmlFor="kb-filter-category">Category</label>
        <select id="kb-filter-category" className={SELECT} value={categoryId} onChange={(e) => setParam("categoryId", e.target.value)}>
          <option value="">All categories</option>
          {flat.map((c) => <option key={c.id} value={c.id}>{`${"  ".repeat(c.depth)}${c.name}`}</option>)}
        </select>
        {!defaultType && (
          <>
            <label className="sr-only" htmlFor="kb-filter-type">Content type</label>
            <select id="kb-filter-type" className={SELECT} value={type} onChange={(e) => setParam("type", e.target.value)}>
              <option value="">All types</option>
              <option value="DOCUMENT">Documents</option>
              <option value="ARTICLE">Articles</option>
              <option value="FAQ">FAQs</option>
            </select>
          </>
        )}
        <label className="sr-only" htmlFor="kb-filter-sort">Sort</label>
        <select id="kb-filter-sort" className={SELECT} value={sort} onChange={(e) => setParam("sort", e.target.value)}>
          <option value="">{q ? "Most relevant" : "Recently updated"}</option>
          {q && <option value="updated">Recently updated</option>}
          <option value="popular">Most popular</option>
          <option value="title">Title (A–Z)</option>
        </select>
        {tag && <Button variant="outline" size="sm" onClick={() => setParam("tag", "")}>Tag: {tag} ✕</Button>}
        {(categoryId || (type && !defaultType) || sort || tag) && <Button variant="ghost" size="sm" onClick={() => router.replace(q ? `?q=${encodeURIComponent(q)}` : "?")}>Clear filters</Button>}
      </div>

      <div className="flex items-center justify-between text-sm text-muted-foreground" aria-live="polite">
        <span data-testid="kb-result-count">
          {loading ? "Searching…" : data ? `${data.total} result${data.total === 1 ? "" : "s"}${selectedCategory ? ` in ${selectedCategory.name}` : ""}${q ? ` for “${q}”` : ""}` : ""}
        </span>
        {data?.usedFallback && !loading && <span>Showing close matches</span>}
      </div>

      {error ? (
        <p className="rounded-lg border border-destructive/40 p-4 text-sm text-destructive">The Knowledge Base search is unavailable right now ({error}). Please try again.</p>
      ) : loading && !data ? (
        <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>
      ) : data && data.results.length === 0 ? (
        <div className="rounded-lg border border-dashed p-10 text-center">
          <SearchX className="mx-auto mb-3 h-8 w-8 text-muted-foreground" aria-hidden />
          <p className="font-medium">No results</p>
          <p className="mt-1 text-sm text-muted-foreground">Try fewer or different words, or remove filters. You can always open a ticket.</p>
        </div>
      ) : (
        <div className={loading ? "space-y-3 opacity-60" : "space-y-3"}>{data?.results.map((r) => <KbResultCard key={r.id} r={r} />)}</div>
      )}

      {data && totalPages > 1 && (
        <nav className="flex items-center justify-center gap-2" aria-label="Pagination">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setParam("page", String(page - 1))}>Previous</Button>
          <span className="text-sm text-muted-foreground">Page {page} of {totalPages}</span>
          <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setParam("page", String(page + 1))}>Next</Button>
        </nav>
      )}
    </div>
  );
}
