"use client";

import { DateInput } from "@/components/ui/date-input";
import { DATE_STATUS_OPTIONS, parseDateStatus } from "@/lib/date-status-filter";
import { useState, useEffect } from "react";
import { useUrlFilterNavigation } from "@/hooks/use-url-filter-navigation";
import { FiltersUpdating } from "@/components/shared/filters-updating";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import {
  Search,
  SlidersHorizontal,
  X,
  ChevronDown,
  ChevronUp,
} from "lucide-react";
import { ActivityStatus, ActivityPriority } from "@prisma/client";

const ACTIVITY_STATUS_VALUES = Object.values(ActivityStatus);
const ACTIVITY_PRIORITY_VALUES = Object.values(ActivityPriority);

export interface ActivityFilterOptions {
  projects: { id: string; title: string }[];
  /** Distinct ProjectActivity.assignedUsers across the viewer's authorized (and Department-narrowed) scope — see lib/services/activity-query-service.ts's getActivityAssigneeOptions. */
  assignees: { id: string; name: string | null }[];
  departments: { id: string; name: string }[];
  /** "Department" (Belongs to) options — business-department filter, independent of the Workspace filter. */
  businessDepartments?: { id: string; name: string }[];
}

interface ActivityFiltersProps {
  options: ActivityFilterOptions;
  /** canonicalQuery() of the search params this server render was produced for (see useUrlFilterNavigation). */
  renderedQuery?: string;
}

/** Expected-date filter params (stored ProjectActivity.expectedStartDate / expectedFinishDate, date-only, inclusive). */
const EXPECTED_DATE_PARAMS = ["expectedStartDateAfter", "expectedStartDateBefore", "expectedFinishDateAfter", "expectedFinishDateBefore"] as const;
const ACTUAL_RANGE_PARAMS = ["startDateAfter", "startDateBefore", "dueDateAfter", "dueDateBefore"] as const;

/**
 * URL-driven filter bar for the All Activities list — same architecture as
 * components/projects/project-filters.tsx (itself modeled on
 * components/tickets/ticket-filters.tsx): search-submit, quick-filter
 * Selects push straight to the URL, an "advanced" collapsible panel for the
 * rest, a single active-filter-count badge, Reset returns to the bare
 * canonical route. Every push always drops `page`.
 */
export function ActivityFilters({ options, renderedQuery }: ActivityFiltersProps) {
  // Shared URL-filter navigation (also used by Gantt / Resource Planning):
  // rapid successive changes compose on top of still-pending ones instead of
  // being rebuilt from the last *rendered* URL, and stale/lost server renders
  // are recovered (docs/known-issues.md KI-2).
  const { push: navigate, param, isPending, searchParams, pending } = useUrlFilterNavigation({ renderedQuery });

  const [showAdvanced, setShowAdvanced] = useState(() =>
    !!(
      searchParams.get("status") ||
      searchParams.get("priority") ||
      searchParams.get("assignedUserId") ||
      searchParams.get("unassigned") === "true" ||
      searchParams.get("departmentId") ||
      searchParams.get("subDepartmentId") ||
      searchParams.get("belongsToDepartmentId") ||
      searchParams.get("startDateAfter") ||
      searchParams.get("startDateBefore") ||
      searchParams.get("dueDateAfter") ||
      searchParams.get("dueDateBefore") ||
      EXPECTED_DATE_PARAMS.some((k) => searchParams.get(k)) ||
      !!parseDateStatus(searchParams.get("actualDateStatus")) ||
      !!parseDateStatus(searchParams.get("expectedDateStatus"))
    )
  );

  const [search, setSearch] = useState(searchParams.get("search") ?? "");

  const get = (key: string) => param(key) ?? "";

  // Every filter change invalidates the current page.
  const push = (updates: Record<string, string | null>) => navigate({ ...updates, page: null });

  // Date Status (lib/date-status-filter.ts): "No dates" clears and disables
  // only its own group's range inputs — the other date group is untouched.
  const actualNone = parseDateStatus(get("actualDateStatus")) === "none";
  const expectedNone = parseDateStatus(get("expectedDateStatus")) === "none";
  const handleDateStatus = (key: "actualDateStatus" | "expectedDateStatus", value: string) => {
    const status = parseDateStatus(value) ?? null;
    const ranges = key === "actualDateStatus" ? ACTUAL_RANGE_PARAMS : EXPECTED_DATE_PARAMS;
    push({ [key]: status, ...(status === "none" ? Object.fromEntries(ranges.map((k) => [k, null])) : {}) });
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    push({ search: search || null });
  };

  const handleSelect = (key: string, value: string) => {
    push({ [key]: value === "all" ? null : value });
  };

  // Assignee options are Department-scoped (see getActivityAssigneeOptions)
  // — an assignee id valid under the PREVIOUS department can be meaningless
  // (or, worse, silently stale/misleading) under the new one, so it's
  // cleared alongside subDepartmentId on every Department change, whether
  // narrowing to a specific department or clearing back to "Any department".
  const handleDepartmentSelect = (value: string) => {
    push({ departmentId: value === "all" ? null : value, subDepartmentId: null, assignedUserId: null });
  };

  const [subDepartments, setSubDepartments] = useState<{ id: string; name: string }[]>([]);
  const selectedDepartmentId = get("departmentId");

  useEffect(() => {
    if (!selectedDepartmentId) {
      setSubDepartments([]);
      return;
    }
    fetch(`/api/departments/${selectedDepartmentId}/sub-departments`)
      .then((r) => (r.ok ? r.json() : []))
      .then((opts) => setSubDepartments(Array.isArray(opts) ? opts : []))
      .catch(() => setSubDepartments([]));
  }, [selectedDepartmentId]);

  const handleToggle = (key: string, checked: boolean) => {
    push({ [key]: checked ? "true" : null });
  };

  const resetAll = () => {
    setSearch("");
    // Clear every committed and still-pending param -> the bare canonical route.
    const cleared: Record<string, string | null> = {};
    for (const k of [...searchParams.keys(), ...Object.keys(pending)]) cleared[k] = null;
    navigate(cleared);
  };

  const activeFilterCount = [
    get("status"),
    get("statusGroup"),
    get("overdue") === "true" ? "1" : "",
    get("priority"),
    get("projectId"),
    get("origin"),
    get("extraRequirement"),
    get("dayToDayTask"),
    get("assignedUserId"),
    get("unassigned") === "true" ? "1" : "",
    get("departmentId"),
    get("subDepartmentId"),
    get("belongsToDepartmentId"),
    get("startDateAfter"),
    get("startDateBefore"),
    get("dueDateAfter"),
    get("dueDateBefore"),
    ...EXPECTED_DATE_PARAMS.map((k) => get(k)),
    parseDateStatus(get("actualDateStatus")) ? "1" : "",
    parseDateStatus(get("expectedDateStatus")) ? "1" : "",
  ].filter(Boolean).length;

  const hasAnyFilter = !!(get("search") || activeFilterCount > 0);

  return (
    <div className="space-y-3 rounded-lg border bg-card p-4">
      {/* Row 1: Search + Reset */}
      <div className="flex items-center gap-2">
        <form onSubmit={handleSearchSubmit} className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search by title or description…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-9 pr-8 h-9"
          />
          {search && (
            <button
              type="button"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={() => { setSearch(""); push({ search: null }); }}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </form>

        <FiltersUpdating show={isPending} testId="activity-filters-updating" />
        {hasAnyFilter && (
          <Button variant="ghost" size="sm" className="h-9 text-muted-foreground" onClick={resetAll}>
            <X className="h-3.5 w-3.5 mr-1" />
            Reset
          </Button>
        )}
      </div>

      {/* Row 2: Quick filters */}
      <div className="flex flex-wrap items-center gap-2">
        {/* Completed/Incomplete (terminal-status group) */}
        <Select value={get("statusGroup") || "all"} onValueChange={(v) => handleSelect("statusGroup", v)}>
          <SelectTrigger className="h-8 w-[150px] text-xs">
            <SelectValue placeholder="Completion" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All completion</SelectItem>
            <SelectItem value="incomplete">Incomplete only</SelectItem>
            <SelectItem value="completed">Completed only</SelectItem>
          </SelectContent>
        </Select>

        {/* Project */}
        <Select value={get("projectId") || "all"} onValueChange={(v) => handleSelect("projectId", v)}>
          <SelectTrigger className="h-8 w-[160px] text-xs">
            <SelectValue placeholder="Project" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any project</SelectItem>
            {options.projects.map((p) => (
              <SelectItem key={p.id} value={p.id}>{p.title}</SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Origin — canonical rule is activity.project.projectRequestId != null (see app/(main)/activities/page.tsx); a standalone Activity counts as Manual too, never inferred from Task Type/dates/Owner/UI mode. */}
        <Select value={get("origin") || "all"} onValueChange={(v) => handleSelect("origin", v)}>
          <SelectTrigger className="h-8 w-[140px] text-xs">
            <SelectValue placeholder="Origin" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All</SelectItem>
            <SelectItem value="request">From Request</SelectItem>
            <SelectItem value="manual">Manual</SelectItem>
          </SelectContent>
        </Select>

        {/* Classification — two independent filters (Activity.isExtraRequirement / isDayToDayTask). */}
        <Select value={get("extraRequirement") || "all"} onValueChange={(v) => handleSelect("extraRequirement", v)}>
          <SelectTrigger className="h-8 w-[170px] text-xs" aria-label="Extra Requirement filter" data-testid="filter-extra-requirement">
            <SelectValue placeholder="Extra Requirement" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Extra Requirement: Any</SelectItem>
            <SelectItem value="yes">Extra Requirement: Yes</SelectItem>
            <SelectItem value="no">Extra Requirement: No</SelectItem>
          </SelectContent>
        </Select>

        <Select value={get("dayToDayTask") || "all"} onValueChange={(v) => handleSelect("dayToDayTask", v)}>
          <SelectTrigger className="h-8 w-[170px] text-xs" aria-label="Day-to-Day Task filter" data-testid="filter-day-to-day-task">
            <SelectValue placeholder="Day-to-Day Task" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Day-to-Day Task: Any</SelectItem>
            <SelectItem value="yes">Day-to-Day Task: Yes</SelectItem>
            <SelectItem value="no">Day-to-Day Task: No</SelectItem>
          </SelectContent>
        </Select>

        <Button
          size="sm"
          variant={get("overdue") === "true" ? "default" : "outline"}
          className="h-8 text-xs"
          onClick={() => handleToggle("overdue", get("overdue") !== "true")}
        >
          Overdue only
        </Button>

        <Button
          variant="outline"
          size="sm"
          className="h-8 text-xs ml-auto"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          <SlidersHorizontal className="h-3.5 w-3.5 mr-1.5" />
          More filters
          {activeFilterCount > 0 && (
            <Badge variant="secondary" className="ml-1.5 h-4 px-1 text-[10px]">
              {activeFilterCount}
            </Badge>
          )}
          {showAdvanced ? <ChevronUp className="h-3 w-3 ml-1" /> : <ChevronDown className="h-3 w-3 ml-1" />}
        </Button>
      </div>

      {showAdvanced && (
        <>
          <Separator />
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
            {/* Exact status */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Status</Label>
              <Select value={get("status") || "all"} onValueChange={(v) => handleSelect("status", v)}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Any status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any status</SelectItem>
                  {ACTIVITY_STATUS_VALUES.map((s) => (
                    <SelectItem key={s} value={s}>{s.replace("_", " ")}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Priority */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Priority</Label>
              <Select value={get("priority") || "all"} onValueChange={(v) => handleSelect("priority", v)}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Any priority" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any priority</SelectItem>
                  {ACTIVITY_PRIORITY_VALUES.map((p) => (
                    <SelectItem key={p} value={p}>{p}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Assignee */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Assignee</Label>
              <Select value={get("assignedUserId") || "all"} onValueChange={(v) => handleSelect("assignedUserId", v)}>
                <SelectTrigger className="h-8 text-xs">
                  <SelectValue placeholder="Any assignee" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any assignee</SelectItem>
                  {options.assignees.map((u) => (
                    <SelectItem key={u.id} value={u.id}>{u.name ?? u.id}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Department (Belongs to) — business ownership, independent of the Workspace filter below */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground" htmlFor="activity-filter-belongs-to">Department</Label>
              <Select value={get("belongsToDepartmentId") || "all"} onValueChange={(v) => handleSelect("belongsToDepartmentId", v)}>
                <SelectTrigger className="h-8 text-xs" id="activity-filter-belongs-to" data-testid="filter-belongs-to">
                  <SelectValue placeholder="Any department" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any department</SelectItem>
                  {(options.businessDepartments ?? options.departments).map((d) => (
                    <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Workspace — implementation Workspace (Implemented by) */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground" htmlFor="activity-filter-workspace">Implemented by</Label>
              <Select value={get("departmentId") || "all"} onValueChange={handleDepartmentSelect}>
                <SelectTrigger className="h-8 text-xs" id="activity-filter-workspace" data-testid="filter-workspace">
                  <SelectValue placeholder="Any department" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Any department</SelectItem>
                  {options.departments.map((d) => (
                    <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {selectedDepartmentId && subDepartments.length > 0 && (
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">Implemented by Sub-Department</Label>
                <Select value={get("subDepartmentId") || "all"} onValueChange={(v) => handleSelect("subDepartmentId", v)}>
                  <SelectTrigger className="h-8 text-xs">
                    <SelectValue placeholder="Any sub-department" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Any sub-department</SelectItem>
                    {subDepartments.map((sd) => (
                      <SelectItem key={sd.id} value={sd.id}>{sd.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Actual Date Status</Label>
              <Select value={parseDateStatus(get("actualDateStatus")) ?? "any"} onValueChange={(v) => handleDateStatus("actualDateStatus", v)}>
                <SelectTrigger className="h-8 text-xs" aria-label="Actual Date Status" data-testid="filter-actualDateStatus">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Any dates</SelectItem>
                  {DATE_STATUS_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Starts after</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("startDateAfter")} onChange={(e) => push({ startDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Starts before</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("startDateBefore")} onChange={(e) => push({ startDateBefore: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Due after</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("dueDateAfter")} onChange={(e) => push({ dueDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Due before</Label>
              <DateInput className="h-8 text-xs" disabled={actualNone} value={get("dueDateBefore")} onChange={(e) => push({ dueDateBefore: e.target.value || null })} />
            </div>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected Date Status</Label>
              <Select value={parseDateStatus(get("expectedDateStatus")) ?? "any"} onValueChange={(v) => handleDateStatus("expectedDateStatus", v)}>
                <SelectTrigger className="h-8 text-xs" aria-label="Expected Date Status" data-testid="filter-expectedDateStatus">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Any dates</SelectItem>
                  {DATE_STATUS_OPTIONS.map((o) => (
                    <SelectItem key={o.value} value={o.value}>
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Expected date range (stored expected dates only — never actual dates) */}
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected starts after</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedStartDateAfter" disabled={expectedNone} value={get("expectedStartDateAfter")} onChange={(e) => push({ expectedStartDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected starts before</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedStartDateBefore" disabled={expectedNone} value={get("expectedStartDateBefore")} onChange={(e) => push({ expectedStartDateBefore: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected finishes after</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedFinishDateAfter" disabled={expectedNone} value={get("expectedFinishDateAfter")} onChange={(e) => push({ expectedFinishDateAfter: e.target.value || null })} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">Expected finishes before</Label>
              <DateInput className="h-8 text-xs" data-testid="filter-expectedFinishDateBefore" disabled={expectedNone} value={get("expectedFinishDateBefore")} onChange={(e) => push({ expectedFinishDateBefore: e.target.value || null })} />
            </div>
          </div>

          <div className="flex flex-wrap gap-2 pt-1">
            <Button
              size="sm"
              variant={get("unassigned") === "true" ? "default" : "outline"}
              className="h-7 text-xs"
              onClick={() => handleToggle("unassigned", get("unassigned") !== "true")}
            >
              Only unassigned
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
