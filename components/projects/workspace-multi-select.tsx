"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronsUpDown, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { matchesSearch, orderSelectedFirst } from "@/lib/selection-order";
import { useHydrated } from "@/hooks/use-hydrated";

export interface WorkspaceMultiSelectOption {
  id: string;
  name: string;
  /** Shown after the name when another option has the same name (same-named Departments in different Companies). */
  companyName?: string | null;
  /** An existing association to a since-deactivated Department — kept, labelled, never newly selectable. */
  inactive?: boolean;
}

interface WorkspaceMultiSelectProps {
  id?: string;
  options: WorkspaceMultiSelectOption[];
  value: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  /** Ids that must stay selected (e.g. a Workspace still referenced by Activities) — their remove button is disabled with this reason. */
  lockedIds?: Record<string, string>;
  "aria-describedby"?: string;
  invalid?: boolean;
  /** Always label options as "Department · Company" (default: only when two Departments share a name). */
  alwaysShowCompany?: boolean;
}

/**
 * "Implemented by" — searchable multi-select of implementing Departments
 * (implementation Workspaces). Same self-contained combobox pattern as
 * WorkspaceCombobox (no shared command primitive in this app). Selected
 * Departments are shown as removable badges; same-named Departments are
 * disambiguated by Company. The candidate list is server-resolved and
 * permission-scoped by the caller; this component never decides eligibility.
 */
export function WorkspaceMultiSelect({ id, options, value, onChange, disabled, placeholder = "Select departments", lockedIds = {}, invalid, alwaysShowCompany = false, ...rest }: WorkspaceMultiSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const hydrated = useHydrated();

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const o of options) counts.set(o.name.trim().toLowerCase(), (counts.get(o.name.trim().toLowerCase()) ?? 0) + 1);
    return counts;
  }, [options]);
  const label = (o: WorkspaceMultiSelectOption) =>
    (alwaysShowCompany || (duplicateNames.get(o.name.trim().toLowerCase()) ?? 0) > 1) && o.companyName ? `${o.name} · ${o.companyName}` : o.name;
  const byId = useMemo(() => new Map(options.map((o) => [o.id, o])), [options]);
  // Selected options FIRST (their given order), then the available ones —
  // shared rule (lib/selection-order.ts); search over name and Company.
  const filtered = useMemo(() => {
    const matching = options.filter((o) => (!o.inactive || value.includes(o.id)) && matchesSearch(query, [o.name, o.companyName, label(o)]));
    return orderSelectedFirst(matching, (o) => value.includes(o.id)).ordered;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options, query, value, duplicateNames, alwaysShowCompany]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    // Escape closes only this dropdown — never an enclosing dialog (e.g. the
    // Project Request admin edit dialog). Radix dialogs listen for Escape on
    // the document in the CAPTURE phase, so it is intercepted one level
    // earlier, on window (capture), while the dropdown is open.
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onEscape, true);
    setTimeout(() => searchRef.current?.focus(), 0);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onEscape, true);
    };
  }, [open]);

  const toggle = (optionId: string) => {
    if (value.includes(optionId)) {
      if (lockedIds[optionId]) return;
      onChange(value.filter((v) => v !== optionId));
    } else {
      onChange([...value, optionId]);
    }
  };

  return (
    <div ref={containerRef} className="relative" data-testid={id ? `${id}-multiselect` : undefined} data-hydrated={hydrated ? "true" : undefined}>
      {/* The whole field opens the dropdown (same as the single-select
          Department combobox); a chip's remove (×) button only removes. */}
      <div
        className={cn(
          "flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border bg-background px-2 py-1 text-sm",
          !disabled && "cursor-pointer",
          invalid && "border-destructive",
          disabled && "opacity-50"
        )}
        onClick={(e) => {
          if (disabled) return;
          if ((e.target as HTMLElement).closest("[data-chip-remove]")) return;
          setOpen((o) => !o);
        }}
      >
        {value.length === 0 && <span className="px-1 text-muted-foreground">{placeholder}</span>}
        {value.map((v) => {
          const o = byId.get(v);
          const lockReason = lockedIds[v];
          return (
            <span key={v} className="inline-flex max-w-full items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-xs" data-testid="workspace-chip" title={lockReason ?? undefined}>
              <span className="truncate">{o ? label(o) : v}{o?.inactive ? " (inactive)" : ""}</span>
              <button
                type="button"
                aria-label={`Remove ${o ? label(o) : v}`}
                data-chip-remove
                className="rounded-full text-muted-foreground hover:text-foreground disabled:opacity-40"
                onClick={() => toggle(v)}
                disabled={disabled || !!lockReason}
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          );
        })}
        <button
          id={id}
          type="button"
          className="ml-auto inline-flex h-7 items-center gap-1 rounded px-1 text-xs text-muted-foreground hover:text-foreground"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-invalid={invalid || undefined}
          aria-describedby={rest["aria-describedby"]}
        >
          <span className="sr-only">{value.length ? "Add or remove departments" : placeholder}</span>
          <ChevronsUpDown className="h-3.5 w-3.5" />
        </button>
      </div>
      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-md border bg-popover p-1 shadow-md">
          <div className="flex items-center gap-1.5 border-b px-2 pb-1">
            <Search className="h-3.5 w-3.5 text-muted-foreground" />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search departments…"
              className="h-8 w-full bg-transparent text-sm outline-none"
              aria-label="Search departments"
              onKeyDown={(e) => {
                if (e.key === "Escape") setOpen(false);
                // Never submit the enclosing <form> from the search box.
                if (e.key === "Enter") e.preventDefault();
              }}
            />
          </div>
          <ul role="listbox" aria-multiselectable="true" className="max-h-60 overflow-y-auto py-1">
            {filtered.length === 0 && <li className="px-2 py-1.5 text-xs text-muted-foreground">{options.length === 0 ? "No departments available." : "No departments match your search."}</li>}
            {filtered.map((o) => {
              const selected = value.includes(o.id);
              return (
                <li
                  key={o.id}
                  role="option"
                  aria-selected={selected}
                  tabIndex={0}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted"
                  onClick={() => toggle(o.id)}
                  onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), toggle(o.id))}
                  data-testid="workspace-option"
                >
                  <span className="min-w-0 truncate">{label(o)}{o.inactive ? " (inactive)" : ""}</span>
                  {selected && <Check className="h-3.5 w-3.5 flex-shrink-0 text-primary" />}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
