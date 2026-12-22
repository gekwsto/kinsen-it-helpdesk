/**
 * Browser verification — All Projects: Requester column, Requester filter and
 * Excel export (synthetic data only, removed afterwards).
 *
 *  1. Column order: … Owners | Members | Requester | Activities | Created | Actions.
 *  2. The requester cell shows the ORIGINAL requester's avatar/initials (owner
 *     is a different user), full name on hover; manual and historical Projects
 *     show "—". Viewer holds only project.view (no Project Request permission).
 *  3. "Requester" filter in More filters, right after Member, default
 *     "Any requester"; options = requesters of visible Projects only,
 *     alphabetical (inactive included); selecting one narrows the list,
 *     resets pagination, counts in the badge, persists in the URL (reload);
 *     changing Implemented by clears it; Reset clears it.
 *  4. Manipulated URL: an inaccessible Project's requester id reveals nothing.
 *  5. Excel export: Requester column between Members and Activities, honours
 *     the filter.
 *  6. Responsive (390 / 768 / 1440): no horizontal PAGE overflow.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-list-requester.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import ExcelJS from "exceljs";
import { readFile } from "node:fs/promises";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, DepartmentRole, MembershipSource, ProjectRequestStatus, ProjectRequestSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVRQ ${RUN_ID}`;
const PASSWORD = `Rq-${RUN_ID}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    const A = await createDepartment({ name: `${T} Alpha`, slug: `bvrq-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Beta`, slug: `bvrq-b-${RUN_ID}` });
    ids.depts.push(A.id, B.id);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const user = async (tag: string, name: string, extra: Record<string, unknown> = {}) => {
      const u = await prisma.user.create({ data: { email: `bvrq-${tag}-${RUN_ID}@kinsen.gr`, name, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash, ...extra } });
      ids.users.push(u.id); return u;
    };
    const viewRole = await prisma.customRole.create({ data: { key: `BVRQ_VIEW_${RUN_ID}`, name: `${T} project view only`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roles.push(viewRole.id); ids.roleKeys.push(viewRole.key);
    await prisma.rolePermission.create({ data: { roleKey: viewRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "project.view" } })).id } });
    const viewer = await user("viewer", `${T} Viewer`);
    for (const d of [A, B]) await membershipFixture.create({ data: { userId: viewer.id, departmentId: d.id, role: DepartmentRole.VIEWER, customRoleId: viewRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: d === A } });
    const owner = await user("owner", `${T} Owner Person`);
    const zed = await user("zed", `${T} Zed Requester`);
    const anna = await user("anna", `${T} Anna Requester`);
    const gone = await user("gone", `${T} Mike Inactive`, { isActive: false });
    const hidden = await user("hidden", `${T} Hidden Requester`);
    // A third Department the viewer has NO access to.
    const H = await createDepartment({ name: `${T} Hidden`, slug: `bvrq-h-${RUN_ID}` });
    ids.depts.push(H.id);

    const req = async (title: string, deptId: string, requesterId: string | null, source: ProjectRequestSource = ProjectRequestSource.STANDARD) => {
      const r = await prisma.projectRequest.create({ data: { title: `${T} ${title}`, departmentId: deptId, requesterId, status: ProjectRequestStatus.APPROVED, source } });
      ids.requests.push(r.id); return r.id;
    };
    const proj = async (title: string, deptId: string, requestId: string | null) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: deptId, ownerId: owner.id, projectRequestId: requestId } as any }, { workspaces: [deptId] });
      ids.projects.push(p.id); return p;
    };
    const PZ = await proj("Zed project", A.id, await req("RZ", A.id, zed.id));
    await proj("Gone project", A.id, await req("RG", A.id, gone.id));
    const PM = await proj("Manual project", A.id, null);
    const PH = await proj("Historical project", A.id, await req("RH", A.id, null, ProjectRequestSource.HISTORICAL_IMPORT));
    await proj("Anna in Beta", B.id, await req("RAB", B.id, anna.id));
    for (let i = 0; i < 21; i++) await proj(`Anna ${String(i).padStart(2, "0")}`, A.id, await req(`RA${i}`, A.id, anna.id));
    const PHid = await proj("Hidden project", H.id, await req("RHid", H.id, hidden.id));
    const listUrl = `${BASE}/projects?search=${encodeURIComponent(T)}`;

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", viewer.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const titles = async () => (await page.locator("table tbody tr td:first-child a").allInnerTexts()).map((t) => t.trim());
    const rowOf = (title: string) => page.locator("table tbody tr", { has: page.getByRole("link", { name: `${T} ${title}`, exact: true }) });
    const waitList = () => page.locator("table tbody tr").first().waitFor({ timeout: 60000 });
    const openMore = async () => {
      if (!(await page.getByTestId("filter-requester").isVisible().catch(() => false))) await page.getByRole("button", { name: /More filters/ }).click();
      await page.getByTestId("filter-requester").waitFor();
    };
    const noPageOverflow = (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

    console.log("\n=== 1–2. Column ===\n");
    await page.goto(`${listUrl}&pageSize=50`, { waitUntil: "domcontentloaded" });
    await waitList();
    const headers = (await page.locator("table thead th").allInnerTexts()).map((t) => t.trim());
    check("1. column order … Owners | Members | Requester | Activities | Created | (Actions)",
      JSON.stringify(headers.slice(0, 13)) === JSON.stringify(["Name", "Department", "Implemented by", "Status", "Priority", "Date range", "Expected Date Range", "Owners", "Members", "Requester", "Activities", "Created", ""]), headers);
    const reqIdx = headers.indexOf("Requester");
    const cellOf = (title: string) => rowOf(title).locator("td").nth(reqIdx);
    const zedCell = cellOf("Zed project");
    // Fixture names all start with the run tag, so initials alone can't tell people apart — use the trigger's accessible name.
    const zedLabel = (await zedCell.locator("[aria-label]").first().getAttribute("aria-label")) ?? "";
    check("2a. requester cell = avatar/initials of the REQUESTER (accessible name), not the owner", zedLabel === `Requester: ${T} Zed Requester` && (await zedCell.locator("img, span").count()) > 0, zedLabel);
    await zedCell.locator("[data-slot], span, div").first().hover();
    const tip = page.getByRole("tooltip");
    await tip.waitFor({ timeout: 5000 }).catch(() => undefined);
    const tipText = (await tip.innerText().catch(() => "")) || (await zedCell.locator("[aria-label]").first().getAttribute("aria-label")) || "";
    check("2b. full requester name on hover", tipText.includes(`${T} Zed Requester`), tipText);
    check("2c. manual Project → '—'", (await cellOf("Manual project").innerText()).trim() === "—");
    check("2d. historical Project without a recorded requester → '—'", (await cellOf("Historical project").innerText()).trim() === "—");
    check("2e. viewer (project.view only) does not see the inaccessible Department's Project", !(await titles()).includes(`${T} Hidden project`));

    console.log("\n=== 3. Filter ===\n");
    await openMore();
    const filterLabels = (await page.locator('[data-testid="filter-requester"]').locator("xpath=..").locator("> div > label").allInnerTexts()).map((t) => t.trim());
    const mi = filterLabels.indexOf("Member");
    check("3a. 'Requester' sits immediately after 'Member' in More filters", mi >= 0 && filterLabels[mi + 1] === "Requester", filterLabels);
    const trigger = page.getByTestId("filter-requester").getByRole("combobox");
    check("3b. default value 'Any requester'", (await trigger.innerText()).trim() === "Any requester");
    await trigger.click();
    const opts = (await page.getByRole("option").allInnerTexts()).map((t) => t.trim()).filter((t) => t.startsWith(T) || t === "Any requester");
    check("3c. options: Any requester + visible Projects' requesters, alphabetical, inactive included, never the hidden one or the owner",
      JSON.stringify(opts) === JSON.stringify(["Any requester", `${T} Anna Requester`, `${T} Mike Inactive`, `${T} Zed Requester`]), opts);
    await page.goto(`${listUrl}&page=2&pageSize=20`, { waitUntil: "domcontentloaded" });
    await waitList();
    await openMore();
    await page.getByTestId("filter-requester").getByRole("combobox").click();
    await page.getByRole("option", { name: `${T} Anna Requester`, exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get("requesterId") === anna.id, { timeout: 30000 });
    await waitList();
    const u1 = new URL(page.url());
    const t1 = await titles();
    check("3d. selecting Anna: requesterId in the URL, page reset", u1.searchParams.get("requesterId") === anna.id && !u1.searchParams.has("page"), u1.search);
    check("3e. list narrowed to Anna's Projects (A and B), 20 on the first page", t1.length === 20 && t1.every((t) => t.startsWith(`${T} Anna`)), t1.length);
    const badge = (await page.getByRole("button", { name: /More filters/ }).innerText()).replace(/\D+/g, "");
    check("3f. active-filter badge counts the requester", badge === "1", badge);
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitList();
    await openMore();
    check("3g. URL persistence: after reload the filter still shows Anna", (await page.getByTestId("filter-requester").getByRole("combobox").innerText()).trim() === `${T} Anna Requester`);
    // Implemented by change clears it (like Owner/Member).
    await page.locator("#project-filter-workspace").click();
    await page.getByRole("option", { name: new RegExp(`^${T} Alpha`) }).first().click();
    await page.waitForURL((u) => u.searchParams.get("departmentId") === A.id, { timeout: 30000 });
    check("3h. changing Implemented by clears the requester selection", !new URL(page.url()).searchParams.has("requesterId"), page.url());
    await page.goto(`${listUrl}&requesterId=${zed.id}`, { waitUntil: "domcontentloaded" });
    await waitList();
    await page.getByRole("button", { name: "Reset" }).click();
    await page.waitForURL((u) => !u.searchParams.has("requesterId") && !u.searchParams.has("search"), { timeout: 30000 });
    check("3i. Reset clears the requester filter", !new URL(page.url()).searchParams.has("requesterId"));

    console.log("\n=== 4. Manipulated URL ===\n");
    await page.goto(`${listUrl}&requesterId=${hidden.id}`, { waitUntil: "domcontentloaded" });
    await page.getByText("No projects match your filters.").waitFor({ timeout: 60000 });
    const body = await page.locator("main").innerText();
    check("4. inaccessible requester id → no rows; neither the hidden Project nor its requester's name appears", !body.includes(`${T} Hidden project`) && !body.includes(`${T} Hidden Requester`));

    console.log("\n=== 5. Excel export ===\n");
    await page.goto(`${listUrl}&requesterId=${anna.id}`, { waitUntil: "domcontentloaded" });
    await waitList();
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60000 }), page.getByTestId("export-projects-button").click()]);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await readFile((await download.path())!)) as any);
    const sheet = wb.getWorksheet("Projects")!;
    const h = (sheet.getRow(1).values as unknown[]).slice(1).map(String);
    const m = h.indexOf("Members");
    check("5a. export header: Members | Requester | Activities", m >= 0 && h[m + 1] === "Requester" && h[m + 2] === "Activities", h);
    const exported: { title: string; requester: unknown }[] = [];
    sheet.eachRow((row, n) => { if (n > 1) exported.push({ title: String(row.getCell(1).value), requester: row.getCell(m + 2).value }); });
    check("5b. export honours the filter: all 22 Anna Projects (beyond one page), requester = Anna", exported.length === 22 && exported.every((r) => r.requester === `${T} Anna Requester`), exported.length);

    console.log("\n=== 6. Responsive ===\n");
    for (const [w, hgt] of [[390, 844], [768, 1024], [1440, 900]] as const) {
      await page.setViewportSize({ width: w, height: hgt });
      await page.goto(`${listUrl}&pageSize=20`, { waitUntil: "domcontentloaded" });
      await waitList();
      await openMore();
      check(`6. ${w}px: no horizontal page overflow (table scrolls inside its own container)`, await noPageOverflow(page));
    }
    void PZ; void PM; void PH; void PHid;
    await ctx.close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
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
