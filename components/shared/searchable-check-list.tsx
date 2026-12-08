"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { orderSelectedFirst, matchesSearch } from "@/lib/selection-order";

export interface CheckListItem {
  id: string;
  /** Primary display text (e.g. a user's name, else their email). */
  label: string;
  /** Secondary text shown on the right (e.g. Company · Department, "Your manager"). Searchable. */
  meta?: string | null;
  /** Additional searchable text that is not displayed (e.g. email). */
  searchText?: string | null;
  /** Optional leading icon. */
  icon?: ReactNode;
  /** Historical/inactive entity — still shown (and removable) when selected; never offered for new selection. */
  inactive?: boolean;
  disabled?: boolean;
  /** Short note shown next to the item's chip (e.g. "your manager"). */
  chipNote?: string | null;
}

/**
 * The ONE searchable checkbox-list selector used for every multi-select of
 * people / Departments / Business Units / entities (Owners, Members,
 * Audience, Responsible People, Assignees, Intermediate Approvers, …):
 *  - case-insensitive search over label, meta and searchText;
 *  - selected items FIRST (their original relative order kept), then the
 *    available ones (original order kept), with a visual separator;
 *  - a selected item that doesn't match the current search stays visible as
 *    a removable chip, so a search never hides or drops a selection;
 *  - inactive items are listed only once selected (removable, never newly
 *    selectable); an unticked item stays listed until the form closes so the
 *    removal can be undone; checkboxes, chips and `selected` stay in sync;
 *  - the option list is supplied by the caller (already authorized and
 *    server-scoped) — this component never widens it.
 */
export function SearchableCheckList({
  id,
  items,
  selected,
  onToggle,
  searchPlaceholder = "Search…",
  emptyText = "Nothing to select.",
  noMatchText,
  disabled,
  ariaDescribedBy,
  maxHeightClass = "max-h-48",
  limit = 200,
  testId,
  className,
  chips = "hidden-only",
  searchLabel,
}: {
  id?: string;
  items: CheckListItem[];
  selected: ReadonlySet<string> | readonly string[];
  onToggle: (id: string) => void;
  searchPlaceholder?: string;
  emptyText?: string;
  noMatchText?: (query: string) => string;
  disabled?: boolean;
  ariaDescribedBy?: string;
  maxHeightClass?: string;
  /** Rendering cap for very long lists — search narrows the full list. Selected (or unticked-this-session) items are never capped away. */
  limit?: number;
  testId?: string;
  className?: string;
  /** "always": every selection is also shown as a removable chip; "hidden-only" (default): only selections the current search hides. */
  chips?: "always" | "hidden-only";
  /** Accessible name of the search box (defaults to the placeholder text). */
  searchLabel?: string;
}) {
  const [search, setSearch] = useState("");
  const selectedSet = useMemo(() => (selected instanceof Set ? (selected as ReadonlySet<string>) : new Set(selected as readonly string[])), [selected]);
  // Anything selected at any point while this form is open stays listed (and
  // is never capped away) after being unticked, so an accidental removal can
  // be undone before saving. An inactive item is never offered to a list that
  // never had it selected.
  const everSelected = useRef(new Set<string>());
  for (const sid of selectedSet) everSelected.current.add(sid);
  const offered = useMemo(() => items.filter((i) => !i.inactive || selectedSet.has(i.id) || everSelected.current.has(i.id)), [items, selectedSet]);
  const matching = useMemo(() => offered.filter((i) => matchesSearch(search, [i.label, i.meta, i.searchText])), [offered, search]);
  const { selected: selectedRows, available } = useMemo(() => orderSelectedFirst(matching, (i) => selectedSet.has(i.id)), [matching, selectedSet]);
  const hiddenSelected = useMemo(() => offered.filter((i) => selectedSet.has(i.id) && !matching.includes(i)), [offered, matching, selectedSet]);
  const cap = Math.max(0, limit - selectedRows.length);
  const visibleAvailable = available.filter((i, idx) => idx < cap || everSelected.current.has(i.id));
  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const unknownSelected = Array.from(selectedSet).filter((sid) => !byId.has(sid));

  const row = (i: CheckListItem) => (
    <label
      key={i.id}
      className={cn("flex items-center justify-between gap-3 px-3 py-2 hover:bg-muted/50", disabled || i.disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer")}
      data-testid={testId ? `${testId}-option` : undefined}
      data-selected={selectedSet.has(i.id) ? "true" : undefined}
      data-inactive={i.inactive ? "true" : undefined}
    >
      <span className="flex min-w-0 items-center gap-3">
        <input
          type="checkbox"
          className="h-4 w-4 shrink-0 rounded"
          checked={selectedSet.has(i.id)}
          disabled={disabled || i.disabled}
          onChange={() => onToggle(i.id)}
        />
        {i.icon}
        <span className="truncate text-sm">
          {i.label}
          {i.inactive ? " (inactive)" : ""}
        </span>
      </span>
      {i.meta ? <span className="shrink-0 text-xs text-muted-foreground">{i.meta}</span> : null}
    </label>
  );

  return (
    <div className={cn("space-y-2", className)} data-testid={testId}>
      {(chips === "always" ? selectedSet.size > 0 : hiddenSelected.length > 0 || unknownSelected.length > 0) && (
        <div className="flex flex-wrap gap-1" aria-label={chips === "always" ? "Selected" : "Selected, not matching the search"}>
          {(chips === "always"
            ? Array.from(selectedSet).map((sid) => ({ id: sid, label: byId.get(sid)?.label ?? sid, meta: byId.get(sid)?.chipNote }))
            : [...hiddenSelected.map((i) => ({ id: i.id, label: i.label, meta: undefined as string | null | undefined })), ...unknownSelected.map((sid) => ({ id: sid, label: sid, meta: undefined as string | null | undefined }))]
          ).map((c) => (
            <span key={c.id} className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-xs" data-testid={testId ? `${testId}-chip` : undefined}>
              {c.label}
              {chips === "always" && c.meta ? <span className="text-muted-foreground">({c.meta})</span> : null}
              <button type="button" aria-label={`Remove ${c.label}`} className="rounded-full text-muted-foreground hover:text-foreground" disabled={disabled} onClick={() => onToggle(c.id)}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <Input
        placeholder={searchPlaceholder}
        aria-label={searchLabel ?? searchPlaceholder.replace(/…|\.\.\.$/, "")}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        // A search box filters the list — Enter here must never submit the
        // enclosing <form> (implicit submission). Selection stays on the
        // checkboxes (click / Space); the form's own submit button and Enter
        // in its regular fields are unaffected.
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
        className="h-8 text-sm"
        disabled={disabled}
      />
      {offered.length === 0 ? (
        <p className="rounded-md border px-3 py-2 text-xs text-muted-foreground">{emptyText}</p>
      ) : (
        <div id={id} role="group" aria-describedby={ariaDescribedBy} className={cn("overflow-y-auto rounded-md border", maxHeightClass)}>
          {selectedRows.length > 0 && (
            <>
              <p className="bg-muted/40 px-3 py-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Selected ({selectedSet.size})</p>
              <div className="divide-y">{selectedRows.map(row)}</div>
            </>
          )}
          {visibleAvailable.length > 0 && (
            <>
              {selectedRows.length > 0 && <p className="border-t bg-muted/40 px-3 py-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Available</p>}
              <div className="divide-y">{visibleAvailable.map(row)}</div>
            </>
          )}
          {available.length > visibleAvailable.length && (
            <p className="border-t px-3 py-2 text-xs text-muted-foreground">{available.length - visibleAvailable.length} more — refine the search to see them.</p>
          )}
          {matching.length === 0 && <p className="px-3 py-2 text-xs text-muted-foreground">{noMatchText ? noMatchText(search) : `Nothing matches "${search}".`}</p>}
        </div>
      )}
    </div>
  );
}
