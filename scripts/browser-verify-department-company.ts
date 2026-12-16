/**
 * Real browser verification (Playwright, against a running server) of the
 * Company field on Administration → Departments → <department> → Settings
 * (/admin/departments/[id]) and on the Create Department dialog:
 *   - field order Name, Slug, Description, Company, Business Unit, then the
 *     rest unchanged; current effective Company preselected;
 *   - Business Unit list filtered by the selected Company, incompatible
 *     Business Unit cleared on Company change, Business Unit optional;
 *   - cross-company confirmation dialog, existing Save Changes button;
 *   - Department ID unchanged; desktop/mobile, light/dark; no console errors.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-department-company.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/department-company/ — scripts/browser-artifacts.ts).
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Browser, type Page, type ConsoleMessage } from "playwright";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("department-company");
const RUN = Date.now();
const T = `BVDC${RUN}`;
const PASSWORD = "BvDeptCo!2345";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

function capture(page: Page, errors: string[]) {
  page.on("console", (m: ConsoleMessage) => { if (m.type() === "error") errors.push(`[console] ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
}

async function login(browser: Browser, email: string, opts: { colorScheme?: "light" | "dark"; viewport?: { width: number; height: number } } = {}) {
  const context = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 900 }, colorScheme: opts.colorScheme ?? "light" });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.waitForLoadState("load");
  return { context, page };
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { users: [] as string[], depts: [] as string[], bus: [] as string[], companies: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    // ── Fixtures ──
    const mkCompany = async (label: string) => {
      const name = `${T} ${label} Co`;
      const c = await prisma.company.create({ data: { name, normalizedName: normalizeCompanyName(name) } });
      ids.companies.push(c.id);
      return c;
    };
    const alpha = await mkCompany("Alpha");
    const beta = await mkCompany("Beta");
    const mkBu = async (label: string, companyId: string) => {
      const bu = await prisma.businessUnit.create({ data: { name: `${T} BU ${label}`, companyId } });
      ids.bus.push(bu.id);
      return bu;
    };
    const buA1 = await mkBu("A1", alpha.id);
    const buA2 = await mkBu("A2", alpha.id);
    const buB1 = await mkBu("B1", beta.id);
    const dept = await createDepartment({ name: `${T} Facilities`, businessUnitId: buA1.id });
    ids.depts.push(dept.id);
    const admin = await prisma.user.create({
      data: { email: `bvdc-admin-${RUN}@kinsen.gr`, name: `${T} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) },
    });
    ids.users.push(admin.id);

    // ══════════ S. Department Settings ══════════
    console.log("\n=== S. Department Settings form ===\n");
    const { context, page } = await login(browser, admin.email);
    capture(page, errors);
    await page.goto(`${BASE_URL}/admin/departments/${dept.id}`);
    const card = page.locator("div.rounded-lg, div[class*='rounded']").filter({ has: page.getByText("Settings", { exact: true }) }).filter({ has: page.getByRole("button", { name: "Save Changes" }) }).last();
    await card.waitFor({ timeout: 60000 });
    const labels = (await card.locator("label").allInnerTexts()).map((s) => s.trim());
    check("S1. Field order: Name, Slug, Description, Company, Business Unit", JSON.stringify(labels) === JSON.stringify(["Name", "Slug", "Description", "Company", "Business Unit"]), JSON.stringify(labels));
    const cardText = await card.innerText();
    check("S2. Remaining settings unchanged after Business Unit (Active, then Save Changes)", cardText.indexOf("Business Unit") < cardText.indexOf("Active") && cardText.indexOf("Active") < cardText.indexOf("Save Changes"));
    const companySelect = page.getByTestId("department-company-select");
    const buSelect = page.getByTestId("department-business-unit-select");
    check("S3. Company preselected with the current effective company (via its Business Unit)", (await companySelect.innerText()).includes(`${T} Alpha Co`), await companySelect.innerText());
    check("S4. Business Unit preselected", (await buSelect.innerText()).includes(`${T} BU A1`));
    await page.screenshot({ path: path.join(SHOTS, "S-settings-desktop-light.png"), fullPage: true });

    await buSelect.click();
    const buOptions = page.locator("div.absolute.z-50 button");
    const optionTexts = await buOptions.allInnerTexts();
    check("S5. Business Unit list shows only the selected company's units (plus 'No business unit')",
      optionTexts.length === 3 && optionTexts[0].includes("No business unit") && optionTexts.slice(1).every((t) => t.includes(`${T} Alpha Co`)), JSON.stringify(optionTexts));
    await buSelect.click(); // close

    await companySelect.click();
    await page.getByRole("option", { name: `${T} Beta Co` }).click();
    check("S6. Changing the company clears the incompatible Business Unit", (await buSelect.innerText()).includes("No business unit"), await buSelect.innerText());
    check("S7. Cross-company hint shown under Company", await page.getByText("This moves the department to a different company.").isVisible());
    await buSelect.click();
    const betaOptions = await buOptions.allInnerTexts();
    check("S8. Business Unit list now filtered to the new company", betaOptions.length === 2 && betaOptions[1].includes(`${T} BU B1`) && betaOptions[1].includes(`${T} Beta Co`), JSON.stringify(betaOptions));
    await buOptions.filter({ hasText: `${T} BU B1` }).click();
    await page.screenshot({ path: path.join(SHOTS, "S-settings-changed.png"), fullPage: true });

    await page.getByRole("button", { name: "Save Changes" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const dialogText = await dialog.innerText();
    check("S9. Saving a cross-company move asks for confirmation", dialogText.includes("Move department to a different company?") && dialogText.includes(`${T} Alpha Co`) && dialogText.includes(`${T} Beta Co`), dialogText);
    await page.screenshot({ path: path.join(SHOTS, "S-confirm-dialog.png") });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    check("S10. Cancel leaves the department where it was", (await prisma.department.findUnique({ where: { id: dept.id } }))?.businessUnitId === buA1.id);
    await page.getByRole("button", { name: "Save Changes" }).click();
    await dialog.getByRole("button", { name: "Confirm Move" }).click();
    await page.getByText("Department updated").waitFor({ timeout: 20000 });
    let row = await prisma.department.findUnique({ where: { id: dept.id } });
    check("S11. Confirmed move saved: Business Unit B1 (company Beta), same Department ID", row?.id === dept.id && row?.businessUnitId === buB1.id);

    await page.reload();
    await companySelect.waitFor();
    check("S12. After reload the Company shows Beta and the Business Unit B1", (await companySelect.innerText()).includes(`${T} Beta Co`) && (await buSelect.innerText()).includes(`${T} BU B1`));

    await buSelect.click();
    await buOptions.filter({ hasText: "No business unit" }).click();
    await page.getByRole("button", { name: "Save Changes" }).click();
    await page.getByText("Department updated").waitFor({ timeout: 20000 });
    check("S13. Same-company change needs no confirmation dialog", !(await dialog.isVisible()));
    row = await prisma.department.findUnique({ where: { id: dept.id } });
    check("S14. Business Unit optional: cleared -> directly under company Beta", row?.businessUnitId === null && row?.companyId === beta.id);
    await page.reload();
    await companySelect.waitFor();
    check("S15. Direct placement: Company preselected from the direct company", (await companySelect.innerText()).includes(`${T} Beta Co`) && (await buSelect.innerText()).includes("No business unit"));

    // Move back to Alpha directly (no BU) — confirmation mentions direct placement.
    await companySelect.click();
    await page.getByRole("option", { name: `${T} Alpha Co` }).click();
    await page.getByRole("button", { name: "Save Changes" }).click();
    await dialog.waitFor();
    check("S16. Confirmation describes a direct placement and the Microsoft sync consequence", (await dialog.innerText()).includes("directly under the company") && (await dialog.innerText()).includes("Microsoft Directory Sync") && (await dialog.innerText()).includes("keep their placement and memberships") && !/removed from/i.test(await dialog.innerText()));
    await dialog.getByRole("button", { name: "Confirm Move" }).click();
    await page.getByText("Department updated").waitFor({ timeout: 20000 });
    row = await prisma.department.findUnique({ where: { id: dept.id } });
    check("S17. Moved directly under Alpha", row?.companyId === alpha.id && row?.businessUnitId === null);
    await context.close();

    // Mobile + dark: no horizontal overflow, controls reachable.
    const mobile = await login(browser, admin.email, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
    capture(mobile.page, errors);
    await mobile.page.goto(`${BASE_URL}/admin/departments/${dept.id}`);
    await mobile.page.getByTestId("department-company-select").waitFor({ timeout: 60000 });
    const overflow = await mobile.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check("S18. Mobile (390px, dark): no horizontal overflow", overflow <= 0, String(overflow));
    const cBox = await mobile.page.getByTestId("department-company-select").boundingBox();
    const bBox = await mobile.page.getByTestId("department-business-unit-select").boundingBox();
    check("S19. Mobile: Company sits directly above Business Unit, both within the viewport", !!cBox && !!bBox && cBox.y < bBox.y && cBox.x + cBox.width <= 390 && bBox.x + bBox.width <= 390);
    await mobile.page.screenshot({ path: path.join(SHOTS, "S-settings-mobile-dark.png"), fullPage: true });
    await mobile.context.close();

    // ══════════ C. Create Department dialog ══════════
    console.log("\n=== C. Create Department dialog ===\n");
    const c = await login(browser, admin.email);
    capture(c.page, errors);
    await c.page.goto(`${BASE_URL}/admin/departments`);
    await c.page.getByRole("button", { name: "Add Department" }).click();
    const createDialog = c.page.getByRole("dialog");
    await createDialog.waitFor();
    const createLabels = (await createDialog.locator("label").allInnerTexts()).map((s) => s.trim());
    check("C1. Create form fields: Name, Description, Company, Business Unit", JSON.stringify(createLabels) === JSON.stringify(["Name", "Description (optional)", "Company", "Business Unit (optional)"]), JSON.stringify(createLabels));
    await createDialog.locator("input").first().fill(`${T} Created`);
    const createButton = createDialog.getByRole("button", { name: "Create Department" });
    check("C1b. Company is required: Create Department stays disabled with a name but no company", await createButton.isDisabled());
    await c.page.getByTestId("create-department-company-select").click();
    await c.page.getByRole("option", { name: `${T} Alpha Co` }).click();
    await c.page.getByTestId("create-department-business-unit-select").click();
    const createOptions = await c.page.locator("div.absolute.z-50 button").allInnerTexts();
    check("C2. Create form Business Unit list filtered by the selected company", createOptions.length === 3 && createOptions.slice(1).every((t) => t.includes(`${T} Alpha Co`)), JSON.stringify(createOptions));
    check("C2b. Create Department enabled once a company is selected (Business Unit still optional)", await createButton.isEnabled());
    await c.page.locator("div.absolute.z-50 button").filter({ hasText: `${T} BU A2` }).click();
    await c.page.screenshot({ path: path.join(SHOTS, "C-create-dialog.png") });
    await createDialog.getByRole("button", { name: "Create Department" }).click();
    await c.page.getByText("Department created").waitFor({ timeout: 20000 });
    const created = await prisma.department.findFirst({ where: { name: `${T} Created` } });
    if (created) ids.depts.push(created.id);
    check("C3. Department created under the selected Business Unit", created?.businessUnitId === buA2.id);
    const newRowLink = c.page.getByRole("link", { name: `${T} Created`, exact: true });
    await newRowLink.waitFor({ timeout: 20000 }).catch(() => undefined);
    check("C4. New row appears in the list without a crash", (await newRowLink.count()) === 1 && (await newRowLink.isVisible()), `links=${await newRowLink.count()} dialogOpen=${await createDialog.isVisible()}`);
    await c.page.screenshot({ path: path.join(SHOTS, "C-after-create.png"), fullPage: true });
    await c.context.close();

    check("Z. No console or page errors", errors.length === 0, errors.slice(0, 5).join(" | "));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } });
      await prisma.department.deleteMany({ where: { id: { in: ids.depts } } });
      await prisma.businessUnit.deleteMany({ where: { id: { in: ids.bus } } });
      await prisma.company.deleteMany({ where: { id: { in: ids.companies } } });
      await prisma.session.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
      const left = await prisma.department.count({ where: { name: { contains: T } } }) + (await prisma.company.count({ where: { name: { contains: T } } }));
      check("Cleanup: no fixtures left", left === 0, String(left));
    } catch (err) {
      console.error("Cleanup failed:", err instanceof Error ? err.message : err);
      failed++;
    }
    await browser.close();
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
