import { Calendar } from "lucide-react";
import { formatDate } from "@/lib/utils";

type DateLike = Date | string | null | undefined;

/**
 * "Expected Date Range" list cell (All Projects / All Activities): the STORED
 * expectedStartDate / expectedFinishDate only — never actual dates as a
 * fallback, never derived from duration.
 *   both  -> "start → finish"
 *   one   -> the available date, "—" for the missing boundary
 *   none  -> "—"
 */
export function ExpectedDateRange({ start, finish, icon = false }: { start: DateLike; finish: DateLike; icon?: boolean }) {
  if (!start && !finish) return <span data-testid="expected-date-range">—</span>;
  return (
    <span className="flex items-center gap-1.5" data-testid="expected-date-range">
      {icon && <Calendar className="h-3.5 w-3.5" />}
      {start ? formatDate(start) : "—"}
      {" → "}
      {finish ? formatDate(finish) : "—"}
    </span>
  );
}
