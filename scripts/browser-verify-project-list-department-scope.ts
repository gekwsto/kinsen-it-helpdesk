/**
 * Browser verification — All Projects list decoupled from the header
 * department, the authorized searchable Department filter, and the
 * Department terminology in the header selector (synthetic data only).
 *
 *  1. Regular user in departments A and B: the same Projects (A + B, never C)
 *     under header A and header B; Grid shows the same; Excel export (real
 *     download) contains the same Projects.
 *  2. Department filter: searchable; offers A and B only (not C / the
 *     same-named Dup); choosing B narrows to B; "Any department" restores.
 *  3. A crafted URL with an unauthorized department → "Access denied".
 *  4. Header selector says "Department" / "Switch department" / "Search
 *     departments..."; an Administrator sees "All Departments" and the two
 *     same-named departments disambiguated by Company.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-project-list-department-scope.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import ExcelJS from "exceljs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const PASSWORD = "BvpldsPass123!";
const RUN_ID = Date.now();
const T = `BVPLDS ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function session(browser: Browser, email: string, password: string, workspace: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 }, acceptDownloads: true });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", password);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await ctx.addCookies([{ name: "active_department_id", value: workspace, url: BASE_URL }]);
  return page;
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], companies: [] as string[] };
  const browser = await chromium.launch();
  try {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    const companyA = await prisma.company.create({ data: { name: `${T} Company A`, domain: `bvplds-a-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company A`) } });
    const companyB = await prisma.company.create({ data: { name: `${T} Company B`, domain: `bvplds-b-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company B`) } });
    ids.companies.push(companyA.id, companyB.id);
    const A = await createDepartment({ name: `${T} Alpha`, slug: `bvplds-a-${RUN_ID}`, companyId: companyA.id });
    const B = await createDepartment({ name: `${T} Beta`, slug: `bvplds-b-${RUN_ID}`, companyId: companyA.id });
    const C = await createDepartment({ name: `${T} Gamma`, slug: `bvplds-c-${RUN_ID}` });
    const Dup = await createDepartment({ name: `${T} Alpha`, slug: `bvplds-dup-${RUN_ID}`, companyId: companyB.id });
    ids.depts.push(A.id, B.id, C.id, Dup.id);
    const user = await prisma.user.create({ data: { email: `bvplds-dual-${RUN_ID}@kinsen.gr`, name: `${T} Dual`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
    ids.users.push(user.id);
    for (const [d, primary] of [[A.id, true], [B.id, false]] as const) await membershipFixture.create({ data: { userId: user.id, departmentId: d, role: DepartmentRole.PROJECT_MANAGER, source: MembershipSource.MANUAL, isPrimary: primary, isActive: true } });
    const proj = async (title: string, deptId: string) => { const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: deptId, ownerId: admin.id } }, { workspaces: [deptId] }); ids.projects.push(p.id); return p; };
    const PA = await proj("Project Alpha", A.id);
    const PB = await proj("Project Beta", B.id);
    const PC = await proj("Project Gamma", C.id);
    const PD = await proj("Project Dup", Dup.id);

    const listUrl = (q = "") => `${BASE_URL}/projects?view=list&search=${encodeURIComponent(T)}${q}`;
    const titlesOnPage = async (page: Page) => {
      // The list streams in after "load" — wait for a row (or the empty/denied state).
      await page.locator("main").getByText(new RegExp(`${T} Project|Access denied|No projects`)).first().waitFor({ timeout: 30000 }).catch(() => {});
      const text = await page.locator("main").innerText();
      return { a: text.includes(PA.title), b: text.includes(PB.title), c: text.includes(PC.title), d: text.includes(PD.title) };
    };
    const openFilters = async (page: Page) => {
      if ((await page.locator("#project-filter-belongs-to").count()) === 0) await page.getByRole("button", { name: /more filters/i }).click();
      await page.locator("#project-filter-belongs-to").waitFor({ timeout: 15000 });
    };

    // ═══ 1. Regular user, two departments ═══
    console.log("\n=== 1. Two-department user — header department never scopes the list ===\n");
    const page = await session(browser, user.email, PASSWORD, A.id);
    for (const [label, dept] of [["A", A], ["B", B]] as const) {
      await page.context().addCookies([{ name: "active_department_id", value: dept.id, url: BASE_URL }]);
      await page.goto(listUrl(), { waitUntil: "load" });
      const headerText = await page.locator("header").innerText();
      check(`[header ${label}] header selector shows the ${label} department`, headerText.includes(dept.name));
      const t = await titlesOnPage(page);
      check(`[header ${label}] List: Projects of A and B visible, C and Dup not`, t.a && t.b && !t.c && !t.d, JSON.stringify(t));
      await page.goto(listUrl().replace("view=list", "view=grid"), { waitUntil: "load" });
      const g = await titlesOnPage(page);
      check(`[header ${label}] Grid: the same Projects`, g.a && g.b && !g.c && !g.d, JSON.stringify(g));
      const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), page.getByTestId("export-projects-button").click()]);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load((await import("node:fs")).readFileSync((await download.path())!) as any);
      const titles: string[] = [];
      wb.getWorksheet("Projects")?.eachRow((row, n) => { if (n > 1) titles.push(String(row.getCell(1).value)); });
      check(`[header ${label}] Excel export: exactly the Projects of A and B`, titles.length === 2 && titles.includes(PA.title) && titles.includes(PB.title), JSON.stringify(titles));
    }

    // ═══ 2. Department filter ═══
    console.log("\n=== 2. Department filter ===\n");
    await page.goto(listUrl(), { waitUntil: "load" });
    await openFilters(page);
    await page.locator("#project-filter-belongs-to").click();
    const dropdown = page.getByTestId("filter-belongs-to");
    const optionTexts = (await dropdown.getByRole("option").allInnerTexts()).map((s) => s.trim());
    const fixtureOptions = optionTexts.filter((s) => s.includes(T));
    check("Options start with 'Any department'", optionTexts[0] === "Any department", JSON.stringify(optionTexts.slice(0, 3)));
    check("Options = the user's departments A and B only (no C, no same-named Dup)", fixtureOptions.length === 2 && fixtureOptions.includes(A.name) && fixtureOptions.includes(B.name), JSON.stringify(fixtureOptions));
    await dropdown.locator('input[placeholder="Search departments…"]').fill("Beta");
    const searched = (await dropdown.getByRole("option").allInnerTexts()).map((s) => s.trim());
    // The current selection ("Any department") always stays pinned on top (existing combobox behaviour).
    const searchedDepts = searched.filter((x) => x !== "Any department");
    check("Searchable: typing 'Beta' leaves only B among the departments", searchedDepts.length === 1 && searchedDepts[0] === B.name, JSON.stringify(searched));
    await Promise.all([page.waitForURL((u) => u.searchParams.get("belongsToDepartmentId") === B.id, { timeout: 15000 }), dropdown.getByRole("option", { name: B.name }).click()]);
    await page.waitForLoadState("load");
    await page.waitForTimeout(500);
    let t = await titlesOnPage(page);
    check("Selecting B narrows to B's Project", !t.a && t.b && !t.c, JSON.stringify(t));
    await openFilters(page);
    await page.locator("#project-filter-belongs-to").click();
    await Promise.all([page.waitForURL((u) => !u.searchParams.has("belongsToDepartmentId"), { timeout: 15000 }), page.getByTestId("filter-belongs-to").getByRole("option", { name: "Any department" }).click()]);
    await page.waitForTimeout(500);
    t = await titlesOnPage(page);
    check("'Any department' restores the combined results", t.a && t.b && !t.c, JSON.stringify(t));

    // ═══ 3. Crafted URL ═══
    console.log("\n=== 3. Unauthorized department ids in the URL ===\n");
    for (const [label, q] of [["Department", `&belongsToDepartmentId=${C.id}`], ["Implemented by", `&departmentId=${C.id}`]] as const) {
      await page.goto(listUrl(q), { waitUntil: "load" });
      await page.locator("main").getByText("Access denied").first().waitFor({ timeout: 30000 }).catch(() => {});
      const body = await page.locator("main").innerText();
      check(`${label} = unauthorized C → Access denied, no Project titles`, body.includes("Access denied") && !body.includes(PC.title) && !body.includes(PA.title));
    }

    // ═══ 4. Terminology ═══
    console.log("\n=== 4. Header terminology ===\n");
    await page.goto(listUrl(), { waitUntil: "load" });
    const trigger = page.locator("header button", { has: page.locator("text=Department") }).first();
    check("Header badge label reads 'Department'", (await trigger.count()) === 1 && !(await page.locator("header").innerText()).includes("Workspace"));
    await trigger.click();
    await page.waitForSelector('input[placeholder="Search departments..."]', { timeout: 10000 });
    const menu = await page.getByRole("menu").innerText();
    check("Selector menu reads 'Switch department' (no 'workspace')", /switch department/i.test(menu) && !/workspace/i.test(menu), menu.slice(0, 120));
    await page.keyboard.press("Escape");

    const adminPage = await session(browser, ADMIN_EMAIL, ADMIN_PASSWORD, "ALL");
    await adminPage.goto(listUrl(), { waitUntil: "load" });
    check("Administrator: header shows 'All Departments'", (await adminPage.locator("header").innerText()).includes("All Departments"));
    const at = await titlesOnPage(adminPage);
    check("Administrator: every department's Projects", at.a && at.b && at.c && at.d, JSON.stringify(at));
    await openFilters(adminPage);
    await adminPage.locator("#project-filter-belongs-to").click();
    const adminOpts = (await adminPage.getByTestId("filter-belongs-to").getByRole("option").allInnerTexts()).map((s) => s.trim()).filter((s) => s.includes(T));
    check("Administrator: same-named departments disambiguated by Company", adminOpts.includes(`${A.name} · ${companyA.name}`) && adminOpts.includes(`${Dup.name} · ${companyB.name}`), JSON.stringify(adminOpts));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
