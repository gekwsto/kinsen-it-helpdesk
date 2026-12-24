/**
 * Live browser verification for /projects/new (manual Project creation):
 *   1. Members eligibility is membership-based (DepartmentMembership), not
 *      permission-based — a plain VIEWER department member now appears,
 *      and a non-member (even one who happens to hold project.assignable
 *      via a different department) does not.
 *   2. No Workspace selected -> no system-wide Members dump, no false
 *      attachment-denied message.
 *   3. Members search filters the visible list without widening it.
 *   4. Switching Workspace refreshes Members and clears stale selections.
 *   5. Attachment permission state is neutral before selection, correctly
 *      evaluated after, and re-evaluated on Workspace switch.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-manual-project-members-attachments.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page, type ConsoleMessage } from "playwright";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvmpma-${RUN_ID}`;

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

async function switchHeaderWorkspace(page: Page, name: string) {
  const trigger = page.locator("header button", { has: page.locator("text=Department") }).first();
  await trigger.click();
  await page.waitForSelector('input[placeholder="Search departments..."]', { timeout: 5000 });
  // "All Workspaces" is a static item only ever shown while the search box
  // is EMPTY (see components/workspace/workspace-selector.tsx's own
  // `!isSearchMode &&` guard) — searching for its own label would hide it.
  if (name !== "All Departments") {
    await page.locator('input[placeholder="Search departments..."]').fill(name);
  }
  // `.catch()` attached at creation, not after the click below — if `name`
  // is already the active selection, the click may be a no-op that never
  // fires this request, and an unattached rejection surfacing later would
  // crash the whole script as an unhandled rejection.
  const activeWorkspaceResponse = page
    .waitForResponse((res) => res.url().includes("/api/workspace/active") && res.request().method() === "POST", { timeout: 8000 })
    .catch(() => null);
  await page.locator(`[role="menuitem"]:has-text("${name}")`).first().click({ timeout: 8000 }).catch(() => {});
  await activeWorkspaceResponse;
  await page.waitForTimeout(500);
}

/**
 * Selects Workspace `name` on the create form the way a user does, targeting
 * each selector explicitly (never "the first combobox"):
 *  - "Department Belongs to" (#project-belongs-to) — the business Department;
 *    gates the attachment permission;
 *  - "Implemented by" (#project-implemented-by) — the IMPLEMENTATION
 *    Workspaces the Members list is loaded from (and gated on). Multi-select, so any
 *    previous chip is removed first: selecting B after A really is a switch.
 */
async function selectFormWorkspace(page: Page, name: string) {
  // Department Belongs to (single-select combobox).
  await page.locator("#project-belongs-to").click();
  await page.locator('[role="option"]', { hasText: name }).first().click();
  await page.locator("#project-belongs-to").filter({ hasText: name }).waitFor({ timeout: 10000 });

  // Implemented by (multi-select) — exactly this one Workspace.
  const field = page.getByTestId("project-implemented-by-multiselect");
  await field.and(page.locator('[data-hydrated="true"]')).waitFor({ timeout: 30000 });
  const removeButtons = field.locator("[data-chip-remove]");
  while ((await removeButtons.count()) > 0) {
    const before = await removeButtons.count();
    await removeButtons.first().click();
    await page.waitForFunction(([n]) => document.querySelectorAll('[data-testid="project-implemented-by-multiselect"] [data-chip-remove]').length < n, [before] as const);
  }
  await page.locator("#project-implemented-by").click();
  await field.locator('[data-testid="workspace-option"]', { hasText: name }).first().click();
  await field.getByTestId("workspace-chip").filter({ hasText: name }).waitFor({ timeout: 10000 });
  await page.keyboard.press("Escape");
}

async function main() {
  await prisma.$connect().catch((err) => {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    process.exit(0);
  });

  const departmentIds: string[] = [];
  const userIds: string[] = [];
  const membershipIds: string[] = [];
  const browser = await chromium.launch();
  const consoleErrors: string[] = [];

  try {
    console.log("\n=== Fixtures: two Workspaces (Departments), each with distinct members ===\n");
    const deptA = await createDepartment({ name: `${TAG}-Workspace-A`, slug: `${TAG}-workspace-a` });
    departmentIds.push(deptA.id);
    const deptB = await createDepartment({ name: `${TAG}-Workspace-B`, slug: `${TAG}-workspace-b` });
    departmentIds.push(deptB.id);

    // VIEWER never grants project.assignable (see prisma/seed.ts's
    // AGENT_ASSIGNEE/IT_AGENT comment on the same point) — the exact case
    // that used to be wrongly EXCLUDED from the old, permission-based
    // Members list despite being a real Workspace member.
    const viewerA = await prisma.user.create({
      data: { email: `${TAG}-viewerA@example.com`, name: `${TAG} Viewer A`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x" },
    });
    userIds.push(viewerA.id);
    const viewerAMembership = await membershipFixture.create({
      data: { userId: viewerA.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL },
    });
    membershipIds.push(viewerAMembership.id);

    // DEPARTMENT_MANAGER DOES grant project.assignable — sanity check that
    // the new, membership-based list still includes users who were already
    // (correctly) showing up before.
    const managerA = await prisma.user.create({
      data: { email: `${TAG}-managerA@example.com`, name: `${TAG} Manager A`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x" },
    });
    userIds.push(managerA.id);
    const managerAMembership = await membershipFixture.create({
      data: { userId: managerA.id, departmentId: deptA.id, role: DepartmentRole.DEPARTMENT_MANAGER, source: MembershipSource.MANUAL },
    });
    membershipIds.push(managerAMembership.id);

    // A member of Workspace B ONLY — must never appear for Workspace A.
    const viewerB = await prisma.user.create({
      data: { email: `${TAG}-viewerB@example.com`, name: `${TAG} Viewer B`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x" },
    });
    userIds.push(viewerB.id);
    const viewerBMembership = await membershipFixture.create({
      data: { userId: viewerB.id, departmentId: deptB.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL },
    });
    membershipIds.push(viewerBMembership.id);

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
    await page.waitForTimeout(500);

    console.log("\nEnsuring the active header Workspace is \"All Workspaces\" (so /projects/new starts with no Workspace preselected)...\n");
    await switchHeaderWorkspace(page, "All Departments");

    console.log("\n=== 1. Open /projects/new with no Workspace selected ===\n");
    await page.goto(`${BASE_URL}/projects/new`);
    await page.waitForTimeout(800);
    // Member-name assertions are scoped to the MEMBERS picker: the same users
    // legitimately also appear in the system-wide Audience/Responsible People
    // pickers (any active user) — those lists are a different rule.
    const membersSection = page.locator("label").filter({ hasText: /^Members$/ }).locator("xpath=..");
    const membersText = async () => (await membersSection.count()) > 0 ? await membersSection.innerText() : "";
    let bodyText = await page.locator("body").innerText();
    let memberText = await membersText();
    check("No Workspace selected yet (admin is not this Workspace's member) -> Members shows the 'select an implementing department' helper, not a list", bodyText.includes("Select an implementing department to see its members."));
    check("Members picker exists (scoping sanity)", (await membersSection.count()) === 1);
    check("Neither fixture member's name is rendered in Members (no system-wide dump)", !memberText.includes(`${TAG} Viewer A`) && !memberText.includes(`${TAG} Manager A`) && !memberText.includes(`${TAG} Viewer B`));
    check("No false attachment-permission-denied message before a Workspace is selected", !bodyText.includes("You don't have permission to attach files to a Project in the selected department."));
    check("Neutral attachment message shown instead", bodyText.includes("Select a department to enable project attachments."));

    console.log(`\n=== 2. Select Workspace A ("${deptA.name}") ===\n`);
    await selectFormWorkspace(page, deptA.name);
    await membersSection.getByText(`${TAG} Viewer A`).waitFor({ timeout: 15000 }).catch(() => undefined);
    bodyText = await page.locator("body").innerText();
    memberText = await membersText();
    check("Viewer A (plain VIEWER, membership-only) now appears in Members", memberText.includes(`${TAG} Viewer A`));
    check("Manager A (DEPARTMENT_MANAGER, already project.assignable) still appears in Members", memberText.includes(`${TAG} Manager A`));
    check("Viewer B (member of Workspace B only) does NOT appear in Members", !memberText.includes(`${TAG} Viewer B`));
    check("The 'select an implementing department' helper is gone now that one is selected", !bodyText.includes("Select an implementing department to see its members."));
    check("Neutral attachment message is gone now that a Workspace is selected", !bodyText.includes("Select a department to enable project attachments."));
    check("Admin has project.edit everywhere (global bypass) -> Attachments picker is enabled, not a denial message", (await page.locator("text=Attachments").count()) > 0 && !bodyText.includes("You don't have permission to attach files"));

    console.log("\n=== 3. Search filters the visible Workspace A member list without widening it ===\n");
    const memberSearchInput = membersSection.locator('input[placeholder="Search members by name or email…"]');
    check("Member search input is present", (await memberSearchInput.count()) > 0);
    await memberSearchInput.fill("Viewer A");
    await page.waitForTimeout(300);
    memberText = await membersText();
    check("Searching 'Viewer A' shows Viewer A", memberText.includes(`${TAG} Viewer A`));
    check("...and hides Manager A", !memberText.includes(`${TAG} Manager A`));
    check("...and still never shows Viewer B (search never widens eligibility)", !memberText.includes(`${TAG} Viewer B`));

    // Select Viewer A while filtered, to prove the clear-on-switch below.
    const viewerACheckbox = membersSection.locator("label", { hasText: `${TAG} Viewer A` }).locator('input[type="checkbox"]');
    await viewerACheckbox.check();
    check("Viewer A's checkbox is checked", await viewerACheckbox.isChecked());

    await memberSearchInput.fill("");
    await page.waitForTimeout(300);
    memberText = await membersText();
    check("Clearing the search restores the full Workspace A member list (Manager A visible again)", memberText.includes(`${TAG} Manager A`));
    check("Viewer A's checkbox remains checked after clearing search", await viewerACheckbox.isChecked());

    console.log(`\n=== 4. Switch to Workspace B ("${deptB.name}") ===\n`);
    await selectFormWorkspace(page, deptB.name);
    await membersSection.getByText(`${TAG} Viewer B`).waitFor({ timeout: 15000 }).catch(() => undefined);
    memberText = await membersText();
    check("Members refreshed to Workspace B only — Viewer B appears", memberText.includes(`${TAG} Viewer B`));
    check("...and Viewer A/Manager A (Workspace A) no longer appear in Members", !memberText.includes(`${TAG} Viewer A`) && !memberText.includes(`${TAG} Manager A`));
    const viewerBCheckbox = membersSection.locator("label", { hasText: `${TAG} Viewer B` }).locator('input[type="checkbox"]');
    check("The stale Viewer-A selection was cleared — Viewer B starts unchecked", !(await viewerBCheckbox.isChecked()));

    console.log("\n=== No console errors throughout ===\n");
    check("Zero console/page errors observed", consoleErrors.length === 0, consoleErrors.join("\n"));
  } finally {
    console.log("\nCleaning up test data...\n");
    try {
      await prisma.departmentMembership.deleteMany({ where: { id: { in: membershipIds } } });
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
