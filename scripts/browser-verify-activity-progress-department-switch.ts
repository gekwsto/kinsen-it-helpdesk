/**
 * NOTE (current design): Activity progress is ORGANIZATION-WIDE since the
 * Multi-Workspace change — see the comment in main(). The original bug
 * below (stale per-department values) is covered by its global equivalent.
 *
 * Real interactive browser verification for the actual reported bug: the
 * on-page department dropdown at /admin/activity-progress ("All
 * Workspaces" mode) previously changed only a URL query param, which
 * Next.js does not remount a client component for — so
 * ActivityProgressConfigForm kept showing the PREVIOUS department's
 * percentages under the newly-selected department's label, and Saving
 * would silently overwrite the new department's real rows with the old
 * department's stale values.
 *
 * This script exercises the exact reported flow — the ON-PAGE dropdown,
 * not a deep-link URL — with IT and Finance, matching the user's own
 * example values.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-activity-progress-department-switch.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page, type ConsoleMessage } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const EMAIL = browserTestEmail();
const PASSWORD = browserTestPassword();
const IT_DEPT_ID = "dept-it";
const FINANCE_DEPT_ID = "dept-finance";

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

function attachConsoleAndNetworkCapture(page: Page, consoleErrors: string[], failedRequests: string[]) {
  page.on("console", (msg: ConsoleMessage) => {
    if (msg.type() === "error") consoleErrors.push(`[console] ${msg.text()}`);
  });
  page.on("pageerror", (err) => consoleErrors.push(`[pageerror] ${err.message}`));
  page.on("requestfailed", (req) => {
    const isAborted = req.failure()?.errorText === "net::ERR_ABORTED";
    const isBenignAbortedPrefetch = isAborted && req.url().includes("_rsc=");
    const isBenignAbortedNotificationPoll = isAborted && req.url().includes("/api/notifications") && req.method() === "GET";
    // Live-update SSE streams are aborted by every navigation (same exclusion as the other suites).
    const isBenignAbortedStream = isAborted && /\/api\/[a-z-]+(\/[^/]+)?\/stream/.test(req.url());
    // Route-chunk prefetches cancelled by a navigation (same exclusion as the other suites).
    const isBenignAbortedStaticChunk = isAborted && req.url().includes("/_next/static/");
    if (!isBenignAbortedPrefetch && !isBenignAbortedNotificationPoll && !isBenignAbortedStream && !isBenignAbortedStaticChunk) {
      failedRequests.push(`[requestfailed] ${req.method()} ${req.url()} — ${req.failure()?.errorText}`);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400) failedRequests.push(`[http ${res.status()}] ${res.request().method()} ${res.url()}`);
  });
}

async function setTodoPercent(page: Page, value: string) {
  const input = page.locator("input[type='number']").first();
  await input.fill(value);
}

async function getTodoPercent(page: Page): Promise<string> {
  return page.locator("input[type='number']").first().inputValue();
}

async function main() {
  const browser = await chromium.launch();
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    attachConsoleAndNetworkCapture(page, consoleErrors, failedRequests);

    console.log("\nLogging in and switching to 'All Workspaces' (the mode that shows the on-page department dropdown)...\n");
    await page.goto(`${BASE_URL}/login`);
    await page.fill("#credentials-email", EMAIL);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([
      page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
      page.click('button:has-text("Sign in as Admin")'),
    ]);
    check("Login redirected away from /login", !page.url().includes("/login"));

    const switchToAll = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: "ALL" } });
    check("Workspace switch to 'All Workspaces' succeeded", switchToAll.ok());

    // Since the Multi-Workspace change the status -> progress% mapping is
    // ORGANIZATION-WIDE (lib/services/global-lifecycle-config.ts;
    // getActivityProgressFromStatus ignores the department). The original
    // per-department assertions (IT 0% vs Finance 10%) therefore no longer
    // describe the product; the equivalent guarantees are verified instead:
    // the page never shows stale/foreign values when the workspace changes,
    // a save persists server-side, and Activities in DIFFERENT departments
    // with the same status get the SAME (global) progress. Readiness is
    // deterministic (visible inputs / awaited API responses) — never
    // "networkidle", which the app's live SSE streams never reach.
    const openPage = async () => {
      await page.goto(`${BASE_URL}/admin/activity-progress`);
      await page.getByRole("heading", { name: "Activity Progress" }).waitFor({ timeout: 60000 });
      await page.locator("input[type='number']").first().waitFor({ state: "visible", timeout: 60000 });
    };
    const save = async () => {
      const resp = page.waitForResponse((r) => r.url().includes("/api/admin/activity-progress") && r.request().method() === "PUT", { timeout: 30000 });
      await page.click('button:has-text("Save")');
      const r = await resp;
      const toast = await page.locator("text=/saved/i").first().waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
      return r.ok() && toast;
    };
    const apiRows = async () => ((await (await page.request.get(`${BASE_URL}/api/admin/activity-progress`)).json()).rows ?? []) as { status: string; progressPercent: number; isEnabled: boolean; sortOrder: number }[];

    await openPage();
    check("Activity Progress page renders the organization-wide mapping (no per-department picker)", (await page.locator('[role="combobox"]').count()) === 0);
    const firstRow = (await apiRows()).slice().sort((a, b) => a.sortOrder - b.sortOrder)[0];
    const original = await getTodoPercent(page);
    check(`First row input matches the server's ${firstRow.status} value`, Number(original) === firstRow.progressPercent);
    const v1 = original === "10" ? "11" : "10";
    const v2 = original === "15" ? "16" : "15";

    try {
      // ── Step 1: set the first status to v1 and save ──
      console.log(`\nStep 1: set ${firstRow.status} = ${v1}% and save\n`);
      await setTodoPercent(page, v1);
      check("Save succeeded", await save());
      check("Server persisted the new value", (await apiRows()).find((r) => r.status === firstRow.status)?.progressPercent === Number(v1));

      // ── Step 2: switching workspaces never shows another value ──
      console.log("\nStep 2: switch workspace IT -> Finance — the same global value everywhere\n");
      await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: IT_DEPT_ID } });
      await openPage();
      check(`Workspace IT shows the global ${v1}%`, (await getTodoPercent(page)) === v1);
      await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: FINANCE_DEPT_ID } });
      await openPage();
      check(`Workspace Finance shows the same global ${v1}% (no stale/foreign values)`, (await getTodoPercent(page)) === v1);

      // ── Step 3: edit under Finance, verify under IT after a hard reload ──
      console.log(`\nStep 3: change to ${v2}% under Finance, verify under IT after a hard reload\n`);
      await setTodoPercent(page, v2);
      check("Save succeeded under Finance", await save());
      await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: IT_DEPT_ID } });
      await page.reload();
      await page.locator("input[type='number']").first().waitFor({ state: "visible", timeout: 60000 });
      check(`IT shows ${v2}% after a hard reload (server-persisted, one global mapping)`, (await getTodoPercent(page)) === v2);

      // ── Step 4: Activities in IT and Finance with the same status get the same progress ──
      console.log("\nStep 4: an IT activity and a Finance activity with the same status show the same (global) progress\n");
      const taskTypes = (await (await page.request.get(`${BASE_URL}/api/task-types`)).json()) as { id: string }[];
      const mk = (title: string, dept: string) =>
        page.request.post(`${BASE_URL}/api/activities`, { data: { title, status: firstRow.status, priority: "MEDIUM", departmentId: dept, taskTypeId: taskTypes[0]?.id, implementationWorkspaces: [{ departmentId: dept }] } });
      const itResp = await mk(`PWCHECK IT Compare ${Date.now()}`, IT_DEPT_ID);
      const finResp = await mk(`PWCHECK Finance Compare ${Date.now()}`, FINANCE_DEPT_ID);
      check("Created a standalone IT and a Finance activity", itResp.ok() && finResp.ok());
      if (itResp.ok() && finResp.ok()) {
        const itActivity = await itResp.json();
        const finActivity = await finResp.json();
        try {
          check(`IT activity progress = global ${v2}%`, itActivity.progress === Number(v2));
          check(`Finance activity progress = global ${v2}% (same status, same lifecycle)`, finActivity.progress === Number(v2));
          await page.goto(`${BASE_URL}/activities/${itActivity.id}`);
          await page.locator(`text=/^${v2}%$/`).first().waitFor({ timeout: 60000 }).catch(() => {});
          check(`IT activity detail page shows ${v2}%`, (await page.locator(`text=/^${v2}%$/`).count()) > 0);
          await page.goto(`${BASE_URL}/activities/${finActivity.id}`);
          await page.locator(`text=/^${v2}%$/`).first().waitFor({ timeout: 60000 }).catch(() => {});
          check(`Finance activity detail page shows ${v2}%`, (await page.locator(`text=/^${v2}%$/`).count()) > 0);
        } finally {
          await page.request.delete(`${BASE_URL}/api/activities/${itActivity.id}`);
          await page.request.delete(`${BASE_URL}/api/activities/${finActivity.id}`);
        }
      }
    } finally {
      // Restore the original organization-wide value.
      await openPage();
      await setTodoPercent(page, original);
      check(`Original ${firstRow.status} value (${original}%) restored`, (await save()) && (await apiRows()).find((r) => r.status === firstRow.status)?.progressPercent === Number(original));
      await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: "ALL" } });
    }

    // ── Console/network error summary ──
    console.log("\nConsole and network error summary across the whole run...\n");
    check("Zero console errors across the entire interactive session", consoleErrors.length === 0);
    if (consoleErrors.length > 0) consoleErrors.forEach((e) => console.error("   ", e));
    check("Zero failed network requests across the entire interactive session", failedRequests.length === 0);
    if (failedRequests.length > 0) failedRequests.forEach((e) => console.error("   ", e));
  } finally {
    await browser.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main();
