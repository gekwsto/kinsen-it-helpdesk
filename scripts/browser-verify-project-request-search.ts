/**
 * Live browser verification for the new search affordances on the Project
 * Request form (components/project-requests/project-request-form.tsx):
 *   1. Department selector (now the shared WorkspaceCombobox) supports
 *      case-insensitive partial search; clearing restores the full set.
 *   2. Intermediate Approvers gets a new search input above the existing
 *      checkbox list, filtering by name/email, WITHOUT ever clearing an
 *      already-selected (even currently search-hidden) approver — and the
 *      final submission includes every selected approver regardless of
 *      what was visible at submit time.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-request-search.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page, type ConsoleMessage } from "playwright";
import { waitForAppShellReady, waitForHydrated } from "./browser-readiness";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvprs-${RUN_ID}`;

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
  const userIds: string[] = [];
  const typeIds: string[] = [];
  const requestIds: string[] = [];
  const browser = await chromium.launch();
  const consoleErrors: string[] = [];

  try {
    console.log("\n=== Fixtures ===\n");
    const deptAlpha = await createDepartment({ name: `${TAG}-Alpha-Dept`, slug: `${TAG}-alpha-dept` });
    departmentIds.push(deptAlpha.id);
    const deptBeta = await createDepartment({ name: `${TAG}-Beta-Dept`, slug: `${TAG}-beta-dept` });
    departmentIds.push(deptBeta.id);

    // Two fresh, globally-eligible (Role.ADMIN bypasses hasPermission, so
    // every ADMIN qualifies for projectRequest.intermediateApprove without
    // any extra RolePermission plumbing) intermediate approvers, clearly
    // tagged so they're unambiguous against this long-lived dev DB's own
    // accumulated fixture noise.
    const approverAlpha = await prisma.user.create({
      data: { email: `${TAG}-alpha-approver@example.com`, name: `${TAG} Approver Alpha`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x" },
    });
    userIds.push(approverAlpha.id);
    const approverBeta = await prisma.user.create({
      data: { email: `${TAG}-beta-approver@example.com`, name: `${TAG} Approver Beta`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x" },
    });
    userIds.push(approverBeta.id);

    const reqType = await prisma.taskType.create({ data: { name: `${TAG}-type` } });
    typeIds.push(reqType.id);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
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
    await waitForAppShellReady(page);

    console.log("\n=== 1. Open /project-requests/new, search the Department combobox ===\n");
    await page.goto(`${BASE_URL}/project-requests/new`);
    await waitForHydrated(page, "#departmentId");
    // Field-specific locators: the Department combobox's OWN popover, and the
    // Intermediate Approver picker's OWN search box / option rows.
    const deptTrigger = page.locator("#departmentId");
    const deptField = deptTrigger.locator("xpath=..");
    check("Department combobox is present", (await deptTrigger.count()) === 1);
    await deptTrigger.click();
    const deptSearchInput = deptField.locator('input[placeholder="Search departments..."]');
    await deptSearchInput.waitFor({ timeout: 10000 });
    const deptOptions = async () => (await deptField.getByRole("option").allInnerTexts()).map((t) => t.trim());
    // Never rely on the initial (take-bounded, alphabetical) page: search by this run's unique tag.
    const waitForDeptOptions = async (pred: (o: string[]) => boolean) => {
      for (let i = 0; i < 40; i++) { const o = await deptOptions(); if (pred(o)) return o; await page.waitForTimeout(100); }
      return deptOptions();
    };
    await deptSearchInput.fill(TAG);
    let opts = await waitForDeptOptions((o) => o.includes(deptAlpha.name) && o.includes(deptBeta.name));
    check("Both fixture Departments are found by this run's tag", opts.includes(deptAlpha.name) && opts.includes(deptBeta.name), JSON.stringify(opts));

    await deptSearchInput.fill(`${TAG}-alpha-dept`.toLowerCase());
    opts = await waitForDeptOptions((o) => o.includes(deptAlpha.name) && !o.includes(deptBeta.name));
    check("Lowercase partial '…alpha-dept' finds the mixed-case Alpha Department", opts.includes(deptAlpha.name), JSON.stringify(opts));
    check("...and hides the non-matching Beta Department", !opts.includes(deptBeta.name));

    await deptSearchInput.fill(TAG);
    opts = await waitForDeptOptions((o) => o.includes(deptAlpha.name) && o.includes(deptBeta.name));
    check("Widening the search again restores both Departments", opts.includes(deptAlpha.name) && opts.includes(deptBeta.name), JSON.stringify(opts));

    await deptField.getByRole("option", { name: deptAlpha.name }).click();
    await deptSearchInput.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    check("Selecting Alpha updates the Department field's displayed value", (await deptTrigger.innerText()).includes(deptAlpha.name));

    console.log("\n=== 2. Intermediate Approvers: search filters by name/email without losing selections ===\n");
    const picker = page.getByTestId("intermediate-approver-picker");
    if ((await picker.count()) === 0) await page.locator("#skipIntermediateApproval").uncheck();
    const approverSearchInput = picker.getByLabel("Search intermediate approvers");
    check("Approver search input is present", (await approverSearchInput.count()) === 1);
    const approverRow = (name: string) => picker.getByTestId("intermediate-approver-option").filter({ hasText: name });
    const rowVisible = async (name: string) => (await approverRow(name).count()) > 0;
    const box = (name: string) => approverRow(name).locator('input[type="checkbox"]');

    // The full list is capped (limit 50) — narrow to this run's approvers by tag.
    await approverSearchInput.fill(TAG);
    check("Both fixture approvers are listed for this run's tag", (await rowVisible(`${TAG} Approver Alpha`)) && (await rowVisible(`${TAG} Approver Beta`)));

    await approverSearchInput.fill(`${TAG} Approver Alpha`);
    check("Searching 'Approver Alpha' shows Alpha", await rowVisible(`${TAG} Approver Alpha`));
    check("...and hides Beta", !(await rowVisible(`${TAG} Approver Beta`)));

    // Select Alpha while Beta is hidden by the search.
    await box(`${TAG} Approver Alpha`).check();
    check("Alpha's checkbox is checked", await box(`${TAG} Approver Alpha`).isChecked());

    console.log("\n=== 3. Searching for something else still doesn't lose the Alpha selection ===\n");
    await approverSearchInput.fill(`${TAG} Approver Beta`);
    check("Searching 'Approver Beta' now shows Beta, hides Alpha's row from view", (await rowVisible(`${TAG} Approver Beta`)) && !(await rowVisible(`${TAG} Approver Alpha`)));
    check("...while Alpha stays selected (shown as a chip)", (await picker.getByTestId("intermediate-approver-chip").filter({ hasText: `${TAG} Approver Alpha` }).count()) === 1);
    await box(`${TAG} Approver Beta`).check();
    check("Beta's checkbox is also checked", await box(`${TAG} Approver Beta`).isChecked());

    console.log("\n=== 4. Clearing the search restores the full list with BOTH selections intact ===\n");
    await approverSearchInput.fill("");
    check("Both approvers visible again after clearing (selected rows are listed first)", (await rowVisible(`${TAG} Approver Alpha`)) && (await rowVisible(`${TAG} Approver Beta`)));
    check("Alpha is STILL checked (never lost while hidden by search)", await box(`${TAG} Approver Alpha`).isChecked());
    check("Beta is STILL checked", await box(`${TAG} Approver Beta`).isChecked());

    console.log("\n=== 5. Submission includes BOTH selected approvers, even ones hidden by search at any point ===\n");
    await page.fill("#title", `${TAG} request title`);
    await page.fill("#description", "A description that is definitely long enough for validation.");
    await page.locator("#importance").click();
    await page.getByRole("option", { name: /medium/i }).click();
    // Team Concerned is an optional Department multi-select now — left empty.
    await page.fill("#expectedBenefits", "Benefits text that is definitely long enough for validation.");

    const [submitResponse] = await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/project-requests") && res.request().method() === "POST", { timeout: 10000 }),
      page.getByRole("button", { name: "Submit Request" }).click(),
    ]);
    check("Submission -> 201", submitResponse.status() === 201);
    const submitBody = await submitResponse.json().catch(() => ({}));
    if (submitBody?.id) requestIds.push(submitBody.id);

    const persisted = await prisma.projectRequestIntermediateApprover.findMany({
      where: { projectRequestId: submitBody?.id },
      select: { approverId: true },
    });
    const persistedIds = new Set(persisted.map((p) => p.approverId));
    check(
      "The persisted request's intermediate approvers include BOTH Alpha and Beta — the complete selection, not just whichever was visible at submit time",
      persistedIds.has(approverAlpha.id) && persistedIds.has(approverBeta.id)
    );
    const persistedRequest = await prisma.projectRequest.findUnique({ where: { id: submitBody?.id }, select: { departmentId: true } });
    check("The persisted request's department is the one selected via the searchable combobox (Alpha)", persistedRequest?.departmentId === deptAlpha.id);

    console.log("\n=== No console errors throughout ===\n");
    check("Zero console/page errors observed", consoleErrors.length === 0, consoleErrors.join("\n"));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } });
      await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } });
      await prisma.taskType.deleteMany({ where: { id: { in: typeIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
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
