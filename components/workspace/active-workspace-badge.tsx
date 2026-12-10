import { Building2 } from "lucide-react";

interface ActiveWorkspaceBadgeProps {
  name: string | null;
  className?: string;
  /** Test hook for the standalone badge; omitted when rendered inside WorkspaceSelector's trigger. */
  testId?: string;
}

/**
 * Presentational only — the current workspace name, styled to match the
 * app's existing corporate look (subtle border, soft shadow, rounded,
 * slate/navy text on white). Used standalone when a user has exactly one
 * department (no picker needed) and as WorkspaceSelector's trigger content.
 */
export function ActiveWorkspaceBadge({ name, className, testId }: ActiveWorkspaceBadgeProps) {
  return (
    // min-w-0/max-w-full + truncate: a long department name shrinks to one
    // ellipsised line inside the top bar instead of wrapping and spilling
    // under the right-hand controls; the full name stays in the tooltip.
    <span
      data-testid={testId}
      title={name ?? undefined}
      className={`inline-flex min-w-0 max-w-full items-center gap-2 rounded-lg border border-border bg-card px-3 py-1.5 shadow-sm ${className ?? ""}`}
    >
      <Building2 className="hidden h-4 w-4 flex-shrink-0 text-blue-600 dark:text-blue-400 sm:block" />
      <span className="flex min-w-0 flex-col leading-none">
        <span className="truncate text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Department</span>
        <span data-testid="workspace-chip-name" className="truncate text-sm font-semibold text-foreground">{name ?? "—"}</span>
      </span>
    </span>
  );
}
