"use client";

import { useEffect, useOptimistic, useRef, useState, useTransition } from "react";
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
 * - Lost-render recovery (opt-in with `renderedQuery`; docs/known-issues.md
 *   KI-2): a filter navigation to the same path with other search params
 *   reuses an "aliased" prefetch entry, so the App Router commits without the
 *   page data and loads it through a lazy fetch + server patch. Intermittently
 *   React then never starts the render of that patched state although the
 *   response arrived in full: the update is pending but nothing schedules
 *   it, so the old view stayed on screen with "Updating…" indefinitely (any
 *   later state update makes React render it). The hook detects exactly that
 *   case from events, not from a timeout: the browser's resource timing
 *   reports that the RSC response for the LATEST requested URL has completed,
 *   and once the main thread is idle no render for that URL has even started
 *   (React renders this component whenever it renders the new tree; idle
 *   callbacks cannot run while React still has that render scheduled). It
 *   then makes an urgent local state update, which lets React schedule the
 *   pending render. If a render for the URL still has not started at the next
 *   idle point it tries once more, then asks the router for one refresh (the
 *   complete tree for the URL the router already committed to). Only the
 *   latest target is ever recovered, so an older response can never win.
 * - Stale-response recovery (same opt-in): the router discards a late server
 *   patch only when its route tree no longer matches; a filter change keeps
 *   the tree and differs only in search params, so the lazy response of an
 *   OLDER filter navigation arriving after the newest one was rendered
 *   replaced the newest view with older data while the URL kept the newest
 *   selection. When a render shows a query other than the latest target after
 *   that target's response has already arrived, the hook refreshes the
 *   committed URL (after the wake-up steps above if the target was never
 *   rendered). Browser Back/Forward clears the target: recovery only ever
 *   follows the user's own latest filter choice.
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

  // ── Lost-render recovery (see the module comment) ──
  // canonicalQuery() of the latest URL this hook navigated to.
  const latestTarget = useRef<string | null>(null);
  // Written during render on purpose: it must also see a render React has
  // started but not committed yet (the signal that the update was not lost).
  const lastRenderedQuery = useRef<string | undefined>(options.renderedQuery);
  lastRenderedQuery.current = options.renderedQuery;
  const recoveryAttempts = useRef(new Map<string, number>());
  const [, setRecoveryTick] = useState(0);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const recoveryEnabled = options.renderedQuery !== undefined;
  // Targets whose RSC response has completed / that have been rendered.
  const receivedTargets = useRef(new Set<string>());
  const renderedTargets = useRef(new Set<string>());
  if (latestTarget.current !== null && options.renderedQuery === latestTarget.current) renderedTargets.current.add(latestTarget.current);
  const scheduleCheck = useRef<(target: string) => void>(() => {});
  useEffect(() => {
    if (!recoveryEnabled || typeof PerformanceObserver === "undefined") return;
    let disposed = false;
    const whenIdle = (cb: () => void) => {
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(cb);
      else setTimeout(cb, 200);
    };
    // Recovery steps per target: wake React (an urgent local state update)
    // twice, then one router refresh, then one last wake-up for the refresh's
    // own render. Each step only runs if the render is still missing.
    const MAX_ATTEMPTS = 4;
    const check = (target: string) => {
      if (disposed || latestTarget.current !== target) return; // superseded by a newer choice
      if (lastRenderedQuery.current === target) return; // React rendered (or is rendering) it
      const attempt = recoveryAttempts.current.get(target) ?? 0;
      if (attempt >= MAX_ATTEMPTS) return;
      recoveryAttempts.current.set(target, attempt + 1);
      if (attempt === 2) {
        // The refresh's own RSC response re-enters check() through the observer.
        startTransition(() => {
          withInPageNavigation(() => router.refresh());
        });
        return;
      }
      setRecoveryTick((n) => n + 1);
      whenIdle(() => check(target));
    };
    scheduleCheck.current = (target) => whenIdle(() => check(target));
    const onPopState = () => {
      latestTarget.current = null;
    };
    window.addEventListener("popstate", onPopState);
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const target = latestTarget.current;
        if (target === null) return;
        let url: URL;
        try {
          url = new URL(entry.name);
        } catch {
          continue;
        }
        if (url.origin !== window.location.origin || url.pathname !== pathnameRef.current || !url.searchParams.has("_rsc")) continue;
        url.searchParams.delete("_rsc");
        if (canonicalQuery(url.searchParams) !== target) continue;
        receivedTargets.current.add(target);
        whenIdle(() => check(target));
      }
    });
    observer.observe({ type: "resource", buffered: false });
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("popstate", onPopState);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recoveryEnabled]);
  useEffect(() => {
    const target = latestTarget.current;
    if (!recoveryEnabled || target === null || options.renderedQuery === target) return;
    if (!receivedTargets.current.has(target)) return; // its response is still on the way
    if (renderedTargets.current.has(target)) {
      // Rendered once, now replaced by an older response: waking React cannot
      // help, go straight to the refresh step.
      recoveryAttempts.current.set(target, Math.max(2, recoveryAttempts.current.get(target) ?? 0));
    }
    scheduleCheck.current(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.renderedQuery]);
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
    latestTarget.current = canonicalQuery(params);
    if (options.renderedQuery !== undefined) setRequested((cur) => ({ ...cur, ...updates }));
    startTransition(() => {
      addPending(updates);
      withInPageNavigation(() => router.push(qs ? `${pathname}?${qs}` : pathname));
    });
  };

  return { push, shown, param, pending, isPending: isPending || serverBehind, searchParams };
}
