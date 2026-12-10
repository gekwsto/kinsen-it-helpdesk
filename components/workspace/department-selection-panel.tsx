"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Building2, Check, Loader2, Search, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { matchesSearch } from "@/lib/selection-order";
import { cn } from "@/lib/utils";

export interface DepartmentChoice {
  id: string;
  name: string;
  companyId: string | null;
  companyName: string | null;
}

const ALL_COMPANIES = "__all_companies__";
const NO_COMPANY = "__no_company__";
const NO_COMPANY_LABEL = "No company";

interface DepartmentSelectionPanelProps {
  choices: DepartmentChoice[];
  /** True while the complete list is still loading. */
  loading?: boolean;
  /** Disables selection/continue (e.g. while the workspace switch is in flight). */
  busy?: boolean;
  onContinue: (departmentId: string) => void;
  title?: string;
  description?: string;
}

/**
 * Compact, centered single-department picker: searchable (department AND
 * company name), filterable by company, grouped by company and sorted
 * alphabetically inside each group. Selection is always by department id —
 * two "IT" departments in different companies are distinct options showing
 * their company. Implements the WAI-ARIA listbox pattern: the list is one
 * tab stop; ArrowUp/ArrowDown/Home/End move the active option, Enter/Space
 * select it, and Enter on the already-selected option continues. ArrowDown
 * from the search box moves into the list.
 *
 * Purely presentational: `choices` must already be the caller's authorized
 * set; the chosen id is re-validated server-side by whatever onContinue does.
 */
export function DepartmentSelectionPanel({
  choices,
  loading = false,
  busy = false,
  onContinue,
  title = "Choose a department",
  description = "You have access to multiple departments. Pick one to continue.",
}: DepartmentSelectionPanelProps) {
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const searchId = `${baseId}-search`;
  const [query, setQuery] = useState("");
  const [company, setCompany] = useState<string>(ALL_COMPANIES);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const companies = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const c of choices) byKey.set(c.companyId ?? NO_COMPANY, c.companyName ?? NO_COMPANY_LABEL);
    return [...byKey.entries()]
      .map(([key, label]) => ({ key, label }))
      .sort((a, b) => (a.key === NO_COMPANY ? 1 : b.key === NO_COMPANY ? -1 : a.label.localeCompare(b.label, "el", { sensitivity: "base" })));
  }, [choices]);

  const groups = useMemo(() => {
    const filtered = choices.filter(
      (c) => (company === ALL_COMPANIES || (c.companyId ?? NO_COMPANY) === company) && matchesSearch(query, [c.name, c.companyName])
    );
    const byCompany = new Map<string, { key: string; label: string; items: DepartmentChoice[] }>();
    for (const c of filtered) {
      const key = c.companyId ?? NO_COMPANY;
      if (!byCompany.has(key)) byCompany.set(key, { key, label: c.companyName ?? NO_COMPANY_LABEL, items: [] });
      byCompany.get(key)!.items.push(c);
    }
    const list = [...byCompany.values()];
    for (const g of list) g.items.sort((a, b) => a.name.localeCompare(b.name, "el", { sensitivity: "base" }));
    return list.sort((a, b) => (a.key === NO_COMPANY ? 1 : b.key === NO_COMPANY ? -1 : a.label.localeCompare(b.label, "el", { sensitivity: "base" })));
  }, [choices, company, query]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  // A selection that is no longer visible (search/filter changed) is cleared,
  // so Continue can never act on a department the user can't see.
  useEffect(() => {
    if (selectedId && !flat.some((c) => c.id === selectedId)) setSelectedId(null);
    if (activeId && !flat.some((c) => c.id === activeId)) setActiveId(flat[0]?.id ?? null);
  }, [flat, selectedId, activeId]);

  useEffect(() => {
    if (!activeId) return;
    const el = document.getElementById(`${baseId}-opt-${activeId}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeId, baseId]);

  const selected = selectedId ? choices.find((c) => c.id === selectedId) ?? null : null;
  const canContinue = !!selected && !busy && !loading;

  const moveActive = (delta: number | "first" | "last") => {
    if (flat.length === 0) return;
    const index = activeId ? flat.findIndex((c) => c.id === activeId) : -1;
    let next: number;
    if (delta === "first") next = 0;
    else if (delta === "last") next = flat.length - 1;
    else next = index === -1 ? (delta > 0 ? 0 : flat.length - 1) : Math.min(flat.length - 1, Math.max(0, index + delta));
    setActiveId(flat[next].id);
  };

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        moveActive(1);
        break;
      case "ArrowUp":
        e.preventDefault();
        moveActive(-1);
        break;
      case "Home":
        e.preventDefault();
        moveActive("first");
        break;
      case "End":
        e.preventDefault();
        moveActive("last");
        break;
      case " ":
      case "Enter": {
        e.preventDefault();
        if (!activeId || busy) break;
        if (e.key === "Enter" && activeId === selectedId && canContinue) onContinue(activeId);
        else setSelectedId(activeId);
        break;
      }
    }
  };

  return (
    <div className="flex min-h-[60vh] items-center justify-center px-4 py-8">
      <section
        aria-labelledby={`${baseId}-title`}
        className="w-full max-w-lg rounded-xl border bg-card text-card-foreground shadow-sm"
        data-testid="department-selection-panel"
      >
        <header className="flex items-start gap-3 border-b px-5 py-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
            <Building2 className="h-5 w-5 text-primary" aria-hidden />
          </div>
          <div className="min-w-0">
            <h1 id={`${baseId}-title`} className="text-lg font-semibold leading-tight">
              {title}
            </h1>
            <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>
          </div>
        </header>

        <div className="space-y-3 px-5 pt-4">
          <div className="grid gap-3 sm:grid-cols-[1fr_minmax(0,11rem)]">
            <div className="relative">
              <Label htmlFor={searchId} className="sr-only">
                Search departments or companies
              </Label>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                id={searchId}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" && flat.length > 0) {
                    e.preventDefault();
                    if (!activeId) setActiveId(flat[0].id);
                    listRef.current?.focus();
                  }
                }}
                placeholder="Search department or company…"
                className="pl-8"
                autoComplete="off"
                aria-controls={listboxId}
                data-testid="department-search"
              />
            </div>
            <div>
              <Label htmlFor={`${baseId}-company`} className="sr-only">
                Filter by company
              </Label>
              <Select value={company} onValueChange={setCompany} disabled={loading || companies.length === 0}>
                <SelectTrigger id={`${baseId}-company`} aria-label="Filter by company" data-testid="company-filter">
                  <SelectValue placeholder="All Companies" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_COMPANIES}>All Companies</SelectItem>
                  {companies.map((c) => (
                    <SelectItem key={c.key} value={c.key}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <div
            ref={listRef}
            id={listboxId}
            role="listbox"
            tabIndex={flat.length > 0 ? 0 : -1}
            aria-label="Departments"
            aria-activedescendant={activeId ? `${baseId}-opt-${activeId}` : undefined}
            aria-busy={loading || undefined}
            onKeyDown={onListKeyDown}
            onFocus={() => {
              if (!activeId && flat.length > 0) setActiveId(selectedId ?? flat[0].id);
            }}
            className="max-h-[min(22rem,50vh)] overflow-y-auto rounded-lg border bg-background focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
            data-testid="department-listbox"
          >
            {loading ? (
              <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground" role="status">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading departments…
              </div>
            ) : flat.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-muted-foreground" role="status" data-testid="department-empty">
                <SearchX className="h-6 w-6" aria-hidden />
                <p>No departments match your search.</p>
                {(query || company !== ALL_COMPANIES) && (
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    className="h-auto p-0"
                    onClick={() => {
                      setQuery("");
                      setCompany(ALL_COMPANIES);
                    }}
                  >
                    Clear search and filter
                  </Button>
                )}
              </div>
            ) : (
              groups.map((g) => (
                <div key={g.key} role="group" aria-labelledby={`${baseId}-grp-${g.key}`}>
                  <div
                    id={`${baseId}-grp-${g.key}`}
                    className="sticky top-0 z-10 border-b bg-muted/80 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground backdrop-blur"
                  >
                    {g.label}
                  </div>
                  {g.items.map((c) => {
                    const isSelected = c.id === selectedId;
                    const isActive = c.id === activeId;
                    return (
                      <div
                        key={c.id}
                        id={`${baseId}-opt-${c.id}`}
                        role="option"
                        aria-selected={isSelected}
                        data-department-id={c.id}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          if (busy) return;
                          setSelectedId(c.id);
                          setActiveId(c.id);
                          listRef.current?.focus();
                        }}
                        onDoubleClick={() => !busy && onContinue(c.id)}
                        className={cn(
                          "flex cursor-pointer items-center gap-3 border-b px-3 py-2.5 text-sm last:border-b-0",
                          isActive && "bg-accent",
                          isSelected && "bg-primary/10"
                        )}
                      >
                        <span
                          className={cn(
                            "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                            isSelected ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40"
                          )}
                          aria-hidden
                        >
                          {isSelected && <Check className="h-3 w-3" />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{c.name}</span>
                          {c.companyName && <span className="block truncate text-xs text-muted-foreground">{c.companyName}</span>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ))
            )}
          </div>
          <p className="text-xs text-muted-foreground" aria-live="polite" data-testid="department-count">
            {loading ? "" : `${flat.length} of ${choices.length} department${choices.length === 1 ? "" : "s"}`}
          </p>
        </div>

        <footer className="flex flex-col-reverse gap-2 border-t px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="min-h-5 truncate text-sm text-muted-foreground" aria-live="polite" data-testid="department-selected-summary">
            {selected ? (
              <>
                Selected: <span className="font-medium text-foreground">{selected.name}</span>
                {selected.companyName ? <span> · {selected.companyName}</span> : null}
              </>
            ) : (
              "No department selected"
            )}
          </p>
          <Button type="button" onClick={() => selected && onContinue(selected.id)} disabled={!canContinue} data-testid="department-continue">
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
            Continue
          </Button>
        </footer>
      </section>
    </div>
  );
}
