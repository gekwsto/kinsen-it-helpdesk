"use client";

import { useState } from "react";
import { useUrlFilterNavigation } from "@/hooks/use-url-filter-navigation";
import { useHydrated } from "@/hooks/use-hydrated";
import { FiltersUpdating } from "@/components/shared/filters-updating";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SubDepartmentFilter } from "@/components/workspace/sub-department-filter";
import { UnscheduledPanel } from "@/components/resource-planning/unscheduled-panel";
import type { TimelineMode } from "@/lib/timeline-mode";
import { SlidersHorizontal, RotateCcw } from "lucide-react";
import type { ResourceEvent, ResourcePlanningResource } from "@/lib/services/resource-planning-service";
import { ActivityPriority } from "@prisma/client";
import { ACTIVITY_PRIORITY_LABEL } from "@/lib/activity-priority";
import type { PriorityFilterOption } from "@/lib/priority-config";

const STATUS_OPTIONS = [
  { value: "TODO", label: "To Do" },
  { value: "IN_PROGRESS", label: "In Progress" },
  { value: "ON_HOLD", label: "On Hold" },
  { value: "BLOCKED", label: "Blocked" },
  { value: "COMPLETED", label: "Completed" },
  { value: "CANCELLED", label: "Cancelled" },
];

// Fallback ONLY when the page can't resolve a scoped priorityOptions prop
// (should not happen in practice — this component's page always has a
// single selectedDepartmentId). Urgency-first, matching lib/activity-priority.ts's
// canonical ranking — the department's own ActivityPriorityConfig
// (lib/priority-config.ts) is the real source, passed in via props.
const CANONICAL_PRIORITY_OPTIONS: PriorityFilterOption[] = [ActivityPriority.URGENT, ActivityPriority.HIGH, ActivityPriority.MEDIUM, ActivityPriority.LOW].map(
  (value) => ({ value, label: ACTIVITY_PRIORITY_LABEL[value] })
);

interface ResourcePlanningFiltersProps {
  departments: { id: string; name: string }[];
  selectedDepartmentId: string;
  projects: { id: string; title: string }[];
  selectedProjectId?: string;
  selectedStatus?: string;
  selectedPriority?: string;
  /** Department-scoped, order/enablement-resolved priority options (lib/priority-config.ts) — same source Project Gantt's own Priority filter reads. */
  priorityOptions?: PriorityFilterOption[];
  /** Department-scoped, order/enablement-resolved Activity Status options (lib/services/activity-status-config.ts) — falls back to STATUS_OPTIONS only if the page can't resolve one (shouldn't happen; this page always has a single selectedDepartmentId). */
  statusOptions?: { value: string; label: string }[];
  /** Rendered directly under the filter fields at lg+ — see the module doc comment below. */
  unscheduled: ResourceEvent[];
  resources: ResourcePlanningResource[];
  /** Passed through to the embedded UnscheduledPanel (mode-specific copy only). */
  timelineMode?: TimelineMode;
  /** "Show eligible users" view option (?eligible=1). Not a data filter, so Reset filters leaves it alone. */
  showEligible?: boolean;
  /** canonicalQuery() of the search params this server render was produced for (see useUrlFilterNavigation). */
  renderedQuery?: string;
}

/**
 * Department/Sub-Department/Project/Status — all URL-driven and applied
 * server-side (see the architecture plan's Decision #2): every change here
 * is a `router.push` that causes the Server Component page to re-fetch via
 * getResourcePlanningData, never a client-only narrowing of an already-
 * loaded dataset.
 *
 * Two-column planning-board shell (resource-planning/page.tsx): this
 * component owns the ENTIRE left rail at lg+ — a Filters card followed
 * directly by the Unscheduled Activities card (same UnscheduledPanel used
 * standalone on mobile, just embedded here so both cards share the rail's
 * fixed width and there's a single source of truth for "what's in the
 * left column" instead of the page assembling it from two places). Below
 * lg, filters live behind a "Filters" button + dialog instead (Unscheduled
 * is rendered separately by the page, stacked below the timeline, on
 * mobile) — a narrow viewport never has to permanently reserve rail width
 * the timeline needs more.
 */
export function ResourcePlanningFilters({
  departments,
  selectedDepartmentId: serverDepartmentId,
  projects,
  selectedProjectId: serverProjectId,
  selectedStatus: serverStatus,
  selectedPriority: serverPriority,
  priorityOptions = CANONICAL_PRIORITY_OPTIONS,
  statusOptions = STATUS_OPTIONS,
  unscheduled,
  resources,
  timelineMode,
  showEligible: serverShowEligible = false,
  renderedQuery,
}: ResourcePlanningFiltersProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const hydrated = useHydrated();
  // Shared optimistic URL-filter navigation (hooks/use-url-filter-navigation.ts,
  // same as Project Gantt): rapid changes compose, every control shows the
  // pending choice, and the current board stays visible (no global loader)
  // while the filter card shows "Updating…".
  const { push, shown, param, pending, isPending } = useUrlFilterNavigation({ renderedQuery });
  const selectedDepartmentId = pending.departmentId ?? serverDepartmentId;
  const selectedProjectId = shown("projectId", serverProjectId ?? undefined);
  const selectedStatus = shown("status", serverStatus ?? undefined);
  const selectedPriority = shown("priority", serverPriority ?? undefined);
  const showEligible = shown("eligible", serverShowEligible ? "1" : undefined) === "1";

  const handleDepartmentChange = (departmentId: string) => {
    // The old sub-department/project (if any) belong to the previous department.
    push({ departmentId, subDepartmentId: null, projectId: null });
  };

  const activeSubDepartmentId = param("subDepartmentId");
  const hasActiveFilters = !!(activeSubDepartmentId || selectedProjectId || selectedStatus || selectedPriority);
  const resetFilters = () => push({ subDepartmentId: null, projectId: null, status: null, priority: null });

  const fields = (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label className="text-xs font-normal text-muted-foreground">Department</Label>
        {departments.length > 1 ? (
          <Select value={selectedDepartmentId} onValueChange={handleDepartmentChange}>
            <SelectTrigger className="h-9 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {departments.map((d) => (
                <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : (
          <p className="h-9 flex items-center px-1 text-sm font-medium">{departments[0]?.name}</p>
        )}
      </div>

      <SubDepartmentFilter
        departmentId={selectedDepartmentId}
        triggerClassName="h-9 w-full text-xs"
        value={activeSubDepartmentId}
        onValueChange={(subDepartmentId) => push({ subDepartmentId })}
      />

      <div className="space-y-1.5">
        <Label className="text-xs font-normal text-muted-foreground">Project</Label>
        <Select value={selectedProjectId || "all"} onValueChange={(v) => push({ projectId: v === "all" ? null : v })}>
          <SelectTrigger className="h-9 w-full text-xs" data-testid="rp-filter-project">
            <SelectValue placeholder="Any project" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any project</SelectItem>
            {projects.map((p) => (
              <SelectItem key={p.id} value={p.id}>{p.title}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs font-normal text-muted-foreground">Status</Label>
        <Select value={selectedStatus || "all"} onValueChange={(v) => push({ status: v === "all" ? null : v })}>
          <SelectTrigger className="h-9 w-full text-xs" data-testid="rp-filter-status">
            <SelectValue placeholder="Any status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any status</SelectItem>
            {statusOptions.map((s) => (
              <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="space-y-1.5">
        <Label className="text-xs font-normal text-muted-foreground">Priority</Label>
        <Select value={selectedPriority || "all"} onValueChange={(v) => push({ priority: v === "all" ? null : v })}>
          <SelectTrigger className="h-9 w-full text-xs" data-testid="rp-filter-priority">
            <SelectValue placeholder="Any priority" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any priority</SelectItem>
            {priorityOptions.map((p) => (
              <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex items-start justify-between gap-3 border-t pt-3">
        <div className="min-w-0">
          <Label htmlFor="rp-show-eligible" className="text-xs font-medium">Show eligible users</Label>
          <p className="text-[11px] text-muted-foreground leading-snug">
            Also list people who can be assigned here but don&apos;t take part in this work yet.
          </p>
        </div>
        <Switch
          id="rp-show-eligible"
          data-testid="rp-show-eligible"
          checked={showEligible}
          onCheckedChange={(checked) => push({ eligible: checked ? "1" : null })}
          aria-label="Show eligible users"
        />
      </div>

      {hasActiveFilters && (
        <Button variant="outline" size="sm" className="w-full h-8 text-xs gap-1.5" onClick={resetFilters}>
          <RotateCcw className="h-3.5 w-3.5" />
          Reset filters
        </Button>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop/laptop: the entire left rail — [filters | main timeline] shell. */}
      <aside className="hidden lg:flex lg:w-[300px] lg:flex-shrink-0 flex-col gap-4 self-start lg:sticky lg:top-4">
        <div className="rounded-lg border bg-card p-4 space-y-4" data-testid="rp-filters" data-hydrated={hydrated ? "true" : undefined} aria-busy={isPending}>
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            Filters
            <FiltersUpdating show={isPending} testId="rp-filters-updating" className="ml-3" />
          </p>
          {fields}
        </div>
        <UnscheduledPanel unscheduled={unscheduled} resources={resources} timelineMode={timelineMode} />
      </aside>

      {/* Below lg: filters live behind a button instead of a permanent rail/row. */}
      <div className="lg:hidden">
        <Dialog open={mobileOpen} onOpenChange={setMobileOpen}>
          <Button variant="outline" size="sm" className="h-9 gap-1.5 text-xs" onClick={() => setMobileOpen(true)}>
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Filters
            {hasActiveFilters && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
            <FiltersUpdating show={isPending} testId="rp-filters-updating-mobile" />
          </Button>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>Filters</DialogTitle>
            </DialogHeader>
            {fields}
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}
