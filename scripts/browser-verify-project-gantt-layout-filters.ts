/**
 * Browser verification — Project Gantt split layout + Resource Planning-style filters.
 *
 *  L. Layout: bounded left panel, visible timeline, truncated long titles
 *     with full-text title, no page-level horizontal scroll, sticky panel
 *     during horizontal scroll, header/column alignment, sticky header and
 *     exact row alignment during vertical scroll, divider (pointer +
 *     keyboard + persistence), browser resize (desktop/tablet/mobile),
 *     dark theme, expand/collapse.
 *  F. Filters (ADMIN): Company, Department (incl. All), Project, Project
 *     Status, Activity Status, Participant — combined, hierarchy kept,
 *     identical in Expected mode, Clear filters.
 *  M. Filters (non-admins): RBAC-scoped options, denied out-of-scope
 *     department, "All Departments" = union of authorized departments
 *     (multi-department member; single-department: not offered; mixed
 *     roles: only project.view departments), workspace default kept.
 *  D. Drag-to-reschedule still works in Actual and Expected modes.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-gantt-layout-filters.ts [screenshotDir]
 */
import { chromium, type Page, type Browser, type Locator } from "playwright";
import { prisma } from "@/lib/prisma";
import { seedGanttFixture, cleanupGanttFixture, type GanttFixture } from "./gantt-layout-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.argv[2];
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };

async function newPage(browser: Browser, f: GanttFixture, email: string, opts: { width?: number; height?: number; theme?: "light" | "dark" } = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1440, height: opts.height ?? 900 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem("kinsen-theme", t); } catch {} }, opts.theme ?? "light");
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 60000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", f.password);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.mouse.move(0, 0);
  return page;
}

/** Two animation frames — scroll/resize/ResizeObserver work scheduled by the last action has run. */
const frames = (page: Page) => page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));

/**
 * Deterministic readiness (no sleeps, no networkidle — the app keeps a
 * persistent realtime connection): the Gantt chart and its filter card have
 * hydrated (data-hydrated, set by their own effects — interactions before
 * that are silently ignored), no filter navigation is pending (aria-busy),
 * the global navigation overlay is hidden, and the chart has a real width.
 */
async function settled(page: Page) {
  await page.waitForFunction(
    () => {
      const chart = document.querySelector('[data-testid="gantt-chart"]');
      const filters = document.querySelector('[data-testid="gantt-filters"]');
      const overlay = document.querySelector('[role="status"][aria-live="polite"]');
      const sc = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement | null;
      return (
        chart?.getAttribute("data-hydrated") === "true" &&
        filters?.getAttribute("data-hydrated") === "true" &&
        filters.getAttribute("aria-busy") !== "true" &&
        overlay?.getAttribute("aria-hidden") !== "false" &&
        (sc?.clientWidth ?? 0) > 0
      );
    },
    null,
    { timeout: 60000 }
  );
  await frames(page);
}

async function openGantt(page: Page, query: string) {
  await page.goto(`${BASE}/projects/gantt${query}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("gantt-scroll").waitFor({ timeout: 60000 });
  await settled(page);
  await page.mouse.move(0, 0);
}

/** Picks an option in a GanttFilters Select (desktop card) and waits for the resulting navigation to render. */
async function pickFilter(page: Page, label: string, option: string | RegExp) {
  const before = page.url();
  await page.locator(`[data-testid="gantt-filters"] button[role="combobox"][id^="gantt-filter-${label}-card"]`).click();
  await page.getByRole("option", { name: option, exact: typeof option === "string" }).first().click();
  await page.waitForURL((u) => u.toString() !== before, { timeout: 30000 });
  await page.getByTestId("gantt-scroll").waitFor({ timeout: 60000 });
  await settled(page);
}

const metrics = (page: Page) =>
  page.evaluate(() => {
    const sc = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement;
    const lh = document.querySelector('[data-testid="gantt-left-header"]') as HTMLElement;
    const main = document.querySelector("main") as HTMLElement;
    return {
      container: sc.clientWidth,
      left: Math.round(lh.getBoundingClientRect().width),
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      mainOverflow: main.scrollWidth - main.clientWidth,
    };
  });

const projectLink = (page: Page, title: string) => page.locator('[data-gantt-row-kind="project"] a', { hasText: title });
const activityRowCount = (page: Page) => page.locator('[data-gantt-row-kind="activity"], [data-gantt-row-kind="milestone"]').count();

async function main() {
  const f = await seedGanttFixture();
  const browser = await chromium.launch();
  const a1 = `?departmentId=${f.departments.a1}`;
  try {
    // ───────────────────────── L. Layout ─────────────────────────
    console.log("\n=== L. Layout (1440×900, light) ===\n");
    const page = await newPage(browser, f, f.admin.email);
    await page.evaluate((k) => { try { localStorage.removeItem(k); } catch {} }, "kinsen-gantt-left-panel-width");
    await openGantt(page, a1);
    let m = await metrics(page);
    check("L1. left panel bounded at its 320px default (was content-sized)", m.left === 320, m);
    check("L2. timeline keeps the remaining width (>= 60% here)", m.container - m.left >= m.container * 0.6, m);
    const long = page.locator('[data-gantt-cell="left"] a', { hasText: "Enterprise-wide migration" });
    const lt = await long.evaluate((el) => ({ w: el.clientWidth, sw: el.scrollWidth, title: el.getAttribute("title") ?? "", ov: getComputedStyle(el).textOverflow }));
    check("L3. long Project title truncates with ellipsis inside the panel; full title on hover (title attr)", lt.sw > lt.w && lt.ov === "ellipsis" && lt.title.startsWith("Enterprise-wide migration") && lt.w <= 320, lt);
    check("L4. no page-level horizontal scroll (document and <main>)", m.pageOverflow <= 0 && m.mainOverflow <= 0, m);
    await shot(page, "after-desktop-light");

    // Horizontal scroll: panel stays put; header and body columns stay aligned.
    const geo = () => page.evaluate(() => {
      const row = document.querySelector('[data-gantt-row-kind="activity"]') as HTMLElement;
      return {
        scrollLeft: (document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement).scrollLeft,
        panelX: (document.querySelector('[data-testid="gantt-left-header"]') as HTMLElement).getBoundingClientRect().left,
        rowPanelX: (row.querySelector('[data-gantt-cell="left"]') as HTMLElement).getBoundingClientRect().left,
        headerTimelineX: (document.querySelector('[data-testid="gantt-timeline-header"]') as HTMLElement).getBoundingClientRect().left,
        rowTimelineX: (row.querySelector('[data-gantt-cell="timeline"]') as HTMLElement).getBoundingClientRect().left,
      };
    });
    const g0 = await geo();
    await page.getByTestId("gantt-scroll").evaluate((el) => { el.scrollLeft += 1500; });
    await frames(page);
    const g1 = await geo();
    check("L5. horizontal scroll moves the timeline only — the Project/Activity panel stays visible in place", g1.scrollLeft > g0.scrollLeft && g1.panelX === g0.panelX && g1.rowPanelX === g0.panelX, { g0, g1 });
    check("L6. timeline header stays aligned with its date columns while scrolled", Math.abs(g1.headerTimelineX - g1.rowTimelineX) < 0.5 && Math.abs(g0.headerTimelineX - g0.rowTimelineX) < 0.5, { g0, g1 });
    await shot(page, "after-desktop-scrolled-horizontally");

    // Vertical scroll: header sticks, rows stay aligned across both panels.
    const vs = await page.getByTestId("gantt-scroll").evaluate((el) => {
      el.scrollTop = 420;
      const top = el.getBoundingClientRect().top;
      const header = (el.querySelector('[data-testid="gantt-left-header"]') as HTMLElement).getBoundingClientRect().top;
      const rows = [...el.querySelectorAll("[data-gantt-row]")].slice(0, 30).map((r) => {
        const l = (r.querySelector('[data-gantt-cell="left"]') as HTMLElement).getBoundingClientRect();
        const t = (r.querySelector('[data-gantt-cell="timeline"]') as HTMLElement).getBoundingClientRect();
        return { dt: Math.abs(l.top - t.top), dh: Math.abs(l.height - t.height), h: l.height };
      });
      return { scrollTop: el.scrollTop, canScroll: el.scrollHeight > el.clientHeight, headerOffset: Math.abs(header - top), rows };
    });
    check("L7. many Activities scroll vertically inside the chart (bounded viewport)", vs.canScroll && vs.scrollTop > 0, vs.scrollTop);
    check("L8. date header stays pinned during vertical scroll", vs.headerOffset < 1.5, vs.headerOffset);
    check("L9. every row: panel cell and timeline cell share exact top and 44px height", vs.rows.length >= 26 && vs.rows.every((r) => r.dt < 0.5 && r.dh < 0.5 && Math.round(r.h) === 44), vs.rows.slice(0, 3));
    await page.getByTestId("gantt-scroll").evaluate((el) => { el.scrollTop = 0; });

    // Divider — pointer drag, clamping, persistence, keyboard.
    const divider = page.getByTestId("gantt-divider");
    const dragDivider = async (dx: number) => {
      const b = (await divider.boundingBox())!;
      await page.mouse.move(b.x + b.width / 2, b.y + 200);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2 + dx / 2, b.y + 200, { steps: 4 });
      await page.mouse.move(b.x + b.width / 2 + dx, b.y + 200, { steps: 4 });
      await page.mouse.up();
      await frames(page);
    };
    await dragDivider(150);
    m = await metrics(page);
    check("L10. dragging the divider resizes the panel (+150px -> 470px)", m.left === 470, m);
    await dragDivider(-1000);
    check("L11. minimum width enforced (200px)", (await metrics(page)).left === 200);
    await dragDivider(2000);
    check("L12. maximum width enforced (640px cap, timeline keeps >= 40%)", (await metrics(page)).left === 640);
    await shot(page, "after-desktop-divider-max");
    await dragDivider(-170);
    await openGantt(page, a1);
    check("L13. chosen width persists across reloads (per viewer)", (await metrics(page)).left === 470);
    await divider.focus();
    await page.keyboard.press("ArrowLeft");
    const k1 = (await metrics(page)).left;
    await page.keyboard.press("Home");
    const k2 = (await metrics(page)).left;
    await page.keyboard.press("Enter");
    const k3 = (await metrics(page)).left;
    check("L14. keyboard: ←16px, Home = min, Enter = default; separator exposes aria-valuenow", k1 === 454 && k2 === 200 && k3 === 320 && (await divider.getAttribute("aria-valuenow")) === "320", { k1, k2, k3 });

    // Expand / collapse keeps working.
    const longRow = page.locator('[data-gantt-row-kind="project"]', { has: long });
    const before = await activityRowCount(page);
    await longRow.getByRole("button", { name: "Collapse" }).click();
    const collapsedCount = await activityRowCount(page);
    await longRow.getByRole("button", { name: "Expand" }).click();
    check("L15. collapse hides that Project's 16 Activities; expand restores them", before - collapsedCount === 16 && (await activityRowCount(page)) === before, { before, collapsedCount });

    // Browser resizing.
    for (const [w, h, label] of [[1100, 900, "laptop"], [900, 1000, "tablet"], [390, 844, "mobile"]] as const) {
      await page.setViewportSize({ width: w, height: h });
      await frames(page);
      m = await metrics(page);
      const maxShare = m.container < 640 ? 0.5 : 0.6;
      check(`L16. resize to ${w}px (${label}): panel re-bounded (<= ${maxShare * 100}%), timeline visible, no page overflow`, m.left <= Math.floor(m.container * maxShare) + 1 && m.container - m.left >= m.container * 0.4 && m.pageOverflow <= 0 && m.mainOverflow <= 0, m);
    }
    await page.close();

    // Fresh mobile + tablet contexts (light & dark) for screenshots and the mobile filter dialog.
    for (const [w, h, theme, name] of [[900, 1000, "light", "after-tablet"], [390, 844, "light", "after-mobile"], [390, 844, "dark", "after-mobile-dark"]] as const) {
      const p = await newPage(browser, f, f.admin.email, { width: w, height: h, theme });
      await openGantt(p, a1);
      const mm = await metrics(p);
      check(`L17. ${name}: timeline visible from first paint (${mm.container - mm.left}px of ${mm.container}px)`, mm.container - mm.left >= mm.container * 0.4 && mm.pageOverflow <= 0, mm);
      await shot(p, name);
      if (name === "after-mobile") {
        check("L18. mobile: filters behind a 'Filters' button (card hidden)", (await p.getByTestId("gantt-filters-mobile-trigger").isVisible()) && !(await p.getByTestId("gantt-filters").isVisible()));
        await p.getByTestId("gantt-filters-mobile-trigger").click();
        const dlg = p.getByRole("dialog");
        await dlg.waitFor();
        const labels = ["Company", "Department", "Project", "Project Status", "Activity Status", "Participant", "Priority"];
        const present = await Promise.all(labels.map((l) => dlg.getByText(l, { exact: true }).count()));
        check("L19. mobile dialog offers all seven filters + Clear filters", present.every((c) => c === 1) && (await dlg.getByTestId("gantt-clear-filters").count()) === 1, present);
        await shot(p, "after-mobile-filters-dialog");
      }
      await p.context().close();
    }

    console.log("\n=== L. Dark theme (desktop) ===\n");
    const dark = await newPage(browser, f, f.admin.email, { theme: "dark" });
    await openGantt(dark, a1);
    const bg = await dark.evaluate(() => ({
      isDark: document.documentElement.classList.contains("dark"),
      colors: ['[data-gantt-row-kind="project"] [data-gantt-cell="left"]', '[data-gantt-row-kind="activity"] [data-gantt-cell="left"]', '[data-testid="gantt-left-header"]'].map(
        (sel) => getComputedStyle(document.querySelector(sel) as HTMLElement).backgroundColor
      ),
    }));
    // Opaque = rgb(...) or an rgba/color() with alpha 1 (no "/ 0.x" or 4th component < 1).
    const opaque = (c: string) => !/(rgba\([^)]*,\s*0?\.\d+\))|(\/\s*0?\.\d+)|transparent/.test(c);
    check("L20. dark theme: sticky panel/header backgrounds are opaque (timeline never shows through)", bg.isDark && bg.colors.every(opaque), bg);
    await shot(dark, "after-desktop-dark");
    await dark.context().close();

    // ───────────────────────── F. Filters (ADMIN) ─────────────────────────
    console.log("\n=== F. Filters — ADMIN ===\n");
    const ap = await newPage(browser, f, f.admin.email, { width: 1600, height: 1000 });
    await openGantt(ap, a1);
    await pickFilter(ap, "company", `GNT Beta ${f.run}`);
    let url = new URL(ap.url());
    check("F1. Company (Beta) widens Department to 'All departments in company' and narrows to Beta's Projects", url.searchParams.get("companyId") === f.companies.beta && url.searchParams.get("departmentId") === "all" && (await projectLink(ap, f.projectTitles.beta).count()) === 1 && (await projectLink(ap, f.projectTitles.long).count()) === 0, url.search);
    await pickFilter(ap, "participant", `Carol Fleet ${f.run}`);
    check("F2. Participant (activity-level) -> only that user's Activity under its Project", (await projectLink(ap, f.projectTitles.beta).count()) === 1 && (await activityRowCount(ap)) === 1);
    await ap.getByTestId("gantt-clear-filters").click();
    await ap.waitForURL((u) => !u.search.includes("companyId"), { timeout: 30000 });
    await settled(ap);
    url = new URL(ap.url());
    check("F3. Clear filters removes every filter param (back to the workspace default)", [...url.searchParams.keys()].length === 0, url.search);

    await openGantt(ap, `?companyId=${f.companies.alpha}&departmentId=all&timeline=actual`);
    check("F4. Company Alpha + All departments -> Projects across both Alpha departments", (await projectLink(ap, f.projectTitles.long).count()) === 1 && (await projectLink(ap, f.projectTitles.other).count()) === 1 && (await projectLink(ap, f.projectTitles.beta).count()) === 0);
    const inProgressLabel = (await prisma.activityStatusConfig.findUnique({ where: { departmentId_status: { departmentId: f.departments.a1, status: "IN_PROGRESS" } } }))!.label;
    await pickFilter(ap, "activity-status", inProgressLabel);
    const expectedInProgress = await prisma.projectActivity.count({ where: { id: { in: f.activityIds }, status: "IN_PROGRESS", project: { department: { companyId: f.companies.alpha } } } });
    const actualCount = await activityRowCount(ap);
    check(`F5. Activity Status (configured label "${inProgressLabel}") -> only matching Activities, parents kept`, actualCount === expectedInProgress && (await projectLink(ap, f.projectTitles.long).count()) === 1 && (await projectLink(ap, f.projectTitles.other).count()) === 1, { actualCount, expectedInProgress });
    await pickFilter(ap, "project", f.projectTitles.wide);
    const wideInProgress = await prisma.projectActivity.count({ where: { projectId: f.projects.wide, status: "IN_PROGRESS" } });
    check("F6. + Project -> filters combine (only that Project's matching Activities)", (await ap.locator('[data-gantt-row-kind="project"]').count()) === 1 && (await activityRowCount(ap)) === wideInProgress);
    await ap.getByTestId("timeline-mode-toggle").getByRole("button", { name: "Expected" }).click();
    await ap.waitForSelector('[data-testid="timeline-mode-toggle"][data-mode="expected"]', { timeout: 30000 });
    await settled(ap);
    url = new URL(ap.url());
    check("F7. Expected mode keeps every filter and shows the same filtered rows", url.searchParams.get("projectId") === f.projects.wide && url.searchParams.get("activityStatus") === "IN_PROGRESS" && !url.searchParams.has("timeline") /* Expected is the default: the param is dropped */ && (await ap.getByTestId("timeline-mode-toggle").getAttribute("data-mode")) === "expected" && (await activityRowCount(ap)) === wideInProgress, url.search);
    await ap.getByTestId("gantt-clear-filters").click();
    await ap.waitForURL((u) => !u.search.includes("projectId"), { timeout: 30000 });
    url = new URL(ap.url());
    check("F8. Clear filters keeps the Actual/Expected mode", (await ap.getByTestId("timeline-mode-toggle").getAttribute("data-mode")) === "expected" && !url.searchParams.has("timeline") && !url.searchParams.has("activityStatus"), url.search);
    const statusLabel = (await prisma.projectStatusDefinition.findUniqueOrThrow({ where: { id: f.statusDefinitionIds[1] } })).label;
    await openGantt(ap, `?companyId=${f.companies.alpha}&departmentId=all&timeline=actual`);
    await pickFilter(ap, "project-status", new RegExp(`^${statusLabel}`));
    check(`F9. Project Status (configured "${statusLabel}") -> only Projects with that status`, f.statusDefinitionIds[0] === f.statusDefinitionIds[1] || ((await projectLink(ap, f.projectTitles.wide).count()) === 1 && (await projectLink(ap, f.projectTitles.long).count()) === 0));
    await shot(ap, "after-filters-active");
    await ap.context().close();

    // ───────────────────────── M. Filters (member) ─────────────────────────
    console.log("\n=== M. Filters — member of two departments ===\n");
    const mp = await newPage(browser, f, f.member.email);
    await openGantt(mp, "");
    await mp.locator('button[role="combobox"][id="gantt-filter-department-card"]').click();
    const deptOpts = (await mp.getByRole("option").allTextContents()).map((t) => t.trim());
    await mp.keyboard.press("Escape");
    check("M1. Department options = own departments + 'All Departments' (multi-department user); never b1", deptOpts.includes(f.departmentNames.a1) && deptOpts.includes(f.departmentNames.a2) && !deptOpts.includes(f.departmentNames.b1) && deptOpts.includes("All Departments"), deptOpts);
    await mp.locator('button[role="combobox"][id="gantt-filter-company-card"]').click();
    const coOpts = (await mp.getByRole("option").allTextContents()).map((t) => t.trim());
    await mp.keyboard.press("Escape");
    check("M2. Company options = own departments' companies only", coOpts.includes(`GNT Alpha ${f.run}`) && !coOpts.includes(`GNT Beta ${f.run}`), coOpts);
    await mp.locator('button[role="combobox"][id="gantt-filter-participant-card"]').click();
    const userOpts = (await mp.getByRole("option").allTextContents()).map((t) => t.trim());
    await mp.keyboard.press("Escape");
    check("M3. Participant options never include users outside scope", !userOpts.includes(`Carol Fleet ${f.run}`) && userOpts.includes(`Alice Planner ${f.run}`), userOpts);
    await pickFilter(mp, "department", f.departmentNames.a2);
    check("M4. switching to the second own department shows its Projects (inspect across authorized departments)", (await projectLink(mp, f.projectTitles.other).count()) === 1 && (await projectLink(mp, f.projectTitles.long).count()) === 0);
    await mp.goto(`${BASE}/projects/gantt?departmentId=${f.departments.b1}`, { waitUntil: "domcontentloaded" });
    await mp.getByText("Access denied").waitFor({ timeout: 60000 });
    check("M5. other Company's department via URL -> Access denied (no data)", (await mp.getByText(f.projectTitles.beta).count()) === 0);
    // "All Departments" for a non-admin = union of their authorized departments.
    await openGantt(mp, "");
    await pickFilter(mp, "department", "All Departments");
    let murl = new URL(mp.url());
    check("M6. member picks 'All Departments' -> Projects of BOTH own departments, none of b1", murl.searchParams.get("departmentId") === "all" && (await projectLink(mp, f.projectTitles.long).count()) === 1 && (await projectLink(mp, f.projectTitles.other).count()) === 1 && (await projectLink(mp, f.projectTitles.beta).count()) === 0, murl.search);
    await mp.locator('button[role="combobox"][id="gantt-filter-participant-card"]').click();
    const allUserOpts = (await mp.getByRole("option").allTextContents()).map((t) => t.trim());
    await mp.keyboard.press("Escape");
    check("M7. 'All Departments' assignee options stay inside the union (Bob from a2 yes, Carol from b1 never)", allUserOpts.includes(`Bob Builder ${f.run}`) && !allUserOpts.includes(`Carol Fleet ${f.run}`), allUserOpts);
    await pickFilter(mp, "company", `GNT Alpha ${f.run}`);
    murl = new URL(mp.url());
    check("M8. + Company keeps 'All Departments' and the same union", murl.searchParams.get("departmentId") === "all" && murl.searchParams.get("companyId") === f.companies.alpha && (await projectLink(mp, f.projectTitles.other).count()) === 1);
    await mp.getByTestId("timeline-mode-toggle").getByRole("button", { name: "Expected" }).click();
    await mp.waitForSelector('[data-testid="timeline-mode-toggle"][data-mode="expected"]', { timeout: 30000 });
    await settled(mp);
    check("M9. Expected mode keeps 'All Departments' + Company", new URL(mp.url()).searchParams.get("departmentId") === "all" && (await projectLink(mp, f.projectTitles.other).count()) === 1 && (await projectLink(mp, f.projectTitles.long).count()) === 1);
    await mp.goto(`${BASE}/projects/gantt?departmentId=all&projectId=${f.projects.beta}`, { waitUntil: "domcontentloaded" });
    await mp.getByTestId("gantt-scroll").waitFor({ timeout: 60000 });
    await settled(mp);
    check("M10. crafted URL (All + another Company's Project id) returns nothing from b1", (await mp.getByText(f.projectTitles.beta).count()) === 0 && (await mp.locator('[data-gantt-row-kind="project"]').count()) === 0);
    await openGantt(mp, "");
    check("M11. without a Department param the active workspace (a1) is still the default", (await mp.locator('[id="gantt-filter-department-card"]').innerText()).trim() === f.departmentNames.a1 && (await projectLink(mp, f.projectTitles.other).count()) === 0);
    await mp.context().close();

    console.log("\n=== M. Single-department and mixed-role users ===\n");
    const sp = await newPage(browser, f, f.single.email);
    await openGantt(sp, "?departmentId=all");
    await sp.locator('button[role="combobox"][id="gantt-filter-department-card"]').click();
    const singleOpts = (await sp.getByRole("option").allTextContents()).map((t) => t.trim());
    await sp.keyboard.press("Escape");
    check("M12. single-department user: no 'All Departments'; ?departmentId=all falls back to their department", !singleOpts.includes("All Departments") && (await sp.locator('[id="gantt-filter-department-card"]').innerText()).trim() === f.departmentNames.a1 && (await projectLink(sp, f.projectTitles.other).count()) === 0, singleOpts);
    await sp.context().close();
    const xp = await newPage(browser, f, f.mixed.email);
    await openGantt(xp, "?departmentId=all");
    check("M13. mixed roles: 'All' shows a1 + b1 (project.view) and NOT a2 (REQUESTER — no project.view)", (await projectLink(xp, f.projectTitles.long).count()) === 1 && (await projectLink(xp, f.projectTitles.beta).count()) === 1 && (await projectLink(xp, f.projectTitles.other).count()) === 0);
    await xp.goto(`${BASE}/projects/gantt?departmentId=${f.departments.a2}`, { waitUntil: "domcontentloaded" });
    await xp.getByText("Access denied").waitFor({ timeout: 60000 });
    check("M14. mixed roles: a2 directly -> Access denied (RBAC unchanged)", (await xp.getByText(f.projectTitles.other).count()) === 0);
    await xp.context().close();

    // ───────────────────────── D. Drag still works ─────────────────────────
    console.log("\n=== D. Drag-to-reschedule (Actual + Expected) ===\n");
    const dp = await newPage(browser, f, f.admin.email, { width: 1600, height: 1000 });
    const target = await prisma.projectActivity.findFirstOrThrow({ where: { id: { in: f.activityIds }, title: { startsWith: "GNT Activity 16 " } } });
    const barOf = (title: string): Locator => dp.locator("[data-gantt-row]", { has: dp.getByRole("link", { name: title, exact: true }) }).locator('[data-gantt-cell="timeline"] div.absolute.select-none').first();
    const drag = async (bar: Locator, dx: number) => {
      await bar.evaluate((el) => {
        const sc = el.closest('[data-testid="gantt-scroll"]') as HTMLElement;
        const r = el.getBoundingClientRect(), c = sc.getBoundingClientRect();
        sc.scrollLeft += r.left - c.left - c.width / 2;
      });
      await frames(dp);
      const b = (await bar.boundingBox())!;
      const [res] = await Promise.all([
        dp.waitForResponse((r) => r.url().includes(`/api/activities/${target.id}`) && r.request().method() === "PATCH", { timeout: 15000 }),
        (async () => {
          await dp.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
          await dp.mouse.down();
          await dp.mouse.move(b.x + b.width / 2 + dx / 2, b.y + b.height / 2, { steps: 5 });
          await dp.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2, { steps: 5 });
          await dp.mouse.up();
        })(),
      ]);
      await dp.waitForTimeout(1200);
      return res;
    };
    await openGantt(dp, `${a1}&activityStatus=COMPLETED&timeline=actual`);
    const r1 = await drag(barOf(target.title), 5 * 16);
    const afterActual = await prisma.projectActivity.findUniqueOrThrow({ where: { id: target.id } });
    const days = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / 86400000);
    check("D1. Actual drag (+5 days, with filters active) saves Actual dates only", r1.ok() && days(afterActual.startDate!, target.startDate!) === 5 && days(afterActual.dueDate!, target.dueDate!) === 5 && days(afterActual.expectedStartDate!, target.expectedStartDate!) === 0, { status: r1.status() });
    await openGantt(dp, `${a1}&activityStatus=COMPLETED&timeline=expected`);
    const r2 = await drag(barOf(target.title), -3 * 16);
    const afterExpected = await prisma.projectActivity.findUniqueOrThrow({ where: { id: target.id } });
    check("D2. Expected drag (-3 days) saves Expected dates only", r2.ok() && days(afterExpected.expectedStartDate!, target.expectedStartDate!) === -3 && days(afterExpected.expectedFinishDate!, target.expectedFinishDate!) === -3 && days(afterExpected.startDate!, afterActual.startDate!) === 0, { status: r2.status() });
    await dp.context().close();
  } finally {
    await browser.close();
    await cleanupGanttFixture(f);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
