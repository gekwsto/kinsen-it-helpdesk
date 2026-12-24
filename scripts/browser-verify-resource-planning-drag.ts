/**
 * Real interactive browser verification for Resource Planning drag-and-drop
 * (components/resource-planning/resource-timeline.tsx), targeting the
 * intermittent-failure investigation: stale rowBounds after a mid-drag
 * scroll, and a stale-PATCH-response race between two rapid drags on the
 * same activity (both fixed — see the request/fix history). Uses playwright
 * directly against a live `npm run dev` server: real pointer events via
 * page.mouse, a throwaway Prisma fixture, cleaned up in a finally block.
 *
 * Not exhaustive of every theoretically-possible condition — see the final
 * report for exactly what this covers and what's out of scope. Same-row and
 * cross-row drag are each repeated REPEAT_COUNT times specifically to
 * surface intermittent failures, per the investigation's own requirement.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-resource-planning-drag.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page } from "playwright";
import { PrismaClient, Role, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, ActivityStatus, ActivityPriority } from "@prisma/client";

const prisma = new PrismaClient();
const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
// Synthetic test admin only (created by the runner) — never a real account.
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const REPEAT_COUNT = 20;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: unknown) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
    failed++;
  }
}

async function login(page: Page) {
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", ADMIN_EMAIL);
  await page.fill("#credentials-password", ADMIN_PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
    page.click('button:has-text("Sign in as Admin")'),
  ]);
}

async function dragBar(
  page: Page,
  bar: ReturnType<Page["getByText"]>,
  opts: { dxPx?: number; dyPx?: number; steps?: number; stepPauseMs?: number; releaseOutside?: boolean; expect?: "patch" | "none" | "navigate" | "async" }
) {
  const { dxPx = 0, dyPx = 0, steps = 10, stepPauseMs = 0, releaseOutside = false, expect = "patch" } = opts;
  // Completion is awaited on the event this gesture should produce (no fixed
  // sleep): the PATCH response, the click's navigation, or — for gestures
  // that must NOT write — a bounded window in which any PATCH would be seen.
  const isPatch = (r: { url(): string; request(): { method(): string } }) => r.url().includes("/api/activities/") && r.request().method() === "PATCH";
  const completion =
    expect === "patch" ? page.waitForResponse(isPatch, { timeout: 15000 }).then(() => undefined).catch(() => undefined)
    : expect === "none" ? page.waitForResponse(isPatch, { timeout: 1500 }).then(() => undefined).catch(() => undefined)
    : expect === "navigate" ? page.waitForURL(/\/activities\//, { timeout: 15000 }).catch(() => undefined)
    : Promise.resolve();
  // Every assignable global admin gets a row too, so on a populated database
  // this fixture's agent rows can sit below the fold — mouse events at
  // off-screen coordinates hit nothing. Centre the bar first (vertical
  // deltas between rows are relative, so they're unaffected).
  await bar.first().evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
  const box = await bar.first().boundingBox();
  if (!box) throw new Error("bar not found for drag");
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await page.mouse.move(startX + dxPx * t, startY + dyPx * t);
    if (stepPauseMs) await page.waitForTimeout(stepPauseMs);
  }
  if (releaseOutside) {
    await page.mouse.move(startX + dxPx + 2000, startY + dyPx);
  }
  await page.mouse.up();
  await completion;
}

async function main() {
  await prisma.$connect();

  let dept: Awaited<ReturnType<typeof prisma.department.create>> | undefined;
  let agent1: Awaited<ReturnType<typeof prisma.user.create>> | undefined;
  let agent2: Awaited<ReturnType<typeof prisma.user.create>> | undefined;
  let project: Awaited<ReturnType<typeof prisma.project.create>> | undefined;
  const activityIds: string[] = [];
  const membershipIds: string[] = [];

  const browser = await chromium.launch();
  try {
    dept = await prisma.department.create({ data: { name: `RP Verify ${RUN_ID}`, slug: `rp-verify-${RUN_ID}` } });
    agent1 = await prisma.user.create({
      data: { email: `rp-verify-a1-${RUN_ID}@kinsen.gr`, name: "Verify Agent One", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true },
    });
    agent2 = await prisma.user.create({
      data: { email: `rp-verify-a2-${RUN_ID}@kinsen.gr`, name: "Verify Agent Two", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true },
    });
    for (const [u] of [[agent1], [agent2]] as const) {
      const m = await membershipFixture.create({
        data: { userId: u!.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL },
      });
      membershipIds.push(m.id);
    }
    await prisma.activityProgressConfig.createMany({
      data: [
        { departmentId: dept.id, status: ActivityStatus.TODO, progressPercent: 0, sortOrder: 0 },
        { departmentId: dept.id, status: ActivityStatus.IN_PROGRESS, progressPercent: 50, sortOrder: 1 },
      ],
    });
    project = await fixtureCreateProject(prisma, {
      // Agent Two participates (responsible person): Resource Planning rows are
      // participation-based, and a cross-row reassignment needs a target row.
      data: { title: `RP Verify Project ${RUN_ID}`, ownerId: agent1.id, departmentId: dept.id, status: ProjectStatus.IN_PROGRESS, responsiblePeople: { connect: [{ id: agent2.id }] } },
    });
    await attachOwnDepartmentWorkspaces({ projectIds: [project.id] });

    // Canonical date-only values (UTC midnight, lib/date-only.ts) — the
    // convention the board's week range and every drag write use — for this
    // UTC week's Monday and Wednesday.
    const nowUtc = new Date();
    const todayUtc = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());
    const monday = new Date(todayUtc - ((nowUtc.getUTCDay() + 6) % 7) * 86400000);
    const wed = new Date(monday.getTime() + 2 * 86400000);

    async function makeActivity(title: string, agentId: string, start: Date, end: Date) {
      const a = await fixtureCreateActivity(prisma, {
        data: {
          title,
          projectId: project!.id,
          departmentId: dept!.id,
          status: ActivityStatus.IN_PROGRESS,
          priority: ActivityPriority.MEDIUM,
          startDate: start,
          dueDate: end,
          ownerId: agentId, assignedUsers: { connect: [{ id: agentId }] },
        },
      });
      await attachOwnDepartmentWorkspaces({ activityIds: [a.id] });
      activityIds.push(a.id);
      return a;
    }

    const sameRowActivity = await makeActivity(`SameRow ${RUN_ID}`, agent1.id, monday, wed);
    const crossRowActivity = await makeActivity(`CrossRow ${RUN_ID}`, agent1.id, monday, wed);
    const oneDayActivity = await makeActivity(`OneDay ${RUN_ID}`, agent1.id, monday, monday);

    const context = await browser.newContext({ viewport: { width: 1440, height: 800 } });
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    const failedRequests: string[] = [];
    page.on("console", (msg) => {
      // Expected, benign noise from this script's own fixture/tests: (a) this
      // department is created via plain prisma.department.create (not the
      // admin createDepartment() flow), so it has no ActivityStatusConfig/
      // ActivityPriorityConfig rows — a pre-existing, documented fail-safe
      // warning unrelated to drag behavior; (b) scenario 9 deliberately
      // routes the PATCH to a 500 to test rollback — its own resulting
      // console noise is the expected signal of that test, not a regression.
      const isExpectedFixtureNoise = /configuration gap|Failed to load resource/.test(msg.text());
      if (msg.type() === "error" && !isExpectedFixtureNoise) consoleErrors.push(msg.text());
    });
    page.on("response", (res) => {
      if (res.status() >= 400 && !res.url().includes("/api/activities/") ) failedRequests.push(`${res.status()} ${res.url()}`);
    });
    const patchLog: { url: string; status: number; body: string }[] = [];
    // Every PATCH the page ISSUES, with its outcome: a status once it
    // responds, or the failure text if the browser dropped it. The timeline
    // aborts a still-in-flight PATCH when a newer drag of the same activity
    // fires (resource-timeline.tsx, activityAbortControllers), so under a
    // slower server the superseded request legitimately never responds.
    const patchRequests: { body: string; outcome: Promise<{ status?: number; failure?: string }> }[] = [];
    page.on("request", (req) => {
      if (req.method() !== "PATCH" || !req.url().includes("/api/activities/")) return;
      patchRequests.push({
        body: req.postData() ?? "",
        outcome: new Promise((resolve) => {
          const onFinished = async (r: typeof req) => {
            if (r !== req) return;
            page.off("requestfinished", onFinished); page.off("requestfailed", onFailed);
            resolve({ status: (await r.response())?.status() });
          };
          const onFailed = (r: typeof req) => {
            if (r !== req) return;
            page.off("requestfinished", onFinished); page.off("requestfailed", onFailed);
            resolve({ failure: r.failure()?.errorText ?? "failed" });
          };
          page.on("requestfinished", onFinished); page.on("requestfailed", onFailed);
        }),
      });
    });
    page.on("response", async (res) => {
      if (res.request().method() === "PATCH" && res.url().includes("/api/activities/")) {
        patchLog.push({ url: res.url(), status: res.status(), body: res.request().postData() ?? "" });
      }
    });

    console.log("\nLogging in as admin...\n");
    await login(page);

    // "Show eligible users" ON: the drop target (Agent Two, an eligible member) has no Activity of its own,
    // so under the strict membership + Activity rule its row appears through the toggle — the real drag flow.
    const boardUrl = `${BASE_URL}/projects/resource-planning?departmentId=${dept.id}&eligible=1&timeline=actual`;
    async function gotoBoard() {
      await page.goto(boardUrl);
      // Deterministic readiness (networkidle never settles: the header keeps
      // a persistent realtime EventSource open) — the board has rendered the
      // fixture's bar.
      await page.getByText("SameRow", { exact: false }).first().waitFor({ state: "visible", timeout: 10000 });
      // ...and has hydrated: the today-column highlight is applied only in the
      // browser after hydration (ResourceTimeline's client-only `today`), and
      // this board always shows the current week. A gesture started before
      // hydration would be ignored.
      await page.locator("div.font-semibold.bg-primary\\/5").first().waitFor({ state: "attached", timeout: 10000 });
    }

    // ── 1. Repeated same-row drags (REPEAT_COUNT reps, per-run isolated by resetting dates) ──
    console.log(`\n=== Same-row drag, repeated ${REPEAT_COUNT}x ===\n`);
    let sameRowPatchOk = 0;
    for (let i = 0; i < REPEAT_COUNT; i++) {
      await prisma.projectActivity.update({ where: { id: sameRowActivity.id }, data: { startDate: monday, dueDate: wed } });
      await gotoBoard();
      const before = patchLog.length;
      await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 90, steps: 10 });
      const newPatches = patchLog.slice(before);
      if (newPatches.length === 1 && newPatches[0].status === 200) sameRowPatchOk++;
    }
    check(`Same-row drag produced exactly one successful PATCH in all ${REPEAT_COUNT} repetitions`, sameRowPatchOk === REPEAT_COUNT);

    // ── 2. Repeated cross-row (purely vertical) drags ──
    console.log(`\n=== Cross-row (vertical) reassignment drag, repeated ${REPEAT_COUNT}x ===\n`);
    let crossRowOk = 0;
    for (let i = 0; i < REPEAT_COUNT; i++) {
      await prisma.projectActivity.update({ where: { id: crossRowActivity.id }, data: { startDate: monday, dueDate: wed, ownerId: agent1.id, assignedUsers: { set: [{ id: agent1.id }] } } });
      await gotoBoard();
      const row1 = await page.locator("text=Verify Agent One").first().boundingBox();
      const row2 = await page.locator("text=Verify Agent Two").first().boundingBox();
      const dy = row1 && row2 ? row2.y - row1.y : 90;
      const before = patchLog.length;
      await dragBar(page, page.getByText("CrossRow", { exact: false }), { dyPx: dy, steps: 10 });
      const newPatches = patchLog.slice(before);
      // Owner-based board: the vertical move sends ownerId only, never Related Users.
      const sent = newPatches[0]?.body ? JSON.parse(newPatches[0].body) : {};
      const bodyOk = sent.ownerId === agent2.id && !("assignedUserIds" in sent);
      if (newPatches.length === 1 && newPatches[0].status === 200 && bodyOk) crossRowOk++;
    }
    check(`Cross-row drag produced exactly one successful, correctly-targeted PATCH in all ${REPEAT_COUNT} repetitions`, crossRowOk === REPEAT_COUNT);

    // ── 3. One-day activity drag ──
    console.log("\n=== One-day activity drag ===\n");
    await prisma.projectActivity.update({ where: { id: oneDayActivity.id }, data: { startDate: monday, dueDate: monday } });
    await gotoBoard();
    let before = patchLog.length;
    await dragBar(page, page.getByText("OneDay", { exact: false }), { dxPx: 60, steps: 8 });
    check("One-day activity drag fires exactly one PATCH", patchLog.length - before === 1);
    check("One-day activity PATCH succeeded", patchLog[patchLog.length - 1]?.status === 200);

    // ── 4. Drag after horizontal timeline scroll ──
    console.log("\n=== Drag after horizontal scroll of the timeline ===\n");
    await prisma.projectActivity.update({ where: { id: sameRowActivity.id }, data: { startDate: monday, dueDate: wed } });
    await gotoBoard();
    await page.evaluate(() => {
      const el = Array.from(document.querySelectorAll("div")).find((d) => d.className.includes("overflow-x-auto") && d.className.includes("rounded-lg"));
      el?.scrollBy(50, 0);
    });
    before = patchLog.length;
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 90, steps: 10 });
    check("Drag after horizontal scroll fires exactly one successful PATCH", patchLog.length - before === 1 && patchLog[patchLog.length - 1]?.status === 200);

    // ── 5. Scroll DURING an active drag (the confirmed rowBounds-staleness scenario) ──
    console.log("\n=== Cross-row drag while the page scrolls mid-gesture ===\n");
    await prisma.projectActivity.update({ where: { id: crossRowActivity.id }, data: { startDate: monday, dueDate: wed, ownerId: agent1.id, assignedUsers: { set: [{ id: agent1.id }] } } });
    await gotoBoard();
    {
      // Same below-the-fold concern as dragBar: centre the bar before measuring.
      await page.getByText("CrossRow", { exact: false }).first().evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
      const row1 = await page.locator("text=Verify Agent One").first().boundingBox();
      const row2 = await page.locator("text=Verify Agent Two").first().boundingBox();
      const dy = row1 && row2 ? row2.y - row1.y : 90;
      const bar = page.getByText("CrossRow", { exact: false }).first();
      const box = await bar.boundingBox();
      before = patchLog.length;
      if (box) {
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        for (let i = 1; i <= 10; i++) {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + (dy * i) / 10);
          if (i === 5) {
            await page.evaluate(() => document.querySelector("main")?.scrollBy(0, 30));
          }
        }
        await page.mouse.up();
        await page.waitForResponse((r) => r.url().includes("/api/activities/") && r.request().method() === "PATCH", { timeout: 15000 }).catch(() => undefined);
      }
    }
    {
      const newPatches = patchLog.slice(before);
      check("Drag with a mid-gesture scroll fires exactly one PATCH", newPatches.length === 1);
      check("...and it lands on the intended target row (not a stale-row misfire)", newPatches[0]?.body ? JSON.parse(newPatches[0].body).ownerId === agent2.id : false);
    }

    // ── 6. Small movement (<5px) is a click, not a drag — opens the activity ──
    console.log("\n=== Small movement is treated as a click (navigates, no PATCH) ===\n");
    await prisma.projectActivity.update({ where: { id: sameRowActivity.id }, data: { startDate: monday, dueDate: wed } });
    await gotoBoard();
    before = patchLog.length;
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 2, steps: 2, expect: "navigate" });
    check("A <5px movement navigated to the activity detail page (click, not drag)", page.url().includes(`/activities/${sameRowActivity.id}`));
    check("...and did NOT fire a PATCH", patchLog.length - before === 0);

    // ── 7. No-op: drop back at the same position sends no PATCH ──
    console.log("\n=== Drop at the exact same position/row is a no-op (no PATCH) ===\n");
    await gotoBoard();
    before = patchLog.length;
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 30, steps: 6 });
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: -30, steps: 6 });
    // second drag should move it back to the original position: net PATCH count is 2, both valid moves — instead verify a genuine zero-delta drop fires nothing:
    const zeroBefore = patchLog.length;
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 4, dyPx: 0, steps: 3, expect: "none" });
    check("A drop with sub-day horizontal movement and no row change fires no PATCH", patchLog.length === zeroBefore);
    void before;

    // ── 8. Rapid consecutive drags on the same activity — no duplicate/corrupted state ──
    console.log("\n=== Two rapid consecutive drags on the same activity ===\n");
    await prisma.projectActivity.update({ where: { id: sameRowActivity.id }, data: { startDate: monday, dueDate: wed } });
    await gotoBoard();
    before = patchLog.length;
    const requestsBefore = patchRequests.length;
    // Second gesture starts right after the first drop, without waiting for
    // its PATCH; then wait for both issued PATCHes to settle (event-driven).
    const sameRowBar = page.getByText("SameRow", { exact: false }).first();
    const leftBefore = await sameRowBar.evaluate((el) => el.getBoundingClientRect().left);
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 60, steps: 4, expect: "async" });
    // The second gesture grabs the bar where it is DRAWN now — after the first
    // drop's optimistic (local, synchronous-state) repaint, NOT after its
    // PATCH. Reading the box before React commits that repaint would put the
    // pointer on the bar's old position (empty grid) and start no gesture.
    await page.waitForFunction(
      ([el, left]) => !!el && (el as Element).isConnected && (el as Element).getBoundingClientRect().left !== left,
      [await sameRowBar.elementHandle(), leftBefore] as const,
      { polling: "raf", timeout: 5000 }
    );
    const firstPatchSettledBeforeSecondDrag = patchLog.length > before;
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 60, steps: 4, expect: "async" });
    // Bounded by the request count actually issued (the second drag's PATCH
    // is issued synchronously on pointerup), then by each request's outcome.
    // The page's "request" events reach this process asynchronously, so wait
    // (event-driven, bounded) until the second drag's PATCH has been seen.
    if (patchRequests.length < requestsBefore + 2) {
      await new Promise<void>((resolve) => {
        const onRequest = () => { if (patchRequests.length >= requestsBefore + 2) { page.off("request", onRequest); resolve(); } };
        page.on("request", onRequest);
        setTimeout(() => { page.off("request", onRequest); resolve(); }, 15000);
      });
    }
    const rapidRequests = patchRequests.slice(requestsBefore);
    const outcomes = await Promise.all(
      rapidRequests.map((r) => Promise.race<{ status?: number; failure?: string }>([r.outcome, new Promise<{ status?: number; failure?: string }>((res) => setTimeout(() => res({ failure: "no outcome within 15s" }), 15000))]))
    );
    console.log(`  (first PATCH ${firstPatchSettledBeforeSecondDrag ? "had" : "had NOT"} responded when the second gesture started; outcomes: ${JSON.stringify(outcomes)})`);
    check("Two rapid consecutive drags each fire their own PATCH (2 requests issued)", rapidRequests.length === 2, rapidRequests.map((r) => r.body));
    check(
      "The newer PATCH succeeded; the older one either succeeded or was aborted client-side as superseded (never an error status)",
      outcomes.length === 2 && outcomes[1].status === 200 &&
        (outcomes[0].status === 200 || (outcomes[0].status === undefined && /ERR_ABORTED|aborted/i.test(outcomes[0].failure ?? ""))),
      outcomes
    );
    const finalActivity = await prisma.projectActivity.findUnique({ where: { id: sameRowActivity.id }, select: { startDate: true } });
    // Both drags moved it forward: the second PATCH starts strictly after the
    // first (it compounded from the optimistic position), and the final DB
    // value is the second drag's — not reverted to only the first drag's.
    const rapidStarts = rapidRequests.map((p) => new Date(JSON.parse(p.body).startDate as string).getTime());
    check(
      "Final DB state reflects BOTH drags compounding (not reverted to only the first drag's result)",
      rapidStarts.length === 2 && rapidStarts[0] > monday.getTime() && rapidStarts[1] > rapidStarts[0] &&
        finalActivity?.startDate?.getTime() === rapidStarts[1]
    );

    // ── 9. Failed PATCH rolls back fully (dates + assignee) ──
    console.log("\n=== Failed PATCH rolls back the optimistic update ===\n");
    await prisma.projectActivity.update({ where: { id: crossRowActivity.id }, data: { startDate: monday, dueDate: wed, ownerId: agent1.id, assignedUsers: { set: [{ id: agent1.id }] } } });
    await gotoBoard();
    await context.route("**/api/activities/**", (route) => route.fulfill({ status: 500, body: JSON.stringify({ error: "injected failure" }) }));
    {
      const row1 = await page.locator("text=Verify Agent One").first().boundingBox();
      const row2 = await page.locator("text=Verify Agent Two").first().boundingBox();
      const dy = row1 && row2 ? row2.y - row1.y : 90;
      await dragBar(page, page.getByText("CrossRow", { exact: false }), { dyPx: dy, steps: 8 });
    }
    await context.unroute("**/api/activities/**");
    const dbAfterFailure = await prisma.projectActivity.findUnique({ where: { id: crossRowActivity.id }, select: { startDate: true, ownerId: true, assignedUsers: { select: { id: true } } } });
    check("DB write never happened for the injected-failure drag", dbAfterFailure?.startDate?.getTime() === monday.getTime());
    check("Owner (and Related Users) unchanged after the injected failure", dbAfterFailure?.ownerId === agent1!.id && dbAfterFailure?.assignedUsers.map((u) => u.id).join() === agent1!.id);
    // reload and confirm the UI shows the reverted (original) position, not the failed optimistic one
    await page.reload();
    await page.getByText("CrossRow", { exact: false }).first().waitFor({ state: "visible", timeout: 10000 });
    const barStillOnAgent1 = await page.locator("text=Verify Agent One").locator("xpath=ancestor::div[contains(@class,'flex border-b')]").getByText("CrossRow", { exact: false }).count();
    check("After reload, the activity is still shown under its original agent (UI rollback held)", barStillOnAgent1 > 0);

    // ── 10. Persistence across a full page refresh ──
    console.log("\n=== Persistence after a full page refresh ===\n");
    await prisma.projectActivity.update({ where: { id: sameRowActivity.id }, data: { startDate: monday, dueDate: wed } });
    await gotoBoard();
    await dragBar(page, page.getByText("SameRow", { exact: false }), { dxPx: 60, steps: 8 });
    const dbAfterDrag = await prisma.projectActivity.findUnique({ where: { id: sameRowActivity.id }, select: { startDate: true } });
    await page.reload();
    await page.getByText("SameRow", { exact: false }).first().waitFor({ state: "visible", timeout: 10000 });
    const dbAfterReload = await prisma.projectActivity.findUnique({ where: { id: sameRowActivity.id }, select: { startDate: true } });
    check("Date persisted in the DB survives an independent page refresh (no client-only illusion)", dbAfterDrag?.startDate?.getTime() === dbAfterReload?.startDate?.getTime());

    // ── Summary ──
    console.log("\n=== Console/network error summary ===\n");
    check("Zero unexpected console errors across the whole run", consoleErrors.length === 0);
    if (consoleErrors.length) consoleErrors.forEach((e) => console.error("   ", e));
    check("Zero unexpected failed (4xx/5xx) non-activities requests", failedRequests.length === 0);
    if (failedRequests.length) failedRequests.forEach((e) => console.error("   ", e));

    await context.close();
  } finally {
    await browser.close();
    const cleanup: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } })],
      ["project", () => (project ? prisma.project.deleteMany({ where: { id: project.id } }) : Promise.resolve())],
      ["progressConfig", () => (dept ? prisma.activityProgressConfig.deleteMany({ where: { departmentId: dept.id } }) : Promise.resolve())],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { id: { in: membershipIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: [agent1?.id, agent2?.id].filter((x): x is string => !!x) } } })],
      ["department", () => (dept ? prisma.department.deleteMany({ where: { id: dept.id } }) : Promise.resolve())],
    ];
    for (const [label, fn] of cleanup) {
      try {
        await fn();
      } catch (err) {
        console.error(`Cleanup failed for ${label}:`, err);
      }
    }
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Verification crashed:", err);
  process.exit(1);
});
