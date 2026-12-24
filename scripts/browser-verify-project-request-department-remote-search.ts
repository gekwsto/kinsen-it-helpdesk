/**
 * Live browser verification that the Project Request form's Department
 * combobox reaches a Department that sorts BEYOND position
 * WORKSPACE_LIST_TAKE (20) — the concrete repro for "IT Department doesn't
 * show up" on a DB with many departments. The field now loads every active
 * destination department up front (no take-bound, no remote search), so
 * this asserts the list is complete, searchable and selectable. Uses test-owned departments only: 21 fillers that sort
 * before a target guarantee the target is past the initial 20.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-project-request-department-remote-search.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page, type ConsoleMessage } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { WORKSPACE_LIST_TAKE } from "@/lib/services/workspace-service";
import { listProjectRequestDestinationDepartments } from "@/lib/services/project-request-service";
import { waitForAppShellReady, waitForHydrated } from "./browser-readiness";

const TAG = `bvprdrs-${Date.now()}`;

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();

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

  const browser = await chromium.launch();
  const consoleErrors: string[] = [];
  const deptIds: string[] = [];

  try {
    // Deterministic, test-owned fixtures (no dependency on existing rows or
    // their alphabetical positions): WORKSPACE_LIST_TAKE + 1 filler
    // departments that sort BEFORE the target guarantee the target is beyond
    // the initial, take-bounded list — whatever else the database contains.
    for (let i = 0; i <= WORKSPACE_LIST_TAKE; i++) {
      const d = await createDepartment({ name: `${TAG} A Filler ${String(i).padStart(2, "0")}`, slug: `${TAG}-filler-${i}` });
      deptIds.push(d.id);
    }
    const target = await createDepartment({ name: `${TAG} Z Remote Target`, slug: `${TAG}-target` });
    deptIds.push(target.id);
    const rankBefore = await prisma.department.count({ where: { isActive: true, name: { lt: target.name } } });
    check(`(fixture) the target sorts beyond the initial list (rank ${rankBefore} ≥ ${WORKSPACE_LIST_TAKE})`, rankBefore >= WORKSPACE_LIST_TAKE);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    attachCapture(page, consoleErrors);

    console.log("Logging in as admin...\n");
    await page.goto(`${BASE_URL}/login`);
    await page.fill("#credentials-email", ADMIN_EMAIL);
    await page.fill("#credentials-password", ADMIN_PASSWORD);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
      page.click('button:has-text("Sign in as Admin")'),
    ]);
    check("Login redirected away from /login", !page.url().includes("/login"));
    await waitForAppShellReady(page);

    console.log("\n=== 1. Open /project-requests/new, open the Department combobox ===\n");
    await page.goto(`${BASE_URL}/project-requests/new`);
    await waitForHydrated(page, "#departmentId");
    // Field-specific: the Department combobox and ITS OWN popover only.
    const deptTrigger = page.locator("#departmentId");
    const field = deptTrigger.locator("xpath=..");
    await deptTrigger.click();
    const searchInput = field.locator('input[placeholder="Search departments..."]');
    await searchInput.waitFor({ timeout: 10000 });
    const options = async () => (await field.getByRole("option").allInnerTexts()).map((t) => t.trim());
    // Current design (commit d4962fc): the Department field loads EVERY
    // active destination department up front (listProjectRequestDestinationDepartments)
    // — no take-bound, so no remote-search fallback is needed any more. The
    // original bug ("a department past position 20 can't be reached") is
    // covered by asserting the list is complete and the target is findable.
    const expected = await listProjectRequestDestinationDepartments();
    const initial = await options();
    check("The initial list is populated immediately", initial.length > 0);
    check(`The initial list is COMPLETE (every active destination department: ${expected.length}), not take-bounded to ${WORKSPACE_LIST_TAKE}`, initial.length === expected.length && initial.length > WORKSPACE_LIST_TAKE, `${initial.length} vs ${expected.length}`);
    check("…and already contains the target that sorts past position 20", initial.includes(target.name));

    console.log("\n=== 2. Searching the target's name finds it ===\n");
    // The currently-selected value (the form may preselect the header's
    // department) always stays pinned on top — exclude it from the match check.
    const preselected = (await deptTrigger.innerText()).trim();
    await searchInput.fill(target.name);
    const searched = (await options()).filter((o) => o !== preselected);
    check("Searching shows exactly the target (besides the pinned current selection)", searched.length === 1 && searched[0] === target.name, JSON.stringify(searched));

    console.log("\n=== 3. Selecting it updates the form value ===\n");
    await field.getByRole("option", { name: target.name }).click();
    await searchInput.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
    check("Trigger now shows the target as selected", (await deptTrigger.innerText()).includes(target.name));

    console.log("\n=== 4. Reopening shows a populated list immediately, with no stale search query ===\n");
    await deptTrigger.click();
    await searchInput.waitFor({ timeout: 10000 });
    check("Search input is present and empty again (not a stale query from before)", (await searchInput.inputValue()) === "");
    const reopened = await options();
    check("The list is shown immediately, with the selected target pinned first", reopened.length > 0 && reopened[0] === target.name, JSON.stringify(reopened.slice(0, 2)));

    console.log("\n=== No console errors throughout ===\n");
    check("Zero console/page errors observed", consoleErrors.length === 0, consoleErrors.join("\n"));
  } finally {
    await browser.close();
    for (const [label, fn] of [
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
    ] as [string, () => Promise<unknown>][]) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message : err); }
    }
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Browser verification crashed:", err);
  process.exit(1);
});
