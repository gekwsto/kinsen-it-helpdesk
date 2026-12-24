"use client";

import { useState } from "react";
import Link from "next/link";
import { CalendarClock, ChevronDown, ChevronUp } from "lucide-react";
import type { ResourceEvent, ResourcePlanningResource } from "@/lib/services/resource-planning-service";
import type { TimelineMode } from "@/lib/timeline-mode";

interface UnscheduledPanelProps {
  unscheduled: ResourceEvent[];
  resources: ResourcePlanningResource[];
  timelineMode?: TimelineMode;
}

/**
 * Card for activities in the current scope with no usable start/due date at
 * all — read-only in v1, no drag-to-schedule (see the plan). Collapsible so
 * it never has to eat space unless the viewer wants it open.
 *
 * Always full-width within whatever parent gives it: on desktop/laptop
 * that's the fixed-width left rail (resource-planning-filters.tsx renders
 * it directly under the Filters card, see the shared rail there), on mobile
 * it's rendered by the page below the timeline instead — it never sits
 * beside the timeline as its own right-hand column anymore, so it never
 * competes with the timeline for horizontal room.
 */
export function UnscheduledPanel({ unscheduled, resources, timelineMode }: UnscheduledPanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const nameById = new Map(resources.map((r) => [r.id, r.name ?? r.email]));

  return (
    <div className="rounded-lg border bg-card flex flex-col w-full">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex items-center justify-between gap-2 p-3 border-b text-left hover:bg-muted/40 transition-colors"
        aria-expanded={!collapsed}
      >
        <div>
          <p className="text-sm font-medium">
            Unscheduled Activities{unscheduled.length > 0 && ` (${unscheduled.length})`}
          </p>
          {!collapsed && (
            <p className="text-xs text-muted-foreground mt-0.5">
              {timelineMode === "expected"
                ? "No Expected Start / Finish or no Owner on this board — can't be placed on the Expected timeline."
                : "No dates or no Owner on this board — can't be placed on the timeline."}
            </p>
          )}
        </div>
        {collapsed ? (
          <ChevronDown className="h-4 w-4 text-muted-foreground flex-shrink-0" />
        ) : (
          <ChevronUp className="h-4 w-4 text-muted-foreground flex-shrink-0" />
        )}
      </button>

      {!collapsed && (
        <>
          {unscheduled.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-muted-foreground px-4">
              <CalendarClock className="h-6 w-6" />
              <p className="text-xs">Nothing unscheduled in this scope.</p>
            </div>
          ) : (
            <div className="divide-y overflow-y-auto max-h-[360px]">
              {unscheduled.map((e) => {
                // Owner-based board: the Owner's name only when the Owner has a row
                // on this board (the server clears ownerId otherwise); Related
                // Users are never shown or used here.
                const ownerName = e.ownerId ? nameById.get(e.ownerId) : undefined;
                return (
                  <Link
                    key={e.id}
                    href={`/activities/${e.id}`}
                    className="block p-3 hover:bg-muted/50 transition-colors"
                  >
                    <p className="text-sm font-medium truncate">{e.title}</p>
                    {e.projectTitle && <p className="text-xs text-muted-foreground truncate">{e.projectTitle}</p>}
                    <div className="flex items-center justify-between gap-2 mt-1">
                      <span className="text-xs text-muted-foreground truncate">
                        {ownerName ? `Owner: ${ownerName}` : "No Owner on this board"}
                      </span>
                      <span className="text-[10px] text-muted-foreground flex-shrink-0">{e.statusLabel}</span>
                    </div>
                    {/* Two structurally different reasons share this one bucket
                        (neither can ever be placed on a resource row) — spelled
                        out per item so the blanket panel subtitle above isn't
                        wrong for half of them. */}
                    <p className="text-[10px] text-muted-foreground/70 italic mt-0.5">
                      {e.unscheduledReason === "no-owner"
                        ? "No Owner"
                        : e.unscheduledReason === "owner-not-on-board"
                        ? "Owner unavailable on this board"
                        : e.unscheduledReason === "no-expected-dates"
                        ? "Missing Expected Start or Expected Finish"
                        : "No start or due date"}
                    </p>
                  </Link>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
