/**
 * Live browser verification for the new searchable Workspace combobox on
 * /projects/new (components/projects/workspace-combobox.tsx), replacing
 * the plain <Select> there:
 *   1. Search finds a Workspace by partial, case-insensitive name match.
 *   2. Clearing the search restores the full eligible Workspace list.
 *   3. Selecting a Workspace still updates departmentId exactly as before
 *      (confirmed indirectly: the Sub-Department fetch, which is keyed off
 *      departmentId, fires for the selected Workspace).
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-workspace-combobox-search.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page, type ConsoleMessage } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { waitForAppShellReady, waitForHydrated } from "./browser-readiness";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvwcs-${RUN_ID}`;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

function attachCapture(page: Page, consoleErrors: string[]) {
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") consoleErrors.push(`[console] ${msg.text()}`);
  });
  page.on("pageerror", (err) => consoleErrors.push(`[pageerror] ${err.message}`));
}

async function main() {
  await prisma.$connect().catch((err) => {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    process.exit(0);
  });

  const departmentIds: string[] = [];
  const browser = await chromium.launch();
  const consoleErrors: string[] = [];

  try {
    console.log("\n=== Fixtures: two distinctly-named Workspaces ===\n");
    const deptAlpha = await createDepartment({ name: `${TAG}-Alpha-Finance`, slug: `${TAG}-alpha-finance` });
    departmentIds.push(deptAlpha.id);
    const deptBeta = await createDepartment({ name: `${TAG}-Beta-Logistics`, slug: `${TAG}-beta-logistics` });
    departmentIds.push(deptBeta.id);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    attachCapture(page, consoleErrors);

    console.log("\nLogging in as admin...\n");
    await page.goto(`${BASE_URL}/login`);
    await page.fill("#credentials-email", ADMIN_EMAIL);
    await page.fill("#credentials-password", ADMIN_PASSWORD);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
      page.click('button:has-text("Sign in as Admin")'),
    ]);
    check("Login redirected away from /login", !page.url().includes("/login"));
    await context.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
    await waitForAppShellReady(page);

    console.log("\n=== 1. Open /projects/new and open the Department Belongs to combobox ===\n");
    await page.goto(`${BASE_URL}/projects/new`);
    // Field-specific: the "Department Belongs to" combobox (#project-belongs-to)
    // and ITS OWN popover — never a page-wide search box (the form has other
    // department pickers, e.g. Implemented by).
    await waitForHydrated(page, "#project-belongs-to");
    const trigger = page.locator("#project-belongs-to");
    const field = trigger.locator("xpath=..");
    check("Department Belongs to trigger renders as a combobox", (await page.locator('#project-belongs-to[role="combobox"]').count()) === 1);
    await trigger.click();
    const searchInput = field.locator('input[placeholder="Search departments…"]');
    await searchInput.waitFor({ timeout: 10000 });
    check("Search input is present inside the opened combobox", (await searchInput.count()) === 1);
    const optionTexts = async () => (await field.getByRole("option").allInnerTexts()).map((t) => t.trim());

    // The full list may be long — narrow to this run's fixtures by their shared, unique tag first.
    await searchInput.fill(TAG);
    let opts = await optionTexts();
    check("Both fixture Departments are listed (search by this run's tag)", opts.includes(deptAlpha.name) && opts.includes(deptBeta.name), JSON.stringify(opts));

    console.log("\n=== 2. Partial, case-insensitive search ===\n");
    await searchInput.fill(`${TAG}-alpha-fin`.toLowerCase());
    opts = await optionTexts();
    check("Lowercase partial match '…alpha-fin' finds the mixed-case 'Alpha-Finance' Department", opts.includes(deptAlpha.name), JSON.stringify(opts));
    check("...and hides the non-matching Beta Department", !opts.includes(deptBeta.name));

    console.log("\n=== 3. Clearing the search restores the full list ===\n");
    await searchInput.fill("");
    const fullCount = (await optionTexts()).length;
    await searchInput.fill(`${TAG}-alpha-fin`);
    const narrowedCount = (await optionTexts()).length;
    await searchInput.fill("");
    opts = await optionTexts();
    check("Clearing search restores the full (unfiltered) list", opts.length === fullCount && fullCount > narrowedCount, `${fullCount} / ${narrowedCount} / ${opts.length}`);
    await searchInput.fill(TAG);
    opts = await optionTexts();
    check("...including both Alpha and Beta", opts.includes(deptAlpha.name) && opts.includes(deptBeta.name));

    console.log("\n=== 4. Selecting a Department updates departmentId (observed via the Sub-Department fetch it triggers) ===\n");
    const subDeptResponse = page.waitForResponse((res) => res.url().includes(`/api/departments/${deptBeta.id}/sub-departments`), { timeout: 8000 }).catch(() => null);
    await field.getByRole("option", { name: deptBeta.name }).click();
    check("Sub-Department fetch fired for the selected Department", (await subDeptResponse) !== null);
    await searchInput.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    check("Combobox closed after selection", !(await searchInput.isVisible().catch(() => false)));
    const triggerText = await trigger.innerText();
    check("Trigger now shows the selected Department's name", triggerText.includes(deptBeta.name));

    console.log("\n=== No console errors throughout ===\n");
    check("Zero console/page errors observed", consoleErrors.length === 0, consoleErrors.join("\n"));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: departmentIds } } });
      await prisma.department.deleteMany({ where: { id: { in: departmentIds } } });
    } catch (err) {
      console.warn("Cleanup failed (non-fatal):", err instanceof Error ? err.message : err);
    }
    await browser.close();
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Browser verification crashed:", err);
  process.exit(1);
});
