/**
 * Real browser verification (Playwright) of:
 *   - Organization -> SQLGeneral Users -> "SQLGeneral Department Mappings"
 *     (list, approved vs unmapped, search/filters, Company names, stable
 *     IDs, approval dialog: confirmation, Cancel, validation error,
 *     success + refresh, source-outage state, unauthorized access);
 *   - Department Settings (/admin/departments/[id]) SQLGeneral placement
 *     guidance (unmapped: warning + link / unauthorized note, placement
 *     controls disabled, other settings editable; mapped: info, Company
 *     changeable, Business Unit prohibited; ordinary: unchanged), the link
 *     round trip, approval recognized after reload, forged request 409;
 *   - desktop/mobile, light/dark, no console errors.
 *
 * The server MUST run with the SQLGeneral mock (never the real service):
 *   SQLGENERAL_MOCK_DEPARTMENTS_FILE=<file> SQLGENERAL_API_BASE_URL=https://sqlgeneral-mock.invalid \
 *   SQLGENERAL_TENANT_ID=mock-tenant SQLGENERAL_CLIENT_ID=mock-client SQLGENERAL_CLIENT_SECRET=mock-secret-value \
 *   SQLGENERAL_SCOPE=api://mock/.default SQLGENERAL_SYNC_ENABLED=false \
 *   NODE_OPTIONS="--require ./scripts/browser-sqlgeneral-mock-preload.cjs" npx next start -p 3001
 * Usage: SQLGENERAL_MOCK_DEPARTMENTS_FILE=<same file> BASE_URL=http://localhost:3001 \
 *          node --env-file=.env --import tsx scripts/browser-verify-sqlgeneral-department-mappings.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/sqlgeneral-department-mappings/ — scripts/browser-artifacts.ts).
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Browser, type Page, type ConsoleMessage } from "playwright";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource, OrganizationNodeSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("sqlgeneral-department-mappings");
const MOCK_FILE = process.env.SQLGENERAL_MOCK_DEPARTMENTS_FILE;
const RUN = Date.now();
const T = `BVSM${RUN}`;
const PASSWORD = "BvSqlMap!2345";
const LOCKED_TEXT = "An approved SQLGeneral Department mapping is required before changing this department's organizational placement.";
const MAPPED_TEXT = "This department has an approved SQLGeneral mapping and can be moved to another company. It must remain directly under a company to preserve synchronization compatibility.";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
// Browser-logged failed requests, by URL — so the one deliberately provoked
// failure (G16's refused approval, 409) can be told apart from anything else.
const failedResponses: string[] = [];
// Every GET /api/admin/organization/sync/status response seen, by user tag.
const syncStatusResponses: string[] = [];
let currentTag = "";
function capture(page: Page, errors: string[]) {
  page.on("console", (m: ConsoleMessage) => { if (m.type() === "error") errors.push(`[console] ${m.text()} @ ${m.location().url}`); });
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
  page.on("response", (r) => {
    if (r.status() >= 400 && r.request().resourceType() !== "document") failedResponses.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
    if (new URL(r.url()).pathname === "/api/admin/organization/sync/status") syncStatusResponses.push(`${currentTag}:${r.status()}`);
  });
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
  if (!MOCK_FILE) throw new Error("SQLGENERAL_MOCK_DEPARTMENTS_FILE must be set (same file as the mocked server).");
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { users: [] as string[], depts: [] as string[], bus: [] as string[], companies: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    // ── Fixtures ──
    const admin = await prisma.user.create({ data: { email: `bvsm-admin-${RUN}@kinsen.gr`, name: `${T} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
    ids.users.push(admin.id);
    const mkCompany = async (label: string, sgId: string) => {
      const name = `${T} ${label} Co`;
      const c = await prisma.company.create({ data: { name, normalizedName: normalizeCompanyName(name), importSource: OrganizationNodeSource.SQLGENERAL } });
      ids.companies.push(c.id);
      await prisma.sqlGeneralCompanyMapping.create({ data: { sqlGeneralCompanyId: `${sgId}-${RUN}`, companyId: c.id, approvedById: admin.id } });
      return c;
    };
    const alpha = await mkCompany("Alpha", "bvsm-coA");
    const beta = await mkCompany("Beta", "bvsm-coB");
    const buA1 = await prisma.businessUnit.create({ data: { name: `${T} BU A1`, companyId: alpha.id } });
    const buB1 = await prisma.businessUnit.create({ data: { name: `${T} BU B1`, companyId: beta.id } });
    ids.bus.push(buA1.id, buB1.id);
    const mkDept = async (label: string, sqlGeneral: boolean) => {
      const d = await createDepartment({ name: `${T} ${label}`, companyId: alpha.id });
      ids.depts.push(d.id);
      if (sqlGeneral) await prisma.department.update({ where: { id: d.id }, data: { importSource: OrganizationNodeSource.SQLGENERAL } });
      return d;
    };
    const dLocked = await mkDept("Logistics", true);
    const dMapped = await mkDept("Finance", true);
    const dLocked2 = await mkDept("Warehouse", true);
    const dOrdinary = await mkDept("Marketing", false);
    const SRC = { log: `bvsm-hr-log-${RUN}`, fin: `bvsm-hr-fin-${RUN}`, wh: `bvsm-hr-wh-${RUN}`, spare: `bvsm-hr-spare-${RUN}` };
    const SOURCE_COMPANY = `${T} HR Source`;
    const raw = (Id: string, Description: string) => ({ Id, Description, IsActive: true, ParentDepartmentId: null, Country: "GR", Company: SOURCE_COMPANY, CompanyShortname: "BVSM", CreationDate: null, UpdateTimestamp: null });
    const sources = [raw(SRC.log, `${T} Logistics`), raw(SRC.fin, `${T} Finance`), raw(SRC.wh, `${T} Warehouse`), raw(SRC.spare, `${T} Spare`)];
    fs.writeFileSync(MOCK_FILE, JSON.stringify(sources));
    await prisma.sqlGeneralDepartmentMapping.create({ data: { sqlGeneralDepartmentId: SRC.fin, departmentId: dMapped.id, approvedById: admin.id } });

    // A user who may move departments (department.update + businessUnit.update)
    // and administers dLocked2, but has NO organization.sqlgeneralSync.
    const perms = await prisma.permission.findMany({ where: { key: { in: ["department.update", "businessUnit.update"] } } });
    if (perms.length !== 2) throw new Error("Seeded permission rows missing.");
    const role = await prisma.customRole.create({ data: { key: `bvsm-mover-${RUN}`, name: `${T} Mover`, scope: RoleScope.GLOBAL } });
    ids.roleKeys.push(role.key);
    await prisma.rolePermission.createMany({ data: perms.map((p) => ({ roleKey: role.key, permissionId: p.id })) });
    const mover = await prisma.user.create({ data: { email: `bvsm-mover-${RUN}@kinsen.gr`, name: `${T} mover`, role: Role.USER, customRoleId: role.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
    ids.users.push(mover.id);
    await membershipFixture.create({ data: { userId: mover.id, departmentId: dLocked2.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isActive: true } });

    const rowOf = (page: Page, src: string) => page.locator(`[data-mapping-source-id="${src}"]`);
    const fixtureRows = (page: Page) => page.locator(`[data-mapping-source-id*="${RUN}"]`);
    const goMappings = async (page: Page, query = "") => {
      await page.goto(`${BASE_URL}/organization?tab=sqlgeneral-users${query}`);
      await page.getByTestId("sqlgeneral-department-mappings").waitFor({ timeout: 60000 });
      await page.getByTestId("mapping-counts").waitFor({ timeout: 60000 });
    };
    const settingsCard = (page: Page) => page.locator("div[class*='rounded']").filter({ has: page.getByText("Settings", { exact: true }) }).filter({ has: page.getByRole("button", { name: "Save Changes" }) }).last();

    // ══════════ G. Mapping list (admin, desktop, light) ══════════
    console.log("\n=== G. SQLGeneral Department Mappings list ===\n");
    const a = await login(browser, admin.email);
    capture(a.page, errors);
    const page = a.page;
    currentTag = "admin";
    const [adminStatus] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/admin/organization/sync/status", { timeout: 60000 }),
      goMappings(page),
    ]);
    check("G0. Authorized admin still receives the organization sync status (200)", adminStatus.status() === 200);
    check("G1. Section shown inside Organization -> SQLGeneral Users", await page.getByText("SQLGeneral Department Mappings").first().isVisible());
    const finRow = rowOf(page, SRC.fin);
    const finText = await finRow.innerText();
    check("G2. Approved mapping row: status, target department, target Company, approver", (await finRow.getAttribute("data-mapping-status")) === "approved" && finText.includes(`${T} Finance`) && finText.includes(`${T} Alpha Co`) && finText.includes(`${T} admin`), finText);
    const logRow = rowOf(page, SRC.log);
    check("G3. Unmapped source distinguishable (status + 'No approved mapping')", (await logRow.getAttribute("data-mapping-status")) === "unmapped" && (await logRow.innerText()).includes("No approved mapping"));
    check("G4. Source identifier and source Company visible", (await logRow.innerText()).includes(SRC.log) && (await logRow.innerText()).includes(SOURCE_COMPANY));
    await page.screenshot({ path: path.join(SHOTS, "G-mappings-desktop-light.png"), fullPage: true });

    await page.getByTestId("mapping-search").fill(`${T} Spare`);
    check("G5. Search by source name narrows to the matching row", (await fixtureRows(page).count()) === 1 && (await rowOf(page, SRC.spare).count()) === 1);
    await page.getByTestId("mapping-search").fill(`${T} Finance`);
    check("G6. Search by target department name finds the approved mapping", (await rowOf(page, SRC.fin).count()) === 1);
    await page.getByTestId("mapping-search").fill(T);
    await page.getByTestId("mapping-status-filter").click();
    await page.getByRole("option", { name: "Approved", exact: true }).click();
    const approvedOnly = await fixtureRows(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-mapping-status")));
    check("G7. Status filter 'Approved' shows only approved rows", approvedOnly.length === 1 && approvedOnly[0] === "approved", JSON.stringify(approvedOnly));
    await page.getByTestId("mapping-status-filter").click();
    await page.getByRole("option", { name: "No approved mapping" }).click();
    const unmappedOnly = await fixtureRows(page).evaluateAll((els) => els.map((e) => e.getAttribute("data-mapping-status")));
    check("G8. Status filter 'No approved mapping' shows only unmapped rows", unmappedOnly.length === 3 && unmappedOnly.every((s) => s === "unmapped"), JSON.stringify(unmappedOnly));
    await page.getByTestId("mapping-status-filter").click();
    await page.getByRole("option", { name: "All statuses" }).click();
    await page.getByTestId("mapping-company-filter").click();
    await page.getByRole("option", { name: `${T} Alpha Co` }).click();
    check("G9. Company filter (target Company Alpha) shows the mapping targeting Alpha only", (await fixtureRows(page).count()) === 1 && (await rowOf(page, SRC.fin).count()) === 1);
    await page.getByTestId("mapping-company-filter").click();
    await page.getByRole("option", { name: SOURCE_COMPANY }).click();
    check("G10. Company filter (source Company) shows every source row", (await fixtureRows(page).count()) === 4);
    await page.getByTestId("mapping-company-filter").click();
    await page.getByRole("option", { name: "All companies" }).click();

    // Approval dialog: Cancel, stable IDs, validation error.
    await rowOf(page, SRC.spare).getByTestId("mapping-row-approve").click();
    const dlg = page.getByTestId("mapping-approve-dialog");
    await dlg.waitFor();
    check("G11. Dialog preselects the row's source by its SQLGeneral ID and shows its Company", (await page.getByTestId("mapping-source-picker").getAttribute("data-selected-id")) === SRC.spare && (await page.getByTestId("mapping-source-company").innerText()).includes(SOURCE_COMPANY));
    await page.getByTestId("mapping-target-picker").click();
    const targetOptions = page.getByTestId("mapping-target-picker-options").locator("[role=option]");
    const optionIds = await targetOptions.evaluateAll((els) => els.map((e) => e.getAttribute("data-option-id")));
    const lockedOption = page.getByTestId("mapping-target-picker-options").locator(`[data-option-id="${dLocked.id}"]`);
    check("G12. Target options keyed by Department ID and Company-qualified", optionIds.includes(dLocked.id) && optionIds.includes(dOrdinary.id) && (await lockedOption.innerText()).includes(`${T} Alpha Co`), JSON.stringify(optionIds.filter((i) => ids.depts.includes(i!))));
    await page.getByTestId("mapping-target-picker-options").locator("input").fill(`${T} Fin`);
    await page.getByTestId("mapping-target-picker-options").locator(`[data-option-id="${dMapped.id}"]`).click();
    check("G13. Approve Mapping disabled until the confirmation is ticked", await page.getByTestId("mapping-approve-submit").isDisabled());
    await page.getByTestId("mapping-confirm-checkbox").check();
    check("G14. Confirmation explains future synchronization resolution", /Future SQLGeneral synchronization will resolve/i.test(await page.getByTestId("mapping-confirmation").innerText()));
    await page.screenshot({ path: path.join(SHOTS, "G-approve-dialog.png") });
    await dlg.getByRole("button", { name: "Cancel" }).click();
    check("G15. Cancel creates nothing", (await prisma.sqlGeneralDepartmentMapping.count({ where: { sqlGeneralDepartmentId: SRC.spare } })) === 0);
    await rowOf(page, SRC.spare).getByTestId("mapping-row-approve").click();
    await page.getByTestId("mapping-target-picker").click();
    await page.getByTestId("mapping-target-picker-options").locator(`[data-option-id="${dMapped.id}"]`).click();
    await page.getByTestId("mapping-confirm-checkbox").check();
    await page.getByTestId("mapping-approve-submit").click();
    await page.getByTestId("mapping-approve-error").waitFor({ timeout: 20000 });
    check("G16. Backend validation error shown (many-to-one refused), nothing written", /many-to-one/i.test(await page.getByTestId("mapping-approve-error").innerText()) && (await prisma.sqlGeneralDepartmentMapping.count({ where: { sqlGeneralDepartmentId: SRC.spare } })) === 0);
    await page.screenshot({ path: path.join(SHOTS, "G-approve-error.png") });
    await dlg.getByRole("button", { name: "Cancel" }).click();

    // ══════════ S. Department Settings guidance ══════════
    console.log("\n=== S. Department Settings SQLGeneral guidance ===\n");
    await page.goto(`${BASE_URL}/admin/departments/${dLocked.id}`);
    const locked = page.getByTestId("sqlgeneral-placement-locked");
    await locked.waitFor({ timeout: 60000 });
    const lockedText = await locked.innerText();
    check("S1. Unmapped SQLGeneral department: 'SQLGeneral managed department' warning with the exact text", lockedText.includes("SQLGeneral managed department") && lockedText.includes(LOCKED_TEXT), lockedText);
    check("S2. Authorized admin sees 'Manage SQLGeneral Department Mappings'", await page.getByTestId("sqlgeneral-mappings-link").isVisible());
    check("S3. Company and Business Unit placement controls are disabled", (await page.getByTestId("department-company-select").isDisabled()) && (await page.getByTestId("department-business-unit-select").isDisabled()));
    const labels = (await settingsCard(page).locator("label").allInnerTexts()).map((s) => s.trim());
    check("S4. Field order unchanged: Name, Slug, Description, Company, Business Unit", JSON.stringify(labels) === JSON.stringify(["Name", "Slug", "Description", "Company", "Business Unit"]), JSON.stringify(labels));
    await page.screenshot({ path: path.join(SHOTS, "S-settings-locked-light.png"), fullPage: true });
    await settingsCard(page).locator("textarea").first().fill("edited while SQLGeneral-locked");
    await page.getByRole("button", { name: "Save Changes" }).click();
    await page.getByText("Department updated").waitFor({ timeout: 20000 });
    check("S5. Unrelated settings still editable (description saved, placement unchanged)", (await prisma.department.findUnique({ where: { id: dLocked.id } }))?.description === "edited while SQLGeneral-locked" && (await prisma.department.findUnique({ where: { id: dLocked.id } }))?.companyId === alpha.id);
    const forged = await page.request.patch(`${BASE_URL}/api/admin/departments/${dLocked.id}`, { data: { companyId: beta.id } });
    check("S6. Forged company change on the unmapped department: 409 sync_managed_department", forged.status() === 409 && (await forged.json()).code === "sync_managed_department");

    await page.goto(`${BASE_URL}/admin/departments/${dMapped.id}`);
    const mapped = page.getByTestId("sqlgeneral-placement-direct-only");
    await mapped.waitFor({ timeout: 60000 });
    check("S7. Mapped SQLGeneral department: exact informational message, no mapping link", (await mapped.innerText()).includes(MAPPED_TEXT) && (await page.getByTestId("sqlgeneral-mappings-link").count()) === 0);
    check("S8. Company selectable for the mapped department", await page.getByTestId("department-company-select").isEnabled());
    await page.getByTestId("department-company-select").click();
    await page.getByRole("option", { name: `${T} Beta Co` }).click();
    await page.getByTestId("department-business-unit-select").click();
    const buOpts = await page.locator("div.absolute.z-50 button").allInnerTexts();
    check("S9. Business Unit cannot be selected for a SQLGeneral department (only 'No business unit')", buOpts.length === 1 && buOpts[0].includes("No business unit"), JSON.stringify(buOpts));
    await page.getByTestId("department-business-unit-select").click();
    await page.screenshot({ path: path.join(SHOTS, "S-settings-mapped.png"), fullPage: true });
    const forgedBu = await page.request.patch(`${BASE_URL}/api/admin/departments/${dMapped.id}`, { data: { businessUnitId: buB1.id } });
    check("S10. Forged Business Unit placement on the mapped department: 409 sync_managed_department_business_unit", forgedBu.status() === 409 && (await forgedBu.json()).code === "sync_managed_department_business_unit");

    await page.goto(`${BASE_URL}/admin/departments/${dOrdinary.id}`);
    await page.getByTestId("department-company-select").waitFor({ timeout: 60000 });
    check("S11. Ordinary department: no SQLGeneral guidance", (await page.getByTestId("sqlgeneral-placement-locked").count()) === 0 && (await page.getByTestId("sqlgeneral-placement-direct-only").count()) === 0);
    await page.getByTestId("department-business-unit-select").click();
    const ordOpts = await page.locator("div.absolute.z-50 button").allInnerTexts();
    check("S12. Ordinary department keeps the unrestricted Business Unit list", ordOpts.length === 2 && ordOpts[1].includes(`${T} BU A1`), JSON.stringify(ordOpts));
    await page.getByTestId("department-business-unit-select").click();

    // ══════════ L. Link round trip, approval, then Company change ══════════
    console.log("\n=== L. Mapping link -> approve -> change Company ===\n");
    await page.goto(`${BASE_URL}/admin/departments/${dLocked.id}`);
    await page.getByTestId("sqlgeneral-mappings-link").click();
    await page.waitForURL((u) => u.pathname === "/organization", { timeout: 60000 });
    await page.getByTestId("mapping-counts").waitFor({ timeout: 60000 });
    const url = new URL(page.url());
    check("L1. Link opens Organization -> SQLGeneral Users prefiltered by the department ID", url.searchParams.get("tab") === "sqlgeneral-users" && url.searchParams.get("departmentId") === dLocked.id && url.hash === "#sqlgeneral-department-mappings");
    check("L2. Focus shows the department and only its matching source", (await page.getByTestId("mapping-focus").innerText()).includes(`${T} Logistics`) && (await fixtureRows(page).count()) === 1 && (await rowOf(page, SRC.log).count()) === 1);
    await rowOf(page, SRC.log).getByTestId("mapping-row-approve").click();
    await page.getByTestId("mapping-approve-dialog").waitFor();
    check("L3. Target preselected to the focused department by ID", (await page.getByTestId("mapping-target-picker").getAttribute("data-selected-id")) === dLocked.id && (await page.getByTestId("mapping-target-company").innerText()).includes(`${T} Alpha Co`));
    await page.getByTestId("mapping-confirm-checkbox").check();
    // Watch the source picker until the dialog is gone: it must never fall
    // back to its "Select a SQLGeneral department" placeholder while closing.
    // Plain script string: tsx would otherwise inject its __name helper
    // into a named function, which doesn't exist in the page.
    await page.evaluate(`(() => {
      window.__pickerBlanked = false;
      window.__pickerObserver = new MutationObserver(() => {
        const picker = document.querySelector('[data-testid="mapping-source-picker"]');
        if (picker && (picker.textContent || "").includes("Select a SQLGeneral department")) window.__pickerBlanked = true;
      });
      window.__pickerObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    })()`);
    await page.getByTestId("mapping-approve-submit").click();
    await page.getByText("SQLGeneral Department mapping approved").waitFor({ timeout: 20000 });
    await page.getByTestId("mapping-approve-dialog").waitFor({ state: "detached", timeout: 20000 });
    const blanked = await page.evaluate(`(() => { window.__pickerObserver.disconnect(); return window.__pickerBlanked === true; })()`);
    check("L3b. Source picker keeps the approved source while the dialog closes (no 'Select…' flicker)", !blanked);
    await rowOf(page, SRC.log).and(page.locator('[data-mapping-status="approved"]')).waitFor({ timeout: 20000 });
    const created = await prisma.sqlGeneralDepartmentMapping.findMany({ where: { sqlGeneralDepartmentId: SRC.log } });
    check("L4. Approval persisted (one row, right target, approver) and the list refreshed to Approved", created.length === 1 && created[0].departmentId === dLocked.id && created[0].approvedById === admin.id);
    await page.screenshot({ path: path.join(SHOTS, "L-after-approval.png"), fullPage: true });

    await page.goto(`${BASE_URL}/admin/departments/${dLocked.id}`);
    await page.getByTestId("sqlgeneral-placement-direct-only").waitFor({ timeout: 60000 });
    check("L5. After reload the Settings page recognizes the approval (direct-only message, Company enabled)", await page.getByTestId("department-company-select").isEnabled());
    await page.getByTestId("department-company-select").click();
    await page.getByRole("option", { name: `${T} Beta Co` }).click();
    await page.getByRole("button", { name: "Save Changes" }).click();
    const confirm = page.getByRole("dialog");
    await confirm.waitFor();
    const confirmText = await confirm.innerText();
    check("L6. Cross-company confirmation explains the Microsoft impact without implying membership removal", confirmText.includes("keep their placement and memberships") && confirmText.includes("Unassigned") && !/will be removed|are removed/i.test(confirmText), confirmText);
    await page.screenshot({ path: path.join(SHOTS, "L-confirm-dialog.png") });
    await confirm.getByRole("button", { name: "Confirm Move" }).click();
    await page.getByText("Department updated").waitFor({ timeout: 20000 });
    const moved = await prisma.department.findUnique({ where: { id: dLocked.id } });
    const mappingAfter = await prisma.sqlGeneralDepartmentMapping.findUnique({ where: { sqlGeneralDepartmentId: SRC.log } });
    check("L7. Moved directly under Beta, same ID; mapping unchanged", moved?.id === dLocked.id && moved?.companyId === beta.id && moved?.businessUnitId === null && mappingAfter?.departmentId === dLocked.id && mappingAfter?.approvedAt.getTime() === created[0].approvedAt.getTime());

    // Source outage state.
    fs.writeFileSync(MOCK_FILE, JSON.stringify({ fail: true }));
    await goMappings(page);
    check("L8. SQLGeneral unavailable: clear error, approvals disabled, persisted mappings still listed", (await page.getByTestId("mapping-source-error").isVisible()) && (await page.getByTestId("mapping-approve-open").isDisabled()) && (await rowOf(page, SRC.fin).count()) === 1);
    await page.screenshot({ path: path.join(SHOTS, "L-source-outage.png"), fullPage: true });
    fs.writeFileSync(MOCK_FILE, JSON.stringify(sources));
    await a.context.close();

    // ══════════ U. Unauthorized user ══════════
    console.log("\n=== U. User without organization.sqlgeneralSync ===\n");
    currentTag = "mover";
    const u = await login(browser, mover.email);
    capture(u.page, errors);
    await u.page.goto(`${BASE_URL}/admin/departments/${dLocked2.id}`);
    await u.page.getByTestId("sqlgeneral-placement-locked").waitFor({ timeout: 60000 });
    check("U1. Warning shown, no management link, 'authorized administrator' explanation instead", (await u.page.getByTestId("sqlgeneral-mappings-link").count()) === 0 && (await u.page.getByTestId("sqlgeneral-mappings-unauthorized").isVisible()));
    check("U2. Placement controls disabled for this user too", await u.page.getByTestId("department-company-select").isDisabled());
    await u.page.screenshot({ path: path.join(SHOTS, "U-settings-unauthorized.png"), fullPage: true });
    await u.page.goto(`${BASE_URL}/organization?tab=sqlgeneral-users&departmentId=${dLocked2.id}`);
    await u.page.waitForLoadState("networkidle").catch(() => undefined);
    await u.page.getByRole("tab", { name: "Departments" }).waitFor({ timeout: 60000 });
    check("U3. Organization page shows no mapping management", (await u.page.getByTestId("sqlgeneral-department-mappings").count()) === 0);
    check("U3b. No organization sync-status request is made for a user without full-tree access", !syncStatusResponses.some((r) => r.startsWith("mover:")), JSON.stringify(syncStatusResponses));
    const listRes = await u.page.request.get(`${BASE_URL}/api/admin/sqlgeneral-user-sync/department-mappings`);
    const approveRes = await u.page.request.post(`${BASE_URL}/api/admin/sqlgeneral-user-sync/department-mapping`, { data: { sqlGeneralDepartmentId: SRC.wh, targetDepartmentId: dLocked2.id } });
    check("U4. Direct API: list 403, approval 403, nothing written", listRes.status() === 403 && approveRes.status() === 403 && (await prisma.sqlGeneralDepartmentMapping.count({ where: { sqlGeneralDepartmentId: SRC.wh } })) === 0);
    const forgedMove = await u.page.request.patch(`${BASE_URL}/api/admin/departments/${dLocked2.id}`, { data: { companyId: beta.id } });
    check("U5. Forged move by this user: 409 sync_managed_department", forgedMove.status() === 409 && (await forgedMove.json()).code === "sync_managed_department");
    await u.context.close();

    // ══════════ R. Mobile + dark ══════════
    console.log("\n=== R. Mobile and dark ===\n");
    currentTag = "admin";
    const m = await login(browser, admin.email, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
    capture(m.page, errors);
    await goMappings(m.page);
    const isDark = await m.page.evaluate(() => document.documentElement.classList.contains("dark"));
    const overflow = await m.page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check("R1. Mobile (390px, dark): dark theme active, no page-level horizontal overflow", isDark && overflow <= 0, `dark=${isDark} overflow=${overflow}`);
    await m.page.getByTestId("sqlgeneral-department-mappings").screenshot({ path: path.join(SHOTS, "R-mappings-mobile-dark.png") });
    await rowOf(m.page, SRC.wh).getByTestId("mapping-row-approve").click();
    const mBox = await m.page.getByTestId("mapping-approve-dialog").boundingBox();
    check("R2. Approval dialog fits the mobile viewport", !!mBox && mBox.x >= 0 && mBox.x + mBox.width <= 390);
    await m.page.screenshot({ path: path.join(SHOTS, "R-dialog-mobile-dark.png") });
    await m.page.getByTestId("mapping-approve-dialog").getByRole("button", { name: "Cancel" }).click();
    await m.page.goto(`${BASE_URL}/admin/departments/${dLocked2.id}`);
    await m.page.getByTestId("sqlgeneral-placement-locked").waitFor({ timeout: 60000 });
    const wBox = await m.page.getByTestId("sqlgeneral-placement-locked").boundingBox();
    check("R3. Settings warning within the mobile viewport (dark)", !!wBox && wBox.x + wBox.width <= 390);
    await m.page.screenshot({ path: path.join(SHOTS, "R-settings-locked-mobile-dark.png"), fullPage: true });
    await m.context.close();
    const d = await login(browser, admin.email, { colorScheme: "dark" });
    capture(d.page, errors);
    await goMappings(d.page);
    await d.page.screenshot({ path: path.join(SHOTS, "R-mappings-desktop-dark.png"), fullPage: true });
    await d.context.close();

    // Exactly one browser-logged HTTP failure is expected: G16 deliberately
    // provokes a refused approval (409) to verify the error display.
    const EXPECTED_FAILURE = "409 POST /api/admin/sqlgeneral-user-sync/department-mapping";
    check("Z1. The only failed request is the deliberately provoked 409", failedResponses.length === 1 && failedResponses[0] === EXPECTED_FAILURE, JSON.stringify(failedResponses));
    const unexpected = errors.filter((e) => !(e.startsWith("[console] Failed to load resource") && e.endsWith(`${BASE_URL}/api/admin/sqlgeneral-user-sync/department-mapping`)));
    check("Z2. No other console or page errors", unexpected.length === 0, unexpected.slice(0, 5).join(" | "));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.sqlGeneralDepartmentMapping.deleteMany({ where: { OR: [{ sqlGeneralDepartmentId: { contains: String(RUN) } }, { departmentId: { in: ids.depts } }] } });
      await prisma.sqlGeneralCompanyMapping.deleteMany({ where: { companyId: { in: ids.companies } } });
      await prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } });
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } });
      await prisma.department.deleteMany({ where: { id: { in: ids.depts } } });
      await prisma.businessUnit.deleteMany({ where: { id: { in: ids.bus } } });
      await prisma.company.deleteMany({ where: { id: { in: ids.companies } } });
      await prisma.session.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { id: { in: ids.users } } });
      await prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } });
      await prisma.customRole.deleteMany({ where: { key: { in: ids.roleKeys } } });
      const left = (await prisma.department.count({ where: { name: { contains: T } } })) + (await prisma.company.count({ where: { name: { contains: T } } })) + (await prisma.user.count({ where: { email: { contains: String(RUN) } } }));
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
