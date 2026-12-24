/**
 * Real interactive browser verification for this task's two parts:
 *
 *  Part 1 — specific backend error messages (lib/api-errors.ts) actually
 *  reach the user: a duplicate Ticket Status shows the real "already
 *  exists" reason (not the old generic "Failed to create status"), an
 *  invalid value shows an inline field error, and the Create dialog never
 *  closes on failure while preserving what was typed.
 *
 *  Part 2 — GLOBAL Activity Status editing (label/color): Activity
 *  Statuses are one organization-wide lifecycle (commit f3977e7). Renaming
 *  and recoloring TODO leaves the other statuses untouched, persists across a
 *  refresh (UI and API, scope "global"), and the new label shows up in the
 *  real consumer surfaces (Activity Grid, Activity List, activities Gantt,
 *  Resource Planning's Unscheduled panel) in more than one Department
 *  (Finance and IT). The original label/color is restored afterwards.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-error-messages-and-activity-statuses.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page, type ConsoleMessage } from "playwright";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const EMAIL = browserTestEmail();
const PASSWORD = browserTestPassword();
const IT_DEPT_ID = "dept-it";
const FINANCE_DEPT_ID = "dept-finance";
const RUN_ID = Date.now();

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
    if (msg.type() !== "error") return;
    // Part 1 of this script DELIBERATELY submits a duplicate name and an
    // invalid color to POST /api/admin/statuses to prove the specific error
    // messages reach the user — Chrome logs the resulting 409/422 responses
    // to the console itself. That's the intended, exercised behavior, not a
    // real bug, so it's excluded from the "zero console errors" bar here.
    if (/Failed to load resource.*status of (409|422)/.test(msg.text())) return;
    consoleErrors.push(`[console] ${msg.text()}`);
  });
  page.on("pageerror", (err) => consoleErrors.push(`[pageerror] ${err.message}`));
  page.on("requestfailed", (req) => {
    const isAborted = req.failure()?.errorText === "net::ERR_ABORTED";
    const isBenignAbortedPrefetch = isAborted && req.url().includes("_rsc=");
    const isBenignAbortedNotificationPoll = isAborted && req.url().includes("/api/notifications") && req.method() === "GET";
    // A static JS chunk (e.g. a route's error boundary) still loading when the test navigates away is cancelled by the browser — aborted, not failed.
    const isBenignAbortedStaticChunk = isAborted && req.url().includes("/_next/static/") && req.method() === "GET";
    // The app's live (SSE) connections — /api/{activities,projects,tickets,notifications}/stream — are closed
    // by the browser on every navigation; that abort is expected and the connections themselves are kept.
    const isBenignAbortedLiveStream = isAborted && req.method() === "GET" && /\/api\/(activities|projects|tickets(\/[^/]+)?|notifications)\/stream(\?|$)/.test(new URL(req.url()).pathname + "?");
    if (!isBenignAbortedPrefetch && !isBenignAbortedNotificationPoll && !isBenignAbortedStaticChunk && !isBenignAbortedLiveStream) {
      failedRequests.push(`[requestfailed] ${req.method()} ${req.url()} — ${req.failure()?.errorText}`);
    }
  });
  page.on("response", (res) => {
    if (res.status() < 400) return;
    // Same deliberate negative-path exception as above, scoped to exactly
    // the two intentional POSTs Part 1 makes (duplicate name -> 409,
    // invalid color -> 422) against this one endpoint.
    const isDeliberateStatusValidationCheck = res.url().includes("/api/admin/statuses") && res.request().method() === "POST" && (res.status() === 409 || res.status() === 422);
    if (isDeliberateStatusValidationCheck) return;
    failedRequests.push(`[http ${res.status()}] ${res.request().method()} ${res.url()}`);
  });
}

/** The POST the Add Status dialog sends — the deterministic "submit finished" signal. */
function statusPostResponse(page: Page) {
  return page.waitForResponse((r) => r.url().includes("/api/admin/statuses") && r.request().method() === "POST", { timeout: 30000 });
}

async function main() {
  const browser = await chromium.launch();
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];
  let createdActivityId: string | null = null;
  let createdItActivityId: string | null = null;
  let originalTodo: { label: string; color: string; sortOrder: number } | null = null;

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

    const switchToAll = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: "ALL" } });
    check("Workspace switch to 'All Workspaces' succeeded", switchToAll.ok());

    // ══════════════════════════════════════════════════════════════════
    // PART 1 — specific backend error messages reach the user
    // ══════════════════════════════════════════════════════════════════
    console.log("\n=== Part 1: Ticket Status create — specific error messages ===\n");
    await page.goto(`${BASE_URL}/admin/statuses`);
    // The app keeps live connections (SSE) open, so "networkidle" never settles — wait for the real UI instead.
    await page.locator('button:has-text("Add Status")').waitFor({ state: "visible", timeout: 60000 });

    console.log("\nStep 1: attempt to create a DUPLICATE status name in IT ('Open' already exists there)\n");
    await page.click('button:has-text("Add Status")');
    await page.waitForTimeout(200);
    const deptSelect = page.locator('[role="combobox"]').filter({ hasText: /Choose a department|IT Department|Finance|Sales/ }).first();
    await deptSelect.click();
    await page.waitForTimeout(150);
    await page.getByRole("option", { name: "IT Department" }).click();
    await page.fill("#name", "Open");
    await page.fill("#order", "99");
    await Promise.all([statusPostResponse(page), page.click('button:has-text("Create")')]);
    await page.locator("[data-sonner-toast]").first().waitFor({ state: "visible", timeout: 10000 }).catch(() => undefined);

    const toastText = await page.locator("[data-sonner-toast]").first().textContent().catch(() => null);
    check(
      `Toast shows the SPECIFIC duplicate reason, not the generic "Failed to create status" (got: "${toastText}")`,
      !!toastText && /already exists/i.test(toastText) && !/^Failed to create status$/i.test(toastText.trim())
    );
    const dialogStillOpen = await page.locator('div[role="dialog"]:has-text("Add Status")').isVisible().catch(() => false);
    check("Dialog stays OPEN after the failure (not closed)", dialogStillOpen);
    const nameValuePreserved = await page.locator("#name").inputValue();
    check(`Entered value "Open" is preserved in the Name field after failure (got: "${nameValuePreserved}")`, nameValuePreserved === "Open");

    console.log("\nStep 2: fix the name but submit an INVALID color — expect an inline field error, not just a toast\n");
    await page.fill("#name", `TEST STATUS ${RUN_ID}`);
    const colorTextInput = page.locator('input[placeholder="#6366f1"]');
    await colorTextInput.fill("not-a-color");
    await Promise.all([statusPostResponse(page), page.click('button:has-text("Create")')]);
    await page.locator("p.text-destructive").first().waitFor({ state: "visible", timeout: 10000 }).catch(() => undefined);
    const inlineColorError = await page.locator("p.text-destructive").first().textContent().catch(() => null);
    check(`Inline field error appears under the Color field (got: "${inlineColorError}")`, !!inlineColorError && inlineColorError.trim().length > 0);
    const dialogStillOpen2 = await page.locator('div[role="dialog"]:has-text("Add Status")').isVisible().catch(() => false);
    check("Dialog still open after the validation failure too", dialogStillOpen2);
    const nameStillPreserved = await page.locator("#name").inputValue();
    check(`Name value is STILL preserved through a second failed attempt (got: "${nameStillPreserved}")`, nameStillPreserved === `TEST STATUS ${RUN_ID}`);

    console.log("\nStep 3: fix the color too and confirm a real create actually succeeds (proves the form isn't just permanently broken)\n");
    await colorTextInput.fill("#ff8800");
    await page.click('button:has-text("Create")');
    const createdToast = await page.locator("text=/created/i").first().waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
    check("A valid submission after fixing both fields succeeds", createdToast);

    // Clean up the just-created test status via the real API (same effect as clicking Delete).
    {
      const listResp = await page.request.get(`${BASE_URL}/api/admin/statuses?departmentId=${IT_DEPT_ID}`);
      if (listResp.ok()) {
        const body = await listResp.json();
        const created = (Array.isArray(body) ? body : body.statuses ?? []).find((s: any) => s.name === `TEST STATUS ${RUN_ID}`);
        if (created) await page.request.delete(`${BASE_URL}/api/admin/statuses?id=${created.id}`);
      }
    }

    // ══════════════════════════════════════════════════════════════════
    // PART 2 — GLOBAL Activity Status editing (label/color)
    // Activity Statuses are one organization-wide lifecycle (commit f3977e7,
    // lib/services/global-lifecycle-config.ts): the admin page has no
    // department picker, and a rename applies in every Department.
    // ══════════════════════════════════════════════════════════════════
    console.log("\n=== Part 2: Activity Statuses — global label/color ===\n");
    const statusRow = (key: string) => page.locator("div.px-3").filter({ has: page.locator("span.font-mono", { hasText: new RegExp(`^${key}$`) }) }).first();
    const todoRow = statusRow("TODO");
    const inProgressRow = statusRow("IN_PROGRESS");
    await page.goto(`${BASE_URL}/admin/activity-statuses`);
    await todoRow.waitFor({ state: "visible", timeout: 60000 });
    check("Activity Statuses admin page renders the global configuration (TODO row present, no department picker)",
      (await todoRow.count()) === 1 && (await page.locator("main").getByText("Choose a department…").count()) === 0);

    console.log("\nReading the current TODO and IN_PROGRESS values (baseline)...\n");
    const todoLabelInput = todoRow.locator('input[placeholder="Display label"]');
    const todoColorInput = todoRow.locator('input[type="color"]');
    originalTodo = { label: await todoLabelInput.inputValue(), color: await todoColorInput.inputValue(), sortOrder: 0 };
    const inProgressLabelBefore = await inProgressRow.locator('input[placeholder="Display label"]').inputValue().catch(() => null);
    check(`TODO and IN_PROGRESS labels read successfully as baseline (got: "${originalTodo.label}", "${inProgressLabelBefore}")`, !!originalTodo.label && !!inProgressLabelBefore);

    console.log("\nRenaming/recoloring the global TODO status...\n");
    const NEW_LABEL = `New Activity ${RUN_ID}`;
    const NEW_COLOR = "#ff00aa";
    await todoLabelInput.fill(NEW_LABEL);
    await todoColorInput.fill(NEW_COLOR);
    const [savePatch] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/admin/activity-statuses") && r.request().method() === "PATCH", { timeout: 30000 }),
      page.click('button:has-text("Save")'),
    ]);
    const saveToast = await page.locator("text=/saved/i").first().waitFor({ state: "visible", timeout: 10000 }).then(() => true).catch(() => false);
    check("Save succeeded for the renamed/recolored TODO status (200 + success toast)", savePatch.ok() && saveToast);

    console.log("\nOther statuses must be untouched by the TODO edit\n");
    const inProgressLabelAfter = await inProgressRow.locator('input[placeholder="Display label"]').inputValue().catch(() => null);
    check(`IN_PROGRESS label is UNCHANGED after the TODO edit (before: "${inProgressLabelBefore}", after: "${inProgressLabelAfter}")`, inProgressLabelAfter === inProgressLabelBefore);

    console.log("\nHard-refreshing — the rename/recolor must persist server-side\n");
    await page.reload();
    await todoRow.waitFor({ state: "visible", timeout: 60000 });
    const labelAfterRefresh = await todoLabelInput.inputValue().catch(() => null);
    check(`TODO's new label survives a hard refresh (got: "${labelAfterRefresh}")`, labelAfterRefresh === NEW_LABEL);
    const colorAfterRefresh = await todoColorInput.inputValue().catch(() => null);
    check(`TODO's new color survives a hard refresh (got: "${colorAfterRefresh}")`, (colorAfterRefresh ?? "").toLowerCase() === NEW_COLOR);
    const apiRows = await page.request.get(`${BASE_URL}/api/admin/activity-statuses`).then((r) => (r.ok() ? r.json() : null)).catch(() => null);
    const apiTodo = (apiRows?.rows ?? []).find((r: any) => r.status === "TODO");
    check(`The API reports the global scope and the new TODO label/color (scope: "${apiRows?.scope}")`, apiRows?.scope === "global" && apiTodo?.label === NEW_LABEL && String(apiTodo?.color).toLowerCase() === NEW_COLOR);

    // ── Consumer surfaces: Activity Grid / List / Gantt / Resource Planning ──
    console.log("\nCreating a real Finance TODO activity via the API, and checking the new label/color show up in every real consumer...\n");
    // Task Type and an explicit "Implemented by" Workspace are required on every Activity (POST /api/activities) —
    // use any active Task Type, and implement each verification Activity in its own Department.
    const taskTypes = await page.request.get(`${BASE_URL}/api/task-types`).then((r) => (r.ok() ? r.json() : [])).catch(() => []);
    const taskTypeId: string | undefined = Array.isArray(taskTypes) ? taskTypes[0]?.id : undefined;
    check("An active Task Type is available for the verification activities", !!taskTypeId);
    const activityResp = await page.request.post(`${BASE_URL}/api/activities`, {
      data: { title: `PWCHECK Finance Status Label ${RUN_ID}`, status: "TODO", priority: "MEDIUM", departmentId: FINANCE_DEPT_ID, taskTypeId, implementationWorkspaces: [{ departmentId: FINANCE_DEPT_ID }] },
    });
    check("Creating the Finance verification activity succeeded", activityResp.ok());
    if (activityResp.ok()) {
      const created = await activityResp.json();
      createdActivityId = created.id;

      const switchToFinance = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: FINANCE_DEPT_ID } });
      check("Workspace switch to Finance (for consumer-surface checks) succeeded", switchToFinance.ok());

      console.log("\nActivity Grid...\n");
      await page.goto(`${BASE_URL}/activities`);
      await page.getByText(`PWCHECK Finance Status Label ${RUN_ID}`).first().waitFor({ state: "visible", timeout: 60000 }).catch(() => undefined);
      check(`Activity Grid shows the department's new label "${NEW_LABEL}"`, (await page.locator(`text=${NEW_LABEL}`).count()) > 0);

      console.log("\nActivity List...\n");
      await page.goto(`${BASE_URL}/activities?view=list`);
      await page.getByText(`PWCHECK Finance Status Label ${RUN_ID}`).first().waitFor({ state: "visible", timeout: 60000 }).catch(() => undefined);
      check(`Activity List shows the department's new label "${NEW_LABEL}"`, (await page.locator(`text=${NEW_LABEL}`).count()) > 0);

      console.log("\nActivities Gantt...\n");
      await page.goto(`${BASE_URL}/activities/gantt?departmentId=${FINANCE_DEPT_ID}`);
      // The Activity Gantt has no Expected/Actual toggle — its heading + status legend are the readiness signal.
      await page.getByText("Activity Gantt", { exact: true }).first().waitFor({ state: "visible", timeout: 60000 });
      await page.getByText(NEW_LABEL).first().waitFor({ state: "attached", timeout: 15000 }).catch(() => undefined);
      check(`Activities Gantt shows the department's new label "${NEW_LABEL}" (legend or bar tooltip)`, (await page.locator(`text=${NEW_LABEL}`).count()) > 0);

      console.log("\nResource Planning (Unscheduled panel — this activity has no dates/assignee)...\n");
      await page.goto(`${BASE_URL}/projects/resource-planning?departmentId=${FINANCE_DEPT_ID}`);
      await page.getByTestId("timeline-mode-toggle").waitFor({ state: "visible", timeout: 60000 });
      await page.getByText(`PWCHECK Finance Status Label ${RUN_ID}`).first().waitFor({ state: "attached", timeout: 15000 }).catch(() => undefined);
      check(`Resource Planning's Unscheduled panel shows the department's new label "${NEW_LABEL}"`, (await page.locator(`text=${NEW_LABEL}`).count()) > 0);

      console.log("\nThe same global label applies in ANOTHER department (IT)...\n");
      const itActivityResp = await page.request.post(`${BASE_URL}/api/activities`, {
        data: { title: `PWCHECK IT Status Label ${RUN_ID}`, status: "TODO", priority: "MEDIUM", departmentId: IT_DEPT_ID, taskTypeId, implementationWorkspaces: [{ departmentId: IT_DEPT_ID }] },
      });
      check("Creating the IT verification activity succeeded", itActivityResp.ok());
      if (itActivityResp.ok()) {
        createdItActivityId = (await itActivityResp.json()).id;
        await page.goto(`${BASE_URL}/projects/resource-planning?departmentId=${IT_DEPT_ID}`);
        await page.getByTestId("timeline-mode-toggle").waitFor({ state: "visible", timeout: 60000 });
        await page.getByText(`PWCHECK IT Status Label ${RUN_ID}`).first().waitFor({ state: "attached", timeout: 15000 }).catch(() => undefined);
        check(`Resource Planning (IT) Unscheduled panel shows the same global label "${NEW_LABEL}"`, (await page.locator(`text=${NEW_LABEL}`).count()) > 0);
      }
    }

    // ── Console/network error summary ──
    console.log("\nConsole and network error summary across the whole run...\n");
    check("Zero console errors across the entire interactive session", consoleErrors.length === 0);
    if (consoleErrors.length > 0) consoleErrors.forEach((e) => console.error("   ", e));
    check("Zero failed network requests across the entire interactive session", failedRequests.length === 0);
    if (failedRequests.length > 0) failedRequests.forEach((e) => console.error("   ", e));
  } finally {
    console.log("\nCleaning up test data (delete the verification activities, restore the global TODO status)...\n");
    // A bare fetch() here has no session cookie — /api/activities and
    // /api/admin/activity-statuses both require auth, so cleanup must go
    // through a real logged-in browser context, not a raw HTTP call.
    if (createdActivityId || createdItActivityId || originalTodo) {
      try {
        const restoreContext = await browser.newContext();
        const restorePage = await restoreContext.newPage();
        await restorePage.goto(`${BASE_URL}/login`);
        await restorePage.fill("#credentials-email", EMAIL);
        await restorePage.fill("#credentials-password", PASSWORD);
        await Promise.all([
          restorePage.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
          restorePage.click('button:has-text("Sign in as Admin")'),
        ]);

        for (const id of [createdActivityId, createdItActivityId]) {
          if (!id) continue;
          const deleteResp = await restorePage.request.delete(`${BASE_URL}/api/activities/${id}`);
          check("Cleanup: verification activity deleted", deleteResp.ok());
        }

        if (originalTodo) {
          const rowsResp = await restorePage.request.get(`${BASE_URL}/api/admin/activity-statuses`);
          if (rowsResp.ok()) {
            const data = await rowsResp.json();
            const rows = (data.rows ?? []).map((r: any) =>
              r.status === "TODO" ? { ...r, label: originalTodo!.label, color: originalTodo!.color } : r
            );
            const restoreResp = await restorePage.request.patch(`${BASE_URL}/api/admin/activity-statuses`, { data: { rows } });
            const restored = restoreResp.ok() ? ((await restoreResp.json()).rows ?? []).find((r: any) => r.status === "TODO") : null;
            check("Cleanup: the global TODO status restored to its original label/color", !!restored && restored.label === originalTodo.label && String(restored.color).toLowerCase() === originalTodo.color.toLowerCase());
          } else {
            check("Cleanup: the global TODO status restored to its original label/color", false);
          }
        }

        await restoreContext.close();
      } catch (err) {
        console.warn("Cleanup failed (non-fatal to the test result, but real leftover data may remain):", err);
      }
    }
    await browser.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Browser verification crashed:", err);
  process.exit(1);
});
