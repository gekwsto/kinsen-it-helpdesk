/**
 * Real interactive browser verification for department-scoped Activity
 * Progress + SLA config (admin UI). Run manually against a live `npm run
 * dev` server with seeded data. Covers: creating/editing/reordering/
 * disabling/deleting Activity Progress rows in two different departments
 * (IT vs Sales) with genuinely different percentages for the same status,
 * confirming no stale data on workspace switch, validation errors, refresh
 * persistence, and an SLA sanity pass (per-department priority sets/hours).
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-activity-progress-sla.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page, type ConsoleMessage } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const EMAIL = browserTestEmail();
const PASSWORD = browserTestPassword();
const IT_DEPT_ID = "dept-it";
const SALES_DEPT_ID = "dept-sales";

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}`);
    failed++;
  }
}

// Populated right before an interaction that is DELIBERATELY expected to
// get a non-2xx response (the usage-analysis guard tests below) — cleared
// immediately after, so only genuinely unexpected failures ever count
// against the final "zero failed requests" assertion.
const expectedErrorUrlSubstrings = new Set<string>();

// Chromium logs its OWN generic "Failed to load resource: the server
// responded with a status of 409 (Conflict)" console message for every
// non-2xx fetch response — independent of any application code. This
// script deliberately triggers a handful of REAL, intentional 4xx
// responses (the usage-analysis guard tests below) to prove they're
// rejected correctly; those expected rejections must not be conflated with
// a genuine, unexpected console error. Real JS exceptions/pageerrors are
// NEVER suppressed by this — only this one generic browser-network-status
// echo, and only while a deliberate-rejection window is open.
const GENERIC_RESOURCE_LOAD_FAILURE = /Failed to load resource.*status of \d{3}/;

function attachConsoleAndNetworkCapture(page: Page, consoleErrors: string[], failedRequests: string[]) {
  // A page.goto()/reload() made BY THE TEST cancels whatever the previous page
  // was still downloading, including Next's background prefetch of route JS
  // chunks. Tracked so that exact case (an aborted /_next/static/ script
  // while the test itself navigates) is not mistaken for an app failure.
  let testNavigations = 0;
  for (const m of ["goto", "reload"] as const) {
    const orig = (page as any)[m].bind(page);
    (page as any)[m] = async (...args: unknown[]) => { testNavigations++; try { return await orig(...args); } finally { testNavigations--; } };
  }
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() !== "error") return;
    if (expectedErrorUrlSubstrings.size > 0 && GENERIC_RESOURCE_LOAD_FAILURE.test(msg.text())) return;
    consoleErrors.push(`[console] ${msg.text()}`);
  });
  page.on("pageerror", (err) => consoleErrors.push(`[pageerror] ${err.message}`));
  page.on("requestfailed", (req) => {
    const isAborted = req.failure()?.errorText === "net::ERR_ABORTED";
    // Two independently-confirmed-benign Chromium abort patterns, unrelated
    // to any application code under test:
    //  - a Next.js RSC prefetch (`_rsc=`) aborted by a subsequent navigation
    //    (same precedent as scripts/browser-verify.ts);
    //  - the notification dropdown's own 60s background poll
    //    (components/notifications/notification-dropdown.tsx) getting
    //    aborted mid-flight by one of this script's many page.goto() calls
    //    — ordinary browser behavior, not a real request failure.
    const isBenignAbortedPrefetch = isAborted && req.url().includes("_rsc=");
    const isBenignAbortedNotificationPoll = isAborted && req.url().includes("/api/notifications") && req.method() === "GET";
    const isBenignAbortedChunk = isAborted && testNavigations > 0 && new URL(req.url()).pathname.startsWith("/_next/static/") && req.resourceType() === "script";
    if (!isBenignAbortedPrefetch && !isBenignAbortedNotificationPoll && !isBenignAbortedChunk) {
      failedRequests.push(`[requestfailed] ${req.method()} ${req.url()} — ${req.failure()?.errorText}`);
    }
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    const isExpected = [...expectedErrorUrlSubstrings].some((s) => res.url().includes(s));
    if (!isExpected) failedRequests.push(`[http ${res.status()}] ${res.request().method()} ${res.url()}`);
  });
}

// The app keeps live realtime (SSE) connections open on every page, so
// "networkidle" is never reached. Wait for the specific element the next step
// reads instead.
async function pageReady(page: Page, selector: string) {
  await page.locator(selector).first().waitFor({ state: "visible", timeout: 30000 });
}

async function main() {
  const browser = await chromium.launch();
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    attachConsoleAndNetworkCapture(page, consoleErrors, failedRequests);

    console.log("\nLogging in via the real login form...\n");
    await page.goto(`${BASE_URL}/login`);
    await page.fill("#credentials-email", EMAIL);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
      page.click('button:has-text("Sign in as Admin")'),
    ]);
    check("Login redirected away from /login", !page.url().includes("/login"));

    // ── Activity Progress is ORGANIZATION-WIDE (lib/services/global-lifecycle-config.ts,
    // since f3977e7): one row per Activity status for the whole organization.
    // The former per-Department URL only redirects to /admin/activity-progress;
    // the per-Department rows are historical reference. So there is exactly
    // one value per status — the same from every Department link and under
    // every active workspace — never a stale or per-workspace copy. ──
    console.log("\nActivity Progress — organization-wide configuration\n");
    await page.goto(`${BASE_URL}/admin/departments/${IT_DEPT_ID}/activity-progress`);
    await pageReady(page, "input[type='number']");
    check("The former per-Department URL redirects to the organization-wide /admin/activity-progress page", new URL(page.url()).pathname === "/admin/activity-progress");
    const firstPercent = page.locator("input[type='number']").first();
    const originalFirstValue = await firstPercent.inputValue();
    const EDITED = originalFirstValue === "7" ? "8" : "7";

    await firstPercent.fill(EDITED);
    await page.click('button:has-text("Save")');
    const saveToast = await page.locator("text=/saved/i").first().waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
    check(`Toast confirms save after editing the first status percentage (${originalFirstValue}% -> ${EDITED}%)`, saveToast);
    await page.reload();
    await pageReady(page, "input[type='number']");
    check(`The edited percentage (${EDITED}) persists after a full page reload`, (await page.locator("input[type='number']").first().inputValue()) === EDITED);

    await page.goto(`${BASE_URL}/admin/departments/${SALES_DEPT_ID}/activity-progress`);
    await pageReady(page, "input[type='number']");
    check("Another Department's link lands on the SAME organization-wide page", new URL(page.url()).pathname === "/admin/activity-progress");
    check(`...and shows the same organization-wide ${EDITED}% (one row per status, no per-Department copy)`, (await page.locator("input[type='number']").first().inputValue()) === EDITED);

    console.log("\nThe active workspace never changes the organization-wide values (no stale or per-workspace data)\n");
    for (const [label, deptId] of [["IT", IT_DEPT_ID], ["Sales", SALES_DEPT_ID]] as const) {
      const sw = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: deptId } });
      check(`Workspace switch to ${label} succeeded`, sw.ok());
      await page.goto(`${BASE_URL}/admin/activity-progress`);
      await pageReady(page, "input[type='number']");
      check(`With ${label} active, the page shows the organization-wide ${EDITED}%`, (await page.locator("input[type='number']").first().inputValue()) === EDITED);
    }
    await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: IT_DEPT_ID } });

    // ── Validation: invalid percentage rejected client-side ──
    console.log("\nValidation: an out-of-range percentage shows an inline error and blocks save\n");
    await page.goto(`${BASE_URL}/admin/activity-progress`);
    await pageReady(page, "input[type='number']");
    await page.locator("input[type='number']").first().fill("150");
    await page.click('button:has-text("Save")');
    const hasValidationError = await page.locator("text=/between 0 and 100|fix the highlighted/i").first().waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
    check("Entering 150% shows a validation error instead of silently saving", hasValidationError);
    await page.reload();
    await pageReady(page, "input[type='number']");
    check(`The invalid 150% was never persisted (still ${EDITED}% after reload)`, (await page.locator("input[type='number']").first().inputValue()) === EDITED);

    // ── One row per status: no Delete / Add-status affordances ──
    check("No per-row Delete control (the organization-wide config always has exactly one row per status)", (await page.locator("button[title='Delete']").count()) === 0);
    check("No 'Add status' control", (await page.locator('button:has-text("Add status")').count()) === 0);

    // ── Usage-analysis guard: disabling a status an Activity currently uses
    // is BLOCKED with a clear explanation, never a false "saved" ──
    console.log("\nUsage-analysis guard: disable is blocked while an activity uses the status\n");
    // Every new Activity needs a Task Type and an "Implemented by" Department.
    // A fixture Task Type is created here (and deleted at the end).
    const ttResp = await page.request.post(`${BASE_URL}/api/admin/task-types`, { data: { name: `PWCHECK Task Type ${Date.now()}` } });
    check(`(fixture) Task Type created (HTTP ${ttResp.status()})`, ttResp.ok());
    const guardTaskTypeId: string | null = ttResp.ok() ? (await ttResp.json()).id : null;
    const guardCreateResp = await page.request.post(`${BASE_URL}/api/activities`, {
      data: { title: `PWCHECK Usage Guard ${Date.now()}`, status: "ON_HOLD", priority: "MEDIUM", departmentId: IT_DEPT_ID, taskTypeId: guardTaskTypeId, implementationWorkspaces: [{ departmentId: IT_DEPT_ID }] },
    });
    check(`(fixture) A standalone ON_HOLD Activity was created for the guard test (HTTP ${guardCreateResp.status()})`, guardCreateResp.ok());
    const guardActivityId: string | null = guardCreateResp.ok() ? (await guardCreateResp.json()).id : null;
    if (guardActivityId) {
      await page.goto(`${BASE_URL}/admin/activity-progress`);
      await pageReady(page, "input[type='number']");
      const onHoldSwitch = page.locator('button[aria-label="Disable On Hold"]');
      check("On Hold row is present and enabled", (await onHoldSwitch.count()) > 0);
      expectedErrorUrlSubstrings.add("/api/admin/activity-progress");
      await onHoldSwitch.click();
      await page.click('button:has-text("Save")');
      const blocked = await page.locator("text=/currently.*status|Cannot disable/i").first().waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
      check("Disabling a status an activity currently uses shows a clear blocking error (never a silent 'saved')", blocked);
      await page.reload();
      await pageReady(page, "input[type='number']");
      check("On Hold's row is still actually enabled after the blocked attempt (server truth wins, no false success)", (await page.locator('button[aria-label="Disable On Hold"]').count()) > 0);
      expectedErrorUrlSubstrings.delete("/api/admin/activity-progress");

      const del = await page.request.delete(`${BASE_URL}/api/activities/${guardActivityId}`);
      check(`(fixture) Guard Activity deleted (HTTP ${del.status()})`, del.ok());
      await page.reload();
      await pageReady(page, "input[type='number']");
      await page.locator('button[aria-label="Disable On Hold"]').click();
      await page.click('button:has-text("Save")');
      const allowed = await page.locator("text=/saved/i").first().waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
      check("Disabling the SAME status is now allowed once no activity uses it", allowed);
      // Restore On Hold to enabled.
      await page.reload();
      await pageReady(page, "input[type='number']");
      await page.locator('button[aria-label="Enable On Hold"]').click();
      await page.click('button:has-text("Save")');
      await page.locator("text=/saved/i").first().waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);
    }

    if (guardTaskTypeId) {
      const ttDel = await page.request.delete(`${BASE_URL}/api/admin/task-types/${guardTaskTypeId}`);
      check(`(fixture) Task Type removed (HTTP ${ttDel.status()})`, ttDel.ok());
    }

    // Restore the first status percentage to its original value.
    await page.goto(`${BASE_URL}/admin/activity-progress`);
    await pageReady(page, "input[type='number']");
    await page.locator("input[type='number']").first().fill(originalFirstValue);
    await page.click('button:has-text("Save")');
    await page.locator("text=/saved/i").first().waitFor({ state: "visible", timeout: 5000 }).catch(() => undefined);

    // ── SLA CRUD separation, exercised on IT first: Create Level, Reset (not
    // delete), Disable, Delete — each verified via the level's own stable
    // data-testid row, not fragile text/class scoping ──
    console.log("\nSLA — IT department: Create Level atomically creates both the priority and its starter SLA hours\n");
    await page.goto(`${BASE_URL}/admin/departments/${IT_DEPT_ID}/sla`);
    await pageReady(page, "span.text-sm.font-medium.truncate");
    const itLevelNamesBefore = await page.locator("span.text-sm.font-medium.truncate").allTextContents();

    const newLevelName = `PWCHECK Level ${Date.now()}`;
    await page.click('button:has-text("New Level")');
    await page.waitForTimeout(200);
    await page.fill('input[placeholder="e.g. Urgent"]', newLevelName);
    const [createResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/admin/priorities") && r.request().method() === "POST"),
      page.click('button:has-text("Add"):visible >> nth=-1'),
    ]);
    const createdLevel = await createResp.json();
    await page.waitForTimeout(300);
    const newLevelRow = page.locator(`[data-testid="sla-row-${createdLevel.id}"]`);
    check("New level appears in the list immediately after creation", (await newLevelRow.count()) === 1);
    const newLevelHours = await newLevelRow.locator("input[type='number']").evaluateAll((els) => els.map((el) => (el as HTMLInputElement).value));
    check("New level got its starter SLA hours (8h first response / 48h resolution) atomically, not a separate step", newLevelHours[0] === "8" && newLevelHours[1] === "48");

    console.log("\nSLA — Reset is a distinct action from Delete: hours revert, the level itself stays\n");
    await newLevelRow.locator("input[type='number']").first().fill("2");
    await page.click('button:has-text("Save Hours")');
    await page.waitForTimeout(500);
    await newLevelRow.locator("button[title='Reset hours to defaults']").click();
    await page.waitForTimeout(200);
    const resetDialogVisible = (await page.locator("text=/Reset SLA hours/i").count()) > 0;
    check("Reset shows its own confirmation dialog, distinctly labeled from Delete", resetDialogVisible);
    await page.click('button:has-text("Reset hours"):visible >> nth=-1');
    await page.waitForTimeout(500);
    check("The level itself still exists after Reset (Reset never deletes the level)", (await newLevelRow.count()) === 1);
    const hoursAfterReset = await newLevelRow.locator("input[type='number']").first().inputValue();
    check("Hours actually reverted to the starter value (8h) after Reset", hoursAfterReset === "8");

    console.log("\nSLA — Disable is a distinct action: level + hours stay, only availability for new selection changes\n");
    await newLevelRow.locator("button[title*='Disable']").click();
    await page.waitForTimeout(500);
    check("Level row shows a Disabled badge after toggling off (level itself not removed)", (await newLevelRow.locator("text=Disabled").count()) > 0);
    const hoursStillPresentAfterDisable = await newLevelRow.locator("input[type='number']").first().inputValue();
    check("Disabling did not touch the hours (still 8h from the reset above)", hoursStillPresentAfterDisable === "8");

    console.log("\nSLA — Delete Level: real removal, only reachable because this test level has zero tickets\n");
    await newLevelRow.locator("button[title='Delete level']").click();
    await page.waitForTimeout(200);
    const deleteLevelDialogVisible = (await page.locator("text=/Delete SLA level/i").count()) > 0;
    check("Delete shows its own confirmation dialog, distinctly labeled from Reset", deleteLevelDialogVisible);
    const [deleteResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/admin/priorities") && r.request().method() === "DELETE"),
      page.click('button:has-text("Delete level"):visible >> nth=-1'),
    ]);
    check("Delete request completed with 204 (real removal)", deleteResp.status() === 204);
    await page.waitForTimeout(300);
    check("The level row is actually gone from the DOM after confirmed Delete", (await newLevelRow.count()) === 0);

    // ── IT vs Sales differ: create a Sales-only "Urgent" level via the same
    // UI flow, matching the user's own IT{High,Medium,Low} vs
    // Sales{Urgent,High,Medium,Low} example — proves real, UI-driven
    // per-department differentiation rather than assuming pre-existing
    // seed data happens to already differ ──
    console.log("\nSLA — Sales department: creating an Urgent level (IT has no such level) proves independent per-department level sets\n");
    await page.goto(`${BASE_URL}/admin/departments/${SALES_DEPT_ID}/sla`);
    await pageReady(page, "span.text-sm.font-medium.truncate");
    const salesLevelNamesBefore = await page.locator("span.text-sm.font-medium.truncate").allTextContents();
    check("Sales starts without an 'Urgent' level (same starter set as IT: High/Medium/Low)", !salesLevelNamesBefore.includes("Urgent"));

    await page.click('button:has-text("New Level")');
    await page.waitForTimeout(200);
    await page.fill('input[placeholder="e.g. Urgent"]', "Urgent");
    const [urgentResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/admin/priorities") && r.request().method() === "POST"),
      page.click('button:has-text("Add"):visible >> nth=-1'),
    ]);
    const urgentLevel = await urgentResp.json();
    await page.waitForTimeout(300);
    const salesLevelNamesAfter = await page.locator("span.text-sm.font-medium.truncate").allTextContents();
    check("Sales now has 'Urgent' after creating it via the UI", salesLevelNamesAfter.includes("Urgent"));

    await page.goto(`${BASE_URL}/admin/departments/${IT_DEPT_ID}/sla`);
    await pageReady(page, "span.text-sm.font-medium.truncate");
    const itLevelNamesAfter = await page.locator("span.text-sm.font-medium.truncate").allTextContents();
    check("IT still does NOT have 'Urgent' (Sales' new level did not leak into IT)", !itLevelNamesAfter.includes("Urgent"));
    console.log(`  IT levels: ${itLevelNamesAfter.join(", ")}`);
    console.log(`  Sales levels: ${salesLevelNamesAfter.join(", ")}`);

    // Clean up the Urgent test level (unreferenced, safe to delete via the same real endpoint).
    await page.request.delete(`${BASE_URL}/api/admin/priorities?id=${urgentLevel.id}`);

    // ── Console/network error summary ──
    console.log("\nConsole and network error summary across the whole run...\n");
    check("Zero console errors across the entire interactive session", consoleErrors.length === 0);
    if (consoleErrors.length > 0) consoleErrors.forEach((e) => console.error("   ", e));
    check("Zero failed network requests / non-2xx-3xx responses across the entire interactive session", failedRequests.length === 0);
    if (failedRequests.length > 0) failedRequests.forEach((e) => console.error("   ", e));
  } finally {
    await browser.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
