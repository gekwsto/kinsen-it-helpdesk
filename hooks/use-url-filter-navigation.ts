"use client";

import { useOptimistic, useTransition } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { withInPageNavigation } from "@/lib/navigation-loader";

export type UrlFilterUpdates = Record<string, string | null>;

/**
 * Shared URL-driven filter navigation for server-rendered views (Project
 * Gantt, Resource Planning).
 *
 * - Optimistic pending selections: while a navigation is pending,
 *   useSearchParams() and the server-provided selections still describe the
 *   PREVIOUS URL. Building the next URL from them alone dropped a filter
 *   chosen a moment earlier, and controlled Selects snapped back to the old
 *   value. Pending updates are kept as optimistic overrides for exactly as
 *   long as their transition (React discards them once it settles and the
 *   server props reflect the URL), so rapid consecutive changes compose and
 *   every control shows what was chosen. The newest navigation wins; the
 *   router discards superseded responses.
 * - In-page navigation: the push runs inside a transition (the current view
 *   stays mounted and interactive while the server renders the next one) and
 *   is marked withInPageNavigation, so the global full-screen loader stays out
 *   of the way. Callers MUST render `isPending` themselves (see
 *   components/shared/filters-updating.tsx).
 */
export function useUrlFilterNavigation() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const [pending, addPending] = useOptimistic<UrlFilterUpdates, UrlFilterUpdates>({}, (cur, upd) => ({ ...cur, ...upd }));

  /** The value to DISPLAY for a filter: the pending choice if one is in flight, else the server's. */
  const shown = (key: string, server: string | undefined): string | undefined => (key in pending ? pending[key] ?? undefined : server);

  /** The current (optimistic) URL value of a param — pending choice first, else the committed URL. */
  const param = (key: string): string | null => (key in pending ? pending[key] : searchParams.get(key));

  const push = (updates: UrlFilterUpdates) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const [k, v] of Object.entries({ ...pending, ...updates })) {
      if (v) params.set(k, v);
      else params.delete(k);
    }
    const qs = params.toString();
    startTransition(() => {
      addPending(updates);
      withInPageNavigation(() => router.push(qs ? `${pathname}?${qs}` : pathname));
    });
  };

  return { push, shown, param, pending, isPending, searchParams };
}
