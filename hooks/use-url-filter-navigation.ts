"use client";

import { useEffect, useOptimistic, useState, useTransition } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { withInPageNavigation } from "@/lib/navigation-loader";
import { canonicalQuery } from "@/lib/canonical-query";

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
 * - Server catch-up (opt-in, `renderedQuery`): with two overlapping
 *   navigations the router can commit the NEWEST URL while the page still
 *   shows the OLDER navigation's server props, and the transitions settle
 *   then — the optimistic overrides vanish and the controls snapped back to
 *   the stale server values (and "Updating…" ended) until the newest
 *   response arrived. A caller passing the query its server render was
 *   produced for gets the latest requested values kept, and `isPending`
 *   held, until that rendered query matches the committed URL.
 */
export function useUrlFilterNavigation(options: { renderedQuery?: string } = {}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const [pending, addPending] = useOptimistic<UrlFilterUpdates, UrlFilterUpdates>({}, (cur, upd) => ({ ...cur, ...upd }));
  // Every update pushed since the server last caught up (see "Server catch-up").
  const [requested, setRequested] = useState<UrlFilterUpdates>({});
  const serverBehind = options.renderedQuery !== undefined && options.renderedQuery !== canonicalQuery(searchParams);
  useEffect(() => {
    if (!isPending && !serverBehind && Object.keys(requested).length > 0) setRequested({});
  }, [isPending, serverBehind, requested]);

  /** The value to DISPLAY for a filter: the pending choice if one is in flight, else the server's. */
  const shown = (key: string, server: string | undefined): string | undefined =>
    key in pending ? pending[key] ?? undefined : serverBehind && key in requested ? requested[key] ?? undefined : server;

  /** The current (optimistic) URL value of a param — pending choice first, else the committed URL. */
  const param = (key: string): string | null => (key in pending ? pending[key] : searchParams.get(key));

  const push = (updates: UrlFilterUpdates) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const [k, v] of Object.entries({ ...pending, ...updates })) {
      if (v) params.set(k, v);
      else params.delete(k);
    }
    const qs = params.toString();
    if (options.renderedQuery !== undefined) setRequested((cur) => ({ ...cur, ...updates }));
    startTransition(() => {
      addPending(updates);
      withInPageNavigation(() => router.push(qs ? `${pathname}?${qs}` : pathname));
    });
  };

  return { push, shown, param, pending, isPending: isPending || serverBehind, searchParams };
}
