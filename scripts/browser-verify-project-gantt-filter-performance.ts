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
