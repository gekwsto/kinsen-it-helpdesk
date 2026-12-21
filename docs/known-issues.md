# Known issues

Issues found during verification, tracked here separately so they are not
mistaken for regressions of the work in which they were noticed. Each entry
states whether it is open or fixed.

## KI-1 — Quick Back during a client navigation can show the wrong page (pre-existing, framework-level)

**Status:** open; not fixed (outside the Knowledge Base scope). Recorded 2026-12-18.

**What happens.** A user clicks a link (a client-side navigation in the
Next.js App Router) and presses the browser **Back** button *before the new
page has finished rendering*. The address bar returns to the previous URL,
but the page content can stay on (or finish rendering) the page that was
being opened. Reloading the page shows the correct content for the URL.

**Where it was seen.**
- Knowledge Base: open a Document from the browse/search list and press Back
  while its PDF viewer is still loading. The URL shows
  `/knowledge-base/browse?...`, but the document page (viewer) is still shown
  and the list is not. Reproduced 6 out of 6 times.
- Projects: the same sequence from the Projects list to a Project and back.
  This shows the behaviour does **not** come from the Knowledge Base code.

**Evidence that it is pre-existing and framework-level.**
- It reproduces on Projects, which the Knowledge Base work did not change.
- No application error, failed request or console error accompanies it. The
  App Router's own navigation state ends up out of step with the browser
  history entry when a pending navigation is interrupted by `popstate`.

**Impact.** Cosmetic and recoverable: no data is changed or exposed (every
page still enforces its own authorization), and a reload or any further
navigation shows the correct page. It needs an unusually fast Back press.

**Workaround.** Reload the page, or use the in-page navigation (breadcrumbs,
sidebar) instead of the browser Back button while a page is still loading.

**Tests.** The Knowledge Base browser suite
(`scripts/browser-verify-knowledge-base.ts`, section C8) deliberately does not
depend on browser Back: it navigates with the in-page breadcrumb instead, so
the suite verifies the viewer lifecycle without relying on this race.

**Recommended follow-up (owner decision).** Re-test after the next Next.js
upgrade. If it persists, report it upstream with the minimal reproduction
(link click → immediate `history.back()` → stale content) before attempting
an application-level workaround, which would have to intercept `popstate`
globally and is therefore an architectural change.

## KI-2 — Gantt / Resource Planning filters could stay on "Updating…" or show an older result (pre-existing) — FIXED

**Status:** fixed 2026-12-19 in `hooks/use-url-filter-navigation.ts`
(owner decision: fix before commit). Recorded 2026-12-19.

**What happened.** Two related symptoms after changing a Gantt or Resource
Planning filter on a slow connection:
1. *Lost render* — the address bar and the filter labels showed the new
   selection, but the chart kept the previous result and the filter card kept
   showing "Updating…" (`aria-busy="true"`) indefinitely. One slow change was
   enough (about 1 in 2 attempts with a 2.5 s response, and with Chrome's own
   network throttling); two quick changes were not required.
2. *Stale overwrite* — when the response for an earlier filter choice arrived
   after the response for a later one, the earlier (older) data replaced the
   newer view while the URL kept the newer selection.

A reload always showed the correct data. No data was changed or exposed.

**Root cause** (Next.js 15.5 App Router behaviour, confirmed by instrumenting
the router in a throwaway build):
- A filter change is a navigation to the same path with other search
  parameters. The router reuses an "aliased" prefetch entry for that path,
  commits the new URL at once without the page data, and loads the data via a
  lazy fetch followed by a *server patch* action.
- Lost render: the server patch is applied to the router state (the response
  arrives complete), but React intermittently never starts rendering that
  state — the update stays pending with nothing scheduling it. Any later state
  update makes React render it. (The earlier note that both response bodies
  were aborted was wrong: the `ERR_ABORTED` reports were a DevTools artefact
  after the last byte had arrived.)
- Stale overwrite: the router discards a late server patch only when its route
  tree no longer matches the current one. A filter change keeps the same tree
  and differs only in search parameters, so an older navigation's late patch
  is applied on top of the newer view.

**Evidence that it is pre-existing.** It reproduces on commit `c5caa90`
(before the Knowledge Base) and on the build without this fix: the new
regression checks K1 (single slow change, 2 of 4 stuck) and K3 (out-of-order
responses) fail there, and the Resource Planning filter suite gets stuck in its
existing rapid-change section.

**Fix (selected option: recovery in the shared hook).** Of the two options
recorded earlier, "find why the router aborts the bodies" was based on a wrong
diagnosis and the router internals cannot be changed safely in the
application; the hook-level recovery keeps the existing architecture, URL
contract, filters and authorization untouched. The hook (only for callers that
pass `renderedQuery`, i.e. Gantt and Resource Planning) now:
- records the canonical query of the **latest** filter choice;
- uses the browser's resource-timing events (not a timer) to learn when the
  RSC response for exactly that URL has completed;
- at the next idle point, if no render for that query has even started, makes
  an urgent local state update (this lets React schedule the pending render),
  tries once more, then asks the router for one `router.refresh()` of the
  committed URL, then one last wake-up — at most four steps per choice;
- if a render shows a different query after the latest choice's response has
  arrived and that choice had already been rendered (stale overwrite), it goes
  straight to the single refresh;
- never acts for an older choice, and clears the target on browser
  Back/Forward (KI-1 is unchanged and out of scope).

Nothing is disabled or delayed: controls stay usable, no timeouts were added,
and normal navigations (where React renders as expected) trigger no extra
request.

**Regression tests.**
- `scripts/browser-verify-project-gantt-filter-performance.ts`, section K:
  single slow change (repeated ×4), three rapid changes, out-of-order
  responses, aborted data request, HTTP 500 followed by recovery, and real CDP
  network throttling (single ×3 and double change). Each case checks the final
  URL, the Select labels, that the card is settled, and that the rendered
  rows equal a fresh load of the same URL.
- `scripts/browser-verify-resource-planning-filter-navigation.ts`, section K:
  single slow change (×3) and out-of-order responses.

## KI-3 — Live list updates can miss a change made right after the list loads (pre-existing)

**Status:** open; not fixed (owner decision: keep documented). Recorded 2026-12-19.

**What happens.** Realtime list views (Tickets, Project Activities) subscribe
to server events only after the page has loaded and hydrated. A change made by
someone else in that short window (about the first half second after the list
appears) is not pushed to the open list; it appears on the next change or on
reload.

**Impact.** Display only; no data is lost or exposed. The list catches up on
the next realtime event, a navigation or a reload.

**Recommended follow-up (owner decision).** Re-fetch the list once when the
subscription is established, or include a "last seen" marker in the
subscription so the server can replay missed events.
