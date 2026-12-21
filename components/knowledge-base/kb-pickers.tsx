"use client";

import { useEffect, useState } from "react";
import { kbFetch } from "@/components/knowledge-base/kb-shared";

export type KbCategoryOption = { id: string; name: string; parentId: string | null; isActive: boolean; sortOrder: number };
export const KB_SELECT = "h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring";

export function useKbManageCategories() {
  const [cats, setCats] = useState<KbCategoryOption[]>([]);
  useEffect(() => { kbFetch<{ categories: KbCategoryOption[] }>("/api/knowledge-base/manage/categories").then((d) => setCats(d.categories)).catch(() => setCats([])); }, []);
  return cats;
}

export function flattenCategories<T extends { id: string; parentId: string | null; name: string }>(cats: T[]): Array<T & { depth: number; path: string }> {
  const out: Array<T & { depth: number; path: string }> = [];
  const walk = (parent: string | null, depth: number, prefix: string) => {
    for (const c of cats.filter((x) => x.parentId === parent)) {
      const path = prefix ? `${prefix} › ${c.name}` : c.name;
      out.push({ ...c, depth, path });
      walk(c.id, depth + 1, path);
    }
  };
  walk(null, 0, "");
  return out;
}

export function KbCategorySelect({ value, onChange, id, includeInactive = false, allowEmpty, emptyLabel = "Select a category" }: { value: string; onChange: (v: string) => void; id?: string; includeInactive?: boolean; allowEmpty?: boolean; emptyLabel?: string }) {
  const cats = useKbManageCategories();
  const flat = flattenCategories(cats).filter((c) => includeInactive || c.isActive || c.id === value);
  return (
    <select id={id} className={KB_SELECT} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="" disabled={!allowEmpty}>{emptyLabel}</option>
      {flat.map((c) => <option key={c.id} value={c.id}>{`${"  ".repeat(c.depth)}${c.name}${c.isActive ? "" : " (inactive)"}`}</option>)}
    </select>
  );
}

type PickerData = { users: Array<{ id: string; name: string | null; email: string }>; departments: Array<{ id: string; label: string }> };

export function useKbDepartments() {
  const [deps, setDeps] = useState<PickerData["departments"]>([]);
  useEffect(() => { kbFetch<PickerData>("/api/knowledge-base/manage/users").then((d) => setDeps(d.departments)).catch(() => setDeps([])); }, []);
  return deps;
}

/** Searchable active-user picker (server-side search, 25 results). */
export function KbUserPicker({ value, onChange, id }: { value: { id: string; label: string } | null; onChange: (v: { id: string; label: string } | null) => void; id?: string }) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [users, setUsers] = useState<PickerData["users"]>([]);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => {
      kbFetch<PickerData>(`/api/knowledge-base/manage/users?q=${encodeURIComponent(q)}`).then((d) => setUsers(d.users)).catch(() => setUsers([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, open]);
  return (
    <div className="relative">
      <input
        id={id}
        className={KB_SELECT}
        placeholder="Search people…"
        value={open ? q : value?.label ?? ""}
        onFocus={() => { setOpen(true); setQ(""); }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={(e) => setQ(e.target.value)}
        autoComplete="off"
      />
      {open && (
        <ul className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border bg-popover shadow" role="listbox">
          <li><button type="button" className="w-full px-3 py-1.5 text-left text-sm text-muted-foreground hover:bg-muted" onMouseDown={() => onChange(null)}>No responsible user</button></li>
          {users.map((u) => (
            <li key={u.id}><button type="button" className="w-full px-3 py-1.5 text-left text-sm hover:bg-muted" onMouseDown={() => onChange({ id: u.id, label: u.name ?? u.email })}>{u.name ?? u.email}<span className="ml-2 text-xs text-muted-foreground">{u.email}</span></button></li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function parseList(s: string): string[] {
  return [...new Set(s.split(",").map((x) => x.trim()).filter(Boolean))];
}

export type TicketCategoryOption = { id: string; name: string; isActive: boolean; departmentId: string; departmentName: string; companyId: string | null; companyName: string | null; label: string };

export function useTicketCategoryOptions() {
  const [opts, setOpts] = useState<TicketCategoryOption[]>([]);
  useEffect(() => { kbFetch<{ ticketCategories: TicketCategoryOption[] }>("/api/knowledge-base/manage/ticket-categories").then((d) => setOpts(d.ticketCategories)).catch(() => setOpts([])); }, []);
  return opts;
}

/** Searchable multi-select over active Ticket Categories, labelled "Category · Department · Company". */
export function TicketCategoryMultiPicker({ options, selected, onChange, id }: { options: TicketCategoryOption[]; selected: string[]; onChange: (ids: string[]) => void; id?: string }) {
  const [q, setQ] = useState("");
  const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const nq = norm(q.trim());
  const shown = options.filter((o) => !nq || norm(o.label).includes(nq)).slice(0, 200);
  const toggle = (tid: string) => onChange(selected.includes(tid) ? selected.filter((x) => x !== tid) : [...selected, tid]);
  return (
    <div className="rounded-md border" data-testid="kb-ticket-category-picker">
      <input id={id} className="w-full border-b bg-transparent px-3 py-2 text-sm focus:outline-none" placeholder="Search ticket categories, departments or companies…" value={q} onChange={(e) => setQ(e.target.value)} />
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1 border-b p-2">
          {selected.map((sid) => { const o = options.find((x) => x.id === sid); return (
            <button key={sid} type="button" onClick={() => toggle(sid)} className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary hover:bg-primary/20">{o?.label ?? sid} ✕</button>
          ); })}
        </div>
      )}
      <ul className="max-h-56 overflow-y-auto py-1">
        {shown.length === 0 ? <li className="px-3 py-1.5 text-sm text-muted-foreground">No matching ticket categories.</li> : shown.map((o) => (
          <li key={o.id}><label className="flex cursor-pointer items-center gap-2 px-3 py-1 text-sm hover:bg-muted"><input type="checkbox" checked={selected.includes(o.id)} onChange={() => toggle(o.id)} />{o.label}</label></li>
        ))}
      </ul>
    </div>
  );
}

export type KbItemOption = { id: string; title: string; type: string; status: string };

/** Searches items the user can manage (drafts included) by title. */
export function KbItemSearch({ onPick, excludeIds = [], placeholder = "Search Knowledge Base items by title…", publishedOnly = false }: { onPick: (o: KbItemOption) => void; excludeIds?: string[]; placeholder?: string; publishedOnly?: boolean }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<KbItemOption[]>([]);
  useEffect(() => {
    if (!q.trim()) { setRows([]); return; }
    const t = setTimeout(() => {
      kbFetch<{ items: KbItemOption[] }>(`/api/knowledge-base/manage/items?pageSize=15&q=${encodeURIComponent(q.trim())}${publishedOnly ? "&status=PUBLISHED" : ""}`).then((d) => setRows(d.items)).catch(() => setRows([]));
    }, 250);
    return () => clearTimeout(t);
  }, [q, publishedOnly]);
  return (
    <div className="relative">
      <input className={KB_SELECT} placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} aria-label={placeholder} />
      {rows.length > 0 && (
        <ul className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border bg-popover shadow">
          {rows.filter((r) => !excludeIds.includes(r.id)).map((r) => (
            <li key={r.id}><button type="button" className="w-full px-3 py-1.5 text-left text-sm hover:bg-muted" onClick={() => { onPick(r); setQ(""); setRows([]); }}>{r.title}<span className="ml-2 text-xs text-muted-foreground">{r.type.toLowerCase()} · {r.status.toLowerCase().replace("_", " ")}</span></button></li>
          ))}
        </ul>
      )}
    </div>
  );
}
