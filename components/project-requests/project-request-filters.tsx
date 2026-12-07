"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Check, ChevronsUpDown, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { matchesSearch } from "@/lib/selection-order";

const STATUS_LABEL: Record<string, string> = {
  PENDING_INTERMEDIATE_APPROVAL: "Pending Intermediate Approval",
  PENDING_APPROVAL: "Pending Final Approval",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  IMPORTED: "Imported",
};

const FILTER_KEYS = ["companyId", "departmentId", "status", "requesterId", "approverId"] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

interface UserOption {
  id: string;
  name: string | null;
  email: string;
}

export interface ProjectRequestFiltersProps {
  /** Options already scoped server-side to the current tab's authorized records. */
  companies: { id: string; name: string }[];
  departments: { id: string; name: string; companyId: string | null; companyName: string | null; isActive: boolean }[];
  statuses: string[];
  requesters: UserOption[];
  approvers: UserOption[];
  /** The active (server-sanitized) selections. */
  values: Partial<Record<FilterKey, string>>;
}

interface FilterOption {
  value: string;
  label: string;
}

/**
 * Searchable single-choice dropdown with an "All" entry. Self-contained
 * (this app has no shared combobox primitive); options are exactly what the
 * server passed — the component never widens them.
 */
function SearchableFilterSelect({ id, label, allLabel, value, options, onChange }: { id: string; label: string; allLabel: string; value?: string; options: FilterOption[]; onChange: (v: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    setTimeout(() => searchRef.current?.focus(), 0);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const selected = options.find((o) => o.value === value);
  const visible = useMemo(() => options.filter((o) => matchesSearch(query, [o.label])), [options, query]);
  const choose = (v: string | null) => {
    setOpen(false);
    setQuery("");
    if ((v ?? undefined) !== value) onChange(v);
  };
  return (
    <div className="space-y-1 min-w-0" ref={ref}>
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <div className="relative">
        <button
          id={id}
          type="button"
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={label}
          onClick={() => setOpen((o) => !o)}
          className="flex h-9 w-full items-center justify-between gap-2 rounded-md border bg-background px-3 text-sm"
        >
          <span className={cn("truncate", !selected && "text-muted-foreground")}>{selected?.label ?? allLabel}</span>
          <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
        {open && (
          <div className="absolute z-50 mt-1 w-full min-w-[14rem] rounded-md border bg-popover p-1 shadow-md">
            <div className="flex items-center gap-1.5 border-b px-2 pb-1">
              <Search className="h-3.5 w-3.5 text-muted-foreground" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Search ${label.toLowerCase()}…`}
                aria-label={`Search ${label.toLowerCase()}`}
                className="h-8 w-full bg-transparent text-sm outline-none"
              />
            </div>
            <ul role="listbox" className="max-h-60 overflow-y-auto py-1">
              {!query && (
                <li role="option" aria-selected={!value} tabIndex={0} className="flex cursor-pointer items-center justify-between rounded px-2 py-1.5 text-sm hover:bg-muted" onClick={() => choose(null)} onKeyDown={(e) => e.key === "Enter" && choose(null)}>
                  <span>{allLabel}</span>
                  {!value && <Check className="h-3.5 w-3.5 text-primary" />}
                </li>
              )}
              {visible.length === 0 && query && <li className="px-2 py-1.5 text-xs text-muted-foreground">No matches.</li>}
              {visible.map((o) => (
                <li
                  key={o.value}
                  role="option"
                  aria-selected={o.value === value}
                  tabIndex={0}
                  className="flex cursor-pointer items-center justify-between gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted"
                  onClick={() => choose(o.value)}
                  onKeyDown={(e) => e.key === "Enter" && choose(o.value)}
                >
                  <span className="min-w-0 truncate">{o.label}</span>
                  {o.value === value && <Check className="h-3.5 w-3.5 shrink-0 text-primary" />}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The ONE filter bar for every Project Requests tab and every user.
 * URL-driven: a change updates the query string (keeping the tab, dropping
 * the page) and the server page re-queries — the server re-derives the
 * tab's authorized scope and options and re-validates every value, so these
 * filters can only ever narrow what the user may already see.
 */
export function ProjectRequestFilters({ companies, departments, statuses, requesters, approvers, values }: ProjectRequestFiltersProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const push = (patch: Partial<Record<FilterKey, string | null>>) => {
    const params = new URLSearchParams(searchParams.toString());
    params.delete("page"); // a filter change always starts again at page 1
    for (const [k, v] of Object.entries(patch)) {
      if (v) params.set(k, v);
      else params.delete(k);
    }
    router.push(`${pathname}?${params.toString()}`);
  };

  const visibleDepartments = values.companyId ? departments.filter((d) => d.companyId === values.companyId) : departments;
  const deptLabel = (d: ProjectRequestFiltersProps["departments"][number]) => `${d.name}${d.companyName ? ` · ${d.companyName}` : ""}${d.isActive ? "" : " (inactive)"}`;
  // Same label the previous Administrator filter used: the name, or the email only when there is no name.
  const userLabel = (u: UserOption) => u.name ?? u.email;
  const anyActive = FILTER_KEYS.some((k) => !!values[k]);

  return (
    <div className="rounded-lg border p-3 space-y-3" data-testid="project-request-filters">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Filters</p>
        {anyActive && (
          <Button variant="ghost" size="sm" onClick={() => push({ companyId: null, departmentId: null, status: null, requesterId: null, approverId: null })}>
            Clear filters
          </Button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <SearchableFilterSelect
          id="pr-filter-company"
          label="Company"
          allLabel="All companies"
          value={values.companyId}
          options={companies.map((c) => ({ value: c.id, label: c.name }))}
          onChange={(v) =>
            // A Department of another Company would contradict the new Company — clear it.
            push({ companyId: v, departmentId: v && values.departmentId && departments.find((d) => d.id === values.departmentId)?.companyId !== v ? null : values.departmentId ?? null })
          }
        />
        <SearchableFilterSelect
          id="pr-filter-department"
          label="Department"
          allLabel="All departments"
          value={values.departmentId}
          options={visibleDepartments.map((d) => ({ value: d.id, label: deptLabel(d) }))}
          onChange={(v) => push({ departmentId: v })}
        />
        <SearchableFilterSelect id="pr-filter-status" label="Status" allLabel="All statuses" value={values.status} options={statuses.map((s) => ({ value: s, label: STATUS_LABEL[s] ?? s }))} onChange={(v) => push({ status: v })} />
        <SearchableFilterSelect id="pr-filter-requester" label="Requester" allLabel="All requesters" value={values.requesterId} options={requesters.map((u) => ({ value: u.id, label: userLabel(u) }))} onChange={(v) => push({ requesterId: v })} />
        <SearchableFilterSelect id="pr-filter-approver" label="Approver" allLabel="All approvers" value={values.approverId} options={approvers.map((u) => ({ value: u.id, label: userLabel(u) }))} onChange={(v) => push({ approverId: v })} />
      </div>
    </div>
  );
}
