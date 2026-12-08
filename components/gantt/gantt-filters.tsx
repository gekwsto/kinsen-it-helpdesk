"use client";

import { useState } from "react";
import { useUrlFilterNavigation } from "@/hooks/use-url-filter-navigation";
import { useHydrated } from "@/hooks/use-hydrated";
import { FiltersUpdating } from "@/components/shared/filters-updating";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SlidersHorizontal, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { ActivityPriority } from "@prisma/client";
import { ACTIVITY_PRIORITY_LABEL } from "@/lib/activity-priority";
import type { PriorityFilterOption } from "@/lib/priority-config";
import type { ProjectGanttFilterOptions } from "@/lib/services/project-gantt-filter-service";

const ALL = "all";
// Resource Planning's trigger size; the value span stretches so a truncated
// value stays left-aligned instead of floating mid-trigger.
const TRIGGER = "h-9 w-full text-xs text-left [&>span]:flex-1 [&>span]:min-w-0";

// Same canonical fallback GanttChart uses when no single department's
// ActivityPriorityConfig applies (multi-department view).
const CANONICAL_PRIORITY_OPTIONS: PriorityFilterOption[] = [ActivityPriority.URGENT, ActivityPriority.HIGH, ActivityPriority.MEDIUM, ActivityPriority.LOW].map(
  (value) => ({ value, label: ACTIVITY_PRIORITY_LABEL[value] })
);

/** Every param this component owns — Clear filters removes all of them (incl. legacy no-UI params). */
const FILTER_PARAMS = ["companyId", "departmentId", "projectId", "projectStatusId", "activityStatus", "participantId", "assigneeId", "priority", "status", "userId", "from", "to"] as const;

interface GanttFiltersProps {
  options: ProjectGanttFilterOptions;
  selectedCompanyId?: string;
  /** A department id, or "all". */
  selectedDepartment: string;
  /** True when the department came from the URL rather than the active workspace default. */
  isExplicitDepartment: boolean;
  canSelectAllDepartments: boolean;
  selectedProjectId?: string;
  selectedProjectStatusId?: string;
  selectedActivityStatus?: string;
  /** Participant (Project owner / co-owner / responsible person, Activity owner / assigned user). */
  selectedParticipantId?: string;
  selectedPriority?: string;
  priorityOptions?: PriorityFilterOption[];
  /** canonicalQuery() of the search params this server render was produced for (see useUrlFilterNavigation). */
  renderedQuery?: string;
}

/**
 * Project Gantt filters — the Resource Planning filter pattern
 * (components/resource-planning/resource-planning-filters.tsx): URL-driven
 * Selects with the same field/label/trigger styling, a Clear action, and
 * below lg a "Filters" button + dialog instead of permanent space. Laid out
 * as a horizontal card rather than Resource Planning's 300px side rail so
 * the width-hungry Gantt timeline keeps the full content width.
 */
export function GanttFilters({
  options,
  selectedCompanyId: serverCompanyId,
  selectedDepartment: serverDepartment,
  isExplicitDepartment,
  canSelectAllDepartments,
  selectedProjectId: serverProjectId,
  selectedProjectStatusId: serverProjectStatusId,
  selectedActivityStatus: serverActivityStatus,
  selectedParticipantId: serverParticipantId,
  selectedPriority: serverPriority,
  priorityOptions = CANONICAL_PRIORITY_OPTIONS,
  renderedQuery,
}: GanttFiltersProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  const hydrated = useHydrated();
  // Shared optimistic URL-filter navigation (hooks/use-url-filter-navigation.ts):
  // pending choices compose and stay displayed; the current Gantt stays
  // visible (no global loader) while this card shows "Updating…".
  const { push, shown, pending, isPending, searchParams } = useUrlFilterNavigation({ renderedQuery });
  const selectedCompanyId = shown("companyId", serverCompanyId);
  // A cleared department falls back to the workspace default, which only the
  // server knows — keep showing the current one until it answers.
  const selectedDepartment = pending.departmentId ?? serverDepartment;
  const selectedProjectId = shown("projectId", serverProjectId);
  const selectedProjectStatusId = shown("projectStatusId", serverProjectStatusId);
  const selectedActivityStatus = shown("activityStatus", serverActivityStatus);
  const selectedParticipantId = shown("participantId", serverParticipantId);
  const selectedPriority = shown("priority", serverPriority);

  const departmentsInCompany = selectedCompanyId
    ? options.departments.filter((d) => d.companyId === selectedCompanyId)
    : options.departments;
  // The selected department always stays selectable (even if a Company
  // mismatch would otherwise hide it), so the trigger never renders blank.
  const departmentOptions =
    selectedDepartment !== ALL && !departmentsInCompany.some((d) => d.id === selectedDepartment)
      ? [...departmentsInCompany, ...options.departments.filter((d) => d.id === selectedDepartment)]
      : departmentsInCompany;

  // Project / Participant options are derived from the Department + Company
  // scope, so a value picked under the previous scope is cleared with it.
  const handleCompanyChange = (value: string) => {
    const companyId = value === ALL ? null : value;
    let departmentId: string | null | undefined;
    if (companyId && (selectedDepartment === ALL || options.departments.find((d) => d.id === selectedDepartment)?.companyId !== companyId)) {
      // Current department isn't in the chosen company: widen to all of the
      // company's departments when allowed, else the company's first one.
      departmentId = canSelectAllDepartments ? ALL : (options.departments.find((d) => d.companyId === companyId)?.id ?? null);
    }
    push({ companyId, ...(departmentId !== undefined ? { departmentId } : {}), projectId: null, participantId: null, assigneeId: null });
  };
  const handleDepartmentChange = (value: string) => push({ departmentId: value, projectId: null, participantId: null, assigneeId: null });
  const set = (key: string) => (value: string) => push({ [key]: value === ALL ? null : value });

  const activeCount = [
    selectedCompanyId,
    isExplicitDepartment ? selectedDepartment : undefined,
    selectedProjectId,
    selectedProjectStatusId,
    selectedActivityStatus,
    selectedParticipantId,
    selectedPriority,
  ].filter(Boolean).length;
  const legacyActive = ["status", "userId", "from", "to"].some((k) => searchParams.get(k));
  const hasActiveFilters = activeCount > 0 || legacyActive;
  const clearFilters = () => push(Object.fromEntries(FILTER_PARAMS.map((k) => [k, null])));

  const field = (id: string, label: string, control: React.ReactNode) => (
    <div className="space-y-1.5 min-w-0">
      <Label htmlFor={id} className="text-xs font-normal text-muted-foreground">{label}</Label>
      {control}
    </div>
  );

  const fields = (ctx: "card" | "dialog") => (
    <>
      {field(
        `gantt-filter-company-${ctx}`,
        "Company",
        <Select value={selectedCompanyId ?? ALL} onValueChange={handleCompanyChange}>
          <SelectTrigger id={`gantt-filter-company-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="All companies" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All companies</SelectItem>
            {options.companies.map((c) => (
              <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {field(
        `gantt-filter-department-${ctx}`,
        "Department",
        <Select value={selectedDepartment} onValueChange={handleDepartmentChange}>
          <SelectTrigger id={`gantt-filter-department-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="Select department" />
          </SelectTrigger>
          <SelectContent>
            {canSelectAllDepartments && (
              <SelectItem value={ALL}>{selectedCompanyId ? "All Departments in company" : "All Departments"}</SelectItem>
            )}
            {departmentOptions.map((d) => (
              <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {field(
        `gantt-filter-project-${ctx}`,
        "Project",
        <Select value={selectedProjectId ?? ALL} onValueChange={set("projectId")}>
          <SelectTrigger id={`gantt-filter-project-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="All projects" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All projects</SelectItem>
            {options.projects.map((p) => (
              <SelectItem key={p.id} value={p.id}>{p.title}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {field(
        `gantt-filter-project-status-${ctx}`,
        "Project Status",
        <Select value={selectedProjectStatusId ?? ALL} onValueChange={set("projectStatusId")}>
          <SelectTrigger id={`gantt-filter-project-status-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="All project statuses" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All project statuses</SelectItem>
            {options.projectStatuses.map((s) => (
              <SelectItem key={s.id} value={s.id}>
                <span className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full flex-shrink-0" style={{ backgroundColor: s.color }} />
                  {s.label}
                  {!s.isActive && <span className="text-muted-foreground">(inactive)</span>}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {field(
        `gantt-filter-activity-status-${ctx}`,
        "Activity Status",
        <Select value={selectedActivityStatus ?? ALL} onValueChange={set("activityStatus")}>
          <SelectTrigger id={`gantt-filter-activity-status-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="All activity statuses" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All activity statuses</SelectItem>
            {options.activityStatuses.map((s) => (
              <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {field(
        `gantt-filter-participant-${ctx}`,
        "Participant",
        <Select value={selectedParticipantId ?? ALL} onValueChange={(v) => push({ participantId: v === ALL ? null : v, assigneeId: null })}>
          <SelectTrigger id={`gantt-filter-participant-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="All participants" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All participants</SelectItem>
            {options.participants.map((u) => (
              <SelectItem key={u.id} value={u.id}>{u.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {field(
        `gantt-filter-priority-${ctx}`,
        "Priority",
        <Select value={selectedPriority ?? ALL} onValueChange={set("priority")}>
          <SelectTrigger id={`gantt-filter-priority-${ctx}`} className={TRIGGER}>
            <SelectValue placeholder="All priorities" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All priorities</SelectItem>
            {priorityOptions.map((p) => (
              <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </>
  );

  const clearButton = (className?: string) => (
    <Button variant="outline" size="sm" className={cn("h-8 text-xs gap-1.5", className)} onClick={clearFilters} data-testid="gantt-clear-filters">
      <RotateCcw className="h-3.5 w-3.5" />
      Clear filters
    </Button>
  );

  return (
    <>
      {/* lg and up (Resource Planning's own breakpoint): one horizontal filter card above the chart. */}
      <section
        aria-label="Gantt filters"
        data-testid="gantt-filters"
        data-hydrated={hydrated ? "true" : undefined}
        className="hidden lg:block rounded-lg border bg-card p-4"
        aria-busy={isPending}
      >
        <div className="flex items-center justify-between gap-2 mb-3 min-h-8">
          <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
            Filters
            {activeCount > 0 && <span className="ml-2 normal-case font-normal tracking-normal">({activeCount} active)</span>}
            <FiltersUpdating show={isPending} testId="gantt-filters-updating" className="ml-3" />
          </p>
          {hasActiveFilters && clearButton()}
        </div>
        <div className="grid gap-3 grid-cols-4 2xl:grid-cols-7">{fields("card")}</div>
      </section>

      {/* Below lg: filters behind a button, exactly like Resource Planning. */}
      <div className="lg:hidden">
        <Dialog open={mobileOpen} onOpenChange={setMobileOpen}>
          <Button variant="outline" size="sm" className="h-9 gap-1.5 text-xs" onClick={() => setMobileOpen(true)} data-testid="gantt-filters-mobile-trigger">
            <SlidersHorizontal className="h-3.5 w-3.5" />
            Filters
            {hasActiveFilters && <span className="h-1.5 w-1.5 rounded-full bg-primary" />}
          </Button>
          <DialogContent className="max-w-sm max-h-[90dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Filters</DialogTitle>
            </DialogHeader>
            <div className="space-y-4">
              {fields("dialog")}
              {hasActiveFilters && clearButton("w-full")}
            </div>
          </DialogContent>
        </Dialog>
      </div>
    </>
  );
}
