/**
 * Browser verification — Project Management navigation permissions and Gantt
 * Today positioning across the Expected/Actual switch.
 *
 *  N. Resource Planning navigation (desktop sidebar + mobile drawer):
 *     shown only with effective resourcePlanning.view; a Department
 *     Visibility Grant alone never shows it; direct navigation without the
 *     permission is redirected.
 *  G. Project Gantt + Activity Gantt:
 *     - open positioned at Today (centred in the visible timeline);
 *     - Expected → Actual and Actual → Expected re-position at Today even
 *       when the new mode's timeline is much narrower/wider (the reported
 *       "reset to the earliest date" — browser clamp of a stale offset);
 *     - vertical place (the row at the top), collapsed Projects, zoom and
 *       URL filters are preserved; > 150 rows (windowed) included;
 *     - manual horizontal scrolling is not overridden by re-renders;
 *     - Today reachable with historical-only and future-only data;
 *     - an explicit ?from=/?to= range excluding today is respected
 *       (positioned at the nearest range edge, Today button disabled);
 *     - desktop light + mobile dark; no console errors.
 *
 * Fixture-only (own users/roles/departments/projects); cleans up after itself.
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-gantt-mode-switch-and-rp-nav.ts
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Browser, type Page, type ConsoleMessage } from "playwright";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, ProjectStatus, Role } from "@prisma/client";
import { fixtureCreateActivity, fixtureCreateManyActivities, fixtureCreateProject } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("gantt-mode-switch-and-rp-nav");
const PASSWORD = "BvGmsPass123!";
const RUN_ID = Date.now();
const T = `BVGMS ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
function capture(page: Page, errors: string[]) {
  page.on("console", (m: ConsoleMessage) => { if (m.type() === "error") errors.push(`[console] ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`[http ${r.status()}] ${new URL(r.url()).pathname}`); });
}
async function login(browser: Browser, email: string, errors: string[], opts: { colorScheme?: "light" | "dark"; viewport?: { width: number; height: number } } = {}): Promise<Page> {
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 1000 }, colorScheme: opts.colorScheme ?? "light" });
  const page = await ctx.newPage();
  capture(page, errors);
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.waitForLoadState("load");
  if (opts.colorScheme === "dark") await page.evaluate(() => { try { localStorage.setItem("theme", "dark"); } catch {} });
  return page;
}

const pad = (n: number) => String(n).padStart(2, "0");
const localIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const NOW = new Date();
const TODAY_ISO = localIso(NOW);
/** Date-only value `offset` calendar days from today (UTC midnight, the app's date-only storage). */
const dayUtc = (offset: number) => new Date(Date.UTC(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + offset));
const isoOffset = (offset: number) => localIso(new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + offset, 12));

type Geom = { scrollLeft: number; scrollTop: number; clientWidth: number; scrollWidth: number; leftW: number; viewStart: string; pxPerDay: number; mode: string | null };
async function geom(page: Page): Promise<Geom> {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement;
    // The sticky Name cell of the header row has the left panel's width even when there are no rows.
    const panel = el.querySelector(".sticky.top-0 > div") as HTMLElement | null;
    return {
      scrollLeft: el.scrollLeft, scrollTop: el.scrollTop, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth,
      leftW: panel ? panel.getBoundingClientRect().width : 0,
      viewStart: el.dataset.viewStart ?? "", pxPerDay: Number(el.dataset.pxPerDay ?? "0"),
      mode: document.querySelector('[data-testid="timeline-mode-toggle"]')?.getAttribute("data-mode") ?? null,
    };
  });
}
/** Is `isoDay` where automatic positioning must put it: centred in the visible timeline (clamped at the ends) and visible. */
function positionedAt(g: Geom, isoDay: string): { ok: boolean; detail: string } {
  const [y, m, d] = g.viewStart.split("-").map(Number);
  const [ty, tm, td] = isoDay.split("-").map(Number);
  const days = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(y, m - 1, d)) / 86400000);
  const targetPx = days * g.pxPerDay;
  const visible = g.clientWidth - g.leftW;
  const max = Math.max(0, g.scrollWidth - g.clientWidth);
  const expected = Math.min(max, Math.max(0, targetPx - visible / 2));
  const inView = targetPx >= g.scrollLeft - 1 && targetPx <= g.scrollLeft + visible + 1;
  const ok = Math.abs(g.scrollLeft - expected) <= 2 && inView;
  return { ok, detail: `scrollLeft=${g.scrollLeft} expected≈${Math.round(expected)} targetPx=${targetPx} visible=${Math.round(visible)} viewStart=${g.viewStart} pxPerDay=${g.pxPerDay}` };
}
async function waitGantt(page: Page) {
  await page.locator('[data-testid="gantt-scroll"]').first().waitFor({ timeout: 90000 });
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement | null;
    return !!el && el.clientWidth > 0 && document.querySelector('[data-testid="gantt-chart"]')?.getAttribute("data-hydrated") === "true";
  }, undefined, { timeout: 90000 });
  await page.waitForTimeout(500);
}
async function switchMode(page: Page, label: "Actual" | "Expected") {
  await page.locator('[data-testid="timeline-mode-toggle"] button', { hasText: label }).click();
  await page.waitForFunction((m) => document.querySelector('[data-testid="timeline-mode-toggle"]')?.getAttribute("data-mode") === m, label.toLowerCase(), { timeout: 90000 });
  await page.waitForTimeout(900); // URL-driven server render + the post-commit layout effect
}
/** The row at the top of the viewport (just under the sticky header) and its screen offset. */
async function topRow(page: Page): Promise<{ id: string; top: number } | null> {
  return page.evaluate(() => {
    const el = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement;
    const header = el.querySelector(".sticky.top-0") as HTMLElement | null;
    const limit = el.getBoundingClientRect().top + (header?.getBoundingClientRect().height ?? 0);
    const rows = [...el.querySelectorAll("[data-gantt-row]")] as HTMLElement[];
    const first = rows.map((r) => ({ id: r.dataset.ganttRow!, rect: r.getBoundingClientRect() })).filter((r) => r.rect.bottom > limit + 0.5).sort((a, b) => a.rect.top - b.rect.top)[0];
    // Offset from the scroll container's top (independent of page content above the chart).
    return first ? { id: first.id, top: Math.round(first.rect.top - el.getBoundingClientRect().top) } : null;
  });
}
async function rowTop(page: Page, id: string): Promise<number | null> {
  return page.evaluate((rid) => {
    const el = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement;
    const r = document.querySelector(`[data-gantt-row="${rid}"]`);
    return r ? Math.round(r.getBoundingClientRect().top - el.getBoundingClientRect().top) : null;
  }, id);
}
async function navHasRp(page: Page, mobile: boolean, shot?: string): Promise<boolean> {
  const scope = mobile ? page.getByRole("dialog") : page.locator("aside").first();
  if (mobile) {
    await page.getByRole("button", { name: "Open navigation menu" }).click();
    await page.getByRole("dialog").waitFor({ timeout: 30000 });
  }
  // Every fixture user here can view Projects, so the section exists; expand
  // it (retrying until hydration has attached the handler) and wait for its
  // children before reading the Resource Planning link.
  const projects = scope.getByRole("button", { name: "Projects", exact: true });
  await projects.first().waitFor({ timeout: 60000 });
  const children = scope.locator('a[href="/my-projects"]');
  for (let i = 0; i < 20 && (await children.count()) === 0; i++) {
    await projects.first().click();
    await page.waitForTimeout(500);
  }
  if ((await children.count()) === 0) throw new Error("Projects section did not expand");
  const n = await scope.locator('a[href="/projects/resource-planning"]').count();
  if (shot) await page.screenshot({ path: shot });
  if (mobile) await page.keyboard.press("Escape");
  return n > 0;
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[], taskTypes: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    // ── Fixtures ──
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const mkDept = async (name: string, slug: string) => { const d = await createDepartment({ name: `${T} ${name}`, slug: `bvgms-${slug}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const DM = await mkDept("Main", "m");
    const DH = await mkDept("Historical", "h");
    const DF = await mkDept("Future", "f");
    const mkRole = async (tag: string, keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVGMS_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: "GLOBAL" as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const VIS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
    const rNoRp = await mkRole("NORP", ["project.view", "activity.view", "gantt.view"]);
    const rRp = await mkRole("RP", ["project.view", "activity.view", "gantt.view", "resourcePlanning.view"]);
    const rGrant = await mkRole("GRANT", VIS);
    const rGrantRp = await mkRole("GRANTRP", [...VIS, "resourcePlanning.view"]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvgms-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id); return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const uNoRp = await mkUser("norp", Role.USER, rNoRp.id);
    const uRp = await mkUser("rp", Role.USER, rRp.id);
    const uGrant = await mkUser("grant", Role.USER, rGrant.id);
    const uGrantRp = await mkUser("grantrp", Role.USER, rGrantRp.id);
    for (const u of [uGrant, uGrantRp]) {
      await prisma.projectManagementDepartmentGrant.create({ data: { userId: u.id, departmentId: DM.id, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true } });
    }
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);

    const proj = async (tag: string, dept: string, exp: [number, number], act: [number, number]) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${tag}`, departmentId: dept, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, expectedStartDate: dayUtc(exp[0]), expectedFinishDate: dayUtc(exp[1]), startDate: dayUtc(act[0]), endDate: dayUtc(act[1]) } as any }, { workspaces: [dept] });
      ids.projects.push(p.id); return p;
    };
    // P1: 170 Activities. Expected spans ±300 days (wide timeline); Actual is
    // ±20 days around today (narrow) and in REVERSED order.
    const N = 170;
    const P1 = await proj("P1 big", DM.id, [-300, 300], [-20, 20]);
    const rows: any[] = [];
    for (let i = 0; i < N; i++) {
      const e = -300 + Math.round((600 * i) / (N - 1));
      const a = 20 - Math.round((40 * i) / (N - 1));
      rows.push({ title: `${T} P1 row ${String(i).padStart(3, "0")}`, projectId: P1.id, departmentId: DM.id, taskTypeId: taskType.id, expectedStartDate: dayUtc(e), expectedFinishDate: dayUtc(e + 3), startDate: dayUtc(a - 2), dueDate: dayUtc(a) });
    }
    await fixtureCreateManyActivities(prisma, { data: rows });
    ids.activities.push(...(await prisma.projectActivity.findMany({ where: { projectId: P1.id }, select: { id: true } })).map((a) => a.id));
    const P2 = await proj("P2 small", DM.id, [-30, 30], [-5, 5]);
    const P3 = await proj("P3 small", DM.id, [-40, 40], [-6, 6]);
    for (const P of [P2, P3]) for (let i = 0; i < 3; i++) {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${P.id.slice(-4)} child ${i}`, projectId: P.id, departmentId: DM.id, taskTypeId: taskType.id, expectedStartDate: dayUtc(-10 + i), expectedFinishDate: dayUtc(-5 + i), startDate: dayUtc(-3 + i), dueDate: dayUtc(-1 + i) } as any, select: { id: true } }, { workspaces: [DM.id] });
      ids.activities.push(a.id);
    }
    const PH = await proj("PH historical", DH.id, [-420, -380], [-410, -390]);
    const PF = await proj("PF future", DF.id, [380, 420], [390, 410]);
    for (const [P, D, o] of [[PH, DH, -400], [PF, DF, 400]] as const) {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${P.title.split(" ").pop()} act`, projectId: P.id, departmentId: D.id, taskTypeId: taskType.id, expectedStartDate: dayUtc(o), expectedFinishDate: dayUtc(o + 4), startDate: dayUtc(o + 1), dueDate: dayUtc(o + 5) } as any, select: { id: true } }, { workspaces: [D.id] });
      ids.activities.push(a.id);
    }

    // ── N. Resource Planning navigation ──
    console.log("\nN. Resource Planning navigation");
    for (const [label, u, expected] of [["no resourcePlanning.view", uNoRp, false], ["global resourcePlanning.view", uRp, true], ["Visibility Grant only", uGrant, false], ["Visibility Grant + resourcePlanning.view", uGrantRp, true], ["Administrator", admin, true]] as const) {
      const desk = await login(browser, u.email, errors);
      await desk.goto(`${BASE_URL}/dashboard`); await desk.waitForLoadState("load");
      const d = await navHasRp(desk, false, path.join(SHOTS, `N-desktop-light-${label.replace(/[^a-z]+/gi, "-").toLowerCase()}.png`));
      check(`N desktop — ${label}: Resource Planning ${expected ? "shown" : "hidden"}`, d === expected);
      if (!expected) {
        await desk.goto(`${BASE_URL}/projects/resource-planning`);
        await desk.waitForURL((x) => x.pathname !== "/projects/resource-planning", { timeout: 60000 }).catch(() => {});
        check(`N direct page — ${label}: redirected away (server-enforced)`, new URL(desk.url()).pathname === "/dashboard", desk.url());
      } else if (u.id !== admin.id) {
        await desk.goto(`${BASE_URL}/projects/resource-planning`); await desk.waitForLoadState("load");
        check(`N direct page — ${label}: page opens`, new URL(desk.url()).pathname === "/projects/resource-planning", desk.url());
      }
      await desk.context().close();
      const mob = await login(browser, u.email, errors, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
      await mob.goto(`${BASE_URL}/dashboard`); await mob.waitForLoadState("load");
      const m = await navHasRp(mob, true, path.join(SHOTS, `N-mobile-dark-${label.replace(/[^a-z]+/gi, "-").toLowerCase()}.png`));
      check(`N mobile — ${label}: Resource Planning ${expected ? "shown" : "hidden"} (matches desktop)`, m === expected && m === d);
      await mob.context().close();
    }

    // ── G. Gantt positioning — desktop, light ──
    for (const kind of ["projects", "activities"] as const) {
      const name = kind === "projects" ? "Project Gantt" : "Activity Gantt";
      console.log(`\nG. ${name} — desktop light`);
      const page = await login(browser, admin.email, errors);
      const base = `${BASE_URL}/${kind}/gantt?departmentId=${DM.id}&companyId=${co.id}`;
      await page.goto(base);
      await waitGantt(page);
      let g = await geom(page);
      let p = positionedAt(g, TODAY_ISO);
      check(`G1 ${name}: opens positioned at Today`, g.mode === "expected" && p.ok, p.detail);
      check(`G1b ${name}: today line rendered`, (await page.getByTestId("gantt-today-line").count()) > 0);
      const rowCount = await page.locator("[data-gantt-row]").count();
      check(`G1c ${name}: > 150 rows are windowed (rendered ${rowCount} of ${N + 8}+)`, rowCount < N);

      // Collapse P2 (Project Gantt groups by Project; Activity Gantt groups by Project too).
      const p2Toggle = page.locator(`[data-gantt-row="${P2.id}"] button[aria-label="Collapse"]`);
      const canCollapse = (await p2Toggle.count()) > 0;
      if (canCollapse) await p2Toggle.first().click();
      // Zoom → Month, then scroll deep into the 170 rows.
      await page.locator("button", { hasText: /^month$/i }).click();
      await page.waitForTimeout(300);
      const pxMonth = (await geom(page)).pxPerDay;
      await page.evaluate(() => { const el = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement; el.scrollTop = 160 * 40; });
      await page.waitForTimeout(500);
      const anchor = await topRow(page);
      const vTop = (await geom(page)).scrollTop;

      for (const target of ["Actual", "Expected"] as const) {
        const urlBefore = new URL(page.url());
        await switchMode(page, target);
        g = await geom(page);
        p = positionedAt(g, TODAY_ISO);
        check(`G2 ${name}: → ${target} positioned at Today`, g.mode === target.toLowerCase() && p.ok, p.detail);
        const anchorTop = anchor ? await rowTop(page, anchor.id) : null;
        check(`G3 ${name}: → ${target} keeps the same row at the top (vertical place preserved)`, !!anchor && anchorTop !== null && Math.abs(anchorTop - anchor.top) <= 2, `anchor=${JSON.stringify(anchor)} now=${anchorTop} scrollTop ${vTop}→${g.scrollTop}`);
        check(`G4 ${name}: → ${target} keeps zoom (Month)`, g.pxPerDay === pxMonth, `px/day ${g.pxPerDay} vs ${pxMonth}`);
        if (canCollapse) check(`G5 ${name}: → ${target} keeps P2 collapsed`, (await page.locator(`[data-gantt-row="${P2.id}"] button[aria-label="Expand"]`).count()) > 0);
        const urlAfter = new URL(page.url());
        check(`G6 ${name}: → ${target} keeps Department and Company filters`, urlAfter.searchParams.get("departmentId") === urlBefore.searchParams.get("departmentId") && urlAfter.searchParams.get("companyId") === co.id);
        if (kind === "projects" && target === "Actual") await page.screenshot({ path: path.join(SHOTS, "G-project-gantt-actual-desktop-light.png") });
      }

      // Manual horizontal scroll is never overridden by unrelated re-renders.
      await page.evaluate(() => { (document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement).scrollLeft = 0; });
      await page.locator("button", { hasText: /^week$/i }).click();
      const search = page.getByPlaceholder(/search/i).first();
      if (await search.count()) { await search.fill("zzz-no-match"); await page.waitForTimeout(300); await search.fill(""); }
      await page.waitForTimeout(1200);
      check(`G7 ${name}: manual scroll stays put through zoom/search re-renders`, (await geom(page)).scrollLeft === 0);
      await page.getByTestId("gantt-today-button").click();
      g = await geom(page);
      check(`G8 ${name}: manual Today button still centres on Today`, positionedAt(g, TODAY_ISO).ok, positionedAt(g, TODAY_ISO).detail);
      await page.context().close();
    }

    // ── Historical-only / future-only data ──
    for (const [label, D, isoEdge] of [["historical-only", DH, isoOffset(-380)], ["future-only", DF, isoOffset(380)]] as const) {
      for (const kind of ["projects", "activities"] as const) {
        const page = await login(browser, admin.email, errors);
        await page.goto(`${BASE_URL}/${kind}/gantt?departmentId=${D.id}`);
        await waitGantt(page);
        let g = await geom(page);
        check(`H ${kind} Gantt, ${label} data: Today reachable and positioned`, (await page.getByTestId("gantt-today-line").count()) > 0 && positionedAt(g, TODAY_ISO).ok, positionedAt(g, TODAY_ISO).detail);
        await switchMode(page, "Actual");
        g = await geom(page);
        check(`H ${kind} Gantt, ${label} data: → Actual positioned at Today`, positionedAt(g, TODAY_ISO).ok, positionedAt(g, TODAY_ISO).detail);
        void isoEdge;
        await page.context().close();
      }
    }

    // ── Explicit date range ──
    console.log("\nR. Explicit date range");
    for (const kind of ["projects", "activities"] as const) {
      const from = isoOffset(-200), to = isoOffset(-150);
      const page = await login(browser, admin.email, errors);
      await page.goto(`${BASE_URL}/${kind}/gantt?departmentId=${DM.id}&from=${from}&to=${to}`);
      await waitGantt(page);
      let g = await geom(page);
      check(`R1 ${kind} Gantt: range excluding today — positioned at the range end (nearest edge)`, positionedAt(g, to).ok, positionedAt(g, to).detail);
      // (P1's own Expected bar spans ±300 days and overlaps this range, so the
      // timeline legitimately reaches today here — "not stretched" is checked
      // on historical-only data in R6 below.)
      check(`R3 ${kind} Gantt: …Today button disabled`, await page.getByTestId("gantt-today-button").isDisabled());
      await switchMode(page, "Actual");
      g = await geom(page);
      check(`R4 ${kind} Gantt: → Actual still respects the range (positioned at its end)`, positionedAt(g, to).ok && new URL(page.url()).searchParams.get("from") === from, positionedAt(g, to).detail);
      if (kind === "projects") await page.screenshot({ path: path.join(SHOTS, "R-project-gantt-explicit-range.png") });
      await page.goto(`${BASE_URL}/${kind}/gantt?departmentId=${DM.id}&from=${isoOffset(-10)}&to=${isoOffset(10)}`);
      await waitGantt(page);
      g = await geom(page);
      check(`R5 ${kind} Gantt: range including today — positioned at Today`, positionedAt(g, TODAY_ISO).ok, positionedAt(g, TODAY_ISO).detail);
      // R6: historical-only data + a range excluding today → the timeline is
      // NOT stretched to today (no today line) and sits at the range end.
      const hFrom = isoOffset(-430), hTo = isoOffset(-370);
      await page.goto(`${BASE_URL}/${kind}/gantt?departmentId=${DH.id}&from=${hFrom}&to=${hTo}`);
      await waitGantt(page);
      g = await geom(page);
      check(`R6 ${kind} Gantt: historical range excluding today — timeline not stretched to today (no today line)`, (await page.getByTestId("gantt-today-line").count()) === 0);
      check(`R6b ${kind} Gantt: …positioned at the range end`, positionedAt(g, hTo).ok, positionedAt(g, hTo).detail);
      await page.context().close();
    }

    // ── Mobile, dark ──
    console.log("\nM. Mobile dark");
    for (const kind of ["projects", "activities"] as const) {
      const page = await login(browser, admin.email, errors, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
      await page.goto(`${BASE_URL}/${kind}/gantt?departmentId=${DM.id}`);
      await waitGantt(page);
      let g = await geom(page);
      check(`M1 ${kind} Gantt mobile: opens at Today`, positionedAt(g, TODAY_ISO).ok, positionedAt(g, TODAY_ISO).detail);
      for (const target of ["Actual", "Expected"] as const) {
        await switchMode(page, target);
        g = await geom(page);
        check(`M2 ${kind} Gantt mobile: → ${target} at Today`, positionedAt(g, TODAY_ISO).ok, positionedAt(g, TODAY_ISO).detail);
      }
      await page.screenshot({ path: path.join(SHOTS, `M-${kind}-gantt-mobile-dark.png`) });
      await page.context().close();
    }

    const unexpected = errors.filter((e) => !/\[http 307\]/.test(e));
    check("No unexpected browser console errors / failed requests", unexpected.length === 0, unexpected.slice(0, 8).join(" | "));
  } catch (err) {
    console.error("Crashed:", err);
    failed++;
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["dependencies", () => prisma.activityDependency.deleteMany({ where: { OR: [{ predecessorId: { in: ids.activities } }, { successorId: { in: ids.activities } }] } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { startsWith: T } } })],
      ["grant audit", () => prisma.projectManagementGrantAuditEvent.deleteMany({ where: { userId: { in: ids.users } } })],
      ["grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["sessions", () => (prisma as any).session?.deleteMany?.({ where: { userId: { in: ids.users } } }) ?? Promise.resolve()],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
