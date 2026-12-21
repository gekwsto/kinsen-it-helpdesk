"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { kbFetch } from "@/components/knowledge-base/kb-shared";
import { flattenCategories, KB_SELECT } from "@/components/knowledge-base/kb-pickers";

type Cat = { id: string; name: string; description: string | null; parentId: string | null; sortOrder: number; isActive: boolean; icon: string | null; itemCount: number; childCount: number };
type Syn = { id: string; term: string; synonyms: string[] };

export function KbCategoriesAdmin() {
  const [cats, setCats] = useState<Cat[] | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [edit, setEdit] = useState<Partial<Cat> | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => kbFetch<{ categories: Cat[]; canManage: boolean }>("/api/knowledge-base/manage/categories").then((d) => { setCats(d.categories); setCanManage(d.canManage); }).catch((e) => toast.error(e.message)), []);
  useEffect(() => { load(); }, [load]);

  const call = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast.success(ok); setEdit(null); await load(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => {
    if (!edit) return;
    const body = { name: edit.name ?? "", description: edit.description || null, parentId: edit.parentId || null, isActive: edit.isActive ?? true, ...(edit.sortOrder !== undefined ? { sortOrder: edit.sortOrder } : {}) };
    return call(() => edit.id ? kbFetch(`/api/knowledge-base/manage/categories/${edit.id}`, { method: "PATCH", body: JSON.stringify(body) }) : kbFetch("/api/knowledge-base/manage/categories", { method: "POST", body: JSON.stringify(body) }), edit.id ? "Category saved" : "Category created");
  };
  const move = (c: Cat, dir: -1 | 1) => {
    const siblings = (cats ?? []).filter((x) => x.parentId === c.parentId).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
    const idx = siblings.findIndex((x) => x.id === c.id);
    const other = siblings[idx + dir];
    if (!other) return;
    // Re-number the sibling group so the swap is always visible even when sortOrders collide.
    const reordered = [...siblings];
    reordered.splice(idx, 1);
    reordered.splice(idx + dir, 0, c);
    call(async () => {
      for (let i = 0; i < reordered.length; i++) {
        if (reordered[i].sortOrder !== i * 10) await kbFetch(`/api/knowledge-base/manage/categories/${reordered[i].id}`, { method: "PATCH", body: JSON.stringify({ sortOrder: i * 10 }) });
      }
    }, "Order updated");
  };

  if (!cats) return <div className="flex justify-center py-10"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>;
  const flat = flattenCategories([...cats].sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)));
  const descendants = (id: string): Set<string> => { const s = new Set<string>([id]); let grew = true; while (grew) { grew = false; for (const c of cats) if (c.parentId && s.has(c.parentId) && !s.has(c.id)) { s.add(c.id); grew = true; } } return s; };

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold">Categories</h2>
          {canManage && <Button size="sm" onClick={() => setEdit({ name: "", isActive: true, parentId: null })}><Plus className="mr-1 h-4 w-4" />New category</Button>}
        </div>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[640px] text-sm" data-testid="kb-categories-table">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground"><tr><th className="px-3 py-2">Name</th><th className="px-3 py-2">Items</th><th className="px-3 py-2">Status</th><th className="px-3 py-2 text-right">Actions</th></tr></thead>
            <tbody className="divide-y">
              {flat.length === 0 ? <tr><td colSpan={4} className="py-6 text-center text-muted-foreground">No categories yet.</td></tr> : flat.map((c) => (
                <tr key={c.id}>
                  <td className="px-3 py-2" style={{ paddingLeft: 12 + c.depth * 20 }}><span className="font-medium">{c.name}</span>{c.description && <div className="text-xs text-muted-foreground">{c.description}</div>}</td>
                  <td className="px-3 py-2 tabular-nums">{c.itemCount}{c.childCount > 0 && <span className="text-xs text-muted-foreground"> · {c.childCount} sub</span>}</td>
                  <td className="px-3 py-2">{c.isActive ? "Active" : <span className="text-muted-foreground">Inactive</span>}</td>
                  <td className="px-3 py-2 text-right">
                    {canManage && (
                      <div className="inline-flex gap-1">
                        <Button size="icon" variant="ghost" aria-label={`Move ${c.name} up`} disabled={busy} onClick={() => move(c, -1)}><ArrowUp className="h-4 w-4" /></Button>
                        <Button size="icon" variant="ghost" aria-label={`Move ${c.name} down`} disabled={busy} onClick={() => move(c, 1)}><ArrowDown className="h-4 w-4" /></Button>
                        <Button size="icon" variant="ghost" aria-label={`Edit ${c.name}`} onClick={() => setEdit(c)}><Pencil className="h-4 w-4" /></Button>
                        <Button size="icon" variant="ghost" aria-label={`Delete ${c.name}`} disabled={busy || c.itemCount > 0 || c.childCount > 0} title={c.itemCount > 0 || c.childCount > 0 ? "Categories with items or sub-categories cannot be deleted — deactivate instead." : "Delete"}
                          onClick={() => call(() => kbFetch(`/api/knowledge-base/manage/categories/${c.id}`, { method: "DELETE" }), "Category deleted")}><Trash2 className="h-4 w-4" /></Button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted-foreground">Inactive categories are hidden from browsing; their published items remain searchable. Renaming never changes item links.</p>
      </section>

      <SynonymsAdmin canManage={canManage} />

      <Dialog open={!!edit} onOpenChange={(o) => !o && setEdit(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>{edit?.id ? "Edit category" : "New category"}</DialogTitle></DialogHeader>
          {edit && (
            <div className="space-y-3">
              <div className="space-y-1"><Label htmlFor="kbc-name">Name</Label><Input id="kbc-name" value={edit.name ?? ""} onChange={(e) => setEdit({ ...edit, name: e.target.value })} maxLength={120} /></div>
              <div className="space-y-1"><Label htmlFor="kbc-desc">Description</Label><Textarea id="kbc-desc" rows={2} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} maxLength={2000} /></div>
              <div className="space-y-1">
                <Label htmlFor="kbc-parent">Parent category</Label>
                <select id="kbc-parent" className={KB_SELECT} value={edit.parentId ?? ""} onChange={(e) => setEdit({ ...edit, parentId: e.target.value || null })}>
                  <option value="">None (top level)</option>
                  {flat.filter((c) => !edit.id || !descendants(edit.id).has(c.id)).map((c) => <option key={c.id} value={c.id}>{`${"  ".repeat(c.depth)}${c.name}`}</option>)}
                </select>
              </div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={edit.isActive ?? true} onChange={(e) => setEdit({ ...edit, isActive: e.target.checked })} />Active</label>
            </div>
          )}
          <DialogFooter><Button variant="outline" onClick={() => setEdit(null)}>Cancel</Button><Button onClick={save} disabled={busy || !edit?.name?.trim()}>Save</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function SynonymsAdmin({ canManage }: { canManage: boolean }) {
  const [rows, setRows] = useState<Syn[]>([]);
  const [term, setTerm] = useState("");
  const [syns, setSyns] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => kbFetch<{ synonyms: Syn[] }>("/api/knowledge-base/manage/synonyms").then((d) => setRows(d.synonyms)).catch(() => setRows([])), []);
  useEffect(() => { load(); }, [load]);
  const call = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); toast.success(ok); setTerm(""); setSyns(""); setEditing(null); await load(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  const list = syns.split(",").map((s) => s.trim()).filter(Boolean);
  return (
    <section className="space-y-3" data-testid="kb-synonyms">
      <h2 className="text-lg font-semibold">Search synonyms</h2>
      <p className="text-sm text-muted-foreground">Explicit equivalent terms (e.g. “D365” = “Dynamics 365”). A search for any term in a group also finds the others. There is no automatic translation.</p>
      {canManage && (
        <form className="grid gap-2 sm:grid-cols-[200px_1fr_auto]" onSubmit={(e) => { e.preventDefault(); call(() => kbFetch(editing ? `/api/knowledge-base/manage/synonyms/${editing}` : "/api/knowledge-base/manage/synonyms", { method: editing ? "PATCH" : "POST", body: JSON.stringify({ term, synonyms: list }) }), "Synonyms saved"); }}>
          <Input aria-label="Term" placeholder="Term" value={term} onChange={(e) => setTerm(e.target.value)} maxLength={80} />
          <Input aria-label="Synonyms" placeholder="Synonyms, comma separated" value={syns} onChange={(e) => setSyns(e.target.value)} />
          <div className="flex gap-2"><Button type="submit" disabled={busy || !term.trim() || list.length === 0}>{editing ? "Update" : "Add"}</Button>{editing && <Button type="button" variant="ghost" onClick={() => { setEditing(null); setTerm(""); setSyns(""); }}>Cancel</Button>}</div>
        </form>
      )}
      <ul className="divide-y rounded-lg border text-sm">
        {rows.length === 0 ? <li className="px-3 py-2 text-muted-foreground">No synonym groups.</li> : rows.map((r) => (
          <li key={r.id} className="flex items-center justify-between gap-2 px-3 py-2">
            <span><b>{r.term}</b> = {r.synonyms.join(", ")}</span>
            {canManage && <span className="flex gap-1">
              <Button size="icon" variant="ghost" aria-label={`Edit ${r.term}`} onClick={() => { setEditing(r.id); setTerm(r.term); setSyns(r.synonyms.join(", ")); }}><Pencil className="h-4 w-4" /></Button>
              <Button size="icon" variant="ghost" aria-label={`Delete ${r.term}`} disabled={busy} onClick={() => call(() => kbFetch(`/api/knowledge-base/manage/synonyms/${r.id}`, { method: "DELETE" }), "Synonym group deleted")}><Trash2 className="h-4 w-4" /></Button>
            </span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
