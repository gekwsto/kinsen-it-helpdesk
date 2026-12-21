/**
 * Browser verification — Organization -> SQLGeneral Users.
 *
 * The dev server talks to the real (locally placeholder) SQLGeneral/Entra
 * configuration, so live provisioning/placement is covered by
 * scripts/test-sqlgeneral-user-directory-sync.ts. This script verifies the UI:
 *  1. Tab visible only with organization.sqlgeneralSync; APIs 403 otherwise.
 *  2. "Synchronize Users" runs a read-only Preview; an unavailable source is
 *     reported clearly and writes nothing.
 *  3. Run history + run details distinguish created / queued / processing /
 *     placed / failed (seeded run + queue rows) — queued is never "placed".
 *  4. Entra "last synchronized" status never reads the SQLGeneral run.
 *  5. Existing Departments / Org. Chart tabs still work; mobile layout fits.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-sqlgeneral-users-tab.ts
 * Against `next start`: start the server with SQLGENERAL_SYNC_ENABLED=true and a
 * test-only CRON_SECRET, and pass the same CRON_SECRET to this script.
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, OrganizationSyncType, OrganizationSyncStatus, SqlGeneralUserSyncStatus } from "@prisma/client";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Sg-${RUN}-Pw!`;
const SHOTS = browserScreenshotDir("sqlgeneral-users-tab");
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
async function loginAs(page: Page, email: string) {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 60000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60000 }), page.click('button:has-text("Sign in as Admin")')]);
}
const settle = (p: Page) => p.waitForLoadState("networkidle").catch(() => undefined).then(() => p.waitForTimeout(600));

async function main() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const admin = await prisma.user.create({ data: { email: `bvsg-admin-${RUN}@kinsen.gr`, name: "BVSG Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const plain = await prisma.user.create({ data: { email: `bvsg-plain-${RUN}@kinsen.gr`, name: "BVSG Plain", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const started = new Date(Date.now() - 60_000);
  const mk = (k: string) => prisma.user.create({ data: { email: `bvsg-${k}-${RUN}@kinsen.gr`, name: `BVSG ${k}`, authProvider: AuthProvider.MICROSOFT, microsoftUserId: `oid-bvsg-${k}-${RUN}` } });
  const uPlaced = await mk("placed");
  const uQueued = await mk("queued");
  const uProcessing = await mk("processing");
  const uFailed = await mk("failed");
  const fixtureUsers = [admin.id, plain.id, uPlaced.id, uQueued.id, uProcessing.id, uFailed.id];
  await prisma.sqlGeneralUserSyncAttempt.createMany({
    data: [
      { userId: uPlaced.id, status: SqlGeneralUserSyncStatus.SUCCEEDED, sqlGeneralUsername: `P${RUN}`, lastSyncCompletedAt: new Date() },
      { userId: uQueued.id, status: SqlGeneralUserSyncStatus.PENDING, sqlGeneralUsername: `Q${RUN}` },
      { userId: uProcessing.id, status: SqlGeneralUserSyncStatus.PROCESSING, sqlGeneralUsername: `R${RUN}`, claimedAt: new Date(), claimToken: "bv" },
      { userId: uFailed.id, status: SqlGeneralUserSyncStatus.FAILED_PERMANENT, sqlGeneralUsername: `F${RUN}`, lastError: "No SQLGeneral user found", attemptCount: 5 },
    ],
  });
  const run = await prisma.organizationSyncRun.create({
    data: {
      type: OrganizationSyncType.SQLGENERAL_USER_SYNC, status: OrganizationSyncStatus.SUCCEEDED, startedAt: started, completedAt: new Date(started.getTime() + 2000), triggeredById: admin.id,
      usersScanned: 6, usersUpdated: 4, usersSkipped: 2, errorCount: 0,
      summary: {
        version: 1, counts: { total: 6, provisioned: 2, queued: 2, unchanged: 0, skipped: 1, conflict: 1, failed: 0 },
        provisionedUserIds: [uPlaced.id, uQueued.id], queuedUserIds: [uProcessing.id, uFailed.id], unchangedUserIds: [],
        issues: [{ username: "NOENTRA", mail: `noentra-${RUN}@kinsen.gr`, category: "skipped", reason: "not_in_entra" }, { username: "DUP", mail: `dup-${RUN}@kinsen.gr`, category: "conflict", reason: "duplicate_mail_in_sqlgeneral" }],
        issuesTruncated: false, primaryPlacementEnabled: false,
      },
    },
  });
  const usersBefore = await prisma.user.count();
  const extraRuns: string[] = [];

  const browser = await chromium.launch();
  try {
    console.log("\n=== 1. Access ===\n");
    const pctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const ppage = await pctx.newPage();
    await loginAs(ppage, plain.email);
    await ppage.goto(`${BASE}/organization`, { waitUntil: "domcontentloaded" });
    await ppage.getByRole("tab", { name: "Departments" }).waitFor({ timeout: 60000 });
    await settle(ppage);
    check("1a. user without organization.sqlgeneralSync: no 'SQLGeneral Users' tab", (await ppage.getByRole("tab", { name: "SQLGeneral Users" }).count()) === 0);
    const statuses = await ppage.evaluate(async () => Promise.all([
      fetch("/api/admin/sqlgeneral-user-sync/synchronize/preview", { method: "POST" }).then((r) => r.status),
      fetch("/api/admin/sqlgeneral-user-sync/synchronize/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) }).then((r) => r.status),
      fetch("/api/admin/sqlgeneral-user-sync/synchronize/runs").then((r) => r.status),
    ]));
    check("1b. ...and the APIs return 403", statuses.every((s) => s === 403), statuses);
    await pctx.close();

    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await ctx.newPage();
    await loginAs(page, admin.email);
    await page.goto(`${BASE}/organization`, { waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "SQLGeneral Users" }).waitFor({ timeout: 60000 });
    await settle(page);
    check("1c. admin sees the 'SQLGeneral Users' tab", true);

    console.log("\n=== 4. Entra status isolation ===\n");
    const latest = await page.evaluate(async () => (await (await fetch("/api/admin/organization/sync/status")).json()).latestRun);
    check("4a. Entra sync status 'latest run' is never the SQLGeneral run", !latest || (latest.id !== run.id && latest.type !== "SQLGENERAL_USER_SYNC"), latest);

    await page.getByRole("tab", { name: "SQLGeneral Users" }).click();
    await page.getByTestId("sqlgeneral-users-panel").waitFor();

    console.log("\n=== 2. Synchronize Users -> Preview ===\n");
    check("2a. one primary 'Synchronize Users' action", (await page.getByRole("button", { name: "Synchronize Users" }).count()) === 1);
    await page.getByRole("button", { name: "Synchronize Users" }).click();
    // Scoped to the panel: Next.js' own route announcer also has role="alert".
    // ...and excludes the SQLGeneral Department Mappings section's own
    // notices (data-testid "mapping-*"), which share the panel.
    const panelAlert = page.getByTestId("sqlgeneral-users-panel").locator('[role="alert"]:not([data-testid^="mapping-"])');
    await panelAlert.waitFor({ timeout: 90000 }).catch(() => undefined);
    const alertText = (await panelAlert.textContent().catch(() => "")) ?? "";
    check("2b. unavailable SQLGeneral (placeholder credentials here) reported clearly", /SQLGeneral could not be read|Microsoft Entra could not be read/.test(alertText), alertText);
    check("2c. ...no preview/apply shown, nothing written", (await page.getByTestId("sync-preview").count()) === 0 && (await prisma.user.count()) === usersBefore);

    console.log("\n=== 3. Run history + details ===\n");
    const row = page.locator(`[data-run-id="${run.id}"]`);
    await row.waitFor({ timeout: 15000 });
    const rowText = ((await row.textContent()) ?? "").replace(/\s+/g, " ");
    check("3a. history row: 2 created · 2 queued, skipped/conflicts listed", /2 created · 2 queued/.test(rowText) && /1 skipped · 1 conflicts/.test(rowText), rowText);
    const placementText = ((await row.getByTestId("run-placement").textContent()) ?? "").replace(/\s+/g, " ");
    check("3b. live placement: 1 placed · 1 queued · 1 processing · 1 failed", /1 placed · 1 queued · 1 processing/.test(placementText) && /1 failed/.test(placementText), placementText);
    await row.click();
    await page.getByTestId("run-detail").waitFor();
    const val = async (id: string) => ((await page.getByTestId(id).locator("p").nth(1).textContent()) ?? "").trim();
    check("3c. detail: created 2, queued 2, skipped 1, conflicts 1", (await val("detail-provisioned")) === "2" && (await val("detail-queued")) === "2" && (await val("detail-skipped")) === "1" && (await val("detail-conflict")) === "1");
    check("3d. detail placement: waiting 1, processing 1, placed 1, failed 1", (await val("detail-placement-queued")) === "1" && (await val("detail-placement-processing")) === "1" && (await val("detail-placement-placed")) === "1" && (await val("detail-placement-failed")) === "1");
    const badge = async (k: string) => ((await page.locator(`[data-run-user="bvsg-${k}-${RUN}@kinsen.gr"]`).textContent()) ?? "").replace(/\s+/g, " ");
    check("3e. per-user status: Queued — waiting / Processing / Placed / Placement failed", (await badge("queued")).includes("Queued — waiting for worker") && (await badge("processing")).includes("Processing") && (await badge("placed")).includes("Placed") && (await badge("failed")).includes("Placement failed"));
    check("3f. created vs existing users distinguished", (await badge("placed")).includes("Created by this run") && (await badge("processing")).includes("Existing user"));
    check("3g. skipped / conflict reasons listed", ((await page.getByTestId("run-issues").textContent()) ?? "").includes("No matching Microsoft Entra account") && ((await page.getByTestId("run-issues").textContent()) ?? "").includes("Same email appears"));
    // Queue moves on -> "Refresh status" reflects it (still never shows queued as placed).
    await prisma.sqlGeneralUserSyncAttempt.update({ where: { userId: uQueued.id }, data: { status: SqlGeneralUserSyncStatus.SUCCEEDED, lastSyncCompletedAt: new Date() } });
    await page.getByRole("dialog").getByRole("button", { name: "Refresh status" }).click();
    await page.waitForTimeout(800);
    check("3h. Refresh status picks up the worker's progress (placed 2, waiting 0)", (await val("detail-placement-placed")) === "2" && (await val("detail-placement-queued")) === "0");
    await page.screenshot({ path: `${SHOTS}/sgu-detail-desktop.png` });
    await page.keyboard.press("Escape");

    console.log("\n=== 6. Apply -> 202 + background progress (dev server started with SQLGENERAL_SYNC_ENABLED=true) ===\n");
    // Only the PREVIEW response is stubbed client-side (SQLGeneral is not
    // configured locally); Apply, the job, the worker route and the status
    // refresh are all real.
    await page.route("**/api/admin/sqlgeneral-user-sync/synchronize/preview", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ counts: { total: 3, provision: 1, queue: 1, unchanged: 0, skipped: 1, conflict: 0 }, rows: [], syncEnabled: true, primaryPlacementEnabled: false }) })
    );
    await page.getByRole("button", { name: "Synchronize Users" }).click();
    await page.getByTestId("sync-preview").waitFor();
    await page.getByRole("button", { name: "Apply…" }).click();
    const t0 = Date.now();
    const [applyRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes("/synchronize/apply")),
      page.getByRole("dialog").getByRole("button", { name: "Apply", exact: true }).click(),
    ]);
    const applyBody = await applyRes.json();
    const applyMs = Date.now() - t0;
    check("6a. Apply returns 202 with a runId without waiting for bulk work", applyRes.status() === 202 && !!applyBody.runId && applyMs < 10_000, { status: applyRes.status(), applyMs });
    await page.getByTestId("detail-progress").waitFor({ timeout: 15000 });
    check("6b. run details open immediately and show real progress: waiting for the background worker", ((await page.getByTestId("detail-progress").textContent()) ?? "").includes("Waiting for the background worker"));
    const dbRun = await prisma.organizationSyncRun.findUnique({ where: { id: applyBody.runId } });
    check("6c. persisted job: RUNNING, phase queued, unclaimed", dbRun?.status === "RUNNING" && (dbRun?.summary as any)?.phase === "queued" && dbRun?.claimToken === null);
    const second = await page.evaluate(async () => { const r = await fetch("/api/admin/sqlgeneral-user-sync/synchronize/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) }); return { status: r.status, body: await r.json() }; });
    check("6d. a second Apply while it runs -> 409 with the running runId", second.status === 409 && second.body.runId === applyBody.runId, second);
    // The existing worker route (cron / sidecar) picks it up.
    // Under `next start` (NODE_ENV=production) the worker route requires the
    // CRON_SECRET bearer token, exactly as in production; pass it when the
    // test server was started with one (under `next dev` none is needed).
    const workerAuth = process.env.CRON_SECRET ? `Bearer ${process.env.CRON_SECRET}` : null;
    const tick = await page.evaluate(async (auth) => (await fetch("/api/internal/sqlgeneral-user-sync/process", auth ? { headers: { Authorization: auth } } : undefined)).json(), workerAuth);
    check("6e. existing worker route drives the job (planning fails here: SQLGeneral not configured locally)", tick?.job?.outcome === "failed", tick?.job);
    await page.getByRole("dialog").getByRole("button", { name: "Refresh status" }).click();
    await page.getByTestId("detail-progress").waitFor({ state: "detached", timeout: 15000 }).catch(() => undefined);
    // Planning reads Microsoft Entra, then SQLGeneral; whichever source is
    // unavailable in the test environment is the one named (in an isolated
    // run Entra is deliberately unconfigured, so it fails first). Either way
    // the reason must name the unreadable source — never a generic failure.
    const detailText = (await page.getByTestId("run-detail").textContent()) ?? "";
    check("6f. Refresh status: progress banner gone, failure reason shown (names the unreadable source)", (await page.getByTestId("detail-progress").count()) === 0 && /(SQLGeneral|Microsoft Entra) could not be read/.test(detailText), detailText.slice(-160));
    await page.keyboard.press("Escape");
    // A job interrupted mid-run and resumed shows its checkpointed progress in the history list.
    const resumed = await prisma.organizationSyncRun.create({
      data: {
        type: OrganizationSyncType.SQLGENERAL_USER_SYNC, status: OrganizationSyncStatus.RUNNING, triggeredById: admin.id, heartbeatAt: new Date(), plan: [],
        summary: { version: 2, phase: "applying", counts: { total: 12, provisioned: 4, queued: 0, unchanged: 0, skipped: 0, conflict: 0, failed: 0 }, cursor: 4, planned: 12, takeovers: 1, provisionedUserIds: [], queuedUserIds: [], unchangedUserIds: [], issues: [], issuesTruncated: false, primaryPlacementEnabled: false },
      },
    });
    extraRuns.push(resumed.id, applyBody.runId);
    await page.getByRole("button", { name: /Refresh run history/ }).click();
    await page.waitForTimeout(800);
    const prog = ((await page.locator(`[data-run-id="${resumed.id}"]`).getByTestId("run-progress").textContent()) ?? "").trim();
    check("6g. history row shows checkpointed progress of a resumed run: 'Applying: 4 of 12 users processed (resumed 1×)'", prog === "Applying: 4 of 12 users processed (resumed 1×)", prog);
    await prisma.organizationSyncRun.update({ where: { id: resumed.id }, data: { status: OrganizationSyncStatus.FAILED, claimToken: null } });

    console.log("\n=== 5. Existing tabs + mobile ===\n");
    await page.getByRole("tab", { name: "Departments" }).click();
    await page.waitForTimeout(800);
    check("5a. Departments tab still shows the chart toolbar (Entra 'Sync organization')", (await page.getByRole("button", { name: /Sync organization|Syncing/ }).count()) === 1 && (await page.getByTestId("sqlgeneral-users-panel").count()) === 0);
    await page.getByRole("tab", { name: "Org. Chart" }).click();
    await page.waitForTimeout(800);
    check("5b. Org. Chart tab still works (snapshot refresh control)", (await page.getByRole("button", { name: /Refresh snapshot|Refreshing/ }).count()) === 1);
    const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
    const mpage = await mctx.newPage();
    await loginAs(mpage, admin.email);
    await mpage.goto(`${BASE}/organization`, { waitUntil: "domcontentloaded" });
    await mpage.getByRole("tab", { name: "SQLGeneral Users" }).waitFor({ timeout: 60000 });
    await settle(mpage);
    await mpage.getByRole("tab", { name: "SQLGeneral Users" }).click();
    await mpage.getByTestId("sqlgeneral-users-panel").waitFor();
    await mpage.waitForTimeout(800);
    check("5c. mobile: panel has no horizontal page scroll", await mpage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    await mpage.locator(`[data-run-id="${run.id}"]`).click();
    await mpage.getByTestId("run-detail").waitFor();
    await mpage.waitForTimeout(500);
    const box = await mpage.getByRole("dialog").boundingBox();
    check("5d. mobile: run details dialog fits the viewport (width and height, scrolls inside)", !!box && box.x >= 0 && box.x + box.width <= 391 && box.y >= 0 && box.y + box.height <= 845, box);
    await mpage.screenshot({ path: `${SHOTS}/sgu-detail-mobile.png` });
    await mctx.close();
    await ctx.close();
  } finally {
    await browser.close();
    await prisma.organizationSyncRun.delete({ where: { id: run.id } }).catch(() => {});
    await prisma.organizationSyncRun.deleteMany({ where: { id: { in: extraRuns } } }).catch(() => {});
    await prisma.organizationSyncRun.deleteMany({ where: { type: OrganizationSyncType.SQLGENERAL_USER_SYNC, triggeredById: admin.id } }).catch(() => {});
    await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: fixtureUsers } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: fixtureUsers } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: fixtureUsers } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
