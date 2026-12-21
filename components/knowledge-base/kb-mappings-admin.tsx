"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { KbStatusBadge, kbFetch } from "@/components/knowledge-base/kb-shared";
import { flattenCategories, KbItemSearch, KB_SELECT, TicketCategoryMultiPicker, useKbManageCategories, useTicketCategoryOptions, type KbItemOption } from "@/components/knowledge-base/kb-pickers";

type Direct = { itemId: string; ticketCategoryId: string; itemTitle: string; itemType: string; itemStatus: string; ticketCategoryLabel: string; ticketCategoryActive: boolean };
type CatLevel = { categoryId: string; categoryName: string; ticketCategoryId: string; ticketCategoryLabel: string; ticketCategoryActive: boolean; includeSubcategories: boolean; inheritedPublishedItems: number };

export function KbMappingsAdmin({ canMapGlobal }: { canMapGlobal: boolean }) {
  const tcs = useTicketCategoryOptions();
  const cats = useKbManageCategories();
  const flatCats = useMemo(() => flattenCategories(cats), [cats]);
  const [f, setF] = useState({ companyId: "", departmentId: "", ticketCategoryId: "", categoryId: "" });
  const [data, setData] = useState<{ direct: Direct[]; categoryLevel: CatLevel[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [selDirect, setSelDirect] = useState<Set<string>>(new Set());
  const [selCat, setSelCat] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  // Bulk add state
  const [addTcs, setAddTcs] = useState<string[]>([]);
  const [mode, setMode] = useState<"items" | "categories">("items");
  const [addItems, setAddItems] = useState<KbItemOption[]>([]);
  const [addCats, setAddCats] = useState<string[]>([]);
  const [includeSub, setIncludeSub] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    const p = new URLSearchParams(Object.entries(f).filter(([, v]) => v));
    return kbFetch<{ direct: Direct[]; categoryLevel: CatLevel[] }>(`/api/knowledge-base/manage/mappings?${p}`)
      .then((d) => { setData(d); setSelDirect(new Set()); setSelCat(new Set()); })
      .catch((e) => toast.error(e.message))
      .finally(() => setLoading(false));
  }, [f]);
  useEffect(() => { load(); }, [load]);

  const companies = useMemo(() => [...new Map(tcs.filter((t) => t.companyId).map((t) => [t.companyId!, t.companyName ?? ""])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [tcs]);
  const departments = useMemo(() => [...new Map(tcs.filter((t) => !f.companyId || t.companyId === f.companyId).map((t) => [t.departmentId, `${t.departmentName}${t.companyName ? ` · ${t.companyName}` : ""}`])).entries()].sort((a, b) => a[1].localeCompare(b[1])), [tcs, f.companyId]);
  const tcFiltered = tcs.filter((t) => (!f.companyId || t.companyId === f.companyId) && (!f.departmentId || t.departmentId === f.departmentId));

  const run = async (body: unknown, ok: string) => {
    setBusy(true);
    try { const r = await kbFetch<{ created?: number; upserted?: number; removed?: number }>("/api/knowledge-base/manage/mappings", { method: "POST", body: JSON.stringify(body) }); toast.success(`${ok}${r.created !== undefined ? ` (${r.created} new)` : r.upserted !== undefined ? ` (${r.upserted})` : r.removed !== undefined ? ` (${r.removed})` : ""}`); await load(); return true; } catch (e) { toast.error((e as Error).message); return false; } finally { setBusy(false); }
  };
  const addNow = async () => {
    const ok = mode === "items"
      ? await run({ op: "addItem", itemIds: addItems.map((i) => i.id), ticketCategoryIds: addTcs }, "Associations added")
      : await run({ op: "addCategory", categoryIds: addCats, ticketCategoryIds: addTcs, includeSubcategories: includeSub }, "Category associations added");
    if (ok) { setAddItems([]); setAddCats([]); }
  };
  const key = (a: string, b: string) => `${a}|${b}`;

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted-foreground">Associations connect Knowledge Base content to existing Ticket Categories so it is suggested when tickets are created. They influence ranking only — published content stays visible to everyone. Nothing is associated automatically.</p>

      <section className="space-y-3 rounded-lg border p-4" data-testid="kb-bulk-map">
        <h2 className="font-semibold">Add associations</h2>
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-1.5"><Label>1. Ticket Categories</Label><TicketCategoryMultiPicker options={tcFiltered} selected={addTcs} onChange={setAddTcs} /></div>
          <div className="space-y-2">
            <Label>2. Knowledge Base content</Label>
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-1.5"><input type="radio" checked={mode === "items"} onChange={() => setMode("items")} />Individual items</label>
              <label className={`flex items-center gap-1.5 ${canMapGlobal ? "" : "opacity-50"}`} title={canMapGlobal ? "" : "Category-level associations need a global mapping permission"}><input type="radio" disabled={!canMapGlobal} checked={mode === "categories"} onChange={() => setMode("categories")} />Whole categories</label>
            </div>
            {mode === "items" ? (
              <>
                <KbItemSearch excludeIds={addItems.map((i) => i.id)} onPick={(o) => setAddItems((s) => [...s, o])} placeholder="Search documents, articles or FAQs…" />
                <div className="flex flex-wrap gap-1">{addItems.map((i) => <button key={i.id} type="button" onClick={() => setAddItems((s) => s.filter((x) => x.id !== i.id))} className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">{i.title} ✕</button>)}</div>
              </>
            ) : (
              <>
                <div className="max-h-56 overflow-y-auto rounded-md border py-1">
                  {flatCats.map((c) => (
                    <label key={c.id} className="flex items-center gap-2 px-3 py-1 text-sm hover:bg-muted" style={{ paddingLeft: 12 + c.depth * 16 }}>
                      <input type="checkbox" checked={addCats.includes(c.id)} onChange={(e) => setAddCats((s) => e.target.checked ? [...s, c.id] : s.filter((x) => x !== c.id))} />{c.name}{!c.isActive && <span className="text-xs text-muted-foreground">(inactive)</span>}
                    </label>
                  ))}
                </div>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={includeSub} onChange={(e) => setIncludeSub(e.target.checked)} />Include sub-categories</label>
              </>
            )}
          </div>
        </div>
        <Button disabled={busy || addTcs.length === 0 || (mode === "items" ? addItems.length === 0 : addCats.length === 0)} onClick={addNow}>Associate</Button>
      </section>

      <section className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <select aria-label="Company" className={KB_SELECT} value={f.companyId} onChange={(e) => setF({ ...f, companyId: e.target.value, departmentId: "", ticketCategoryId: "" })}>
            <option value="">All companies</option>{companies.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </select>
          <select aria-label="Department" className={KB_SELECT} value={f.departmentId} onChange={(e) => setF({ ...f, departmentId: e.target.value, ticketCategoryId: "" })}>
            <option value="">All departments</option>{departments.map(([id, n]) => <option key={id} value={id}>{n}</option>)}
          </select>
          <select aria-label="Ticket category" className={KB_SELECT} value={f.ticketCategoryId} onChange={(e) => setF({ ...f, ticketCategoryId: e.target.value })}>
            <option value="">All ticket categories</option>{tcFiltered.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
          <select aria-label="Knowledge Base category" className={KB_SELECT} value={f.categoryId} onChange={(e) => setF({ ...f, categoryId: e.target.value })}>
            <option value="">All KB categories</option>{flatCats.map((c) => <option key={c.id} value={c.id}>{`${"  ".repeat(c.depth)}${c.name}`}</option>)}
          </select>
        </div>
        {loading && !data ? <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading" /> : data && (
          <div className="grid gap-6 xl:grid-cols-2">
            <div className="space-y-2">
              <div className="flex items-center justify-between"><h3 className="font-semibold">Category-level ({data.categoryLevel.length})</h3>
                <Button size="sm" variant="outline" disabled={busy || selCat.size === 0} onClick={() => run({ op: "removeCategory", pairs: [...selCat].map((k) => { const [categoryId, ticketCategoryId] = k.split("|"); return { categoryId, ticketCategoryId }; }) }, "Removed")}>Remove selected</Button></div>
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full min-w-[480px] text-sm" data-testid="kb-category-mappings">
                  <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground"><tr><th className="w-8 px-2 py-2" /><th className="px-2 py-2">KB category</th><th className="px-2 py-2">Ticket category</th><th className="px-2 py-2">Inherited items</th></tr></thead>
                  <tbody className="divide-y">
                    {data.categoryLevel.length === 0 ? <tr><td colSpan={4} className="py-4 text-center text-muted-foreground">None.</td></tr> : data.categoryLevel.map((m) => { const k = key(m.categoryId, m.ticketCategoryId); return (
                      <tr key={k}>
                        <td className="px-2 py-1.5"><input type="checkbox" aria-label="Select" disabled={!canMapGlobal} checked={selCat.has(k)} onChange={(e) => setSelCat((s) => { const n = new Set(s); if (e.target.checked) n.add(k); else n.delete(k); return n; })} /></td>
                        <td className="px-2 py-1.5">{m.categoryName}{m.includeSubcategories && <div className="text-xs text-muted-foreground">incl. sub-categories</div>}</td>
                        <td className="px-2 py-1.5">{m.ticketCategoryLabel}{!m.ticketCategoryActive && <span className="ml-1 text-xs text-muted-foreground">(inactive)</span>}</td>
                        <td className="px-2 py-1.5 tabular-nums">{m.inheritedPublishedItems} published</td>
                      </tr>); })}
                  </tbody>
                </table>
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between"><h3 className="font-semibold">Direct ({data.direct.length})</h3>
                <Button size="sm" variant="outline" disabled={busy || selDirect.size === 0} onClick={() => run({ op: "removeItem", pairs: [...selDirect].map((k) => { const [itemId, ticketCategoryId] = k.split("|"); return { itemId, ticketCategoryId }; }) }, "Removed")}>Remove selected</Button></div>
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full min-w-[480px] text-sm" data-testid="kb-direct-mappings">
                  <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground"><tr><th className="w-8 px-2 py-2" /><th className="px-2 py-2">Item</th><th className="px-2 py-2">Ticket category</th></tr></thead>
                  <tbody className="divide-y">
                    {data.direct.length === 0 ? <tr><td colSpan={3} className="py-4 text-center text-muted-foreground">None.</td></tr> : data.direct.map((m) => { const k = key(m.itemId, m.ticketCategoryId); return (
                      <tr key={k}>
                        <td className="px-2 py-1.5"><input type="checkbox" aria-label="Select" checked={selDirect.has(k)} onChange={(e) => setSelDirect((s) => { const n = new Set(s); if (e.target.checked) n.add(k); else n.delete(k); return n; })} /></td>
                        <td className="px-2 py-1.5"><Link href={`/knowledge-base/manage/items/${m.itemId}`} className="hover:underline">{m.itemTitle}</Link> <KbStatusBadge status={m.itemStatus} /></td>
                        <td className="px-2 py-1.5">{m.ticketCategoryLabel}{!m.ticketCategoryActive && <span className="ml-1 text-xs text-muted-foreground">(inactive)</span>}</td>
                      </tr>); })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
