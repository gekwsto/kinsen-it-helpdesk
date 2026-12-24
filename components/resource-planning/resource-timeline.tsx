"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { format, isSameDay } from "date-fns";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn, formatDateOnly, getInitials } from "@/lib/utils";
import { AlertTriangle, Search } from "lucide-react";
import type { ResourceEvent, ResourcePlanningResource } from "@/lib/services/resource-planning-service";
import type { OutOfOfficeEntryDto } from "@/lib/services/out-of-office-service";
import { OUT_OF_OFFICE_DISPLAY } from "@/lib/out-of-office-display";
import type { ResourcePlanningView } from "@/components/resource-planning/resource-planning-toolbar";
import { assignLanes, BAR_H, LANE_GAP, LANE_TOP, BASE_ROW_H } from "@/lib/resource-planning-lanes";
import { clampDragDelta } from "@/lib/resource-planning-drag-bounds";
import { findHoveredResourceId, isReassignment, resolveDragOutcome, type RowBound } from "@/lib/resource-planning-drag-target";
import { getClippedBarMetrics } from "@/lib/resource-planning-bar-metrics";
import { computePxPerDay } from "@/lib/resource-planning-column-sizing";
import { computeResourceRowHeights } from "@/lib/resource-planning-row-heights";
import { shiftActivityDate } from "@/lib/resource-planning-date-math";
import { calendarDaysBetween, dateOnlyAsLocalDate, shiftDateOnly, toDateOnlyIso } from "@/lib/date-only";
import { shouldKeepLocal, recordConfirmedWrite } from "@/lib/timeline-reconcile";
import { ACTIVITY_PRIORITY_LABEL } from "@/lib/activity-priority";
import { STATUS_LABEL, PRIORITY_CLS } from "@/components/gantt/status-colors";
import { resolveResourcePlanningClassification } from "@/lib/resource-planning-classification";
import { buildSchedulingPatch, UNSPECIFIED_TIMELINE_MODE, type TimelineMode } from "@/lib/timeline-mode";

export interface ResourceRow extends ResourcePlanningResource {
  roleLabel: string;
  utilization: { count: number; label: string; className: string };
}

interface ResourceTimelineProps {
  resources: ResourceRow[];
  events: ResourceEvent[];
  rangeStart: Date;
  rangeEnd: Date;
  view: ResourcePlanningView;
  /** Server-computed via the same canActOnEntity(..., "activity.edit") the PATCH route itself re-checks — resourcePlanning.view alone never implies this. */
  canEdit: boolean;
  /** Events' start/end are already resolved server-side for this mode; a drag writes only this mode's own date fields (buildSchedulingPatch). Omitted = Actual. */
  timelineMode?: TimelineMode;
  /** Out of Office entries of these rows in the visible window — identical in both timeline modes; never draggable (lib/services/out-of-office-service.ts). */
  outOfOffice?: OutOfOfficeEntryDto[];
}

const oooRangeText = (e: Pick<OutOfOfficeEntryDto, "startDate" | "endDate">) =>
  e.startDate === e.endDate ? formatDateOnly(e.startDate) : `${formatDateOnly(e.startDate)} – ${formatDateOnly(e.endDate)}`;
/** Inclusive date-only overlap of an Activity's placed dates with an absence. */
const overlapsAbsence = (start: string, end: string, a: Pick<OutOfOfficeEntryDto, "startDate" | "endDate">) =>
  toDateOnlyIso(start).slice(0, 10) <= a.endDate && toDateOnlyIso(end).slice(0, 10) >= a.startDate;

// Drag mechanics below are standalone (this component groups by agent, not
// by project/activity, so it doesn't share Gantt's GanttGroup/GanttItem
// shape). Bar BACKGROUNDS are Resource-Planning-specific: classification only
// (lib/resource-planning-classification.ts — Day-to-Day Task / Extra
// Requirement / Originally Planned), never status. The tooltip's status
// label and priority pill still use the shared
// components/gantt/status-colors.ts maps.
//
// Day-column width is NOT a fixed constant — a fixed px-per-day either
// leaves a large blank strip on wide screens or forces the chart wider than
// its container on laptops (the bug this replaces). Instead it's derived
// from the scroll container's own measured width (see the ResizeObserver
// below) via computePxPerDay (lib/resource-planning-column-sizing.ts),
// which is view-mode aware (week/month get different [min, max] bounds —
// see that module) and clamped to a readable range; only when the clamp
// hits its floor does horizontal scroll kick in, contained to this chart's
// own overflow-x-auto box, never the page.
const LEFT_W = 220;
// BAR_H/LANE_GAP/LANE_TOP (per-lane geometry for overlapping-event stacking
// within a resource row) live in lib/resource-planning-lanes.ts, alongside
// assignLanes itself, so the lane-index-to-pixel-offset math here and the
// per-row required-height formula there (used by computeResourceRowHeights,
// lib/resource-planning-row-heights.ts) can never drift out of sync.

// Explicit height applied to the day-header row (below) so
// computeResourceRowHeights' availableHeight math has an exact figure to
// subtract instead of guessing at the header's intrinsic content height.
const HEADER_ROW_H = 36;
// See the minChartHeight effect below — matches app/(main)/layout.tsx's
// <main className="p-6"> bottom padding exactly (24px = p-6).
const PAGE_BOTTOM_PADDING = 24;
// Absolute floor so a short/awkward viewport (e.g. scrolled mid-page on a
// small laptop) never computes a collapsed or negative min-height.
const MIN_CHART_HEIGHT = 320;


type DragMeta = {
  id: string; // activity id — used for the PATCH and optimistic local-state update
  barKey: string; // `${resourceId}:${eventId}` — the same activity assigned to multiple agents renders one bar per row, so barElRefs must be keyed per-row, not per-activity (see barElRefs below)
  start: string;
  end: string;
  href: string;
  startX: number;
  startY: number;
  originalLeft: number; // this bar's own static left, in day-grid-local px (excludes LEFT_W) — the drag boundary clamp below
  barWidth: number;
  originResourceId: string;
  originalOwnerId: string | null; // snapshot for revert-on-failure of a cross-row Owner reassignment
  rowBounds: RowBound[]; // snapshotted at drag-start, ONLY for resources eligible as an activity-assignment target — see findHoveredResourceId; re-snapshotted on scroll, see handleScrollDuringDrag
  hoverResourceId: string | null; // mutated during moveDrag (a ref field, not React state — no re-render per pointermove), read at drop
};

// Owner-based board: a cross-row move changes ONLY ownerId (Related Users are
// never part of this board's state and are never sent by it).
function applyMove(events: ResourceEvent[], id: string, newStart: string, newEnd: string, newOwnerId?: string | null): ResourceEvent[] {
  return events.map((e) =>
    e.id === id ? { ...e, start: newStart, end: newEnd, ...(newOwnerId !== undefined ? { ownerId: newOwnerId } : {}) } : e
  );
}

/**
 * Resources/events are already fully scoped and date-windowed server-side
 * (see resource-planning-service.ts); this component owns no filtering
 * state beyond an on-top-of-already-scoped-data text search. Date navigation
 * and view mode live in resource-planning-toolbar.tsx (URL-driven). Drag
 * mechanics (DOM-ref transform during move, zero re-renders, <5px counts as
 * a click, day math, optimistic update + revert-on-failure) are ported from
 * components/gantt/gantt-chart.tsx's startDrag/moveDrag/endDrag — same
 * PATCH /api/activities/[id] target, same {startDate, dueDate} body shape,
 * now also sending `ownerId` (the Activity Owner — the board's only
 * allocation source; Related Users are never touched) when the drop lands on a different
 * resource's row (see lib/resource-planning-drag-target.ts) — the bar
 * itself never visually leaves its own row during the drag (its origin
 * row's overflow-hidden would clip it if it did), the target row is
 * indicated with an outline instead, snapped on drop.
 */
export function ResourceTimeline({ resources, events, rangeStart, rangeEnd, view, canEdit, timelineMode, outOfOffice = [] }: ResourceTimelineProps) {
  const isExpectedMode = timelineMode === "expected";
  const router = useRouter();
  const [search, setSearch] = useState("");

  // Optimistic local mirror of `events` — updated immediately on drop, kept
  // in sync from props otherwise, skipping ids still in-flight (same
  // pendingSaves pattern gantt-chart.tsx uses).
  const [localEvents, setLocalEvents] = useState<ResourceEvent[]>(events);
  const pendingSaves = useRef(new Set<string>());
  // Per-activity monotonic request counter. Two drags on the SAME activity
  // in quick succession (e.g. the user nudges a bar, then immediately drags
  // it again before the first PATCH's network round-trip finishes) each
  // fire their own PATCH; nothing guarantees those responses arrive in the
  // order the requests were sent. Without this guard, whichever response
  // happens to arrive LAST wins — even if it belongs to the OLDER of the two
  // requests — silently reverting the activity to a stale position after a
  // newer drag already "succeeded" on screen. Each endDrag call claims the
  // next sequence number for its activity id before firing the fetch; when
  // the response comes back, it's only allowed to touch localEvents/
  // pendingSaves/router.refresh if it still holds the CURRENT sequence
  // number for that id — an outdated response is a no-op.
  const activityRequestSeq = useRef(new Map<string, number>());
  // The seq check above only protects the CLIENT's own state from a stale
  // RESPONSE — it does nothing to stop the stale REQUEST itself from still
  // reaching the server and overwriting the newer drag's already-committed
  // write once its delayed round-trip finally completes (confirmed while
  // investigating: without this, the DB itself silently regresses to the
  // older drag's dates a couple seconds later, even though the client-side
  // guard above hid the symptom from the UI). Aborting the previous
  // in-flight PATCH for the same activity before firing a new one closes
  // that window at its actual source — the browser drops the old request
  // rather than letting two writes for the same activity race each other on
  // the wire.
  const activityAbortControllers = useRef(new Map<string, AbortController>());
  // Guards the post-fetch state mutations in endDrag against firing after
  // the component itself has unmounted (route navigation away mid-flight).
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      // A drag in progress at unmount (route navigation away mid-gesture)
      // would otherwise leak this listener — the DOM node itself is gone so
      // no more pointer events fire to reach the endDrag/cancelDrag cleanup.
      window.removeEventListener("scroll", stableScrollListener, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // id → committed updatedAt from our own successful PATCH (lib/timeline-reconcile.ts).
  const confirmedSaves = useRef(new Map<string, string>());
  // A server snapshot that arrived DURING an active drag — applied once the
  // gesture ends or is cancelled, so a refresh never moves rows/lanes under
  // the pointer (the row bounds snapshotted at drag start stay valid).
  const deferredEvents = useRef<ResourceEvent[] | null>(null);

  // Server snapshot → local state: keeps the local copy only for an
  // activity still in flight, or one whose snapshot predates our own
  // committed write (older updatedAt) — see lib/timeline-reconcile.ts.
  function reconcileWithServer(server: ResourceEvent[]) {
    const state = { pending: pendingSaves.current, confirmed: confirmedSaves.current };
    const keep = new Set(server.filter((e) => shouldKeepLocal(e.id, e.updatedAt, state)).map((e) => e.id));
    if (keep.size === 0) {
      setLocalEvents(server);
      return;
    }
    setLocalEvents((prev) => server.map((serverEvent) => (keep.has(serverEvent.id) ? prev.find((e) => e.id === serverEvent.id) ?? serverEvent : serverEvent)));
  }

  useEffect(() => {
    if (dragRef.current) {
      deferredEvents.current = events;
      return;
    }
    deferredEvents.current = null;
    reconcileWithServer(events);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events]);

  /** Applies a snapshot deferred during the gesture that just ended/was cancelled. */
  function flushDeferredSnapshot() {
    const server = deferredEvents.current;
    if (!server) return;
    deferredEvents.current = null;
    reconcileWithServer(server);
  }

  // Keyed by barKey (`${resourceId}:${eventId}`), NOT the bare activity id —
  // an activity assigned to multiple agents renders one bar per agent row,
  // and a plain `Map<eventId, HTMLDivElement>` would have the later-rendered
  // row's bar silently overwrite the earlier one's ref entry. Dragging the
  // first row's bar would then look up (and visually move) whatever row
  // rendered last instead — the actual cause of "drag the top event, a
  // different one moves."
  const barElRefs = useRef(new Map<string, HTMLDivElement>());
  const dragRef = useRef<DragMeta | null>(null);
  // Each resource row's own day-grid container — used only to snapshot
  // screen-space bounding boxes at drag-start and on scroll (see startDrag /
  // handleScrollDuringDrag) for cross-row hit-testing; never read on every
  // pointermove.
  const rowContainerRefs = useRef(new Map<string, HTMLDivElement>());
  // The row currently outlined as a drop target during an active
  // cross-row drag — tracked so moveDrag can clear the PREVIOUS row's
  // outline when the pointer moves to a new one, without React state/
  // re-renders.
  const highlightedRowElRef = useRef<HTMLDivElement | null>(null);

  const days = useMemo(() => {
    // Counted on UTC calendar dates (the range is computed that way server-
    // side), so the column count never gains/loses a day to the browser's
    // time zone or DST.
    const totalDays = calendarDaysBetween(rangeStart, rangeEnd) + 1;
    // Each column is the stored UTC calendar day, bridged to local noon
    // (lib/date-only.ts) so its label/weekday is identical in every time
    // zone and the server render matches the client hydration.
    return Array.from({ length: totalDays }, (_, i) => dateOnlyAsLocalDate(shiftDateOnly(rangeStart, i)));
  }, [rangeStart, rangeEnd]);
  // Same bridge for the visible range edges used by bar geometry below.
  const visibleStart = useMemo(() => dateOnlyAsLocalDate(rangeStart), [rangeStart]);
  const visibleEnd = useMemo(() => dateOnlyAsLocalDate(rangeEnd), [rangeEnd]);
  // The viewer's local "today" is browser-only (the server's day can differ):
  // null for the server and hydration renders, set before first paint.
  const [today, setToday] = useState<Date | null>(null);
  useLayoutEffect(() => {
    setToday(new Date());
  }, []);

  // Measures the scroll container's own box (not affected by its scrollable
  // inner content) so day-column width can fill the real available space
  // instead of a fixed constant — see computePxPerDay below.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setContainerWidth(el.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width) setContainerWidth(width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Fills real available viewport height instead of sitting at whatever
  // height the row count happens to produce, which used to leave a large
  // dead strip below a short chart. Driven by an actual measurement (this
  // element's own top offset vs. window.innerHeight), not a guessed
  // constant — ResizeObserver only reports an element's OWN box, which is
  // exactly what's being computed here, so viewport size (window resize /
  // orientation change) is what's listened to instead, same as any
  // viewport-relative layout has to be. PAGE_BOTTOM_PADDING matches
  // app/(main)/layout.tsx's own `<main className="p-6">` bottom padding
  // (24px) so the chart's bottom edge lines up with the rest of the page's
  // content instead of leaving that padding as extra forced scroll.
  const [minChartHeight, setMinChartHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const recompute = () => {
      const top = el.getBoundingClientRect().top;
      const available = window.innerHeight - top - PAGE_BOTTOM_PADDING;
      setMinChartHeight(Math.max(MIN_CHART_HEIGHT, available));
    };
    recompute();
    window.addEventListener("resize", recompute);
    return () => window.removeEventListener("resize", recompute);
  }, []);

  const { pxPerDay } = useMemo(
    () => computePxPerDay({ viewMode: view, containerWidth, leftColumnWidth: LEFT_W, daysCount: days.length }),
    [containerWidth, view, days.length]
  );
  const totalWidth = days.length * pxPerDay;

  const filteredEvents = useMemo(() => {
    if (!search) return localEvents;
    const q = search.toLowerCase();
    return localEvents.filter((e) => e.title.toLowerCase().includes(q) || (e.projectTitle ?? "").toLowerCase().includes(q));
  }, [localEvents, search]);

  // Each resource's events get their own dedicated lane, one per activity —
  // see lib/resource-planning-lanes.ts for why (no more shared/packed
  // lanes), ordered most-urgent-first via the same canonical priority rank
  // the server already applies as its own default sort.
  const { eventsByResource, laneByEvent, laneCountByResource } = useMemo(() => {
    const byResource = new Map<string, ResourceEvent[]>();
    for (const r of resources) byResource.set(r.id, []);
    // Owner-based: exactly one bar per Activity, on its Owner's row.
    for (const e of filteredEvents) {
      if (e.ownerId) byResource.get(e.ownerId)?.push(e);
    }

    const { laneByKey, laneCountByResource } = assignLanes(
      new Map(
        [...byResource].map(([resourceId, resourceEvents]) => [
          resourceId,
          resourceEvents.map((e) => ({ id: e.id, start: e.start!, end: e.end!, title: e.title, priority: e.priority })),
        ])
      )
    );

    return { eventsByResource: byResource, laneByEvent: laneByKey, laneCountByResource };
  }, [resources, filteredEvents]);

  // Out of Office per row. One user's entries never overlap (server rule), so
  // they share ONE dedicated lane at the top of the row; that row's Activity
  // lanes start one lane lower, so neither ever hides the other. Not
  // affected by the activity/project search box (an absence is not an Activity).
  const outOfOfficeByResource = useMemo(() => {
    const map = new Map<string, OutOfOfficeEntryDto[]>();
    for (const entry of outOfOffice) {
      const list = map.get(entry.userId);
      if (list) list.push(entry);
      else map.set(entry.userId, [entry]);
    }
    return map;
  }, [outOfOffice]);
  const laneOffsetFor = (resourceId: string) => (outOfOfficeByResource.has(resourceId) ? 1 : 0);

  // Distributes real leftover vertical space (chart height minus the
  // header row) into the resource rows themselves, up to a readable cap,
  // before any of it becomes filler grid — see
  // lib/resource-planning-row-heights.ts. Before minChartHeight is first
  // measured, availableHeight is 0, so every row simply renders at its own
  // required height (no premature expansion/flash before the real
  // viewport measurement settles one frame later).
  const { heightByResourceId: rowHeights } = useMemo(() => {
    const availableHeight = minChartHeight != null ? Math.max(0, minChartHeight - HEADER_ROW_H) : 0;
    return computeResourceRowHeights({
      resources: resources.map((r) => {
        const activityLanes = (eventsByResource.get(r.id)?.length ?? 0) > 0 ? (laneCountByResource.get(r.id) ?? 1) : 0;
        return { resourceId: r.id, laneCount: Math.max(1, activityLanes + (outOfOfficeByResource.has(r.id) ? 1 : 0)) };
      }),
      availableHeight,
    });
  }, [resources, laneCountByResource, eventsByResource, outOfOfficeByResource, minChartHeight]);

  // ── Drag handlers (DOM-direct, zero re-renders during move) — ported from
  // components/gantt/gantt-chart.tsx's startDrag/moveDrag/endDrag/cancelDrag,
  // extended with cross-row reassignment (lib/resource-planning-drag-target.ts). ──
  //
  // Horizontal movement is clamped to the date-grid's own coordinate space
  // (originalLeft/barWidth, both excluding LEFT_W) so a bar can never be
  // dragged visually into the Agent column on the left, nor past the last
  // loaded day column on the right — the grid container itself also gets
  // overflow-hidden (below) as a second, defense-in-depth guard.
  function clampDeltaToGrid(d: DragMeta, rawDelta: number): number {
    return clampDragDelta(d.originalLeft, d.barWidth, totalWidth, rawDelta);
  }

  function clearRowHighlight() {
    const el = highlightedRowElRef.current;
    if (el) el.style.outline = "";
    highlightedRowElRef.current = null;
  }

  // Only resources that are actually valid activity-assignment targets
  // register as a droppable row at all, so hovering an ineligible row (e.g.
  // a row shown only because of historical/legacy assigned work — see
  // getResourcePlanningResources) never registers as a target; the PATCH
  // route re-validates this server-side regardless either way.
  function snapshotRowBounds(): RowBound[] {
    const rowBounds: RowBound[] = [];
    for (const r of resources) {
      if (!r.assignableFor.includes("activity")) continue;
      const el = rowContainerRefs.current.get(r.id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      rowBounds.push({ resourceId: r.id, top: rect.top, bottom: rect.bottom });
    }
    return rowBounds;
  }

  // Row rects are captured once at drag-start (not re-measured on every
  // pointermove — a real per-move getBoundingClientRect sweep would be a
  // layout-thrash cost paid on every pixel of movement). But a scroll of any
  // ancestor DURING an active drag — the page itself, or this component's
  // own horizontally-scrolling wrapper, which per the CSS overflow-x/
  // overflow-y coupling rule also becomes its own vertical scroll context
  // once its content is tall enough — shifts every row's screen position,
  // which would silently invalidate the snapshot for the rest of the
  // gesture (confirmed while investigating: a scroll mid-drag desyncs the
  // snapshot from the DOM's live position by exactly the scrolled amount,
  // corrupting cross-row hit-testing for the remainder of that drag). A
  // capturing `scroll` listener on the window re-snapshots on any such
  // scroll, so cross-row hit-testing stays correct for the rest of the drag.
  function handleScrollDuringDrag() {
    const d = dragRef.current;
    if (!d) return;
    d.rowBounds = snapshotRowBounds();
  }
  // addEventListener/removeEventListener only pair up correctly when given
  // the exact same function reference — but handleScrollDuringDrag above is
  // a fresh closure every render. If a re-render happens between
  // startDrag adding the listener and endDrag/cancelDrag removing it (e.g.
  // triggered by an unrelated router.refresh() from a DIFFERENT bar's drag
  // completing mid-gesture), removeEventListener with THAT render's closure
  // would silently fail to find/remove the one actually attached, leaking
  // it. This stable indirection is created once and never changes identity,
  // while always delegating to whichever closure is current when it fires.
  const scrollListenerRef = useRef<() => void>(() => {});
  scrollListenerRef.current = handleScrollDuringDrag;
  const stableScrollListener = useRef(() => scrollListenerRef.current()).current;

  function startDrag(
    e: React.PointerEvent<HTMLDivElement>,
    id: string,
    barKey: string,
    start: string,
    end: string,
    href: string,
    originalLeft: number,
    barWidth: number,
    originResourceId: string,
    originalOwnerId: string | null
  ) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    // Lane assignment already guarantees bars never overlap at rest, but a
    // bar being actively dragged still slides across neighboring lanes/days
    // — bump it above everything else for the duration of the gesture so it
    // never visually disappears under a bar it's passing over.
    e.currentTarget.style.zIndex = "50";

    const rowBounds = snapshotRowBounds();
    window.addEventListener("scroll", stableScrollListener, { capture: true, passive: true });

    dragRef.current = {
      id,
      barKey,
      start,
      end,
      href,
      startX: e.clientX,
      startY: e.clientY,
      originalLeft,
      barWidth,
      originResourceId,
      originalOwnerId,
      rowBounds,
      hoverResourceId: originResourceId,
    };
  }

  function moveDrag(e: React.PointerEvent<HTMLDivElement>, barKey: string) {
    const d = dragRef.current;
    if (!d || d.barKey !== barKey) return;
    const delta = clampDeltaToGrid(d, e.clientX - d.startX);
    const el = barElRefs.current.get(barKey);
    if (el) el.style.transform = `translateX(${delta}px)`;

    // The bar itself stays visually inside its own row (translateX only —
    // floating it to the pointer's Y position would require it to escape
    // its origin row's overflow-hidden, which exists on purpose to keep a
    // bar from ever visually entering the Agent column — see
    // resource-planning-drag-bounds.ts). The candidate drop target is
    // indicated by outlining that row instead, updated only when the
    // hovered row actually changes so this stays cheap on every move.
    const hovered = findHoveredResourceId(d.rowBounds, e.clientY);
    if (hovered !== d.hoverResourceId) {
      d.hoverResourceId = hovered;
      clearRowHighlight();
      if (isReassignment(d.originResourceId, hovered)) {
        const rowEl = rowContainerRefs.current.get(hovered!);
        if (rowEl) {
          rowEl.style.outline = "2px solid hsl(var(--primary))";
          rowEl.style.outlineOffset = "-2px";
          highlightedRowElRef.current = rowEl;
        }
      }
    }
  }

  async function endDrag(e: React.PointerEvent<HTMLDivElement>, barKey: string) {
    const d = dragRef.current;
    if (!d || d.barKey !== barKey) return;
    dragRef.current = null;
    // Any snapshot that arrived mid-gesture is applied now, BEFORE this
    // drop's optimistic update (queued after it, so the drop wins).
    flushDeferredSnapshot();
    clearRowHighlight();
    window.removeEventListener("scroll", stableScrollListener, { capture: true });

    const delta = clampDeltaToGrid(d, e.clientX - d.startX);
    const el = barElRefs.current.get(barKey);
    if (el) {
      el.style.transform = "";
      el.style.zIndex = "";
    }

    const daysDelta = Math.round(delta / pxPerDay);
    const totalMovementPx = Math.max(Math.abs(e.clientX - d.startX), Math.abs(e.clientY - d.startY));
    const outcome = resolveDragOutcome({ totalMovementPx, daysDelta, originResourceId: d.originResourceId, hoveredResourceId: d.hoverResourceId });

    if (outcome === "click") {
      router.push(d.href);
      return;
    }
    if (outcome === "no-op") return;

    const id = d.id;
    const reassigning = isReassignment(d.originResourceId, d.hoverResourceId);
    const targetResourceId = d.hoverResourceId; // non-null whenever reassigning is true

    // Both date fields always shift by the identical delta (whether the
    // activity had a real range or was a single-day fallback — start===end
    // in that case already, and 0 when this is a pure reassignment with no
    // horizontal movement), same as Gantt's milestone drag always sending
    // both fields equal — no need to know which raw field was originally set.
    // shiftActivityDate (lib/resource-planning-date-math.ts) delegates to
    // the canonical UTC date-only shift in lib/date-only.ts — the same one
    // Project Gantt uses — so the stored value is the intended calendar day
    // at UTC midnight in every time zone, across month/year boundaries,
    // leap years and DST.
    const newStart = shiftActivityDate(d.start, daysDelta);
    const newEnd = shiftActivityDate(d.end, daysDelta);
    const newOwnerId = reassigning ? targetResourceId! : undefined;

    pendingSaves.current.add(id);
    setLocalEvents((prev) => applyMove(prev, id, newStart, newEnd, newOwnerId));
    // Claim the next sequence number for this activity AFTER the optimistic
    // update above (which intentionally always applies immediately — the
    // bar must snap to wherever the user just dropped it) but BEFORE the
    // fetch fires, so the response handler below can tell whether it's still
    // the most recent request for this id by the time it comes back.
    const mySeq = (activityRequestSeq.current.get(id) ?? 0) + 1;
    activityRequestSeq.current.set(id, mySeq);
    // Cancel any still-in-flight PATCH for this same activity before firing
    // this one — otherwise the older request can still reach the server and
    // overwrite this newer write once its own (possibly slower) round-trip
    // eventually completes, regardless of what the response-side seq check
    // does on the client.
    activityAbortControllers.current.get(id)?.abort();
    const abortController = new AbortController();
    activityAbortControllers.current.set(id, abortController);

    const targetName = reassigning ? resources.find((r) => r.id === targetResourceId)?.name ?? resources.find((r) => r.id === targetResourceId)?.email : undefined;

    try {
      const res = await fetch(`/api/activities/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // Mode-aware (lib/timeline-mode.ts): Actual → startDate/dueDate
          // exactly as before; Expected → expectedStartDate/expectedFinishDate
          // only. Owner reassignment (ownerId) is identical in both modes and
          // is committed atomically with the dates (one PATCH, one transaction).
          ...buildSchedulingPatch("activity", timelineMode ?? UNSPECIFIED_TIMELINE_MODE, newStart, newEnd),
          ...(newOwnerId && { ownerId: newOwnerId }),
          // Marks this write as a Resource Planning move: the server then
          // rejects one that would INTRODUCE an Out of Office conflict (409
          // out_of_office_conflict, message names the employee + dates). No
          // such check exists for any other caller.
          resourcePlanningMode: timelineMode ?? UNSPECIFIED_TIMELINE_MODE,
        }),
        signal: abortController.signal,
      });
      // A newer drag on this same activity has since fired its own PATCH —
      // this response is for a superseded request. Applying it now (success
      // OR failure) would overwrite the newer drag's already-visible result
      // with stale data, so it's discarded entirely: no toast, no
      // pendingSaves/localEvents mutation, no refresh. pendingSaves stays
      // set — it's still genuinely correct, since the newer request is
      // presumably still in flight (or will resolve and clear it itself).
      const isStale = activityRequestSeq.current.get(id) !== mySeq;
      if (isStale || !isMountedRef.current) return;
      if (res.ok) {
        // Committed version of this write — an older snapshot (a slow refresh
        // rendered before it) can no longer overwrite it.
        const saved = await res.json().catch(() => null);
        if (activityRequestSeq.current.get(id) !== mySeq || !isMountedRef.current) return; // superseded while reading the body
        recordConfirmedWrite({ pending: pendingSaves.current, confirmed: confirmedSaves.current }, id, saved);
        toast.success(
          reassigning
            ? `Owner changed to ${targetName ?? "new owner"}${daysDelta !== 0 ? ` — dates shifted ${daysDelta > 0 ? "+" : ""}${daysDelta}d` : ""}`
            : `${isExpectedMode ? "Expected dates" : "Dates"} shifted ${daysDelta > 0 ? "+" : ""}${daysDelta}d`
        );
        pendingSaves.current.delete(id);
        router.refresh();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error ?? "Failed to update the activity");
        pendingSaves.current.delete(id);
        setLocalEvents((prev) => applyMove(prev, id, d.start, d.end, reassigning ? d.originalOwnerId : undefined));
      }
    } catch {
      const isStale = activityRequestSeq.current.get(id) !== mySeq;
      if (isStale || !isMountedRef.current) return; // superseded by a newer drag — the abort above is expected, not a real failure
      toast.error("Failed to update the activity");
      pendingSaves.current.delete(id);
      setLocalEvents((prev) => applyMove(prev, id, d.start, d.end, reassigning ? d.originalOwnerId : undefined));
    }
  }

  function cancelDrag(barKey: string) {
    if (dragRef.current?.barKey === barKey) dragRef.current = null;
    flushDeferredSnapshot();
    clearRowHighlight();
    window.removeEventListener("scroll", stableScrollListener, { capture: true });
    const el = barElRefs.current.get(barKey);
    if (el) {
      el.style.transform = "";
      el.style.zIndex = "";
    }
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div className="space-y-3 flex-1 min-w-0">
        <div className="relative w-full sm:w-[240px] ml-auto">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input
            className="h-8 pl-8 text-xs"
            placeholder="Search activity/project…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        <div
          ref={scrollRef}
          className="rounded-lg border overflow-x-auto flex flex-col"
          style={{ minHeight: minChartHeight ?? undefined }}
        >
          <div className="flex flex-col flex-1" style={{ minWidth: LEFT_W + totalWidth }}>
            {/* Header row — explicit height (matches HEADER_ROW_H) so
                computeResourceRowHeights' availableHeight math has an
                exact figure, not a guess at intrinsic content height. */}
            <div className="flex border-b bg-muted/40 sticky top-0 z-10" style={{ height: HEADER_ROW_H }}>
              <div className="flex-shrink-0 border-r px-3 py-2 text-xs font-medium text-muted-foreground" style={{ width: LEFT_W }}>
                Agent
              </div>
              <div className="flex" style={{ width: totalWidth }}>
                {days.map((d) => (
                  <div
                    key={d.toISOString()}
                    className={cn(
                      "flex-shrink-0 border-r px-1.5 py-2 text-center text-[11px] text-muted-foreground",
                      !!today && isSameDay(d, today) && "bg-primary/5 font-semibold text-foreground"
                    )}
                    style={{ width: pxPerDay }}
                  >
                    {view === "week" ? format(d, "EEE d") : format(d, "d")}
                  </div>
                ))}
              </div>
            </div>

            {/* Resource rows — height comes from computeResourceRowHeights
                above: enough for every activity's own lane, plus a share of
                any real leftover viewport space (up to a readable cap) so a
                department with few agents doesn't leave a huge dead strip
                below a handful of tightly-packed rows. */}
            {resources.map((r) => {
              const rowEvents = eventsByResource.get(r.id) ?? [];
              const rowHeight = rowHeights.get(r.id) ?? BASE_ROW_H;
              return (
                <div key={r.id} className="flex border-b last:border-b-0">
                  <div
                    className="flex-shrink-0 border-r px-3 py-2 flex items-center gap-2"
                    style={{ width: LEFT_W, height: rowHeight }}
                  >
                    <Avatar className="h-7 w-7 flex-shrink-0">
                      <AvatarImage src={r.image ?? undefined} />
                      <AvatarFallback className="text-[10px]">{getInitials(r.name)}</AvatarFallback>
                    </Avatar>
                    <div className="min-w-0">
                      <p className="text-xs font-medium truncate">{r.name ?? r.email}</p>
                      <p className="text-[10px] text-muted-foreground truncate">
                        {r.roleLabel}
                        {/* A row present only because of an absence is not an "eligible" row. */}
                        {!r.isParticipant && !r.isOutOfOfficeOnly && (
                          <span className="ml-1 rounded border px-1 text-[9px]" data-testid="rp-eligible-marker" title="Eligible for assignment — not taking part in this work yet">
                            Eligible
                          </span>
                        )}
                      </p>
                      <div className="flex items-center gap-1 mt-0.5">
                        <Badge variant="secondary" className={cn("text-[9px] px-1 py-0 h-4", r.utilization.className)}>
                          {r.utilization.label}
                        </Badge>
                        <span className="text-[9px] text-muted-foreground">{r.utilization.count} scheduled</span>
                      </div>
                    </div>
                  </div>
                  {/* overflow-hidden is a defense-in-depth clip on top of the
                      startDrag/moveDrag/endDrag boundary clamp below — a bar
                      must never render past this row's own box, into the
                      Agent column to its left or past the last loaded day.
                      Also registered in rowContainerRefs — a valid cross-row
                      drop target's own box, outlined during a drag hover. */}
                  <div
                    ref={(el) => {
                      if (el) rowContainerRefs.current.set(r.id, el);
                      else rowContainerRefs.current.delete(r.id);
                    }}
                    className="relative overflow-hidden"
                    style={{ width: totalWidth, height: rowHeight }}
                  >
                    {days.map((d, i) => (
                      <div
                        key={i}
                        className={cn("absolute top-0 bottom-0 border-r", !!today && isSameDay(d, today) && "bg-primary/5")}
                        style={{ left: i * pxPerDay, width: pxPerDay }}
                      />
                    ))}
                    {(outOfOfficeByResource.get(r.id) ?? []).map((a) => {
                      const m = getClippedBarMetrics(dateOnlyAsLocalDate(a.startDate), dateOnlyAsLocalDate(a.endDate), visibleStart, visibleEnd, pxPerDay, totalWidth);
                      if (!m.isVisible) return null;
                      const oooCorner = cn(m.continuesBefore ? "rounded-l-none" : "rounded-l-md", m.continuesAfter ? "rounded-r-none" : "rounded-r-md");
                      return (
                        <div key={`ooo:${a.id}`}>
                          {/* Shaded unavailable range — behind the bars, never catches the pointer. */}
                          <div
                            aria-hidden
                            data-testid="rp-ooo-shade"
                            className="absolute top-0 bottom-0 pointer-events-none"
                            style={{ left: m.left, width: m.width, backgroundColor: OUT_OF_OFFICE_DISPLAY.color, opacity: OUT_OF_OFFICE_DISPLAY.shadeOpacity }}
                          />
                          {/* Not draggable / resizable / reassignable: no pointer handlers, not a drop source. */}
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div
                                tabIndex={0}
                                role="note"
                                aria-label={`${r.name ?? r.email} — Out of Office ${oooRangeText(a)}`}
                                data-testid="rp-ooo-bar"
                                data-user-id={r.id}
                                data-start={a.startDate}
                                data-end={a.endDate}
                                draggable={false}
                                className={cn("absolute select-none cursor-default overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-ring", oooCorner)}
                                style={{ left: m.left, width: m.width, top: LANE_TOP, height: BAR_H, backgroundColor: OUT_OF_OFFICE_DISPLAY.color, color: OUT_OF_OFFICE_DISPLAY.textColor }}
                              >
                                <span className="absolute inset-0 flex items-center px-2 text-[11px] font-medium truncate pointer-events-none">{OUT_OF_OFFICE_DISPLAY.label}</span>
                              </div>
                            </TooltipTrigger>
                            <TooltipContent>
                              <p className="font-medium">Out of Office</p>
                              <p className="text-xs text-muted-foreground">{r.name ?? r.email}</p>
                              <p className="text-xs">{oooRangeText(a)}</p>
                              {a.notes && <p className="text-xs text-muted-foreground mt-1 whitespace-pre-line max-w-[16rem]">{a.notes}</p>}
                            </TooltipContent>
                          </Tooltip>
                        </div>
                      );
                    })}
                    {rowEvents.map((e) => {
                      const metrics = getClippedBarMetrics(
                        dateOnlyAsLocalDate(e.start!),
                        dateOnlyAsLocalDate(e.end!),
                        visibleStart,
                        visibleEnd,
                        pxPerDay,
                        totalWidth
                      );
                      // Defensive — getResourcePlanningEvents already drops
                      // events with zero overlap with the requested range
                      // server-side, so this shouldn't trigger in practice,
                      // but a bar must never render for an event with no
                      // actual overlap with what's currently on screen.
                      if (!metrics.isVisible) return null;

                      const { left, width, continuesBefore, continuesAfter } = metrics;
                      const barKey = `${r.id}:${e.id}`;
                      const lane = (laneByEvent.get(barKey) ?? 0) + laneOffsetFor(r.id);
                      const top = LANE_TOP + lane * (BAR_H + LANE_GAP);
                      // Existing overlap with this employee's absence — shown, never changed.
                      const conflicts = (outOfOfficeByResource.get(r.id) ?? []).filter((a) => overlapsAbsence(e.start!, e.end!, a));
                      // Background = classification ONLY (one shared resolver, both
                      // timeline modes) — never status/priority/overdue/project.
                      // Status stays in the tooltip below.
                      const classification = resolveResourcePlanningClassification(e);
                      // A clipped edge gets its rounding removed — a rounded
                      // corner sitting exactly at the grid boundary reads as
                      // "this is where the event ends," which is wrong when
                      // it actually continues off-screen.
                      const cornerClass = cn(continuesBefore ? "rounded-l-none" : "rounded-l-md", continuesAfter ? "rounded-r-none" : "rounded-r-md");
                      // A clipped bar (continuesBefore/continuesAfter) is
                      // just as draggable as a fully-visible one — only its
                      // ON-SCREEN width is clipped to the current visible
                      // range; startDrag/endDrag always read the activity's
                      // REAL stored start/end (e.start!/e.end! below, not
                      // the clipped metrics), so duration is preserved
                      // exactly regardless of how much of the bar is
                      // currently on screen. Only actual edit permission
                      // gates dragging — an activity that starts before or
                      // ends after the visible window must remain draggable
                      // from whatever portion of it IS visible.
                      const canDrag = canEdit;

                      const barInner = (
                        <div
                          className={cn("relative w-full h-full overflow-hidden", cornerClass)}
                          style={{ backgroundColor: classification.color, color: classification.textColor }}
                          data-testid="rp-activity-bar"
                          data-classification={classification.key}
                          data-ooo-conflict={conflicts.length > 0 ? "true" : undefined}
                        >
                          <span className={cn("absolute inset-0 flex items-center px-2 text-[11px] font-medium truncate pointer-events-none", conflicts.length > 0 && "pr-6")}>
                            {e.projectTitle ? `${e.projectTitle} — ${e.title}` : e.title}
                          </span>
                          {conflicts.length > 0 && (
                            <span
                              data-testid="rp-ooo-conflict"
                              aria-label="Conflicts with Out of Office"
                              className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-4 w-4 items-center justify-center rounded-full bg-white text-red-700 ring-1 ring-red-700 pointer-events-none"
                            >
                              <AlertTriangle className="h-2.5 w-2.5" />
                            </span>
                          )}
                        </div>
                      );

                      const bar = canDrag ? (
                        <div
                          ref={(el) => {
                            if (el) barElRefs.current.set(barKey, el);
                            else barElRefs.current.delete(barKey);
                          }}
                          className="absolute select-none outline-none cursor-grab active:cursor-grabbing"
                          style={{ left, width, top, height: BAR_H, touchAction: "none" }}
                          onPointerDown={(ev) => startDrag(ev, e.id, barKey, e.start!, e.end!, `/activities/${e.id}`, left, width, r.id, e.ownerId)}
                          onPointerMove={(ev) => moveDrag(ev, barKey)}
                          onPointerUp={(ev) => endDrag(ev, barKey)}
                          onPointerCancel={() => cancelDrag(barKey)}
                        >
                          {barInner}
                        </div>
                      ) : (
                        <Link
                          href={`/activities/${e.id}`}
                          className="absolute cursor-pointer rounded-md hover:ring-2 hover:ring-foreground/40 hover:ring-offset-1 hover:ring-offset-background"
                          style={{ left, width, top, height: BAR_H }}
                        >
                          {barInner}
                        </Link>
                      );

                      return (
                        <Tooltip key={barKey}>
                          <TooltipTrigger asChild>{bar}</TooltipTrigger>
                          <TooltipContent>
                            <p className="font-medium">{e.title}</p>
                            {e.projectTitle && <p className="text-xs text-muted-foreground">{e.projectTitle}</p>}
                            <div className="flex flex-wrap items-center gap-1.5 mt-1">
                              <span className="text-xs text-muted-foreground">{e.statusLabel ?? STATUS_LABEL[e.status] ?? e.status}</span>
                              {PRIORITY_CLS[e.priority] && (
                                <span className={cn("text-[10px] px-1.5 py-0.5 rounded-full font-medium", PRIORITY_CLS[e.priority])}>
                                  {ACTIVITY_PRIORITY_LABEL[e.priority as keyof typeof ACTIVITY_PRIORITY_LABEL] ?? e.priority}
                                </span>
                              )}
                            </div>
                            {conflicts.length > 0 && (
                              <p className="text-xs font-medium text-red-600 dark:text-red-400 mt-1" data-testid="rp-ooo-conflict-text">
                                Conflicts with Out of Office: {conflicts.map(oooRangeText).join(", ")}
                              </p>
                            )}
                            {e.isFallbackDate && (
                              <p className="text-xs text-muted-foreground italic">Single-day estimate — only one of start/due date is set.</p>
                            )}
                            {(continuesBefore || continuesAfter) && (
                              <p className="text-xs text-muted-foreground italic">
                                {continuesBefore && continuesAfter
                                  ? `Extends beyond both ends of the visible ${view} — still draggable from the visible part; full duration is preserved.`
                                  : continuesBefore
                                  ? `Starts before the visible ${view} — still draggable from the visible part; full duration is preserved.`
                                  : `Continues after the visible ${view} — still draggable from the visible part; full duration is preserved.`}
                              </p>
                            )}
                            <p className="text-[10px] text-muted-foreground border-t pt-1.5 mt-1">
                              {canDrag
                                ? isExpectedMode ? "Drag to move Expected dates" : "Drag to move dates"
                                : "You do not have permission to update this activity."}
                            </p>
                          </TooltipContent>
                        </Tooltip>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {/* Fills any remaining vertical space below the last resource
                row so the chart visually extends to match the available
                viewport height (see minChartHeight above) instead of
                leaving blank space below a bordered box that's now taller
                than its natural row content — the day-grid lines simply
                continue, no fake rows/agents are added. A no-op when
                there's no surplus space (many resources): flex-1/min-h-0
                on a flex-col parent that already fills its natural
                content height just collapses to zero extra height. */}
            <div className="flex flex-1 min-h-0">
              <div className="flex-shrink-0 border-r" style={{ width: LEFT_W }} />
              <div className="relative" style={{ width: totalWidth }}>
                {days.map((d, i) => (
                  <div
                    key={i}
                    className={cn("absolute top-0 bottom-0 border-r", !!today && isSameDay(d, today) && "bg-primary/5")}
                    style={{ left: i * pxPerDay, width: pxPerDay }}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </TooltipProvider>
  );
}
