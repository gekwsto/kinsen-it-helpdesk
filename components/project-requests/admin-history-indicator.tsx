import { ShieldCheck } from "lucide-react";

/**
 * Administrator-only indicator for the History tab (every Project Request,
 * all companies/departments/statuses). Purely informational and separate from
 * the shared filter bar (ProjectRequestFilters), which every user gets; the
 * page renders this only for an active global Administrator on History.
 */
export function AdminHistoryIndicator() {
  return (
    <p className="flex items-center gap-1.5 text-sm font-medium" data-testid="admin-history-indicator">
      <ShieldCheck className="h-4 w-4 text-primary" />
      Administrator view — every Project Request
    </p>
  );
}
