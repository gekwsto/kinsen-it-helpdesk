import { Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Non-blocking "Updating…" indicator for URL-driven filter cards (see
 * hooks/use-url-filter-navigation.ts): the current view stays visible and
 * usable while the next one loads; this is the visible pending state.
 */
export function FiltersUpdating({ show, testId, className }: { show: boolean; testId: string; className?: string }) {
  if (!show) return null;
  return (
    <span className={cn("inline-flex items-center gap-1 normal-case font-normal tracking-normal text-primary", className)} role="status" data-testid={testId}>
      <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
      Updating…
    </span>
  );
}
