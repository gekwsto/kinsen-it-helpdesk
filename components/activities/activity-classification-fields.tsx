"use client";

import { Label } from "@/components/ui/label";

/**
 * Activity classification — two INDEPENDENT, optional checkboxes shared by
 * the create and edit forms (both may be checked at once). Persisted as
 * ProjectActivity.isExtraRequirement / isDayToDayTask through the existing
 * POST /api/activities and PATCH /api/activities/[id] routes.
 */
export function ActivityClassificationFields({
  isExtraRequirement,
  isDayToDayTask,
  onExtraRequirementChange,
  onDayToDayTaskChange,
  disabled = false,
}: {
  isExtraRequirement: boolean;
  isDayToDayTask: boolean;
  onExtraRequirementChange: (checked: boolean) => void;
  onDayToDayTaskChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="space-y-2" data-testid="activity-classification">
      <legend className="text-sm font-medium">Classification</legend>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="flex items-start gap-3 p-3 rounded-md border bg-muted/30">
          <input
            type="checkbox"
            id="isExtraRequirement"
            className="h-4 w-4 mt-0.5 rounded"
            checked={isExtraRequirement}
            disabled={disabled}
            onChange={(e) => onExtraRequirementChange(e.target.checked)}
          />
          <div>
            <Label htmlFor="isExtraRequirement" className="cursor-pointer font-medium">Extra Requirement</Label>
            <p className="text-xs text-muted-foreground mt-0.5">An additional requirement beyond the original scope.</p>
          </div>
        </div>
        <div className="flex items-start gap-3 p-3 rounded-md border bg-muted/30">
          <input
            type="checkbox"
            id="isDayToDayTask"
            className="h-4 w-4 mt-0.5 rounded"
            checked={isDayToDayTask}
            disabled={disabled}
            onChange={(e) => onDayToDayTaskChange(e.target.checked)}
          />
          <div>
            <Label htmlFor="isDayToDayTask" className="cursor-pointer font-medium">Day-to-Day Task</Label>
            <p className="text-xs text-muted-foreground mt-0.5">A task arising from day-to-day operations.</p>
          </div>
        </div>
      </div>
    </fieldset>
  );
}

/** Read-only classification summary for detail views. */
export function ActivityClassificationSummary({ isExtraRequirement, isDayToDayTask }: { isExtraRequirement: boolean; isDayToDayTask: boolean }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 text-sm" data-testid="activity-classification-summary">
      <div>
        <p className="text-xs text-muted-foreground mb-1">Extra Requirement</p>
        <p className="font-medium" data-testid="activity-extra-requirement">{isExtraRequirement ? "Yes" : "No"}</p>
      </div>
      <div>
        <p className="text-xs text-muted-foreground mb-1">Day-to-Day Task</p>
        <p className="font-medium" data-testid="activity-day-to-day-task">{isDayToDayTask ? "Yes" : "No"}</p>
      </div>
    </div>
  );
}

/**
 * Compact list badges — rendered next to an Activity's title ONLY for the
 * flags that are true (nothing at all when both are false). Wrap onto their
 * own line on narrow widths; never a table column.
 */
export function ActivityClassificationBadges({ isExtraRequirement, isDayToDayTask, className = "" }: { isExtraRequirement?: boolean; isDayToDayTask?: boolean; className?: string }) {
  if (!isExtraRequirement && !isDayToDayTask) return null;
  const base = "inline-flex items-center text-[11px] leading-4 font-medium px-1.5 py-0.5 rounded-full whitespace-nowrap border";
  return (
    <span className={`inline-flex flex-wrap items-center gap-1 ${className}`} data-testid="activity-classification-badges">
      {isExtraRequirement && (
        <span className={`${base} bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-900/30 dark:text-violet-300 dark:border-violet-800`} data-testid="badge-extra-requirement">
          Extra Requirement
        </span>
      )}
      {isDayToDayTask && (
        <span className={`${base} bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-900/30 dark:text-sky-300 dark:border-sky-800`} data-testid="badge-day-to-day-task">
          Day-to-Day Task
        </span>
      )}
    </span>
  );
}
