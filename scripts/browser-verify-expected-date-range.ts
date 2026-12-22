/**
 * Browser verification — "Expected Date Range" column, sort and filters on
 * All Projects (/projects) and All Activities (/activities), plus the
 * Projects Excel export (synthetic data only, removed afterwards).
 *
 *  P1. Column placement: Projects "Date range | Expected Date Range";
 *      Activities "Start | Due | Expected Date Range | Progress".
 *  P2. Display: both → "a → b"; one → "a → —" / "— → b"; none → "—"; never
 *      the actual dates (a row with only actual dates shows "—").
 *  P3. The four filters in More filters, inclusive boundaries, applied
 *      server-side; two RAPID successive changes both survive (URL + rows);
 *      page reset; active-filter badge; URL persistence on reload; Reset.
 *  P4. Header sort by expected start, nulls last.
 *  P5. Pagination over a filtered result (21 rows → 20 + 1).
 *  P6. Manipulated URL (inaccessible Department + wide expected window)
 *      surfaces nothing from that Department.
 *  P7. Export honours the expected filters + sort, beyond one page.
 *  DS. Actual / Expected Date Status dropdowns: rapid changes, "No dates"
 *      clears + disables only its own range inputs, badge, persistence,
 *      Reset, contradictory / unsupported / manipulated URLs, pagination and
 *      (Projects) export parity.
 *  A1–A5. Same for Activities (standalone + Project-linked).
 *  R.  390 / 768 / 1440: no horizontal PAGE overflow; screenshots of both
 *      pages with the filter panel open (written to $SCREENSHOT_DIR when set).
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-expected-date-range.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, DepartmentRole, MembershipSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.env.SCREENSHOT_DIR || "";
const RUN_ID = Date.now();
const T = `BVED ${RUN_ID}`;
const PASSWORD = `Ed-${RUN_ID}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const same = (a: string[], b: string[]) => [...a].sort().join("|") === [...b].sort().join("|");

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    const A = await createDepartment({ name: `${T} Alpha`, slug: `bved-a-${RUN_ID}` });
    const H = await createDepartment({ name: `${T} Hidden`, slug: `bved-h-${RUN_ID}` });
    ids.depts.push(A.id, H.id);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const role = await prisma.customRole.create({ data: { key: `BVED_VIEW_${RUN_ID}`, name: `${T} view`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roles.push(role.id); ids.roleKeys.push(role.key);
    for (const key of ["project.view", "activity.view"]) {
      await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key } })).id } });
    }
    const viewer = await prisma.user.create({ data: { email: `bved-viewer-${RUN_ID}@kinsen.gr`, name: `${T} Viewer`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    ids.users.push(viewer.id);
    await membershipFixture.create({ data: { userId: viewer.id, departmentId: A.id, role: DepartmentRole.VIEWER, customRoleId: role.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });

    const proj = async (title: string, deptId: string, data: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: deptId, ownerId: viewer.id, ...data } as any }, { workspaces: [deptId] });
      ids.projects.push(p.id); return p;
    };
    const P1 = await proj("P1 both", A.id, { expectedStartDate: D("2031-03-01"), expectedFinishDate: D("2031-03-31") });
    const P2 = await proj("P2 start only", A.id, { expectedStartDate: D("2031-03-10") });
    const P3 = await proj("P3 finish only", A.id, { expectedFinishDate: D("2031-04-15") });
    const P4 = await proj("P4 none actual only", A.id, { startDate: D("2031-03-05"), endDate: D("2031-03-20") });
    const P5 = await proj("P5 both early", A.id, { expectedStartDate: D("2031-02-15"), expectedFinishDate: D("2031-03-01") });
    for (let i = 0; i < 21; i++) await proj(`Fill ${String(i).padStart(2, "0")}`, A.id, { expectedStartDate: D("2031-06-01") });
    const PH = await proj("Hidden project", H.id, { expectedStartDate: D("2031-03-15"), expectedFinishDate: D("2031-03-20") });

    const act = async (title: string, data: Record<string, unknown>) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${title}`, departmentId: A.id, ...data } as any }, { workspaces: [A.id] });
      ids.activities.push(a.id); return a;
    };
    const A1 = await act("A1 both linked", { projectId: P1.id, expectedStartDate: D("2031-03-01"), expectedFinishDate: D("2031-03-31"), assignedUsers: { connect: [{ id: viewer.id }] } });
    const A2 = await act("A2 start only", { expectedStartDate: D("2031-03-10") });
    const A3 = await act("A3 finish only", { expectedFinishDate: D("2031-04-15") });
    const A4 = await act("A4 none actual only", { startDate: D("2031-03-05"), dueDate: D("2031-03-20") });
    const A5 = await act("A5 both early standalone", { expectedStartDate: D("2031-02-15"), expectedFinishDate: D("2031-03-01") });
    const hiddenAct = await fixtureCreateActivity(prisma, { data: { title: `${T} Hidden activity`, departmentId: H.id, expectedStartDate: D("2031-03-15") } as any }, { workspaces: [H.id] });
    ids.activities.push(hiddenAct.id);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", viewer.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const titles = async () => (await page.locator("table tbody tr td:first-child a").allInnerTexts()).map((t) => t.trim().replace(`${T} `, ""));
    const waitTitles = async (pred: (t: string[]) => boolean, timeout = 60000) => {
      const end = Date.now() + timeout;
      let t: string[] = [];
      while (Date.now() < end) {
        t = await titles().catch(() => []);
        if (pred(t)) return t;
        await page.waitForTimeout(150);
      }
      return t;
    };
    const header = async () => (await page.locator("table thead th").allInnerTexts()).map((t) => t.trim());
    const cell = async (title: string, col: string) => {
      const idx = (await header()).indexOf(col);
      const row = page.locator("table tbody tr", { has: page.getByRole("link", { name: `${T} ${title}`, exact: true }) });
      return (await row.locator("td").nth(idx).innerText()).trim();
    };
    const openMore = async () => {
      // The panel opens by itself when an advanced filter is in the URL — give
      // the (possibly still loading) page a moment before toggling it.
      await page.getByTestId("filter-expectedStartDateAfter").waitFor({ timeout: 5000 }).catch(() => undefined);
      if (!(await page.getByTestId("filter-expectedStartDateAfter").isVisible().catch(() => false))) await page.getByRole("button", { name: /More filters/ }).click();
      await page.getByTestId("filter-expectedStartDateAfter").waitFor();
    };
    const badge = async () => (await page.getByRole("button", { name: /More filters/ }).innerText()).replace(/\D+/g, "");
    const noPageOverflow = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    const labels = async () => (await page.locator("label").allInnerTexts()).map((t) => t.trim());

    for (const kind of ["projects", "activities"] as const) {
      const isP = kind === "projects";
      const X = isP ? { one: "P1 both", s: "P2 start only", f: "P3 finish only", none: "P4 none actual only", early: "P5 both early" } : { one: "A1 both linked", s: "A2 start only", f: "A3 finish only", none: "A4 none actual only", early: "A5 both early standalone" };
      const listUrl = `${BASE}/${kind}?search=${encodeURIComponent(T)}&view=list`;
      const core = [X.one, X.s, X.f, X.none, X.early];
      const tag = isP ? "P" : "A";
      console.log(`\n=== ${kind} ===\n`);

      await page.goto(`${listUrl}&pageSize=50`, { waitUntil: "domcontentloaded" });
      const all = await waitTitles((t) => core.every((c) => t.includes(c)));
      const h = await header();
      if (isP) check(`${tag}1. header: Date range | Expected Date Range`, h[h.indexOf("Date range") + 1] === "Expected Date Range", h);
      else check(`${tag}1. header: Start | Due | Expected Date Range | Progress`, (() => { const i = h.indexOf("Due"); return h[i - 1] === "Start" && h[i + 1] === "Expected Date Range" && h[i + 2] === "Progress"; })(), h);
      check(`${tag}1b. unfiltered list keeps rows with no expected dates`, all.includes(X.none) && all.includes(X.f));
      check(`${tag}1c. inaccessible Department's row never listed`, !all.some((t) => t.startsWith("Hidden")));
      const col = "Expected Date Range";
      check(`${tag}2a. both → "01/03/2031 → 31/03/2031"`, (await cell(X.one, col)) === "01/03/2031 → 31/03/2031", await cell(X.one, col));
      check(`${tag}2b. start only → "10/03/2031 → —"`, (await cell(X.s, col)) === "10/03/2031 → —", await cell(X.s, col));
      check(`${tag}2c. finish only → "— → 15/04/2031"`, (await cell(X.f, col)) === "— → 15/04/2031", await cell(X.f, col));
      check(`${tag}2d. none (actual dates only) → "—", actual dates never substituted`, (await cell(X.none, col)) === "—", await cell(X.none, col));
      if (!isP) check("A2e. overdue/Due column unchanged next to it", (await cell(X.none, "Due")) === "20/03/2031");

      // Filters panel
      await openMore();
      const lb = await labels();
      const order = ["Expected starts after", "Expected starts before", "Expected finishes after", "Expected finishes before"];
      const i0 = lb.indexOf(order[0]);
      // (Actual / Expected Date Status dropdowns sit at the head of each date group.)
      check(`${tag}3a. four Expected filters present, in order, after "Due before" + "Expected Date Status"`, i0 > 1 && lb[i0 - 1] === "Expected Date Status" && lb[i0 - 2] === "Due before" && order.every((l, k) => lb[i0 + k] === l), lb.slice(Math.max(0, i0 - 2), i0 + 4));
      const iS = lb.indexOf("Starts after");
      check(`${tag}3a2. "Actual Date Status" directly before "Starts after"`, iS > 0 && lb[iS - 1] === "Actual Date Status", lb.slice(Math.max(0, iS - 1), iS + 1));

      // Page reset: start on page 2 of the unfiltered (26+ rows) list.
      await page.goto(`${listUrl}&pageSize=20&page=2`, { waitUntil: "domcontentloaded" });
      await page.locator("table tbody tr").first().waitFor({ timeout: 60000 }).catch(() => undefined);
      await openMore();
      // RAPID successive changes: second fill fires before the first render lands.
      await page.getByTestId("filter-expectedStartDateAfter").fill("01/03/2031");
      await page.getByTestId("filter-expectedFinishDateBefore").fill("31/03/2031");
      await page.waitForURL((u) => u.searchParams.get("expectedStartDateAfter") === "2031-03-01" && u.searchParams.get("expectedFinishDateBefore") === "2031-03-31", { timeout: 30000 });
      const r1 = await waitTitles((t) => t.length === 1 && t[0] === X.one);
      const u1 = new URL(page.url());
      check(`${tag}3b. two rapid changes both kept in the URL`, u1.searchParams.get("expectedStartDateAfter") === "2031-03-01" && u1.searchParams.get("expectedFinishDateBefore") === "2031-03-31", u1.search);
      check(`${tag}3c. rows = latest combined selection only (${X.one}); inclusive boundaries`, r1.length === 1 && r1[0] === X.one, r1);
      check(`${tag}3d. page param reset`, !u1.searchParams.has("page"), u1.search);
      await page.getByTestId(isP ? "project-filters-updating" : "activity-filters-updating").waitFor({ state: "detached", timeout: 30000 }).catch(() => undefined);
      check(`${tag}3e. 'Updating…' cleared after the latest render`, !(await page.getByTestId(isP ? "project-filters-updating" : "activity-filters-updating").isVisible().catch(() => false)));
      check(`${tag}3f. active-filter badge counts both`, (await badge()) === "2", await badge());
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length === 1);
      await openMore();
      check(`${tag}3g. URL persistence: inputs show the values after reload`, (await page.getByTestId("filter-expectedStartDateAfter").inputValue()) === "01/03/2031" && (await page.getByTestId("filter-expectedFinishDateBefore").inputValue()) === "31/03/2031");
      // Combine with an existing filter + individual filters.
      await page.goto(`${listUrl}&expectedStartDateBefore=2031-03-01`, { waitUntil: "domcontentloaded" });
      check(`${tag}3h. expectedStartDateBefore=2031-03-01 → ${X.one}, ${X.early}`, same(await waitTitles((t) => t.length === 2), [X.one, X.early]));
      await page.goto(`${listUrl}&expectedFinishDateAfter=2031-03-31`, { waitUntil: "domcontentloaded" });
      check(`${tag}3i. expectedFinishDateAfter=2031-03-31 → ${X.one}, ${X.f}`, same(await waitTitles((t) => t.length === 2), [X.one, X.f]));
      await page.goto(`${listUrl}&expectedStartDateAfter=2031-03-01&expectedStartDateBefore=2031-03-31&startDateAfter=2031-01-01`, { waitUntil: "domcontentloaded" });
      await page.getByText(/No (projects|activities) match/i).first().waitFor({ timeout: 60000 }).catch(() => undefined);
      check(`${tag}3j. AND with the actual Start filter: no row (the only 2031 actual-start row has no expected start)`, (await titles()).length === 0, await titles());
      await page.goto(`${listUrl}&expectedStartDateAfter=garbage`, { waitUntil: "domcontentloaded" });
      check(`${tag}3k. malformed expected param ignored, no error`, (await waitTitles((t) => core.every((c) => t.includes(c)))).length >= 5);
      // Reset
      await page.goto(`${listUrl}&expectedStartDateAfter=2031-03-01&expectedFinishDateAfter=2031-03-01`, { waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length >= 1);
      await page.getByRole("button", { name: "Reset" }).click();
      await page.waitForURL((u) => ![...u.searchParams.keys()].some((k) => k.startsWith("expected") || k === "search"), { timeout: 30000 });
      check(`${tag}3l. Reset clears the expected filters (bare route)`, new URL(page.url()).search === "", page.url());

      // ── Actual / Expected Date Status ──
      // Expected: one/early both, s/f partial, none none. Actual: only "none" row has both; others none.
      const pick = async (key: "actualDateStatus" | "expectedDateStatus", label: string) => {
        await page.getByTestId(`filter-${key}`).click();
        await page.getByRole("option", { name: label, exact: true }).click();
      };
      const rangeInput = (label: string) => page.locator("div.space-y-1", { has: page.getByText(label, { exact: true }) }).locator("input").first();
      const coreOf = (t: string[]) => t.filter((x) => core.includes(x));
      await page.goto(`${listUrl}&pageSize=50&page=2&startDateAfter=2031-01-01&expectedStartDateAfter=2031-01-01`, { waitUntil: "domcontentloaded" });
      await page.locator("main").waitFor();
      await openMore();
      // RAPID: two dropdown selections back to back.
      await pick("actualDateStatus", "Complete dates");
      await pick("expectedDateStatus", "No dates");
      await page.waitForURL((u) => u.searchParams.get("actualDateStatus") === "complete" && u.searchParams.get("expectedDateStatus") === "none", { timeout: 30000 });
      const d1 = await waitTitles((t) => t.length === 1 && t[0] === X.none);
      const du = new URL(page.url());
      check(`${tag}DS1. two rapid dropdown changes both kept in the URL; rows = ${X.none} only`, d1.length === 1 && d1[0] === X.none, { d1, search: du.search });
      check(`${tag}DS2. "No dates" cleared the Expected ranges only; actual Start range kept; page reset`, !du.searchParams.has("expectedStartDateAfter") && du.searchParams.get("startDateAfter") === "2031-01-01" && !du.searchParams.has("page"), du.search);
      check(`${tag}DS3. Expected range inputs disabled + empty; actual inputs enabled`, (await page.getByTestId("filter-expectedStartDateAfter").isDisabled()) && (await page.getByTestId("filter-expectedFinishDateBefore").isDisabled()) && (await page.getByTestId("filter-expectedStartDateAfter").inputValue()) === "" && !(await rangeInput("Starts after").isDisabled()) && (await rangeInput("Starts after").inputValue()) === "01/01/2031");
      await page.getByTestId(isP ? "project-filters-updating" : "activity-filters-updating").waitFor({ state: "detached", timeout: 30000 }).catch(() => undefined);
      check(`${tag}DS4. active-filter badge counts startDateAfter + both statuses = 3`, (await badge()) === "3", await badge());
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length === 1);
      await openMore();
      check(`${tag}DS5. URL persistence: dropdowns show the selections after reload`, (await page.getByTestId("filter-actualDateStatus").innerText()).includes("Complete dates") && (await page.getByTestId("filter-expectedDateStatus").innerText()).includes("No dates"));
      // Back to Any on Expected re-enables its inputs.
      await pick("expectedDateStatus", "Any dates");
      await page.waitForURL((u) => !u.searchParams.has("expectedDateStatus"), { timeout: 30000 });
      check(`${tag}DS6. "Any dates" removes the param and re-enables the Expected inputs`, !(await page.getByTestId("filter-expectedStartDateAfter").isDisabled()));
      // Individual options.
      await page.goto(`${listUrl}&pageSize=50&expectedDateStatus=partial`, { waitUntil: "domcontentloaded" });
      const dp = coreOf(await waitTitles((t) => t.includes(X.s) && t.includes(X.f)));
      check(`${tag}DS7. Expected = Incomplete → ${X.s}, ${X.f} (of the core rows)`, same(dp, [X.s, X.f]), dp);
      await page.goto(`${listUrl}&pageSize=50&expectedDateStatus=complete`, { waitUntil: "domcontentloaded" });
      const dc = await waitTitles((t) => t.length === 2);
      check(`${tag}DS8. Expected = Complete → ${X.one}, ${X.early}`, same(dc, [X.one, X.early]), dc);
      await page.goto(`${listUrl}&pageSize=50&actualDateStatus=none&expectedDateStatus=none`, { waitUntil: "domcontentloaded" });
      await page.getByText(/No (projects|activities) match/i).first().waitFor({ timeout: 60000 }).catch(() => undefined);
      check(`${tag}DS9. Actual = None AND Expected = None → no row (${X.none} has actual dates)`, (await titles()).length === 0, await titles());
      await page.goto(`${listUrl}&pageSize=50&actualDateStatus=none&startDateAfter=2000-01-01`, { waitUntil: "domcontentloaded" });
      await page.getByText(/No (projects|activities) match/i).first().waitFor({ timeout: 60000 }).catch(() => undefined);
      check(`${tag}DS10. contradictory URL (No dates + a Start range) never widens → no row`, (await titles()).length === 0, await titles());
      await page.goto(`${listUrl}&pageSize=50&actualDateStatus=bogus`, { waitUntil: "domcontentloaded" });
      check(`${tag}DS11. unsupported value ignored, no error`, coreOf(await waitTitles((t) => core.every((c) => t.includes(c)))).length === 5);
      await page.goto(`${BASE}/${kind}?departmentId=${H.id}&actualDateStatus=none&expectedDateStatus=complete`, { waitUntil: "domcontentloaded" });
      await page.locator("main").waitFor();
      await page.waitForLoadState("networkidle").catch(() => undefined);
      check(`${tag}DS12. inaccessible Department + date status → nothing from it`, !(await page.locator("main").innerText()).includes(`${T} Hidden`));
      // Reset
      await page.goto(`${listUrl}&actualDateStatus=none&expectedDateStatus=partial`, { waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length >= 1);
      await page.getByRole("button", { name: "Reset" }).click();
      await page.waitForURL((u) => !u.searchParams.has("actualDateStatus") && !u.searchParams.has("expectedDateStatus") && !u.searchParams.has("search"), { timeout: 30000 });
      check(`${tag}DS13. Reset clears both date-status filters (bare route)`, new URL(page.url()).search === "", page.url());
      if (isP) {
        // Pagination over the filtered set: s, f + 21 fillers (expected start only) = 23.
        await page.goto(`${listUrl}&expectedDateStatus=partial&actualDateStatus=none&pageSize=20&sortBy=expectedStartDate&sortOrder=asc`, { waitUntil: "domcontentloaded" });
        const pp1 = await waitTitles((t) => t.length === 20);
        await page.goto(`${listUrl}&expectedDateStatus=partial&actualDateStatus=none&pageSize=20&sortBy=expectedStartDate&sortOrder=asc&page=2`, { waitUntil: "domcontentloaded" });
        const pp2 = await waitTitles((t) => t.length === 3);
        check("PDS14. filtered pagination 20 + 3 (P2, P3 + 21 fillers), no overlap", pp1.length === 20 && pp2.length === 3 && new Set([...pp1, ...pp2]).size === 23, [pp1.length, pp2.length]);
        await page.goto(`${listUrl}&expectedDateStatus=partial&actualDateStatus=none&pageSize=20&sortBy=expectedStartDate&sortOrder=asc`, { waitUntil: "domcontentloaded" });
        await waitTitles((t) => t.length === 20);
        const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), page.getByTestId("export-projects-button").click()]);
        const wbs = new ExcelJS.Workbook();
        await wbs.xlsx.load((await readFile((await dl.path())!)) as any);
        const ex: string[] = [];
        wbs.getWorksheet("Projects")!.eachRow((row, n) => { if (n > 1) ex.push(String(row.getCell(1).value).replace(`${T} `, "")); });
        check("PDS15. export = full filtered set (23) in list order, beyond one page", ex.length === 23 && JSON.stringify(ex.slice(0, 20)) === JSON.stringify(pp1) && JSON.stringify(ex.slice(20)) === JSON.stringify(pp2), [ex.length]);
      }

      // Sort by header
      await page.goto(`${listUrl}&pageSize=50`, { waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length >= 5);
      await page.locator("table thead th").filter({ hasText: "Expected Date Range" }).getByRole("button").click();
      await page.waitForURL((u) => u.searchParams.get("sortBy") === "expectedStartDate" && u.searchParams.get("sortOrder") === "asc", { timeout: 30000 });
      const sorted = await waitTitles((t) => t[0] === X.early);
      const dated = sorted.filter((t) => core.includes(t) || t.startsWith("Fill"));
      const coreOrder = sorted.filter((t) => core.includes(t));
      check(`${tag}4a. asc by expected start: ${X.early}, ${X.one}, ${X.s} first; nulls (${X.f}, ${X.none}) last`, coreOrder.slice(0, 3).join("|") === [X.early, X.one, X.s].join("|") && sorted.slice(-2).every((t) => t === X.f || t === X.none), sorted);
      void dated;
      await page.locator("table thead th").filter({ hasText: "Expected Date Range" }).getByRole("button").click();
      await page.waitForURL((u) => u.searchParams.get("sortOrder") === "desc", { timeout: 30000 });
      const desc = await waitTitles((t) => t.length > 0 && t[0] !== X.early && t[0] !== sorted[0]);
      check(`${tag}4b. desc: nulls still last`, desc.slice(-2).every((t) => t === X.f || t === X.none), desc.slice(-3));

      if (isP) {
        // Pagination over a filtered result: 21 fillers start 2031-06-01.
        await page.goto(`${listUrl}&expectedStartDateAfter=2031-06-01&pageSize=20`, { waitUntil: "domcontentloaded" });
        const pg1 = await waitTitles((t) => t.length === 20);
        await page.goto(`${listUrl}&expectedStartDateAfter=2031-06-01&pageSize=20&page=2`, { waitUntil: "domcontentloaded" });
        const pg2 = await waitTitles((t) => t.length === 1);
        check("P5. filtered pagination: 20 + 1, all fillers, no overlap", pg1.length === 20 && pg2.length === 1 && new Set([...pg1, ...pg2]).size === 21 && [...pg1, ...pg2].every((t) => t.startsWith("Fill")), [pg1.length, pg2.length]);
      }

      // Manipulated URL
      await page.goto(`${BASE}/${kind}?departmentId=${H.id}&expectedStartDateAfter=2000-01-01&expectedFinishDateBefore=2100-01-01`, { waitUntil: "domcontentloaded" });
      await page.locator("main").waitFor();
      await page.waitForLoadState("networkidle").catch(() => undefined);
      const body = await page.locator("main").innerText();
      check(`${tag}6. inaccessible Department + wide expected window → nothing from it`, !body.includes(`${T} Hidden`), body.slice(0, 200));

      if (isP) {
        await page.goto(`${listUrl}&expectedStartDateAfter=2031-03-01&sortBy=expectedStartDate&sortOrder=asc&pageSize=20`, { waitUntil: "domcontentloaded" });
        const onScreen = await waitTitles((t) => t.length === 20);
        const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), page.getByTestId("export-projects-button").click()]);
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load((await readFile((await download.path())!)) as any);
        const sheet = wb.getWorksheet("Projects")!;
        const exported: string[] = [];
        sheet.eachRow((row, n) => { if (n > 1) exported.push(String(row.getCell(1).value).replace(`${T} `, "")); });
        check("P7a. export = full filtered set beyond one page (P1, P2 + 21 fillers = 23), same order as the list", exported.length === 23 && JSON.stringify(exported.slice(0, 20)) === JSON.stringify(onScreen) && exported[0] === X.one && exported[1] === X.s, [exported.length, exported.slice(0, 3)]);
        const hdr = (sheet.getRow(1).values as unknown[]).slice(1).map(String);
        check("P7b. export columns unchanged (Expected Start / Expected Finish, no new column)", hdr.includes("Expected Start") && hdr.includes("Expected Finish") && !hdr.includes("Expected Date Range"));
      }

      // Responsive + screenshots
      for (const [w, hh] of [[390, 844], [768, 1024], [1440, 900]] as const) {
        await page.setViewportSize({ width: w, height: hh });
        await page.goto(`${listUrl}&expectedStartDateBefore=2031-03-31&pageSize=20`, { waitUntil: "domcontentloaded" });
        await waitTitles((t) => t.length >= 1);
        await openMore();
        check(`${tag}R. ${w}px: no horizontal page overflow (table scrolls in its own container)`, await noPageOverflow(page));
        if (SHOTS && w === 1440) {
          await page.screenshot({ path: join(SHOTS, `${kind}-expected-date-range-1440.png`), fullPage: true });
        }
        if (SHOTS && w === 390) await page.screenshot({ path: join(SHOTS, `${kind}-expected-date-range-390.png`), fullPage: false });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    console.log("\n=== My Activities ===\n");
    {
      const expTh = () => page.locator("table thead th").filter({ hasText: "Expected Date Range" });
      await page.goto(`${BASE}/my-activities?view=list`, { waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.includes("A1 both linked"));
      const mh = await header();
      const di = mh.indexOf("Due");
      check("M1. My Activities shows the column (after Due, before Progress)", mh[di + 1] === "Expected Date Range" && mh[di + 2] === "Progress", mh);
      check("M2. My Activities: header is plain text — no sort button, no aria-sort", (await expTh().locator("button").count()) === 0 && (await expTh().getAttribute("aria-sort")) === null);
      check("M3. My Activities: cell value still rendered", (await cell("A1 both linked", "Expected Date Range")) === "01/03/2031 → 31/03/2031");
      await page.goto(`${BASE}/activities?view=list&search=${encodeURIComponent(T)}`, { waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length > 0);
      check("M4. All Activities keeps the sortable header", (await expTh().locator("button").count()) === 1, await expTh().evaluateAll((els) => els.map((e) => e.outerHTML.slice(0, 300))));
      await page.goto(`${BASE}/projects?view=list&search=${encodeURIComponent(T)}`, { waitUntil: "domcontentloaded" });
      await waitTitles((t) => t.length > 0);
      check("M5. All Projects keeps the sortable header", (await expTh().locator("button").count()) === 1, await expTh().evaluateAll((els) => els.map((e) => e.outerHTML.slice(0, 300))));
    }
    void P2; void P3; void P4; void P5; void PH; void A1; void A2; void A3; void A4; void A5;
    await ctx.close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: ids.activities } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
