/**
 * Browser verification — Project Gantt with many rows: row windowing and
 * filter navigation.
 *
 *  W1  Above the windowing threshold only rows near the viewport are mounted
 *      (DOM bounded) while the scroll height still equals ALL rows.
 *  W2  Scrolling to the end mounts the last Project at its exact position.
 *  W3  Drag-to-reschedule works on a row mounted by scrolling (PATCH 200, DB).
 *  W4  Collapse in windowed mode shrinks the height by exactly its rows.
 *  F1  Rapid consecutive filter changes (2nd before the 1st navigation
 *      commits) keep BOTH selections; the Selects show both.
 *  F2  Filter navigation keeps the Gantt mounted (no loading skeleton) and
 *      settles (not left aria-busy).
 *  F3  Clear filters resets every filter param and Select.
 *  V1  Dependency arrows are drawn for endpoints OUTSIDE the mounted window,
 *      at the exact row centres; once scrolled in, the row matches the arrow.
 *  V2  Crossing the threshold (client-side Priority filter → <150 rows, and
 *      Collapse all / Expand all): all rows mounted below it, windowed above
 *      it, geometry exact both ways.
 *  V3  Stable row identity: a mounted row keeps its DOM node across small
 *      scrolls and across threshold crossings (no remount).
 *  V4  Alignment after a drag: the row keeps its exact position and the bar
 *      moved.
 *  K   Filter navigation robustness (docs/known-issues.md KI-2): a single
 *      slow change (repeated), three rapid changes, out-of-order responses,
 *      an aborted data request, an HTTP 500 followed by recovery, and real
 *      CDP network throttling. Each case asserts the final state: latest
 *      selection in URL and Selects, filter card settled (no "Updating…"),
 *      and the rendered rows identical to a fresh load of the same URL.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-gantt-filter-performance.ts
 */
import { fixtureCreateProject, fixtureCreateManyActivities } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, ActivityStatus, ActivityPriority } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Gp-${RUN}-Pw!`;
const ROW_H = 44;
const P = 40, A = 6;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const dept = await createDepartment({ name: `BVGP ${RUN}`, slug: `bvgp-${RUN}` });
  const admin = await prisma.user.create({ data: { email: `bvgp-admin-${RUN}@kinsen.gr`, name: `BVGP Admin ${RUN}`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
  const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00.000Z");
  const day = (n: number) => new Date(today.getTime() + n * 86400000);
  const projectIds: string[] = [];
  for (let i = 0; i < P; i++) {
    const p = await fixtureCreateProject(prisma, {
      // Distinct start dates: the Gantt orders Projects by start date, so the
      // row order (P00 … P39) — and every predicted row offset — is deterministic.
      data: { title: `BVGP P${String(i).padStart(2, "0")} ${RUN}`, departmentId: dept.id, ownerId: admin.id, startDate: day(-45 + i), endDate: day(40), expectedStartDate: day(-45 + i), expectedFinishDate: day(40) },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [p.id] });
    projectIds.push(p.id);
    await fixtureCreateManyActivities(prisma, {
      data: Array.from({ length: A }, (_, j) => ({
        title: `BVGP A${i}.${j} ${RUN}`, projectId: p.id, departmentId: dept.id,
        status: j % 2 ? ActivityStatus.IN_PROGRESS : ActivityStatus.TODO, priority: j % 3 ? ActivityPriority.LOW : ActivityPriority.HIGH,
        startDate: day(j * 2), dueDate: day(j * 2 + 3), expectedStartDate: day(j * 2), expectedFinishDate: day(j * 2 + 3),
      })),
    });
  }
  // Multi-Workspace: the Gantt is implementation-only — every seeded Activity is implemented by its Department (explicit).
  await attachOwnDepartmentWorkspaces({ activityIds: (await prisma.projectActivity.findMany({ where: { projectId: { in: projectIds } }, select: { id: true } })).map((a) => a.id) });
  const lastTitle = `BVGP P${String(P - 1).padStart(2, "0")} ${RUN}`;
  // Dependencies: one spanning the whole chart (successor far outside the
  // initial window), one between two rows inside it.
  const act = async (i: number, j: number) => prisma.projectActivity.findFirstOrThrow({ where: { projectId: projectIds[i], title: `BVGP A${i}.${j} ${RUN}` }, select: { id: true } });
  const [a00, a395, a10, a20] = await Promise.all([act(0, 0), act(P - 1, 5), act(1, 0), act(2, 0)]);
  await prisma.activityDependency.createMany({
    data: [
      { predecessorId: a00.id, successorId: a395.id, type: "FINISH_TO_START" },
      { predecessorId: a10.id, successorId: a20.id, type: "FINISH_TO_START" },
    ],
  });
  const ganttUrl = `${BASE}/projects/gantt?departmentId=${dept.id}&timeline=actual`;

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", admin.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    await page.goto(ganttUrl);
    await page.getByTestId("gantt-scroll").waitFor({ timeout: 120000 });
    await page.waitForFunction(() => document.readyState === "complete");
    await page.waitForTimeout(500);

    const geometry = () =>
      page.getByTestId("gantt-scroll").evaluate((el) => {
        const content = el.firstElementChild as HTMLElement;
        const rows = [...content.querySelectorAll<HTMLElement>("[data-gantt-row-kind]")];
        const first = rows[0];
        return {
          scrollHeight: content.scrollHeight,
          firstTop: first ? first.getBoundingClientRect().top - content.getBoundingClientRect().top : -1,
          projectRows: rows.filter((r) => r.dataset.ganttRowKind === "project").length,
          activityRows: rows.filter((r) => r.dataset.ganttRowKind === "activity").length,
          dom: document.getElementsByTagName("*").length,
        };
      });

    console.log("\n=== W. Row windowing ===\n");
    const g0 = await geometry();
    const totalRows = P * (A + 1);
    check("W1a. only rows near the viewport are mounted", g0.projectRows < P && g0.activityRows < P * A && g0.projectRows + g0.activityRows <= 60, g0);
    check("W1b. scroll height still equals ALL rows (header + 280 × 44px)", g0.scrollHeight === g0.firstTop + totalRows * ROW_H, g0);
    await page.getByTestId("gantt-scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    const lastRow = page.locator('[data-gantt-row-kind="project"]', { has: page.getByRole("link", { name: lastTitle, exact: true }) });
    await lastRow.waitFor({ timeout: 10000 });
    const lastTop = await lastRow.evaluate((el) => el.getBoundingClientRect().top - (el.closest('[data-testid="gantt-scroll"]')!.firstElementChild as HTMLElement).getBoundingClientRect().top);
    check("W2. last Project mounted at its exact position after scrolling", lastTop === g0.firstTop + (P - 1) * (A + 1) * ROW_H, { lastTop, expected: g0.firstTop + (P - 1) * (A + 1) * ROW_H });

    const bar = lastRow.locator('[data-gantt-cell="timeline"]').locator("div.absolute.select-none").first();
    const box = await bar.boundingBox();
    const before = await prisma.project.findUniqueOrThrow({ where: { id: projectIds[P - 1] }, select: { startDate: true } });
    if (box) {
      const patch = page.waitForResponse((r) => r.url().includes(`/api/projects/${projectIds[P - 1]}`) && r.request().method() === "PATCH", { timeout: 20000 });
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      for (let k = 1; k <= 10; k++) await page.mouse.move(box.x + box.width / 2 + k * 15, box.y + box.height / 2);
      await page.mouse.up();
      const res = await patch;
      const after = await prisma.project.findUniqueOrThrow({ where: { id: projectIds[P - 1] }, select: { startDate: true } });
      check("W3. drag-to-reschedule on a scrolled-in row: PATCH 200 and the start date moved later", res.status() === 200 && after.startDate!.getTime() > before.startDate!.getTime(), { status: res.status() });
      await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      const topAfterDrag = await lastRow.evaluate((el) => el.getBoundingClientRect().top - (el.closest('[data-testid="gantt-scroll"]')!.firstElementChild as HTMLElement).getBoundingClientRect().top);
      const boxAfter = await bar.boundingBox();
      check("V4. after the drag the row keeps its exact position and the bar moved right", topAfterDrag === g0.firstTop + (P - 1) * (A + 1) * ROW_H && !!boxAfter && boxAfter.x > box.x, { topAfterDrag, x0: box.x, x1: boxAfter?.x });
    } else check("W3. bar found", false);

    await page.getByTestId("gantt-scroll").evaluate((el) => (el.scrollTop = 0));
    await page.waitForTimeout(200);
    await page.locator('[data-gantt-row-kind="project"]').first().getByRole("button", { name: "Collapse" }).click();
    await page.waitForTimeout(200);
    const g1 = await geometry();
    check("W4. collapse in windowed mode removes exactly that Project's 6 rows from the height", g1.scrollHeight === g0.scrollHeight - A * ROW_H, { before: g0.scrollHeight, after: g1.scrollHeight });

    console.log("\n=== V. Virtualization correctness ===\n");
    await page.goto(ganttUrl);
    await page.waitForFunction(() => document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true", null, { timeout: 120000 });
    const arrowYs = () =>
      page.locator('[data-testid="gantt-chart"] svg path[stroke-dasharray]').evaluateAll((ps) =>
        ps.map((p) => {
          const d = p.getAttribute("d")!;
          const m = d.match(/^M\s*([-\d.]+),([-\d.]+).*V\s*([-\d.]+)/);
          return m ? { py: Number(m[2]), sy: Number(m[3]) } : null;
        })
      );
    const gV = await geometry();
    const center = (flatIdx: number) => gV.firstTop + flatIdx * ROW_H + ROW_H / 2;
    const idxA00 = 1, idxA395 = (P - 1) * (A + 1) + 6, idxA10 = (A + 1) + 1, idxA20 = 2 * (A + 1) + 1;
    const ys = await arrowYs();
    const mountedA395 = await page.locator(`[data-gantt-row="${a395.id}"]`).count();
    check("V1a. both arrows drawn although one endpoint's row is NOT mounted", ys.length === 2 && mountedA395 === 0, { ys, mountedA395 });
    check("V1b. arrow endpoints sit exactly on the row centres (predicted from row order)",
      ys.some((y) => y && y.py === center(idxA00) && y.sy === center(idxA395)) && ys.some((y) => y && y.py === center(idxA10) && y.sy === center(idxA20)), { ys, expected: [center(idxA00), center(idxA395), center(idxA10), center(idxA20)] });
    await page.getByTestId("gantt-scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    const succRow = page.locator(`[data-gantt-row="${a395.id}"]`);
    await succRow.waitFor({ timeout: 10000 });
    const succCenter = await succRow.evaluate((el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 - (el.closest('[data-testid="gantt-scroll"]')!.firstElementChild as HTMLElement).getBoundingClientRect().top; });
    check("V1c. scrolled in, the far row's centre matches the arrow's endpoint", succCenter === center(idxA395), { succCenter, expected: center(idxA395) });

    // V3 — identity across small scrolls (row stays inside the overscan window).
    await page.getByTestId("gantt-scroll").evaluate((el) => (el.scrollTop = 0));
    await page.locator(`[data-gantt-row="${projectIds[0]}"]`).waitFor();
    await page.locator(`[data-gantt-row="${projectIds[0]}"]`).evaluate((el) => ((el as any).__bvgpMark = 1));
    await page.getByTestId("gantt-scroll").evaluate((el) => (el.scrollTop = 3 * 44));
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    check("V3a. a row inside the window keeps its DOM node across a scroll", await page.locator(`[data-gantt-row="${projectIds[0]}"]`).evaluate((el) => (el as any).__bvgpMark === 1));
    await page.getByTestId("gantt-scroll").evaluate((el) => (el.scrollTop = 0));

    // V2 — threshold crossing with Collapse all / Expand all (client state).
    await page.getByRole("button", { name: "Collapse all" }).click();
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    const gC = await geometry();
    check("V2a. Collapse all (40 rows < 150): every Project row mounted, exact height", gC.projectRows === P && gC.activityRows === 0 && gC.scrollHeight === gC.firstTop + P * ROW_H, gC);
    check("V3b. crossing below the threshold keeps the first row's DOM node", await page.locator(`[data-gantt-row="${projectIds[0]}"]`).evaluate((el) => (el as any).__bvgpMark === 1));
    await page.getByRole("button", { name: "Expand all" }).click();
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
    const gE = await geometry();
    check("V2b. Expand all (280 rows): windowed again, exact height", gE.projectRows < P && gE.scrollHeight === gE.firstTop + totalRows * ROW_H, gE);
    check("V3c. crossing back above the threshold keeps the first row's DOM node", await page.locator(`[data-gantt-row="${projectIds[0]}"]`).evaluate((el) => (el as any).__bvgpMark === 1));

    // V2 — threshold crossing with the client-side Priority filter (HIGH = 2 of 6 Activities).
    await page.goto(`${ganttUrl}&priority=HIGH`);
    await page.waitForFunction(() => document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true", null, { timeout: 120000 });
    const gP = await geometry();
    const lastFiltered = await page.locator('[data-gantt-row-kind="project"]', { has: page.getByRole("link", { name: lastTitle, exact: true }) })
      .evaluate((el) => el.getBoundingClientRect().top - (el.closest('[data-testid="gantt-scroll"]')!.firstElementChild as HTMLElement).getBoundingClientRect().top);
    const ysP = await arrowYs();
    check("V2c. Priority filter → 120 rows (< 150): all rows mounted, exact height, last Project at its exact filtered position",
      gP.projectRows === P && gP.activityRows === P * 2 && gP.scrollHeight === gP.firstTop + P * 3 * ROW_H && lastFiltered === gP.firstTop + (P - 1) * 3 * ROW_H, { gP, lastFiltered });
    check("V2d. filtered arrows recomputed: only the arrow whose endpoints are both visible remains, on its new row centres",
      // Filtered rows per Project: the Project + its 2 HIGH Activities → A1.0 is flat row 4, A2.0 flat row 7.
      ysP.length === 1 && ysP[0]?.py === gP.firstTop + 4 * ROW_H + ROW_H / 2 && ysP[0]?.sy === gP.firstTop + 7 * ROW_H + ROW_H / 2, ysP);

    console.log("\n=== F. Filter navigation ===\n");
    await page.goto(ganttUrl);
    await page.getByTestId("gantt-filters").waitFor({ timeout: 120000 });
    await page.waitForFunction(() => document.readyState === "complete");
    await page.evaluate(() => {
      (window as any).__lostGantt = 0;
      new MutationObserver(() => { if (!document.querySelector('[data-testid="gantt-filters"]')) (window as any).__lostGantt++; }).observe(document.body, { childList: true, subtree: true });
    });
    const pick = async (id: string, nth: number) => {
      await page.locator(`button[role="combobox"][id="${id}"]`).click();
      const option = page.getByRole("option").nth(nth);
      const label = (await option.innerText()).trim();
      await option.click();
      return label;
    };
    // Deterministic race: hold every Gantt RSC response ~1.5s (a slow network,
    // test-side only), so the 2nd filter is chosen while the 1st navigation
    // is still pending — the case that used to drop the 1st filter.
    await page.route("**/projects/gantt?**", async (route) => {
      if (route.request().headers()["rsc"] === "1") await new Promise((r) => setTimeout(r, 4000));
      await route.continue();
    });
    const statusLabel = await pick("gantt-filter-activity-status-card", 1);
    // Let the first Select finish closing, then — with the 1st navigation
    // still pending — the Gantt must still be visible and usable: no
    // full-screen loader, an in-page "Updating…" state instead.
    await page.waitForTimeout(700);
    const overlayOpacity = await page.locator('div[role="status"].fixed.inset-0').evaluate((el) => getComputedStyle(el).opacity);
    const updatingShown = await page.getByTestId("gantt-filters-updating").isVisible();
    const ganttVisible = await page.getByTestId("gantt-scroll").isVisible();
    const committedEarly = new URL(page.url()).searchParams.has("activityStatus");
    const priorityLabel = await pick("gantt-filter-priority-card", 1);
    const shownWhilePending = { status: (await page.locator("#gantt-filter-activity-status-card").innerText()).trim(), priority: (await page.locator("#gantt-filter-priority-card").innerText()).trim() };
    const bothKept = await page.waitForURL((u) => u.searchParams.has("activityStatus") && u.searchParams.has("priority"), { timeout: 30000 }).then(() => true).catch(() => false);
    await page.unrouteAll({ behavior: "wait" });
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'), null, { timeout: 30000 });
    const trig = async (id: string) => (await page.locator(`button[role="combobox"][id="${id}"]`).innerText()).trim();
    check("F0. while a filter navigation is pending: no full-screen loader, Gantt visible, in-page 'Updating…' shown", overlayOpacity === "0" && ganttVisible && updatingShown, { overlayOpacity, ganttVisible, updatingShown });
    check("F1a. 2nd filter chosen while the 1st navigation was still pending → BOTH kept in the final URL", bothKept && !committedEarly, { committedEarly, url: page.url() });
    check("F1c. while pending, both Selects already show the chosen values (no snap-back)", shownWhilePending.status === statusLabel && shownWhilePending.priority === priorityLabel, shownWhilePending);
    const finalShown = { status: await trig("gantt-filter-activity-status-card"), priority: await trig("gantt-filter-priority-card"), url: page.url() };
    check("F1b. both Selects show the chosen values", finalShown.status === statusLabel && finalShown.priority === priorityLabel, { statusLabel, priorityLabel, finalShown });
    check("F2. the Gantt stayed mounted (no loading skeleton) and settled", (await page.evaluate(() => (window as any).__lostGantt)) === 0 && (await page.getByTestId("gantt-scroll").isVisible()));
    await page.getByTestId("gantt-clear-filters").first().click();
    await page.waitForURL((u) => !u.searchParams.has("activityStatus") && !u.searchParams.has("priority"), { timeout: 30000 });
    await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'), null, { timeout: 30000 });
    check("F3. Clear filters resets params and Selects", (await trig("gantt-filter-activity-status-card")).startsWith("All") && (await trig("gantt-filter-priority-card")).startsWith("All"));

    console.log("\n=== K. Filter navigation robustness (KI-2) ===\n");
    // KI-2 (docs/known-issues.md): a filter navigation whose page data had to
    // be fetched lazily could be applied by the router yet never rendered by
    // React, leaving "Updating…" forever. Each case below asserts the FINAL
    // state only: latest selection in URL + Selects, filter card settled, and
    // the rendered Gantt identical to a fresh load of that same URL.
    const SETTLE_MS = 20000; // pre-fix a lost render never settled at all
    const settled = (p: Page = page) =>
      p.waitForFunction(() => {
        const f = document.querySelector('[data-testid="gantt-filters"]');
        return !!f && f.getAttribute("aria-busy") !== "true" && !document.querySelector('[data-testid="gantt-filters-updating"]');
      }, null, { timeout: SETTLE_MS }).then(() => true).catch(() => false);
    const signature = (p: Page) =>
      p.getByTestId("gantt-scroll").evaluate((el, rowH) => {
        el.scrollTop = 0;
        const content = el.firstElementChild as HTMLElement;
        const rows = [...content.querySelectorAll<HTMLElement>("[data-gantt-row-kind]")];
        const firstTop = rows[0] ? rows[0].getBoundingClientRect().top - content.getBoundingClientRect().top : 0;
        return {
          totalRows: rows.length ? Math.round((content.scrollHeight - firstTop) / rowH) : 0,
          firstRows: rows.slice(0, 12).map((r) => r.dataset.ganttRow),
          status: (document.querySelector('#gantt-filter-activity-status-card') as HTMLElement | null)?.innerText.trim(),
          priority: (document.querySelector('#gantt-filter-priority-card') as HTMLElement | null)?.innerText.trim(),
        };
      }, ROW_H);
    const freshSignature = async (url: string) => {
      const fresh = await page.context().newPage();
      try {
        await fresh.goto(url);
        await fresh.waitForFunction(() => document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true", null, { timeout: 120000 });
        await settled(fresh);
        return await signature(fresh);
      } finally { await fresh.close(); }
    };
    const startClean = async () => {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.goto(ganttUrl);
      await page.waitForFunction(() => document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true", null, { timeout: 120000 });
      await page.waitForFunction(() => document.readyState === "complete");
      await settled();
    };
    const closed = () => page.waitForFunction(() => !document.querySelector('[role="listbox"]') && getComputedStyle(document.body).pointerEvents !== "none");
    // Navigation RSC requests for the Gantt (prefetches excluded).
    const isNavRsc = (r: { url(): string; headers(): Record<string, string> }) =>
      r.url().includes("/projects/gantt?") && r.headers()["rsc"] === "1" && !r.headers()["next-router-prefetch"];
    // Holds the n-th navigation RSC request for delays[n] ms (last value repeats).
    const holdNav = async (delays: number[], action?: (n: number) => "abort" | "fail" | undefined) => {
      let n = 0;
      await page.route("**/projects/gantt?**", async (route) => {
        if (!isNavRsc(route.request())) return route.continue().catch(() => {});
        const i = n++;
        const what = action?.(i);
        if (what === "abort") return route.abort("aborted").catch(() => {});
        if (what === "fail") return route.fulfill({ status: 500, contentType: "text/plain", body: "test-injected failure" }).catch(() => {});
        await new Promise((r) => setTimeout(r, delays[Math.min(i, delays.length - 1)]));
        await route.continue().catch((e: Error) => { if (!/already handled/i.test(e.message)) throw e; });
      });
    };
    const verifyFinal = async (label: string, expect: { status?: string; priority?: string; params: Record<string, string> }) => {
      const urlOk = await page.waitForURL((u) => Object.entries(expect.params).every(([k, v]) => u.searchParams.get(k) === v), { timeout: SETTLE_MS }).then(() => true).catch(() => false);
      await page.waitForFunction(() => document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true", null, { timeout: SETTLE_MS }).catch(() => {});
      const isSettled = await settled();
      const got = await signature(page);
      const want = await freshSignature(page.url());
      const same = JSON.stringify(got) === JSON.stringify(want);
      const stillSettled = await page.getByTestId("gantt-filters").getAttribute("aria-busy") !== "true";
      const selectsOk = (expect.status === undefined || got.status === expect.status) && (expect.priority === undefined || got.priority === expect.priority);
      check(label, urlOk && isSettled && stillSettled && same && selectsOk, { urlOk, isSettled, stillSettled, same, selectsOk, url: page.url(), got, want: same ? undefined : want });
    };

    // Discover the status option labels and their URL values once.
    await startClean();
    const statusOpt1 = await pick("gantt-filter-activity-status-card", 1);
    await page.waitForURL((u) => u.searchParams.has("activityStatus"), { timeout: SETTLE_MS });
    const statusVal1 = new URL(page.url()).searchParams.get("activityStatus")!;
    await settled();
    await closed();
    const statusOpt2 = await pick("gantt-filter-activity-status-card", 2);
    await page.waitForURL((u) => u.searchParams.get("activityStatus") !== statusVal1 && u.searchParams.has("activityStatus"), { timeout: SETTLE_MS });
    const statusVal2 = new URL(page.url()).searchParams.get("activityStatus")!;
    await settled();
    await closed();
    const priorityOpt1 = await pick("gantt-filter-priority-card", 1);
    await page.waitForURL((u) => u.searchParams.has("priority"), { timeout: SETTLE_MS });
    const priorityVal1 = new URL(page.url()).searchParams.get("priority")!;
    await settled();

    // K1 — one slow filter change (the most frequent KI-2 trigger), repeated.
    for (let r = 0; r < 4; r++) {
      await startClean();
      await holdNav([2500]);
      const [opt, val] = r % 2 ? [statusOpt2, statusVal2] : [statusOpt1, statusVal1];
      await pick("gantt-filter-activity-status-card", r % 2 ? 2 : 1);
      await verifyFinal(`K1.${r + 1} single slow change (2.5 s response) settles on the selection with the same data as a fresh load`, { status: opt, params: { activityStatus: val } });
    }

    // K2 — three rapid changes while the first is still pending; the last
    // status choice (overriding the first) must win.
    await startClean();
    await holdNav([2500]);
    await pick("gantt-filter-activity-status-card", 1);
    await closed();
    await pick("gantt-filter-priority-card", 1);
    await closed();
    await pick("gantt-filter-activity-status-card", 2);
    await verifyFinal("K2. three rapid changes: the latest status + priority win, settled, data = fresh load", { status: statusOpt2, priority: priorityOpt1, params: { activityStatus: statusVal2, priority: priorityVal1 } });

    // K3 — out-of-order responses: the first navigation's response is slower
    // than the second's; the older one must never overwrite the newer result.
    await startClean();
    const navDone: Promise<unknown>[] = [];
    page.on("request", (req) => { if (isNavRsc(req)) navDone.push(new Promise((res) => { const off = (r: unknown) => { if (r === req) { page.off("requestfinished", off); page.off("requestfailed", off); res(null); } }; page.on("requestfinished", off); page.on("requestfailed", off); })); });
    await holdNav([5000, 300]);
    await pick("gantt-filter-activity-status-card", 1);
    await closed();
    await pick("gantt-filter-priority-card", 1);
    await page.waitForURL((u) => u.searchParams.has("activityStatus") && u.searchParams.has("priority"), { timeout: SETTLE_MS }).catch(() => {});
    await Promise.race([Promise.all(navDone), new Promise((r) => setTimeout(r, SETTLE_MS))]); // let the slow, older response arrive
    // …and let the page process it (two idle points), before judging.
    await page.evaluate(() => new Promise((r) => requestIdleCallback(() => requestIdleCallback(() => r(null)))));
    page.removeAllListeners("request");
    check("K3a. both navigation responses arrived (older one last)", navDone.length >= 2, { requests: navDone.length });
    await verifyFinal("K3b. out-of-order responses: newest selection shown after the older response landed, data = fresh load", { status: statusOpt1, priority: priorityOpt1, params: { activityStatus: statusVal1, priority: priorityVal1 } });

    // K4 — cancelled request: the navigation's data request is aborted. The
    // router falls back to a full load of the target; the page must end
    // consistent and keep working.
    await startClean();
    await holdNav([0], (i) => (i === 0 ? "abort" : undefined));
    // The router answers a failed data request with a full load of the target
    // URL: wait for that new document before judging the final state.
    let reloaded = page.waitForEvent("domcontentloaded", { timeout: SETTLE_MS }).then(() => true).catch(() => false);
    await pick("gantt-filter-activity-status-card", 1);
    check("K4. aborted data request → the router loads the target document", await reloaded);
    await verifyFinal("K4a. aborted data request: ends on the selection, settled, data = fresh load", { status: statusOpt1, params: { activityStatus: statusVal1 } });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await closed();
    await pick("gantt-filter-priority-card", 1);
    await verifyFinal("K4b. after the aborted request the next filter change works normally", { status: statusOpt1, priority: priorityOpt1, params: { activityStatus: statusVal1, priority: priorityVal1 } });

    // K5 — failed request (HTTP 500) then recovery without a manual reload.
    await startClean();
    await holdNav([0], (i) => (i === 0 ? "fail" : undefined));
    reloaded = page.waitForEvent("domcontentloaded", { timeout: SETTLE_MS }).then(() => true).catch(() => false);
    await pick("gantt-filter-activity-status-card", 2);
    check("K5. HTTP 500 data request → the router loads the target document", await reloaded);
    const errorLanding = await page.waitForURL((u) => u.searchParams.get("activityStatus") === statusVal2, { timeout: SETTLE_MS }).then(() => true).catch(() => false);
    check("K5a. failed data request is not left pending: the router falls back to loading the target", errorLanding && (await settled()), { url: page.url() });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.waitForFunction(() => document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true", null, { timeout: 120000 });
    await closed();
    await pick("gantt-filter-priority-card", 1);
    await verifyFinal("K5b. recovery: the next change after the failure settles with the right data, no reload needed", { status: statusOpt2, priority: priorityOpt1, params: { activityStatus: statusVal2, priority: priorityVal1 } });

    // K6 — real browser network throttling (CDP), no request interception.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    for (let r = 0; r < 3; r++) {
      await startClean();
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 1500, downloadThroughput: -1, uploadThroughput: -1 });
      await pick("gantt-filter-activity-status-card", 1 + (r % 2));
      const [opt, val] = r % 2 ? [statusOpt2, statusVal2] : [statusOpt1, statusVal1];
      await verifyFinal(`K6.${r + 1} throttled network (1.5 s latency): single change settles, data = fresh load`, { status: opt, params: { activityStatus: val } });
      await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    await startClean();
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 1500, downloadThroughput: -1, uploadThroughput: -1 });
    await pick("gantt-filter-activity-status-card", 1);
    await closed();
    await pick("gantt-filter-priority-card", 1);
    await verifyFinal("K6.4 throttled network: two rapid changes both kept, settled, data = fresh load", { status: statusOpt1, priority: priorityOpt1, params: { activityStatus: statusVal1, priority: priorityVal1 } });
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await cdp.detach();
  } finally {
    await browser.close();
    await prisma.activityDependency.deleteMany({ where: { predecessor: { projectId: { in: projectIds } } } }).catch(() => {});
    await prisma.projectActivity.deleteMany({ where: { projectId: { in: projectIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: admin.id } }).catch(() => {});
    await prisma.user.delete({ where: { id: admin.id } }).catch((e) => console.warn("cleanup user", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: dept.id } }).catch(() => {});
    await prisma.department.delete({ where: { id: dept.id } }).catch((e) => console.warn("cleanup department", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
