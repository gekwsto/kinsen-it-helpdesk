/**
 * Deterministic UI readiness for browser suites — replaces
 * `waitForLoadState("networkidle")`, which never settles in this app: the
 * live notifications stream (/api/notifications/stream) and other realtime
 * EventSources stay open by design, and route prefetches keep firing.
 *
 * Readiness is asserted on the UI itself instead:
 *  - an element is HYDRATED once React has attached its props to the DOM
 *    node (`__reactProps$…`) — only then do its click handlers work;
 *  - a list page is READY once its rows (or its explicit empty/denied
 *    state) are rendered and its filter controls are hydrated.
 */
import type { Page } from "playwright";

/** Waits until the first element matching `selector` exists AND is hydrated (interactive). */
export async function waitForHydrated(page: Page, selector: string, timeout = 30000): Promise<void> {
  await page.waitForFunction(
    (sel) => {
      const el = document.querySelector(sel);
      return !!el && Object.keys(el).some((k) => k.startsWith("__reactProps$"));
    },
    selector,
    { timeout }
  );
}

/** The app shell is interactive: the header Department selector is hydrated. */
export async function waitForAppShellReady(page: Page, timeout = 30000): Promise<void> {
  await page.waitForLoadState("load");
  await waitForHydrated(page, "header button", timeout);
}

/**
 * The Tickets list is ready: its table (or its explicit empty state) is
 * rendered and its filter comboboxes are hydrated.
 */
export async function waitForTicketListReady(page: Page, timeout = 30000): Promise<void> {
  await waitForAppShellReady(page, timeout);
  await page.locator("main table").or(page.locator("main").getByText(/No tickets/)).first().waitFor({ timeout });
  await waitForHydrated(page, 'main button[role="combobox"]', timeout);
}

/**
 * After choosing a department in the header selector: the server accepted it
 * (the POST response, awaited by the caller) and the header now shows it.
 */
export async function waitForHeaderDepartment(page: Page, departmentName: string, timeout = 15000): Promise<void> {
  await page.locator("header").getByText(departmentName, { exact: false }).first().waitFor({ timeout });
  await waitForHydrated(page, "header button", timeout);
}

/**
 * Resolves once the server has answered the client router's refresh of the
 * CURRENT page — the RSC (`rsc: 1`, non-prefetch) request
 * ActiveWorkspaceProvider issues via router.refresh() right after a
 * successful department switch. Create it BEFORE triggering the switch,
 * await it after. (Resolves on the response itself: Playwright's
 * `response.finished()` never settles for this streamed RSC body.)
 */
export function waitForRouterRefresh(page: Page, timeout = 30000): Promise<void> {
  const path = new URL(page.url()).pathname;
  return page
    .waitForResponse(
      (res) => {
        const h = res.request().headers();
        return h["rsc"] === "1" && h["next-router-prefetch"] !== "1" && new URL(res.url()).pathname === path;
      },
      { timeout }
    )
    .then(() => undefined);
}

/**
 * Switches the header Department selector to `name` ("All Departments" for
 * the pinned all-departments item) with UI-state-driven readiness:
 *  - (re)opens the menu until its search box is shown — a router refresh
 *    from a previous switch can re-render the header and close it;
 *  - waits for the target menu item itself before clicking;
 *  - requires the POST /api/workspace/active to succeed, then waits for the
 *    router refresh and for the header to show the new department.
 * A no-op when the header already shows `name`.
 */
export async function switchHeaderDepartment(page: Page, name: string): Promise<void> {
  const trigger = page.locator("header button", { has: page.locator("text=Department") }).first();
  if ((await trigger.innerText()).includes(name)) return;
  const search = page.locator('input[placeholder="Search departments..."]');
  const item = page.locator(`[role="menuitem"]:has-text("${name}")`).first();
  const isAll = name === "All Departments";
  for (let attempt = 0; ; attempt++) {
    if (!(await search.isVisible().catch(() => false))) {
      await waitForHydrated(page, "header button");
      await trigger.click();
      if (!(await search.waitFor({ timeout: 3000 }).then(() => true).catch(() => false))) {
        if (attempt >= 4) throw new Error(`switchHeaderDepartment: the selector menu never opened for "${name}"`);
        continue;
      }
    }
    // "All Departments" is pinned and hidden while a search is active — never type it.
    if (!isAll) await search.fill(name);
    if (await item.waitFor({ timeout: 5000 }).then(() => true).catch(() => false)) break;
    if (attempt >= 4) throw new Error(`switchHeaderDepartment: "${name}" never appeared in the selector menu`);
  }
  const posted = page.waitForResponse((res) => res.url().includes("/api/workspace/active") && res.request().method() === "POST", { timeout: 15000 });
  const refreshed = waitForRouterRefresh(page);
  posted.catch(() => {});
  refreshed.catch(() => {});
  await item.click();
  const res = await posted;
  if (!res.ok()) throw new Error(`switchHeaderDepartment: POST /api/workspace/active -> ${res.status()}`);
  await refreshed;
  await waitForHeaderDepartment(page, name);
}
