/**
 * Pure helpers for the Gantt "position at Today" behaviour
 * (components/gantt/gantt-chart.tsx), shared by Project Gantt and Activity
 * Gantt. Kept free of React/DOM so the rules are unit-testable
 * (scripts/test-gantt-today-position.ts).
 *
 * Dates here follow the chart's own date-only convention: every calendar
 * day is represented as a LOCAL Date at 12:00 (see dateOnlyAsLocalDate in
 * lib/date-only.ts), so day arithmetic never crosses a DST/zone boundary.
 */
import { dateOnlyAsLocalDate } from "@/lib/date-only";

export interface ExplicitDateRange {
  /** Raw `?from=` value (date-only, e.g. "2026-01-31"); absent/invalid = open start. */
  from?: string | null;
  /** Raw `?to=` value (date-only); absent/invalid = open end. */
  to?: string | null;
}

export interface ResolvedDateRange {
  from: Date | null;
  to: Date | null;
}

/** A local-noon day for a `?from=`/`?to=` value, or null when absent/unparseable. */
export function parseRangeBound(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return dateOnlyAsLocalDate(d);
}

export function resolveExplicitRange(range: ExplicitDateRange | null | undefined): ResolvedDateRange {
  return { from: parseRangeBound(range?.from), to: parseRangeBound(range?.to) };
}

/** Same calendar day as a local-noon day value (time of day ignored). */
function localNoon(day: Date): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12, 0, 0, 0);
}

/** True when an explicit range is set AND today's calendar day falls outside it. */
export function rangeExcludesDay(day: Date, range: ResolvedDateRange): boolean {
  const t = localNoon(day).getTime();
  if (range.from && t < range.from.getTime()) return true;
  if (range.to && t > range.to.getTime()) return true;
  return false;
}

/**
 * The day the chart should be positioned at: today when no explicit range
 * excludes it; otherwise the range edge nearest to today (the explicit
 * range is respected — today is never forced into a range that excludes it).
 */
export function autoPositionDay(today: Date, range: ResolvedDateRange): Date {
  const t = localNoon(today);
  if (range.from && t.getTime() < range.from.getTime()) return range.from;
  if (range.to && t.getTime() > range.to.getTime()) return range.to;
  return t;
}

/**
 * scrollLeft that centres `targetPx` (an offset from the timeline's start)
 * within the VISIBLE timeline area — the scroll container's width minus the
 * sticky left panel — clamped to the scrollable range so a target near
 * either end of a short timeline is reached without overshooting.
 */
export function centeredScrollLeft(targetPx: number, clientWidth: number, leftPanelWidth: number, scrollWidth: number): number {
  const visible = Math.max(0, clientWidth - leftPanelWidth);
  const ideal = targetPx - visible / 2;
  const max = Math.max(0, scrollWidth - clientWidth);
  return Math.min(max, Math.max(0, ideal));
}

/** Index of the first row whose bottom edge is below `y` (rowTops has a trailing total-height sentinel). */
export function firstRowAtOrAfter(rowTops: number[], y: number): number {
  const rowCount = Math.max(0, rowTops.length - 1);
  let lo = 0;
  let hi = rowCount;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rowTops[mid + 1] <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface RowAnchor {
  key: string;
  /** Pixels the viewport top sits below that row's top edge. */
  offset: number;
}

/** The row at the top of the viewport, used to keep the user's place when the row set changes. */
export function captureRowAnchor(rowKeys: string[], rowTops: number[], scrollTop: number): RowAnchor | null {
  if (rowKeys.length === 0) return null;
  const idx = Math.min(firstRowAtOrAfter(rowTops, scrollTop), rowKeys.length - 1);
  return { key: rowKeys[idx], offset: Math.max(0, scrollTop - rowTops[idx]) };
}

/**
 * scrollTop that puts the anchored row back at the top of the viewport in a
 * NEW row set, or null when that record is no longer listed (the caller
 * then keeps the current scrollTop, which the browser clamps to the new
 * content height). A record that moved between the scheduled section
 * ("<id>") and the Unscheduled section ("u-<id>") is still matched.
 */
export function restoreRowAnchor(anchor: RowAnchor | null, rowKeys: string[], rowTops: number[]): number | null {
  if (!anchor) return null;
  const alt = anchor.key.startsWith("u-") ? anchor.key.slice(2) : `u-${anchor.key}`;
  let idx = rowKeys.indexOf(anchor.key);
  if (idx < 0) idx = rowKeys.indexOf(alt);
  if (idx < 0) return null;
  const rowHeight = rowTops[idx + 1] - rowTops[idx];
  return rowTops[idx] + Math.min(anchor.offset, Math.max(0, rowHeight - 1));
}
