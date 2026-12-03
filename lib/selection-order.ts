/**
 * Shared selection-UX rules used by every selector (Radix Select wrapper,
 * WorkspaceCombobox, WorkspaceMultiSelect, SearchableCheckList, …):
 *  - selected options first, then available ones — the caller's original
 *    (intended) order is preserved WITHIN each group (stable partition);
 *  - case-insensitive search across any of an option's display fields.
 * Pure functions: presentation only, never persisted ordering.
 */
export function orderSelectedFirst<T>(items: readonly T[], isSelected: (item: T) => boolean): { selected: T[]; available: T[]; ordered: T[] } {
  const selected: T[] = [];
  const available: T[] = [];
  for (const item of items) (isSelected(item) ? selected : available).push(item);
  return { selected, available, ordered: [...selected, ...available] };
}

/** Case-insensitive "contains" across the given fields; an empty / whitespace query matches everything. */
export function matchesSearch(query: string, fields: readonly (string | null | undefined)[]): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => !!f && f.toLowerCase().includes(q));
}
