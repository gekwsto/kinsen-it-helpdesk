"use client";

import { useState, useMemo, useRef, useEffect, useLayoutEffect, Fragment } from "react";
import { useHydrated } from "@/hooks/use-hydrated";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import {
  format,
  addDays,
  addMonths,
  startOfMonth,
  endOfMonth,
  differenceInCalendarDays,
  getDay,
  isSameDay,
} from "date-fns";
import { cn, formatDateOnly } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  ChevronDown,
  ChevronRight,
  CalendarDays,
  Search,
  X,
  Maximize2,
  Minimize2,
  AlertTriangle,
  CalendarClock,
} from "lucide-react";
import { getInitials } from "@/lib/utils";
import { STATUS_BAR, STATUS_LABEL, PRIORITY_CLS } from "@/components/gantt/status-colors";
import { StatusLegend } from "@/components/gantt/status-legend";
import { ACTIVITY_PRIORITY_LABEL } from "@/lib/activity-priority";
import { ActivityPriority } from "@prisma/client";
import { filterGanttGroups } from "@/lib/gantt-filters";
import type { PriorityFilterOption } from "@/lib/priority-config";
import { buildSchedulingPatch, UNSPECIFIED_TIMELINE_MODE, type TimelineMode } from "@/lib/timeline-mode";
import { shiftDateOnly, dateOnlyAsLocalDate } from "@/lib/date-only";
import { shouldKeepLocal, recordConfirmedWrite } from "@/lib/timeline-reconcile";
import { TimelineModeToggle } from "@/components/timeline/timeline-mode-toggle";
import { GANTT_LEFT_PANEL, GANTT_LEFT_PANEL_STORAGE_KEY, clampLeftPanelWidth, leftPanelBounds } from "@/lib/gantt-layout";
import {
  autoPositionDay,
  captureRowAnchor,
  centeredScrollLeft,
  rangeExcludesDay,
  resolveExplicitRange,
  restoreRowAnchor,
  type ExplicitDateRange,
  type RowAnchor,
} from "@/lib/gantt-today-position";

// Fallback ONLY for callers that don't pass priorityOptions (e.g. an "All
// Workspaces" view spanning several departments with no single department's
// config to honor — see app/(main)/projects/gantt/page.tsx's own comment on
// this exact case). The department-specific case always gets a REAL
// priorityOptions prop resolved from ActivityPriorityConfig
// (lib/priority-config.ts) — never this constant.
const CANONICAL_PRIORITY_OPTIONS: PriorityFilterOption[] = [
  ActivityPriority.URGENT,
  ActivityPriority.HIGH,
  ActivityPriority.MEDIUM,
  ActivityPriority.LOW,
].map((value) => ({ value, label: ACTIVITY_PRIORITY_LABEL[value] }));

export type ViewMode = "day" | "week" | "month";

const PX_PER_DAY: Record<ViewMode, number> = { day: 40, week: 16, month: 6 };

const ROW_H  = 44;
const TOP_H  = 22;
const BTM_H  = 30;
const HEADER_H = TOP_H + BTM_H;
/** Height of the "Unscheduled — N items" section header row. */
const UNSCHEDULED_H = 32;
/**
 * The chart's own scroll viewport height. Bounded so the date header stays
 * pinned (sticky) during vertical scrolling and the horizontal scrollbar is
 * always reachable without scrolling the page to the chart's bottom.
 */
const CHART_MAX_H = "max(24rem, calc(100dvh - 15rem))";
/**
 * Row windowing. Every Project / Activity row used to be mounted, so a
 * multi-department Gantt (thousands of rows, ~14 DOM nodes each) put
 * ~200k nodes in the page and every filter navigation re-rendered all of
 * them — multi-second main-thread blocks ("buffering"). Above this many
 * rows only the rows in (and near) the viewport are mounted; rows have a
 * fixed height, so positions stay exact (header, sticky panel, dependency
 * arrows, body stripes and total height are unchanged). Small charts render
 * every row exactly as before.
 */
const ROW_WINDOW_THRESHOLD = 150;
/** Extra rows mounted above and below the viewport while windowing. */
const ROW_WINDOW_OVERSCAN = 12;

type UnscheduledRowItem = {
  id: string; title: string; href: string; status: string;
  statusColor?: string;
  priority?: string | null; isGroup: boolean; isMilestone: boolean;
};
type FlatRow =
  | { key: string; kind: "group"; group: GanttGroup }
  | { key: string; kind: "child"; group: GanttGroup; child: GanttItem }
  | { key: string; kind: "unscheduled-header" }
  | { key: string; kind: "unscheduled"; item: UnscheduledRowItem };

// STATUS_DOT was identical to STATUS_BAR (same values) — uses STATUS_BAR
// directly below instead of keeping a second copy.

export interface GanttItem {
  id: string;
  title: string;
  status: string;
  /** This activity's department-resolved status display label — see lib/services/activity-status-config.ts. Always present for activity/milestone items; project (group) bars have none and fall back to the legacy STATUS_LABEL map (Project status isn't department-scoped by this system). */
  statusLabel?: string;
  /** This activity's department-resolved status color (#RRGGBB) — same fallback rule as statusLabel. */
  statusColor?: string;
  priority?: string | null;
  startDate: string | null;
  endDate: string | null;
  /** null means no ActivityProgressConfig row is configured/enabled for this activity's department+status — see lib/activities/activity-progress.ts. Never rendered as 0%. */
  progress: number | null;
  href: string;
  assigneeName?: string | null;
  assigneeImage?: string | null;
  type: "activity" | "milestone";
  /** Record version (updatedAt ISO) of this snapshot — lets a stale refresh be told apart from a newer committed drag (lib/timeline-reconcile.ts). Optional: without it the server snapshot always wins, as before. */
  updatedAt?: string | null;
  /** Derived server-side via lib/overdue.ts — never a stored/stale flag. */
  overdue?: boolean;
  /**
   * True when this item's own endDate is LATER than its parent Project's
   * endDate — computed client-side, purely for display (see where
   * `scheduledGroups` is rendered below), never a stored/validated flag.
   * Deliberately NOT tied into `overdue` (a different, self-contained
   * concept — see lib/overdue.ts) and never blocks anything; it only
   * flags a scheduling inconsistency worth a human's attention.
   */
  extendsPastProject?: boolean;
  /**
   * Expected-mode milestones only: the milestone's stored Expected Start
   * (null when it has none). The milestone is still drawn as a point at
   * Expected Finish; a move shifts this by the same calendar-day delta when
   * present and never creates it (see buildSchedulingPatch).
   */
  expectedMilestoneStartDate?: string | null;
  /** Visible only through a read-only Project Management visibility grant: never draggable, whatever `canEdit` says. */
  readOnly?: boolean;
}

export interface GanttGroup {
  id: string;
  title: string;
  href: string;
  status: string;
  /** Project.priority (Int 1-3), mapped to the same LOW/MEDIUM/HIGH keys ActivityPriority uses — see lib/project-priority.ts. Null/undefined for a group whose priority can't be mapped. */
  priority?: string | null;
  startDate: string | null;
  endDate: string | null;
  progress: number;
  ownerName?: string | null;
  ownerImage?: string | null;
  type: "project" | "standalone";
  /** Project groups only: the configured Project Status (lib/services/project-status-service.ts) — display label/color, and the value the in-chart status filter matches on (`project-status:<definitionId>`). `status` itself stays the CANONICAL lifecycle state. */
  statusLabel?: string;
  statusColor?: string;
  statusFilterValue?: string;
  children: GanttItem[];
  /** Record version (updatedAt ISO) — see GanttItem.updatedAt. */
  updatedAt?: string | null;
  /** Derived server-side via lib/overdue.ts — never a stored/stale flag. */
  overdue?: boolean;
  /**
   * Facilities Services Project with Quarter precision only — e.g. "Q2
   * 2027", pre-formatted server-side (formatFacilitiesQuarterLabel). When
   * present, the tooltip shows this INSTEAD of the formatted exact
   * startDate/endDate for that one boundary — startDate/endDate
   * themselves are still the real derived dates (unchanged, still what
   * positions/sizes the bar), this only controls what the tooltip's own
   * label text says, so a Quarter-derived boundary is never presented as
   * if a user had typed in that exact day.
   */
  facilitiesStartLabel?: string | null;
  facilitiesEndLabel?: string | null;
  /** See GanttItem.readOnly. */
  readOnly?: boolean;
}

export interface GanttDependency {
  id: string;
  predecessorId: string;
  successorId: string;
  type: "FINISH_TO_START" | "START_TO_START" | "FINISH_TO_FINISH" | "START_TO_FINISH";
}

interface GanttChartProps {
  groups: GanttGroup[];
  canEdit?: boolean;
  dependencies?: GanttDependency[];
  /** Department-scoped, order/enablement-resolved Priority filter options (lib/priority-config.ts) — falls back to CANONICAL_PRIORITY_OPTIONS only when the caller has no single department to scope to. */
  priorityOptions?: PriorityFilterOption[];
  /** Department-scoped Activity Status legend entries (label/color — see lib/services/activity-status-config.ts) — same "only resolvable for a single specific department" limitation as priorityOptions; falls back to the legacy static legend in "All Workspaces" (no single department). */
  activityStatusLegendEntries?: { key: string; label: string; color: string }[];
  /**
   * Actual / Expected timeline mode (lib/timeline-mode.ts) the caller has
   * ALREADY resolved every item's startDate/endDate for. When provided, the
   * Actual / Expected toggle is shown in the toolbar; omitted (e.g. the
   * standalone Activity Gantt) the chart is exactly as before, no toggle.
   * Drag-to-reschedule writes ONLY this mode's own date fields (see
   * buildSchedulingPatch) — omitted means Actual, exactly as before.
   */
  timelineMode?: TimelineMode;
  /**
   * The caller renders its own Status/Priority filters (Project Gantt's
   * GanttFilters): the in-chart Status and Priority selects are hidden and
   * `priorityFilter` drives the Priority rule instead. Search stays in the
   * chart toolbar. Omitted (Activity Gantt) the toolbar is unchanged.
   */
  externalFilters?: boolean;
  /** Controlled Priority filter value when `externalFilters` is set (undefined/"ALL" = no filter). */
  priorityFilter?: string;
  /**
   * The page's explicit `?from=` / `?to=` date-range filter, if any. When it
   * excludes today the timeline is NOT stretched to today and automatic
   * positioning goes to the range edge nearest today instead
   * (lib/gantt-today-position.ts) — an explicit range is never overridden.
   */
  explicitRange?: ExplicitDateRange;
}

const STUB = 12;
const DEP_COLORS: Record<string, string> = {
  FINISH_TO_START:  "#6366f1",
  START_TO_START:   "#0ea5e9",
  FINISH_TO_FINISH: "#f59e0b",
  START_TO_FINISH:  "#f43f5e",
};

type DragMeta = {
  id: string;
  isGroup: boolean;
  isMilestone: boolean;
  startDate: string;
  endDate: string;
  /** Expected-mode milestone's existing Expected Start (null when none) — see GanttItem.expectedMilestoneStartDate. */
  milestoneStartDate: string | null;
  href: string;
  startX: number;
};

/**
 * Date-only values (UTC-midnight ISO) → the rendering bridge from
 * lib/date-only.ts: local noon on the stored UTC calendar date, so every
 * local-time calendar helper below (differenceInCalendarDays, format,
 * isSameDay, startOfMonth, getDay) sees the stored day in any time zone and
 * server render === client hydration.
 */
function parseDate(d: string | null): Date | null {
  return d ? dateOnlyAsLocalDate(d) : null;
}

function applyDateChange(
  current: GanttGroup[],
  id: string,
  isGroup: boolean,
  newStart: string,
  newEnd: string,
  milestoneStart?: string | null,
): GanttGroup[] {
  if (isGroup) {
    return current.map(g =>
      g.id === id ? { ...g, startDate: newStart, endDate: newEnd } : g,
    );
  }
  return current.map(g => ({
    ...g,
    children: g.children.map(c =>
      c.id === id
        ? { ...c, startDate: newStart, endDate: newEnd, ...(milestoneStart !== undefined && c.expectedMilestoneStartDate !== undefined ? { expectedMilestoneStartDate: milestoneStart } : {}) }
        : c,
    ),
  }));
}

export function GanttChart({ groups, canEdit = false, dependencies, priorityOptions = CANONICAL_PRIORITY_OPTIONS, activityStatusLegendEntries, timelineMode, externalFilters = false, priorityFilter: externalPriorityFilter, explicitRange }: GanttChartProps) {
  const router = useRouter();
  const isExpectedMode = timelineMode === "expected";

  // ── Optimistic local state ─────────────────────────────────────────────────
  // Updated immediately on drop → zero flicker. Synced back from server after
  // router.refresh() completes, skipping IDs that are still in-flight.
  const [localGroups, setLocalGroups] = useState<GanttGroup[]>(groups);
  const pendingSaves = useRef(new Set<string>());
  // id → committed updatedAt from our own successful PATCH (lib/timeline-reconcile.ts).
  const confirmedSaves = useRef(new Map<string, string>());
  // A server snapshot that arrived DURING an active drag — applied once the
  // gesture ends or is cancelled, so a refresh never re-lays-out (or jumps)
  // the chart under the pointer.
  const deferredGroups = useRef<GanttGroup[] | null>(null);

  // Server snapshot → local state. Keeps the local copy only where the
  // snapshot isn't authoritative yet: a mutation still in flight, or a
  // snapshot rendered before our own committed write (older updatedAt).
  function reconcileWithServer(server: GanttGroup[]) {
    const state = { pending: pendingSaves.current, confirmed: confirmedSaves.current };
    const keep = new Set<string>();
    for (const g of server) {
      if (shouldKeepLocal(g.id, g.updatedAt, state)) keep.add(g.id);
      for (const c of g.children) if (shouldKeepLocal(c.id, c.updatedAt, state)) keep.add(c.id);
    }
    if (keep.size === 0) {
      setLocalGroups(server);
      return;
    }
    setLocalGroups(prev =>
      server.map(serverGroup => {
        const prevGroup = prev.find(g => g.id === serverGroup.id);
        const base = keep.has(serverGroup.id) && prevGroup
          ? { ...serverGroup, startDate: prevGroup.startDate, endDate: prevGroup.endDate }
          : serverGroup;
        return {
          ...base,
          children: serverGroup.children.map(serverChild => {
            if (!keep.has(serverChild.id)) return serverChild;
            return prevGroup?.children.find(c => c.id === serverChild.id) ?? serverChild;
          }),
        };
      }),
    );
  }

  useEffect(() => {
    if (dragRef.current) {
      deferredGroups.current = groups;
      return;
    }
    deferredGroups.current = null;
    reconcileWithServer(groups);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups]);

  /** Applies a snapshot deferred during the gesture that just ended/was cancelled. */
  function flushDeferredSnapshot() {
    const server = deferredGroups.current;
    if (!server) return;
    deferredGroups.current = null;
    reconcileWithServer(server);
  }

  const [viewMode, setViewMode] = useState<ViewMode>("week");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [inlinePriorityFilter, setPriorityFilter] = useState("ALL");
  const priorityFilter = externalFilters ? (externalPriorityFilter || "ALL") : inlinePriorityFilter;
  const scrollRef = useRef<HTMLDivElement>(null);
  const hydrated = useHydrated();

  // ── Split panel: bounded left Project/Activity panel + flexible timeline ──
  // The left panel's width is explicit state (never content-derived — see
  // lib/gantt-layout.ts), exposed to the DOM as the --gantt-left CSS
  // variable so a divider drag can update it directly without re-rendering
  // every row on each pointer move; the final width is committed on release.
  const chartRef = useRef<HTMLDivElement>(null);
  const [preferredLeft, setPreferredLeft] = useState<number>(GANTT_LEFT_PANEL.default);
  const [chartWidth, setChartWidth] = useState<number | null>(null);
  const leftW = clampLeftPanelWidth(preferredLeft, chartWidth);
  // Until the chart has been measured (server render + hydration), the
  // width is bounded by CSS against the chart's own width (container query
  // units), so a phone never paints the desktop default; once measured, the
  // exact clamped pixel value takes over.
  const leftPanelCss = chartWidth
    ? `${leftW}px`
    : `min(${leftW}px, max(${GANTT_LEFT_PANEL.minNarrow}px, ${Math.round((1 - GANTT_LEFT_PANEL.minTimelineFractionNarrow) * 100)}cqw))`;
  // Narrow panel (phones / a user-narrowed panel): the title gets the room —
  // the M / priority chips are hidden (both remain in the bar tooltip).
  const compactPanel = leftW < 220;
  const leftWRef = useRef(leftW);
  leftWRef.current = leftW;
  const panelDragRef = useRef<{ startX: number; startW: number; current: number } | null>(null);

  useLayoutEffect(() => {
    try {
      const stored = Number(window.localStorage.getItem(GANTT_LEFT_PANEL_STORAGE_KEY));
      if (stored > 0) setPreferredLeft(stored);
    } catch {
      /* storage unavailable — default width */
    }
    const el = chartRef.current;
    if (!el) return;
    setChartWidth(el.clientWidth);
    const ro = new ResizeObserver(([entry]) => setChartWidth(Math.round(entry.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  function commitLeftWidth(width: number) {
    const next = clampLeftPanelWidth(width, chartWidth);
    setPreferredLeft(next);
    try {
      window.localStorage.setItem(GANTT_LEFT_PANEL_STORAGE_KEY, String(next));
    } catch {
      /* storage unavailable — width still applies for this session */
    }
  }

  function onDividerPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    panelDragRef.current = { startX: e.clientX, startW: leftWRef.current, current: leftWRef.current };
  }
  function onDividerPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = panelDragRef.current;
    if (!d) return;
    d.current = clampLeftPanelWidth(d.startW + (e.clientX - d.startX), chartWidth);
    chartRef.current?.style.setProperty("--gantt-left", `${d.current}px`);
  }
  function onDividerPointerEnd() {
    const d = panelDragRef.current;
    if (!d) return;
    panelDragRef.current = null;
    commitLeftWidth(d.current);
  }
  function onDividerKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const { min, max } = leftPanelBounds(chartWidth);
    const step = e.shiftKey ? GANTT_LEFT_PANEL.largeStep : GANTT_LEFT_PANEL.step;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = leftW - step;
    else if (e.key === "ArrowRight") next = leftW + step;
    else if (e.key === "Home") next = min;
    else if (e.key === "End") next = max;
    else if (e.key === "Enter") next = GANTT_LEFT_PANEL.default;
    if (next === null) return;
    e.preventDefault();
    commitLeftWidth(next);
  }

  // Drag state — refs only so pointer-move never triggers React re-renders
  const barElRefs = useRef(new Map<string, HTMLDivElement>());
  const dragRef   = useRef<DragMeta | null>(null);

  // "Today" is the VIEWER's local day, which the server cannot know (its own
  // zone/day may differ). Resolved in the browser only — null for the server
  // render and the hydration render, so both agree — and set in a layout
  // effect, so it is applied before the first paint (the auto-scroll below
  // waits for it).
  const [today, setToday] = useState<Date | null>(null);
  useLayoutEffect(() => {
    setToday(new Date());
  }, []);

  // ── Client-side filtering (uses localGroups) ───────────────────────────────
  // Search + Status + Priority combined filtering — see lib/gantt-filters.ts
  // for the (independently unit-tested) shared rule both the Status and
  // Priority (Part 1) filters follow.
  const filteredGroups = useMemo(
    () => filterGanttGroups(localGroups, search, statusFilter, priorityFilter),
    [localGroups, search, statusFilter, priorityFilter]
  );

  // ── Separate scheduled / unscheduled ──────────────────────────────────────
  const { scheduledGroups, unscheduledItems } = useMemo(() => {
    const scheduled: GanttGroup[] = [];
    const unscheduled: UnscheduledRowItem[] = [];

    for (const g of filteredGroups) {
      const scheduledKids   = g.children.filter((c) => c.startDate && c.endDate);
      const unscheduledKids = g.children.filter((c) => !c.startDate || !c.endDate);

      if (g.startDate && g.endDate) {
        scheduled.push({ ...g, children: scheduledKids });
      } else if (scheduledKids.length > 0) {
        scheduled.push({ ...g, startDate: null, endDate: null, children: scheduledKids });
      } else {
        unscheduled.push({ id: g.id, title: g.title, href: g.href, status: g.status, statusColor: g.statusColor, isGroup: true, isMilestone: false });
      }

      for (const c of unscheduledKids) {
        unscheduled.push({
          id: c.id, title: c.title, href: c.href, status: c.status, statusColor: c.statusColor,
          priority: c.priority, isGroup: false, isMilestone: c.type === "milestone",
        });
      }
    }
    return { scheduledGroups: scheduled, unscheduledItems: unscheduled };
  }, [filteredGroups]);

  // ── Timeline bounds ────────────────────────────────────────────────────────
  // Always includes today (so Today is reachable even when every displayed
  // record is historical or future-dated) — EXCEPT when the user's explicit
  // ?from=/?to= range excludes today: that range is respected, never
  // silently widened to today. An explicit range's own bounds are included
  // so the selected window itself is always reachable.
  const rangeFrom = explicitRange?.from ?? null;
  const rangeTo = explicitRange?.to ?? null;
  const resolvedRange = useMemo(() => resolveExplicitRange({ from: rangeFrom, to: rangeTo }), [rangeFrom, rangeTo]);
  const todayExcludedByRange = !!today && rangeExcludesDay(today, resolvedRange);
  const { viewStart, viewEnd } = useMemo(() => {
    const dates: number[] = today && !rangeExcludesDay(today, resolvedRange) ? [today.getTime()] : [];
    if (resolvedRange.from) dates.push(resolvedRange.from.getTime());
    if (resolvedRange.to) dates.push(resolvedRange.to.getTime());
    for (const g of scheduledGroups) {
      if (g.startDate) dates.push(dateOnlyAsLocalDate(g.startDate).getTime());
      if (g.endDate)   dates.push(dateOnlyAsLocalDate(g.endDate).getTime());
      for (const c of g.children) {
        if (c.startDate) dates.push(dateOnlyAsLocalDate(c.startDate).getTime());
        if (c.endDate)   dates.push(dateOnlyAsLocalDate(c.endDate).getTime());
      }
    }
    // Pre-hydration with no dated items: a fixed placeholder (identical on
    // server and client) until `today` resolves in the browser.
    if (dates.length === 0) dates.push(new Date(2000, 0, 1, 12).getTime());
    return {
      viewStart: addDays(new Date(Math.min(...dates)), -14),
      viewEnd:   addDays(new Date(Math.max(...dates)), 14),
    };
  }, [scheduledGroups, today, resolvedRange]);

  const pxPerDay    = PX_PER_DAY[viewMode];
  const totalDays   = Math.max(differenceInCalendarDays(viewEnd, viewStart), 1);
  const totalWidth  = totalDays * pxPerDay;
  const todayOffset = today ? differenceInCalendarDays(today, viewStart) : -1;
  const todayPx     = todayOffset * pxPerDay;
  const showToday   = !!today && todayOffset >= 0 && todayOffset <= totalDays;

  /** Centres a day in the VISIBLE timeline area (right of the sticky panel), clamped to the scrollable range. */
  function scrollToDay(day: Date) {
    const el = scrollRef.current;
    if (!el) return;
    const px = differenceInCalendarDays(day, viewStart) * pxPerDay;
    el.scrollLeft = centeredScrollLeft(px, el.clientWidth, leftWRef.current, el.scrollWidth);
  }

  /** The manual "Today" button. */
  function scrollToToday() {
    if (today) scrollToDay(today);
  }

  /**
   * Automatic positioning (open + Expected/Actual switch): today, or — when
   * an explicit date range excludes today — the range edge nearest today.
   */
  function autoPosition() {
    if (today) scrollToDay(autoPositionDay(today, resolvedRange));
  }

  // ── Initial viewport position: open on today, once ─────────────────────────
  // Requirement: the Gantt should never make the user press "Today" manually
  // on open — the full (unfiltered) timeline already always includes today
  // (see the viewStart/viewEnd useMemo above) and is rendered in full; only
  // the initial horizontal SCROLL POSITION changes, nothing is hidden or
  // re-queried. Runs exactly once per mount (hasAutoScrolledRef), reusing
  // the same scrollToDay() centring the manual "Today" button uses — never a
  // separate/duplicated centering formula. Switching Expected/Actual re-runs
  // the same positioning once more (see "Expected/Actual switch" below).
  //
  // useLayoutEffect (not useEffect) so scrollLeft is set BEFORE the browser
  // paints the first frame — the user never sees the left (unscrolled) edge
  // flash before jumping to today, which useEffect's post-paint timing would
  // cause. clientWidth is measured directly from the just-committed DOM, so
  // this only runs once the scroll container has real, laid-out width — a
  // requestAnimationFrame retry (not an arbitrary setTimeout) covers the
  // rare case a still-hidden/animating ancestor reports 0 width on the very
  // first layout pass.
  const hasAutoScrolledRef = useRef(false);
  useLayoutEffect(() => {
    if (hasAutoScrolledRef.current || !today) return;
    const el = scrollRef.current;
    if (!el) return;

    if (el.clientWidth === 0) {
      const raf = requestAnimationFrame(() => {
        if (hasAutoScrolledRef.current || !scrollRef.current) return;
        autoPosition();
        hasAutoScrolledRef.current = true;
      });
      return () => cancelAnimationFrame(raf);
    }

    autoPosition();
    hasAutoScrolledRef.current = true;
    // Runs once, as soon as the browser's `today` is known (the layout
    // effect above sets it before first paint): re-running this on every
    // filter/drag/refresh re-render (which would happen if todayPx/
    // scrollToToday were listed as deps) is exactly the "keeps forcing the
    // user back to today" behavior this must NOT do — the ref guard above is
    // the actual one-time gate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [today]);

  // ── Header cells ──────────────────────────────────────────────────────────
  const { topCells, btmCells } = useMemo(() => {
    type Cell = { label: string; left: number; width: number; highlight?: boolean };
    const top: Cell[] = [];
    const btm: Cell[] = [];

    if (viewMode !== "month") {
      let cur = startOfMonth(viewStart);
      while (cur <= viewEnd) {
        const mEnd = endOfMonth(cur);
        const s    = cur < viewStart ? viewStart : cur;
        const e    = mEnd > viewEnd  ? viewEnd  : mEnd;
        top.push({ label: format(cur, "MMMM yyyy"), left: differenceInCalendarDays(s, viewStart) * pxPerDay, width: (differenceInCalendarDays(e, s) + 1) * pxPerDay });
        cur = addMonths(cur, 1);
      }
    } else {
      for (let y = viewStart.getFullYear(); y <= viewEnd.getFullYear(); y++) {
        const ys = new Date(y, 0, 1);
        const ye = new Date(y, 11, 31);
        const s  = ys < viewStart ? viewStart : ys;
        const e  = ye > viewEnd   ? viewEnd   : ye;
        top.push({ label: String(y), left: differenceInCalendarDays(s, viewStart) * pxPerDay, width: (differenceInCalendarDays(e, s) + 1) * pxPerDay });
        y++;
      }
    }

    if (viewMode === "day") {
      let d = new Date(viewStart);
      while (d <= viewEnd) {
        btm.push({ label: format(d, "d"), left: differenceInCalendarDays(d, viewStart) * pxPerDay, width: pxPerDay, highlight: !!today && isSameDay(d, today) });
        d = addDays(d, 1);
      }
    } else if (viewMode === "week") {
      let d = new Date(viewStart);
      while (d <= viewEnd) {
        const wOff = differenceInCalendarDays(d, viewStart);
        btm.push({ label: format(d, "MMM d"), left: wOff * pxPerDay, width: 7 * pxPerDay, highlight: !!today && todayOffset >= wOff && todayOffset < wOff + 7 });
        d = addDays(d, 7);
      }
    } else {
      let cur = startOfMonth(viewStart);
      while (cur <= viewEnd) {
        const mEnd = endOfMonth(cur);
        const s    = cur < viewStart ? viewStart : cur;
        const e    = mEnd > viewEnd  ? viewEnd  : mEnd;
        btm.push({ label: format(cur, "MMM"), left: differenceInCalendarDays(s, viewStart) * pxPerDay, width: (differenceInCalendarDays(e, s) + 1) * pxPerDay, highlight: !!today && cur.getMonth() === today.getMonth() && cur.getFullYear() === today.getFullYear() });
        cur = addMonths(cur, 1);
      }
    }

    return { topCells: top, btmCells: btm };
  }, [viewMode, viewStart, viewEnd, pxPerDay, today, todayOffset]);

  // ── Weekend stripes ────────────────────────────────────────────────────────
  const weekendStripes = useMemo(() => {
    if (viewMode !== "day") return [];
    const s: { left: number; width: number }[] = [];
    let d = new Date(viewStart);
    while (d <= viewEnd) {
      const dow = getDay(d);
      if (dow === 0 || dow === 6) s.push({ left: differenceInCalendarDays(d, viewStart) * pxPerDay, width: pxPerDay });
      d = addDays(d, 1);
    }
    return s;
  }, [viewMode, viewStart, viewEnd, pxPerDay]);

  // ── Bar geometry ──────────────────────────────────────────────────────────
  function barMetrics(startDate: string | null, endDate: string | null) {
    const s = parseDate(startDate);
    if (!s) return null;
    const e    = parseDate(endDate) ?? s;
    const left = Math.max(0, differenceInCalendarDays(s, viewStart)) * pxPerDay;
    const end  = Math.min(totalWidth, (differenceInCalendarDays(e, viewStart) + 1) * pxPerDay);
    return { left, width: Math.max(end - left, 8) };
  }

  const toggleCollapse = (id: string) =>
    setCollapsed((p) => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const expandAll   = () => setCollapsed(new Set());
  const collapseAll = () => setCollapsed(new Set(scheduledGroups.map((g) => g.id)));

  const allStatuses = useMemo(() => {
    const s = new Set<string>();
    for (const g of localGroups) { s.add(g.statusFilterValue ?? g.status); for (const c of g.children) s.add(c.status); }
    return [...s].sort();
  }, [localGroups]);
  // Configured Project Status labels for project-group filter values.
  const groupStatusLabels = useMemo(() => {
    const m = new Map<string, string>();
    for (const g of localGroups) if (g.statusFilterValue && g.statusLabel) m.set(g.statusFilterValue, g.statusLabel);
    return m;
  }, [localGroups]);

  // Same department-scoped label source as the legend — falls back to the
  // static enum label only when unresolvable (e.g. a Project-status value,
  // or "All Workspaces" with no single department to resolve against).
  const statusLabelFor = (s: string) => groupStatusLabels.get(s) ?? activityStatusLegendEntries?.find((e) => e.key === s)?.label ?? STATUS_LABEL[s] ?? s;

  // ── Dependency arrow geometry ──────────────────────────────────────────────

  // Maps each rendered item ID → y-center in the SVG (accounts for header + row offset)
  const rowPositions = useMemo(() => {
    const map = new Map<string, number>();
    let rowIdx = 0;
    const headerH = TOP_H + BTM_H;
    for (const g of scheduledGroups) {
      map.set(g.id, headerH + rowIdx * ROW_H + ROW_H / 2);
      rowIdx++;
      if (!collapsed.has(g.id)) {
        for (const c of g.children) {
          map.set(c.id, headerH + rowIdx * ROW_H + ROW_H / 2);
          rowIdx++;
        }
      }
    }
    return map;
  }, [scheduledGroups, collapsed]);

  // Maps each rendered item ID → {leftX, rightX} in TIMELINE coordinates
  // (the arrow SVG itself is offset by the left panel width via --gantt-left).
  const barXMap = useMemo(() => {
    const map = new Map<string, { leftX: number; rightX: number }>();
    for (const g of scheduledGroups) {
      if (g.startDate && g.endDate) {
        const left = Math.max(0, differenceInCalendarDays(dateOnlyAsLocalDate(g.startDate), viewStart)) * pxPerDay;
        const end  = Math.min(totalWidth, (differenceInCalendarDays(dateOnlyAsLocalDate(g.endDate), viewStart) + 1) * pxPerDay);
        map.set(g.id, { leftX: left, rightX: Math.max(end, left + 8) });
      }
      for (const c of g.children) {
        if (c.type === "milestone" && c.endDate) {
          const dayOffset = differenceInCalendarDays(dateOnlyAsLocalDate(c.endDate), viewStart);
          const centerX = dayOffset * pxPerDay + pxPerDay * 0.5;
          const size    = Math.round(ROW_H * 0.45);
          map.set(c.id, { leftX: centerX - size / 2, rightX: centerX + size / 2 });
        } else if (c.startDate && c.endDate) {
          const left = Math.max(0, differenceInCalendarDays(dateOnlyAsLocalDate(c.startDate), viewStart)) * pxPerDay;
          const end  = Math.min(totalWidth, (differenceInCalendarDays(dateOnlyAsLocalDate(c.endDate), viewStart) + 1) * pxPerDay);
          map.set(c.id, { leftX: left, rightX: Math.max(end, left + 8) });
        }
      }
    }
    return map;
  }, [scheduledGroups, viewStart, pxPerDay, totalWidth]);

  const totalTableHeight = useMemo(() => {
    let rows = 0;
    for (const g of scheduledGroups) {
      rows++;
      if (!collapsed.has(g.id)) rows += g.children.length;
    }
    if (unscheduledItems.length > 0) rows += unscheduledItems.length;
    return HEADER_H + rows * ROW_H + (unscheduledItems.length > 0 ? UNSCHEDULED_H : 0);
  }, [scheduledGroups, collapsed, unscheduledItems]);

  // ── Flat row list + windowing (see ROW_WINDOW_THRESHOLD) ─────────────────
  // Same order as the rendered chart: each scheduled Project, its expanded
  // children, then the Unscheduled header and items. `tops` are offsets
  // from the top of the body (just below the sticky header).
  const { flatRows, rowTops } = useMemo(() => {
    const rows: FlatRow[] = [];
    for (const g of scheduledGroups) {
      rows.push({ key: g.id, kind: "group", group: g });
      if (!collapsed.has(g.id)) for (const c of g.children) rows.push({ key: c.id, kind: "child", group: g, child: c });
    }
    if (unscheduledItems.length > 0) {
      rows.push({ key: "u-header", kind: "unscheduled-header" });
      for (const it of unscheduledItems) rows.push({ key: `u-${it.id}`, kind: "unscheduled", item: it });
    }
    const tops: number[] = [];
    let y = 0;
    for (const r of rows) {
      tops.push(y);
      y += r.kind === "unscheduled-header" ? UNSCHEDULED_H : ROW_H;
    }
    tops.push(y); // sentinel: total body height
    return { flatRows: rows, rowTops: tops };
  }, [scheduledGroups, collapsed, unscheduledItems]);
  const windowed = flatRows.length > ROW_WINDOW_THRESHOLD;
  const [rowRange, setRowRange] = useState<{ start: number; end: number }>({ start: 0, end: Math.min(flatRows.length, 60) });
  useEffect(() => {
    if (!windowed) return;
    const el = scrollRef.current;
    if (!el) return;
    let frame = 0;
    const firstAtOrAfter = (y: number) => {
      // First row whose bottom is below y (binary search over rowTops).
      let lo = 0, hi = flatRows.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rowTops[mid + 1] <= y) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const update = () => {
      frame = 0;
      const viewTop = el.scrollTop; // body coords: the sticky header covers the first HEADER_H px
      const viewBottom = el.scrollTop + el.clientHeight;
      const start = Math.max(0, firstAtOrAfter(viewTop) - ROW_WINDOW_OVERSCAN);
      const end = Math.min(flatRows.length, firstAtOrAfter(viewBottom) + 1 + ROW_WINDOW_OVERSCAN);
      setRowRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    update();
    el.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", schedule);
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [windowed, flatRows, rowTops]);
  const rowWindow = useMemo(() => {
    if (!windowed) return { rows: flatRows, topPad: 0, bottomPad: 0 };
    const start = Math.min(rowRange.start, flatRows.length);
    const end = Math.min(Math.max(rowRange.end, start), flatRows.length);
    const rows = flatRows.slice(start, end);
    // A row being dragged is never unmounted mid-gesture (that would drop
    // its pointer capture), even if it scrolled out of the window.
    const dragId = dragRef.current?.id;
    if (dragId && !rows.some((r) => (r.kind === "group" && r.group.id === dragId) || (r.kind === "child" && r.child.id === dragId))) {
      // Rendered outside the window's spacer math; it keeps its exact
      // position because it is placed absolutely at its own offset.
      const idx = flatRows.findIndex((r) => (r.kind === "group" && r.group.id === dragId) || (r.kind === "child" && r.child.id === dragId));
      if (idx >= 0) return { rows, topPad: rowTops[start], bottomPad: rowTops[flatRows.length] - rowTops[end], pinned: { row: flatRows[idx], top: HEADER_H + rowTops[idx] } };
    }
    return { rows, topPad: rowTops[start], bottomPad: rowTops[flatRows.length] - rowTops[end] };
  }, [windowed, flatRows, rowTops, rowRange]);

  // ── Expected/Actual switch: re-position at Today, keep the user's place ────
  // The toggle is URL-driven, so a switch arrives as new `groups` +
  // `timelineMode` props on this SAME mounted chart (collapsed Projects,
  // zoom, search, the left-panel width and the URL filters are therefore
  // untouched). The new mode's dates change the timeline range, so the old
  // horizontal pixel offset would point at a different date — and the
  // browser clamps it to 0 (the earliest date) when the range shrinks. So,
  // once per switch:
  //   1. here (passive effect of the commit that received the new props,
  //      while flatRows/rowTops still describe the rows on screen) the row
  //      at the top of the viewport is recorded;
  //   2. the reconcile effect above calls setLocalGroups(groups); the layout
  //      effect below runs after THAT commit — new rows, new timeline range
  //      and width already in the DOM — restores the vertical anchor and
  //      runs autoPosition() before paint.
  // Ordinary re-renders, realtime refreshes and manual scrolling never set
  // the pending flag, so they never force the timeline back to Today.
  const positionedModeRef = useRef(timelineMode);
  const pendingModeSwitchRef = useRef<{ anchor: RowAnchor | null } | null>(null);
  useEffect(() => {
    if (positionedModeRef.current === timelineMode) return;
    positionedModeRef.current = timelineMode;
    const el = scrollRef.current;
    pendingModeSwitchRef.current = {
      anchor: el ? captureRowAnchor(flatRows.map((r) => r.key), rowTops, el.scrollTop) : null,
    };
    // Keyed on the server snapshot only: flatRows/rowTops are read as of
    // this commit on purpose (the rows the user was looking at).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups]);
  useLayoutEffect(() => {
    const pending = pendingModeSwitchRef.current;
    const el = scrollRef.current;
    if (!pending || !el || !today) return;
    pendingModeSwitchRef.current = null;
    const top = restoreRowAnchor(pending.anchor, flatRows.map((r) => r.key), rowTops);
    if (top !== null) el.scrollTop = top;
    autoPosition();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localGroups]);

  const dependencyArrows = useMemo(() => {
    if (!dependencies?.length) return [];
    const arrows: { path: string; color: string; markerId: string }[] = [];
    for (const dep of dependencies) {
      const predY  = rowPositions.get(dep.predecessorId);
      const succY  = rowPositions.get(dep.successorId);
      const predBar = barXMap.get(dep.predecessorId);
      const succBar = barXMap.get(dep.successorId);
      if (predY === undefined || succY === undefined || !predBar || !succBar) continue;

      let path: string;
      const py = predY, sy = succY;
      switch (dep.type) {
        case "FINISH_TO_START": {
          const px = predBar.rightX, sx = succBar.leftX;
          path = `M ${px},${py} H ${px + STUB} V ${sy} H ${sx}`;
          break;
        }
        case "START_TO_START": {
          const px = predBar.leftX, sx = succBar.leftX;
          path = `M ${px},${py} H ${Math.min(px, sx) - STUB} V ${sy} H ${sx}`;
          break;
        }
        case "FINISH_TO_FINISH": {
          const px = predBar.rightX, sx = succBar.rightX;
          path = `M ${px},${py} H ${Math.max(px, sx) + STUB} V ${sy} H ${sx}`;
          break;
        }
        case "START_TO_FINISH": {
          const px = predBar.leftX, sx = succBar.rightX;
          path = `M ${px},${py} H ${px - STUB} V ${sy} H ${sx}`;
          break;
        }
        default:
          continue;
      }
      arrows.push({ path, color: DEP_COLORS[dep.type] ?? "#6366f1", markerId: `dep-arrow-${dep.type}` });
    }
    return arrows;
  }, [dependencies, rowPositions, barXMap]);

  // ── Drag handlers (DOM-direct, zero re-renders during move) ───────────────
  function startDrag(
    e: React.PointerEvent<HTMLDivElement>,
    id: string, isGroup: boolean, isMilestone: boolean,
    startDate: string, endDate: string, href: string,
    milestoneStartDate: string | null = null,
  ) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { id, isGroup, isMilestone, startDate, endDate, milestoneStartDate, href, startX: e.clientX };
  }

  function moveDrag(e: React.PointerEvent<HTMLDivElement>, id: string) {
    const d = dragRef.current;
    if (!d || d.id !== id) return;
    const delta = e.clientX - d.startX;
    const el = barElRefs.current.get(id);
    if (el) el.style.transform = `translateX(${delta}px)`;
  }

  async function endDrag(e: React.PointerEvent<HTMLDivElement>, id: string) {
    const d = dragRef.current;
    if (!d || d.id !== id) return;
    dragRef.current = null;
    // Any snapshot that arrived mid-gesture is applied now, BEFORE this
    // drop's optimistic update (queued after it, so the drop wins).
    flushDeferredSnapshot();

    const delta = e.clientX - d.startX;
    const el = barElRefs.current.get(id);
    if (el) el.style.transform = "";

    if (Math.abs(delta) < 5) {
      router.push(d.href);
      return;
    }

    const days = Math.round(delta / pxPerDay);
    if (days === 0) return;

    // Canonical, time-zone-independent calendar-day shift (lib/date-only.ts)
    // — the same one Resource Planning uses; both dates move by the same
    // delta, so duration is preserved and the stored value is always the
    // intended day at UTC midnight, whatever the browser's zone or DST.
    let newStart: string;
    let newEnd: string;
    if (d.isMilestone) {
      const newDate = shiftDateOnly(d.endDate, days);
      newStart = newDate;
      newEnd   = newDate;
    } else {
      newStart = shiftDateOnly(d.startDate, days);
      newEnd   = shiftDateOnly(d.endDate,   days);
    }
    // Expected milestone: its existing Expected Start moves with it; a
    // missing one stays missing (never created).
    const newMilestoneStart = d.isMilestone && d.milestoneStartDate ? shiftDateOnly(d.milestoneStartDate, days) : null;

    // Optimistic: snap bar to new position immediately, no post-drop flicker
    pendingSaves.current.add(id);
    setLocalGroups(prev => applyDateChange(prev, id, d.isGroup, newStart, newEnd, newMilestoneStart));

    const url  = d.isGroup ? `/api/projects/${id}` : `/api/activities/${id}`;
    // Mode-aware field mapping (lib/timeline-mode.ts): Actual writes
    // startDate/endDate|dueDate exactly as before; Expected writes only
    // expectedStartDate/expectedFinishDate (a milestone: expectedFinishDate).
    const body = buildSchedulingPatch(
      d.isGroup ? "project" : d.isMilestone ? "milestone" : "activity",
      timelineMode ?? UNSPECIFIED_TIMELINE_MODE,
      d.isMilestone ? newMilestoneStart : newStart,
      newEnd,
    );

    try {
      const res = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        // Committed version of this write — an older snapshot (a slow refresh
        // rendered before it) can no longer overwrite it.
        recordConfirmedWrite({ pending: pendingSaves.current, confirmed: confirmedSaves.current }, id, await res.json().catch(() => null));
        toast.success(`${isExpectedMode ? "Expected dates" : "Dates"} shifted ${days > 0 ? "+" : ""}${days}d`);
        pendingSaves.current.delete(id);
        router.refresh();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error ?? "Failed to update dates");
        pendingSaves.current.delete(id);
        setLocalGroups(prev => applyDateChange(prev, id, d.isGroup, d.startDate, d.endDate, d.milestoneStartDate));
      }
    } catch {
      toast.error("Failed to update dates");
      pendingSaves.current.delete(id);
      setLocalGroups(prev => applyDateChange(prev, id, d.isGroup, d.startDate, d.endDate, d.milestoneStartDate));
    }
  }

  function cancelDrag(id: string) {
    if (dragRef.current?.id === id) dragRef.current = null;
    const el = barElRefs.current.get(id);
    if (el) el.style.transform = "";
    flushDeferredSnapshot();
  }

  // ── Bar (activities and project rows) ─────────────────────────────────────
  function Bar({
    item, barH, isGroup,
  }: {
    item: {
      id: string; title: string; status: string;
      statusLabel?: string; statusColor?: string;
      priority?: string | null;
      startDate: string | null; endDate: string | null;
      /** null means no ActivityProgressConfig row is configured/enabled for this activity's department+status — never rendered as 0%/hidden, shown as "Configuration required" in the tooltip instead. Always a real number for a project bar (group.progress, the stored rollup). */
      progress: number | null; href: string;
      assigneeName?: string | null; assigneeImage?: string | null;
      ownerName?: string | null; ownerImage?: string | null;
      overdue?: boolean;
      /** See GanttItem's own doc comment — a child-only display hint, never set on a group/project item. */
      extendsPastProject?: boolean;
      /** Facilities Services Quarter precision only — see GanttGroup's own doc comment. */
      facilitiesStartLabel?: string | null; facilitiesEndLabel?: string | null;
      readOnly?: boolean;
    };
    barH: number;
    isGroup: boolean;
  }) {
    const m = barMetrics(item.startDate, item.endDate);
    if (!m) return null;

    // An activity item always carries its own department-resolved
    // label/color (lib/services/activity-status-config.ts) — used as an
    // inline color instead of the legacy Tailwind-class map. A project
    // (group) bar has neither and keeps the class-based STATUS_BAR lookup
    // (ProjectStatus isn't part of this department-scoping system).
    const hasCustomColor = !!item.statusColor;
    const barColorClass = hasCustomColor ? "" : (STATUS_BAR[item.status] ?? "bg-slate-400");
    const barInlineStyle = hasCustomColor ? { backgroundColor: item.statusColor } : undefined;
    const displayLabel = item.statusLabel ?? STATUS_LABEL[item.status] ?? item.status;
    const top         = (ROW_H - barH) / 2;
    const personName  = item.assigneeName  ?? item.ownerName;
    const personImage = item.assigneeImage ?? item.ownerImage;
    const isDraggable = canEdit && !item.readOnly && !!(item.startDate && item.endDate);

    const handlePointerDown = isDraggable
      ? (e: React.PointerEvent<HTMLDivElement>) =>
          startDrag(e, item.id, isGroup, false, item.startDate!, item.endDate!, item.href)
      : undefined;

    const handlePointerMove = isDraggable
      ? (e: React.PointerEvent<HTMLDivElement>) => moveDrag(e, item.id)
      : undefined;

    const handlePointerUp = isDraggable
      ? (e: React.PointerEvent<HTMLDivElement>) => endDrag(e, item.id)
      : undefined;

    const handlePointerCancel = isDraggable
      ? () => cancelDrag(item.id)
      : undefined;

    const handleClick = isDraggable
      ? undefined
      : () => router.push(item.href);

    const barEl = (
      <div
        ref={(el) => {
          if (el) barElRefs.current.set(item.id, el);
          else barElRefs.current.delete(item.id);
        }}
        className={cn(
          "absolute select-none outline-none",
          isDraggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
        )}
        style={{ left: m.left, width: m.width, top, height: barH, touchAction: "none" }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onClick={handleClick}
      >
        <div
          className={cn(
            "relative w-full h-full overflow-hidden transition-opacity",
            isGroup ? "rounded shadow-sm" : "rounded-sm",
            barColorClass,
            item.status === "CANCELLED" && "opacity-40",
          )}
          style={barInlineStyle}
        >
          {item.progress != null && item.progress > 0 && (
            <div
              className="absolute inset-y-0 left-0 bg-black/25"
              style={{ width: `${item.progress}%` }}
            />
          )}
          {m.width > 48 && (
            <span className="absolute inset-0 flex items-center px-2 text-[10px] font-medium text-white truncate pointer-events-none z-10 drop-shadow-sm">
              {item.progress != null && item.progress > 0 ? `${item.progress}%` : item.title}
            </span>
          )}
          <div className="absolute inset-0 rounded ring-0 hover:ring-2 hover:ring-white/60 transition-all pointer-events-none" />
        </div>
      </div>
    );

    return (
      <Tooltip>
        <TooltipTrigger asChild>{barEl}</TooltipTrigger>
        <TooltipContent side="top" className="max-w-[280px] space-y-2 p-3">
          <div>
            <p className="font-semibold text-sm leading-snug">{item.title}</p>
            <p className="text-[11px] text-muted-foreground">{isGroup ? "Project" : "Activity"}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <span className={cn("inline-flex items-center text-[11px] px-2 py-0.5 rounded-full font-medium text-white", barColorClass)} style={barInlineStyle}>
              {displayLabel}
            </span>
            {item.priority && PRIORITY_CLS[item.priority] && (
              <span className={cn("text-[11px] px-2 py-0.5 rounded-full font-medium", PRIORITY_CLS[item.priority])}>
                {item.priority}
              </span>
            )}
            {item.overdue && (
              <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-medium bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400">
                <AlertTriangle className="h-2.5 w-2.5" />
                Overdue
              </span>
            )}
            {item.extendsPastProject && (
              <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-medium bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400">
                <CalendarClock className="h-2.5 w-2.5" />
                Ends after project end date
              </span>
            )}
          </div>
          <div className="text-xs space-y-0.5">
            {/* Facilities Services with Quarter precision: show the
                explicit "Q2 2027" label instead of the formatted derived
                boundary date — never present a Quarter boundary as if it
                were a user-entered exact date. startDate/endDate
                themselves are untouched either way; they're what
                positioned/sized this bar in the first place. */}
            {item.startDate && <p><span className="text-muted-foreground">{isExpectedMode ? "Expected start:" : "Start:"}</span>{" "}{item.facilitiesStartLabel ?? formatDateOnly(item.startDate)}</p>}
            {item.endDate   && <p><span className="text-muted-foreground">{isExpectedMode ? "Expected finish:" : "End:"}</span>{" "}{item.facilitiesEndLabel ?? formatDateOnly(item.endDate)}</p>}
          </div>
          {item.progress != null && item.progress > 0 && (
            <div className="space-y-1">
              <div className="flex justify-between text-xs">
                <span className="text-muted-foreground">Progress</span>
                <span className="font-semibold">{item.progress}%</span>
              </div>
              <div className="h-1.5 bg-muted rounded-full overflow-hidden">
                <div className={cn("h-full rounded-full", barColorClass)} style={{ width: `${item.progress}%`, ...barInlineStyle }} />
              </div>
            </div>
          )}
          {item.progress === null && (
            <p className="text-[11px] font-medium text-amber-700 dark:text-amber-400">Configuration required — no progress percentage configured for this status.</p>
          )}
          {personName && (
            <div className="flex items-center gap-1.5 text-xs">
              <Avatar className="h-4 w-4">
                <AvatarImage src={personImage ?? undefined} />
                <AvatarFallback className="text-[8px]">{getInitials(personName)}</AvatarFallback>
              </Avatar>
              <span>{personName}</span>
            </div>
          )}
          {isDraggable && (
            <p className="text-[10px] text-muted-foreground border-t pt-1.5">{isExpectedMode ? "Drag to move Expected dates" : "Drag to move dates"}</p>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }

  // ── MilestoneMarker (diamond shape, positioned at endDate) ─────────────────
  function MilestoneMarker({ item }: { item: GanttItem }) {
    const d = parseDate(item.endDate);
    if (!d) return null;

    const dayOffset   = differenceInCalendarDays(d, viewStart);
    const centerX     = dayOffset * pxPerDay + pxPerDay * 0.5;
    const size        = Math.round(ROW_H * 0.45);
    const left        = centerX - size / 2;
    const top         = (ROW_H - size) / 2;
    const hasCustomColor = !!item.statusColor;
    const barColorClass = hasCustomColor ? "" : (STATUS_BAR[item.status] ?? "bg-slate-400");
    const barInlineStyle = hasCustomColor ? { backgroundColor: item.statusColor } : undefined;
    const displayLabel = item.statusLabel ?? STATUS_LABEL[item.status] ?? item.status;
    const isDraggable = canEdit && !item.readOnly && !!item.endDate;

    const markerEl = (
      <div
        ref={(el) => {
          if (el) barElRefs.current.set(item.id, el);
          else barElRefs.current.delete(item.id);
        }}
        className={cn(
          "absolute select-none",
          isDraggable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer",
        )}
        style={{ left, top, width: size, height: size, touchAction: "none" }}
        onPointerDown={isDraggable
          ? (e) => startDrag(e, item.id, false, true, item.endDate!, item.endDate!, item.href, item.expectedMilestoneStartDate ?? null)
          : undefined}
        onPointerMove={isDraggable ? (e) => moveDrag(e, item.id) : undefined}
        onPointerUp={isDraggable ? (e) => endDrag(e, item.id) : undefined}
        onPointerCancel={isDraggable ? () => cancelDrag(item.id) : undefined}
        onClick={isDraggable ? undefined : () => router.push(item.href)}
      >
        <div
          className={cn("w-full h-full shadow-sm", barColorClass, item.status === "CANCELLED" && "opacity-40")}
          style={{ transform: "rotate(45deg)", ...barInlineStyle }}
        />
        <div
          className="absolute inset-0 hover:ring-2 hover:ring-white/60 transition-all pointer-events-none"
          style={{ transform: "rotate(45deg)" }}
        />
      </div>
    );

    return (
      <Tooltip>
        <TooltipTrigger asChild>{markerEl}</TooltipTrigger>
        <TooltipContent side="top" className="max-w-[260px] space-y-2 p-3">
          <div>
            <p className="font-semibold text-sm leading-snug">{item.title}</p>
            <p className="text-[11px] text-muted-foreground">Milestone</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <span className={cn("inline-flex items-center text-[11px] px-2 py-0.5 rounded-full font-medium text-white", barColorClass)} style={barInlineStyle}>
              {displayLabel}
            </span>
            {item.overdue && (
              <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-medium bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400">
                <AlertTriangle className="h-2.5 w-2.5" />
                Overdue
              </span>
            )}
            {item.extendsPastProject && (
              <span className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full font-medium bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400">
                <CalendarClock className="h-2.5 w-2.5" />
                Ends after project end date
              </span>
            )}
          </div>
          {item.endDate && (
            <p className="text-xs">
              <span className="text-muted-foreground">{isExpectedMode ? "Expected date:" : "Date:"}</span>{" "}
              {formatDateOnly(item.endDate)}
            </p>
          )}
          {isDraggable && (
            <p className="text-[10px] text-muted-foreground border-t pt-1.5">{isExpectedMode ? (item.expectedMilestoneStartDate ? "Drag to move Expected Start / Finish together" : "Drag to move Expected Finish") : "Drag to move date"}</p>
          )}
        </TooltipContent>
      </Tooltip>
    );
  }

  // ── Render ────────────────────────────────────────────────────────────────

  // ── Row rendering (one flat row list; see flatRows / rowWindow) ──
  // The JSX below is the chart's row markup, unchanged — only lifted into
  // per-kind helpers so the full and the windowed paths render identically.
  const renderGroupRow = (group: GanttGroup) => {
    const isCollapsed = collapsed.has(group.id);
    return (
                        <div className="flex" style={{ height: ROW_H }} data-gantt-row={group.id} data-gantt-row-kind="project">
                          <div
                            className="sticky left-0 z-20 flex-none bg-muted border-r overflow-hidden"
                            style={{ width: "var(--gantt-left)" }}
                            data-gantt-cell="left"
                          >
                            <div className="flex items-center gap-1.5 px-2 h-full min-w-0">
                              <button onClick={() => toggleCollapse(group.id)} className="flex-shrink-0 text-muted-foreground hover:text-foreground transition-colors" aria-label={isCollapsed ? "Expand" : "Collapse"}>
                                {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                              </button>
                              <span className={cn("h-2 w-2 rounded-full flex-shrink-0", !group.statusColor && (STATUS_BAR[group.status] ?? "bg-slate-400"))} style={group.statusColor ? { backgroundColor: group.statusColor } : undefined} />
                              {group.ownerImage !== undefined && (
                                <Avatar className="h-5 w-5 flex-shrink-0">
                                  <AvatarImage src={group.ownerImage ?? undefined} />
                                  <AvatarFallback className="text-[9px]">{getInitials(group.ownerName)}</AvatarFallback>
                                </Avatar>
                              )}
                              <Link href={group.href} title={group.title} className="min-w-0 font-semibold text-xs truncate hover:text-primary transition-colors">
                                {group.title}
                              </Link>
                              {group.overdue && (
                                <AlertTriangle className="h-3 w-3 text-red-600 dark:text-red-400 flex-shrink-0" aria-label="Overdue" />
                              )}
                              {group.progress > 0 && (
                                <span className="text-[10px] text-muted-foreground flex-shrink-0 ml-auto">{group.progress}%</span>
                              )}
                            </div>
                          </div>
                          <div className="relative flex-none" style={{ width: totalWidth, height: ROW_H }} data-gantt-cell="timeline">
                            {/* Called as a function, NOT mounted as <Bar/>: Bar is
                                declared inside GanttChart, so as a component its
                                identity changed every render and React re-mounted
                                the bar — a refresh landing mid-drag then lost the
                                pointer capture. As a call, the returned elements
                                keep a stable identity across re-renders. */}
                            {Bar({
                              item: { id: group.id, title: group.title, status: group.status, statusLabel: group.statusLabel, statusColor: group.statusColor, startDate: group.startDate, endDate: group.endDate, progress: group.progress, href: group.href, ownerName: group.ownerName, ownerImage: group.ownerImage, overdue: group.overdue, facilitiesStartLabel: group.facilitiesStartLabel, facilitiesEndLabel: group.facilitiesEndLabel, readOnly: group.readOnly },
                              barH: 24,
                              isGroup: true,
                            })}
                          </div>
                        </div>
    );
  };
  const renderChildRow = (group: GanttGroup, child: GanttItem) => {
                          const extendsPastProject = !!(child.endDate && group.endDate && new Date(child.endDate) > new Date(group.endDate));
                          return (
                            <div key={child.id} className="flex hover:bg-muted/5 transition-colors" style={{ height: ROW_H }} data-gantt-row={child.id} data-gantt-row-kind={child.type}>
                              <div
                                className="sticky left-0 z-20 flex-none bg-background border-r overflow-hidden"
                                style={{ width: "var(--gantt-left)" }}
                                data-gantt-cell="left"
                              >
                                <div className={cn("flex items-center gap-1.5 pr-2 h-full min-w-0", compactPanel ? "pl-5" : "pl-8")}>
                                  {child.type === "milestone" ? (
                                    <div className={cn("h-2 w-2 flex-shrink-0 rotate-45", !child.statusColor && (STATUS_BAR[child.status] ?? "bg-slate-400"))} style={child.statusColor ? { backgroundColor: child.statusColor } : undefined} />
                                  ) : (
                                    <span className={cn("h-1.5 w-1.5 rounded-full flex-shrink-0", !child.statusColor && (STATUS_BAR[child.status] ?? "bg-slate-400"))} style={child.statusColor ? { backgroundColor: child.statusColor } : undefined} />
                                  )}
                                  {child.type !== "milestone" && child.assigneeImage !== undefined && (
                                    <Avatar className="h-4 w-4 flex-shrink-0">
                                      <AvatarImage src={child.assigneeImage ?? undefined} />
                                      <AvatarFallback className="text-[8px]">{getInitials(child.assigneeName)}</AvatarFallback>
                                    </Avatar>
                                  )}
                                  <Link href={child.href} title={child.title} className="min-w-0 text-xs truncate hover:text-primary transition-colors">
                                    {child.title}
                                  </Link>
                                  {child.overdue && (
                                    <AlertTriangle className="h-3 w-3 text-red-600 dark:text-red-400 flex-shrink-0" aria-label="Overdue" />
                                  )}
                                  {extendsPastProject && (
                                    <CalendarClock
                                      className="h-3 w-3 text-amber-600 dark:text-amber-400 flex-shrink-0"
                                      aria-label="Ends after project end date"
                                    >
                                      <title>Ends after project end date</title>
                                    </CalendarClock>
                                  )}
                                  {!compactPanel && child.type === "milestone" && (
                                    <span className="text-[9px] px-1 py-0.5 rounded font-medium flex-shrink-0 ml-auto bg-violet-50 text-violet-700 border border-violet-200">
                                      M
                                    </span>
                                  )}
                                  {!compactPanel && child.type !== "milestone" && child.priority && PRIORITY_CLS[child.priority] && (
                                    <span className={cn("text-[9px] px-1 py-0.5 rounded font-medium flex-shrink-0 ml-auto", PRIORITY_CLS[child.priority])}>
                                      {child.priority}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="relative flex-none" style={{ width: totalWidth, height: ROW_H }} data-gantt-cell="timeline">
                                {child.type === "milestone"
                                  ? MilestoneMarker({ item: { ...child, extendsPastProject } })
                                  : Bar({ item: { ...child, extendsPastProject }, barH: 16, isGroup: false })
                                }
                              </div>
                            </div>
                          );
  };
  const renderUnscheduledHeader = () => (
                      <div className="bg-muted/40 border-y" style={{ height: UNSCHEDULED_H }}>
                        <div className="sticky left-0 inline-flex h-full items-center px-4">
                          <span className="text-xs font-medium text-muted-foreground whitespace-nowrap">
                            Unscheduled — {unscheduledItems.length} item{unscheduledItems.length !== 1 ? "s" : ""} without {isExpectedMode ? "Expected dates" : "dates"}
                          </span>
                        </div>
                      </div>
  );
  const renderUnscheduledRow = (item: UnscheduledRowItem) => (
                        <div key={`u-${item.id}`} className="flex hover:bg-muted/5" style={{ height: ROW_H }} data-gantt-row={item.id} data-gantt-row-kind="unscheduled">
                          <div
                            className="sticky left-0 z-20 flex-none bg-background border-r overflow-hidden"
                            style={{ width: "var(--gantt-left)" }}
                            data-gantt-cell="left"
                          >
                            <div className={cn("flex items-center gap-1.5 h-full min-w-0", item.isGroup ? "px-7" : "pl-8 pr-2")}>
                              {item.isMilestone ? (
                                <div className={cn("h-2 w-2 flex-shrink-0 rotate-45", !item.statusColor && (STATUS_BAR[item.status] ?? "bg-slate-400"))} style={item.statusColor ? { backgroundColor: item.statusColor } : undefined} />
                              ) : (
                                <span className={cn("rounded-full flex-shrink-0", item.isGroup ? "h-2 w-2" : "h-1.5 w-1.5", !item.statusColor && (STATUS_BAR[item.status] ?? "bg-slate-400"))} style={item.statusColor ? { backgroundColor: item.statusColor } : undefined} />
                              )}
                              <Link href={item.href} title={item.title} className={cn("min-w-0 truncate hover:text-primary transition-colors text-muted-foreground/70", item.isGroup ? "text-xs font-semibold" : "text-xs")}>
                                {item.title}
                              </Link>
                            </div>
                          </div>
                          <div className="relative flex-none" style={{ width: totalWidth, height: ROW_H }} data-gantt-cell="timeline">
                            <div className="flex h-full items-center pl-3">
                              <span className="text-[11px] text-muted-foreground/50 italic select-none whitespace-nowrap">{isExpectedMode ? "No Expected dates set" : "No dates set"}</span>
                            </div>
                          </div>
                        </div>
  );
  const renderFlatRow = (row: FlatRow) => {
    if (row.kind === "group") return <Fragment key={row.key}>{renderGroupRow(row.group)}</Fragment>;
    if (row.kind === "child") return <Fragment key={row.key}>{renderChildRow(row.group, row.child)}</Fragment>;
    if (row.kind === "unscheduled-header") return <Fragment key={row.key}>{renderUnscheduledHeader()}</Fragment>;
    return <Fragment key={row.key}>{renderUnscheduledRow(row.item)}</Fragment>;
  };

  return (
    <TooltipProvider delayDuration={200}>
      <div className="space-y-3 min-w-0">

        {/* Toolbar */}
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1 border rounded-lg p-1 bg-background">
            {(["day", "week", "month"] as ViewMode[]).map((m) => (
              <Button key={m} variant={viewMode === m ? "default" : "ghost"} size="sm" className="h-7 px-3 text-xs capitalize" onClick={() => setViewMode(m)}>
                {m}
              </Button>
            ))}
          </div>

          {timelineMode && <TimelineModeToggle mode={timelineMode} />}

          <Button
            variant="outline"
            size="sm"
            className="h-9 gap-1.5 text-xs"
            onClick={scrollToToday}
            disabled={todayExcludedByRange}
            title={todayExcludedByRange ? "Today is outside the selected date range" : "Scroll to today"}
            data-testid="gantt-today-button"
          >
            <CalendarDays className="h-3.5 w-3.5" />
            Today
          </Button>

          <div className="flex items-center border rounded-lg divide-x bg-background overflow-hidden">
            <Button variant="ghost" size="sm" className="h-9 gap-1.5 text-xs rounded-none border-0" onClick={expandAll}>
              <Maximize2 className="h-3.5 w-3.5" />
              Expand all
            </Button>
            <Button variant="ghost" size="sm" className="h-9 gap-1.5 text-xs rounded-none border-0" onClick={collapseAll}>
              <Minimize2 className="h-3.5 w-3.5" />
              Collapse all
            </Button>
          </div>

          {/* Below sm the filters take the full row (two selects side by
              side, search full width) instead of overflowing the viewport;
              from sm up every class resolves to the original desktop layout
              (ml-auto, 150px selects, w-44 search). */}
          <div className="flex w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto sm:flex-nowrap">
            {!externalFilters && (<>
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger className="h-9 w-[calc(50%-0.25rem)] sm:w-[150px] text-xs">
                <SelectValue placeholder="All statuses" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All statuses</SelectItem>
                {allStatuses.map((s) => (
                  <SelectItem key={s} value={s}>{statusLabelFor(s)}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={priorityFilter} onValueChange={setPriorityFilter}>
              <SelectTrigger className="h-9 w-[calc(50%-0.25rem)] sm:w-[150px] text-xs">
                <SelectValue placeholder="All priorities" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All priorities</SelectItem>
                {priorityOptions.map((p) => (
                  <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            </>)}

            <div className="relative w-full sm:w-auto">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search..." className="h-9 pl-8 pr-8 w-full sm:w-44 text-xs" />
              {search && (
                <button onClick={() => setSearch("")} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground" aria-label="Clear search">
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>

        {isExpectedMode && (
          <p className="text-xs text-muted-foreground" data-testid="timeline-expected-note">
            Showing <span className="font-medium text-foreground">Expected</span> Start / Finish dates. Dragging changes Expected dates only — Actual dates are never modified.
          </p>
        )}

        {/* Legend */}
        <StatusLegend entries={activityStatusLegendEntries} />

        {/* Chart — split layout: a bounded, sticky left Project/Activity
            panel and a flexible timeline, inside ONE scroll viewport. Both
            panels are cells of the same fixed-height rows, so vertical
            scrolling and row alignment are inherently identical (no JS
            scroll syncing), and the date header is the same element tree
            as the date columns, so it can't drift from them horizontally.
            The left width is explicit (--gantt-left), never content-sized —
            see lib/gantt-layout.ts for why the old <table> broke. */}
        <div
          ref={chartRef}
          data-testid="gantt-chart"
          data-hydrated={hydrated ? "true" : undefined}
          className="relative min-w-0 rounded-lg border bg-background overflow-hidden [container-type:inline-size]"
          style={{ ["--gantt-left" as string]: leftPanelCss } as React.CSSProperties}
        >
          <div
            ref={scrollRef}
            data-testid="gantt-scroll"
            // Read-only geometry hints (browser verification): the timeline's
            // first day and the zoom's px/day, so a day ↔ scroll offset
            // mapping can be checked without re-deriving the bounds.
            data-view-start={format(viewStart, "yyyy-MM-dd")}
            data-px-per-day={pxPerDay}
            className="overflow-auto overscroll-contain"
            style={{ maxHeight: CHART_MAX_H }}
          >
            <div className="relative text-sm" style={{ width: `calc(var(--gantt-left) + ${totalWidth}px)`, minWidth: "100%" }}>
              {/* ── Header (sticky top; its Name cell is also sticky left) ── */}
              <div className="sticky top-0 z-30 flex" style={{ height: HEADER_H }}>
                <div
                  className="sticky left-0 z-10 flex flex-none flex-col bg-muted border-b border-r"
                  style={{ width: "var(--gantt-left)" }}
                  data-testid="gantt-left-header"
                >
                  <div style={{ height: TOP_H }} />
                  <div className="flex items-center px-3 font-medium text-muted-foreground text-xs" style={{ height: BTM_H }}>
                    Name
                  </div>
                </div>
                <div className="relative flex-1 bg-muted border-b" style={{ minWidth: totalWidth }} data-testid="gantt-timeline-header">
                  {topCells.map((cell, i) => (
                    <div key={i} className="absolute top-0 flex items-center border-r" style={{ left: cell.left, width: cell.width, height: TOP_H }}>
                      {/* Sticky at the visible timeline edge (right of the panel), so a
                          partly scrolled month/year still shows its label. */}
                      <span className="sticky px-2 text-[10px] font-semibold text-muted-foreground truncate" style={{ left: "var(--gantt-left)" }}>{cell.label}</span>
                    </div>
                  ))}
                  {weekendStripes.map((s, i) => (
                    <div key={i} className="absolute bg-muted-foreground/8 pointer-events-none" style={{ left: s.left, width: s.width, top: TOP_H, height: BTM_H }} />
                  ))}
                  {btmCells.map((cell, i) => (
                    <div key={i} data-testid="gantt-scale-cell" className={cn("absolute flex items-center justify-center border-r border-t overflow-hidden", cell.highlight && "bg-primary/15")} style={{ left: cell.left, width: cell.width, top: TOP_H, height: BTM_H }}>
                      <span className={cn("text-[10px] truncate px-0.5", cell.highlight ? "text-primary font-bold" : "text-muted-foreground")}>
                        {cell.label}
                      </span>
                    </div>
                  ))}
                  {showToday && (
                    <div data-testid="gantt-today-line" className="absolute w-0.5 bg-red-500 pointer-events-none z-10" style={{ left: todayPx, top: TOP_H, height: BTM_H }} />
                  )}
                </div>
              </div>

              {scheduledGroups.length === 0 && unscheduledItems.length === 0 ? (
                <div className="sticky left-0 py-20 px-4 text-center text-muted-foreground text-sm" style={{ width: chartWidth ?? "100%" }}>
                  {isExpectedMode
                    ? "No items to display. Add Expected Start / Finish dates to projects and activities to see them here."
                    : "No items to display. Add dates to projects and activities to see them here."}
                </div>
              ) : (
                <>
                  {/* Body background — weekend stripes + today line drawn ONCE
                      for the whole timeline body (not per row), under the
                      sticky panel and header. */}
                  <div
                    aria-hidden
                    className="absolute pointer-events-none"
                    style={{ left: "var(--gantt-left)", top: HEADER_H, width: totalWidth, height: totalTableHeight - HEADER_H }}
                  >
                    {weekendStripes.map((s, i) => (
                      <div key={i} className="absolute inset-y-0 bg-muted/40" style={{ left: s.left, width: s.width }} />
                    ))}
                    {showToday && <div className="absolute inset-y-0 w-0.5 bg-red-500/70 z-10" style={{ left: todayPx }} />}
                  </div>

                  {rowWindow.topPad > 0 && <div aria-hidden style={{ height: rowWindow.topPad }} />}
                  {rowWindow.rows.map(renderFlatRow)}
                  {rowWindow.bottomPad > 0 && <div aria-hidden style={{ height: rowWindow.bottomPad }} />}
                  {"pinned" in rowWindow && rowWindow.pinned && (
                    <div className="absolute inset-x-0" style={{ top: rowWindow.pinned.top }}>
                      {renderFlatRow(rowWindow.pinned.row)}
                    </div>
                  )}
                </>
              )}

              {dependencyArrows.length > 0 && (
                <svg
                  className="absolute top-0 pointer-events-none"
                  style={{ zIndex: 15, left: "var(--gantt-left)" }}
                  width={totalWidth}
                  height={totalTableHeight}
                  overflow="visible"
                >
                  <defs>
                    {Object.entries(DEP_COLORS).map(([type, color]) => (
                      <marker
                        key={type}
                        id={`dep-arrow-${type}`}
                        markerWidth="6"
                        markerHeight="6"
                        refX="5"
                        refY="3"
                        orient="auto"
                      >
                        <path d="M0,0 L6,3 L0,6 Z" fill={color} />
                      </marker>
                    ))}
                  </defs>
                  {dependencyArrows.map((arrow, i) => (
                    <path
                      key={i}
                      d={arrow.path}
                      stroke={arrow.color}
                      strokeWidth={1.5}
                      fill="none"
                      markerEnd={`url(#${arrow.markerId})`}
                      strokeDasharray="4 2"
                      opacity={0.75}
                    />
                  ))}
                </svg>
              )}
            </div>
          </div>

          {/* Draggable divider — sits on the panel boundary, outside the
              scroll viewport so it never scrolls away. Pointer + keyboard
              (←/→, Shift for larger steps, Home/End, Enter = default). */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize project and activity panel"
            aria-valuenow={leftW}
            aria-valuemin={leftPanelBounds(chartWidth).min}
            aria-valuemax={leftPanelBounds(chartWidth).max}
            tabIndex={0}
            data-testid="gantt-divider"
            className="group absolute top-0 bottom-0 z-40 -ml-1.5 w-3 cursor-col-resize touch-none select-none focus-visible:outline-none"
            style={{ left: "var(--gantt-left)" }}
            onPointerDown={onDividerPointerDown}
            onPointerMove={onDividerPointerMove}
            onPointerUp={onDividerPointerEnd}
            onPointerCancel={onDividerPointerEnd}
            onDoubleClick={() => commitLeftWidth(GANTT_LEFT_PANEL.default)}
            onKeyDown={onDividerKeyDown}
            title="Drag to resize · double-click to reset"
          >
            <div className="mx-auto h-full w-px bg-transparent transition-colors group-hover:w-0.5 group-hover:bg-primary/50 group-active:bg-primary group-focus-visible:w-0.5 group-focus-visible:bg-primary" />
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
