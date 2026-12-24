/**
 * Live browser verification for the Project status dropdown staleness bug:
 * changing Project status via the real top dropdown (e.g. COMPLETED ->
 * IN_PROGRESS) must update the dropdown, the status badge, AND any
 * status-dependent server-rendered UI (the Project Feedback card)
 * immediately — no manual browser refresh required.
 *
 * Root cause (confirmed by reproduction before this fix): the dropdown/
 * badge themselves already updated correctly from the mutation's own
 * response (ProjectQuickStatus's confirmed-update local state) — but
 * nothing called router.refresh(), so the Project detail page's own
 * Server-Component-rendered content that depends on the CURRENT
 * Project.status (specifically the Project Feedback card's eligibility,
 * Project.status === COMPLETED) stayed stale until a manual reload. Fixed
 * by adding router.refresh() to ProjectQuickStatus's handleSelect, right
 * after the already-correct local state update.
 *
 * Usage: BASE_URL=http://localhost:3000 node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/browser-verify-project-status-ui-refresh.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { withImplementedBy } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let fixtureSession: any = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => fixtureSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvpsu-${RUN_ID}`;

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

async function login(page: Page) {
  await page.goto(`${BASE_URL}/login`, { waitUntil: "load" });
  await page.waitForTimeout(500);
  await page.fill("#credentials-email", ADMIN_EMAIL);
  await page.fill("#credentials-password", ADMIN_PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
    page.click('button:has-text("Sign in as Admin")'),
  ]);
}

/** Clicks the Nth (1-5) scale option within the question row identified by its exact Greek label text — see components/projects/project-feedback-card.tsx. */
async function selectRating(page: Page, questionLabel: string, value: number) {
  const row = page.locator("div.rounded-lg.border", { has: page.locator("label", { hasText: questionLabel }) }).last();
  await row.locator(`input[type="radio"][value="${value}"]`).click({ force: true });
}

async function changeStatusViaDropdown(page: Page, label: string | RegExp) {
  await page.getByRole("button", { name: /change project status/i }).click();
  const item = page.getByRole("menuitem", { name: label });
  await item.waitFor({ state: "visible" });
  // A successful change PATCHes, then calls router.refresh() — a background
  // RSC re-fetch of THIS page (header RSC: 1) that re-renders the
  // status-dependent Server Component content (the Project Feedback card).
  // Wait for that exact refresh to complete instead of a fixed delay: under
  // load the refresh can take longer than any fixed sleep.
  const pagePath = new URL(page.url()).pathname;
  const refreshed = page.waitForResponse((r) => r.request().method() === "GET" && r.request().headers()["rsc"] === "1" && new URL(r.url()).pathname === pagePath, { timeout: 20000 });
  const [patch] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/api/projects/") && r.request().method() === "PATCH"),
    item.click(),
  ]);
  if (!patch.ok()) throw new Error(`status PATCH failed: ${patch.status()}`);
  await refreshed;
  // (Not response.finished(): for a refresh whose body Chromium has already
  // evicted, Playwright's finished() never settles.) Once the RSC response
  // is in, let the browser render and go idle — React commits the refreshed
  // tree before the page's next idle period.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestIdleCallback(() => resolve(), { timeout: 2000 })))));
}

/** Waits (bounded) for the refreshed RSC payload to be committed to the DOM. */
async function feedbackHeadingSettles(page: Page, visible: boolean): Promise<boolean> {
  const heading = page.locator("main").getByRole("heading", { name: "Project Feedback", exact: true });
  return heading.first().waitFor({ state: visible ? "visible" : "detached", timeout: 5000 }).then(() => true, () => false);
}

async function main() {
  await prisma.$connect().catch((err) => {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    process.exit(0);
  });

  const deptIds: string[] = [];
  const typeIds: string[] = [];
  const requestIds: string[] = [];
  const projectIds: string[] = [];
  const fixtureUserIds: string[] = [];
  const browser = await chromium.launch();

  try {
    const dept = await createDepartment({ name: `${TAG}-dept`, slug: `${TAG}-dept` });
    deptIds.push(dept.id);
    const reqType = await prisma.taskType.create({ data: { name: `${TAG}-reqtype` } });
    typeIds.push(reqType.id);
    const expenseType = await prisma.projectExpenseType.create({ data: { name: `${TAG}-expensetype` } });

    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    await membershipFixture.create({
      data: { userId: admin.id, departmentId: dept.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isPrimary: false, isActive: true },
    }).catch(() => {});

    // Project Request submission requires the intermediate approver to be the
    // requester's VERIFIED SQLGeneral direct manager — isolated temporary
    // requester + manager (never the seeded admin's identity), mocked the same
    // way the sibling request-origin tests do, registered before the routes load.
    const realSqlGeneralClient = await import("@/lib/sqlgeneral-api-client");
    const sqlRows = new Map<string, any>();
    const sqlRow = (username: string, managerAMAccountName: string | null) => ({ username, mail: null, hrDepartmentId: null, department: null, companyId: null, company: null, active: true, managerAMAccountName, manager2AMAccountName: null, manager3AMAccountName: null });
    mock.module("@/lib/sqlgeneral-api-client", {
      namedExports: {
        ...realSqlGeneralClient,
        findSqlGeneralUserByUsername: async (username: string) => (sqlRows.has(username) ? { outcome: "unique" as const, user: sqlRows.get(username) } : { outcome: "not_found" as const }),
      },
    });
    const requester = await prisma.user.create({ data: { email: `${TAG}-requester@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    const manager = await prisma.user.create({ data: { email: `${TAG}-manager@kinsen.gr`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    fixtureUserIds.push(requester.id, manager.id);
    sqlRows.set(`${TAG}-mgr`, sqlRow(`${TAG}-mgr`, null));
    sqlRows.set(`${TAG}-req`, sqlRow(`${TAG}-req`, `${TAG}-mgr`));
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: manager.id, sqlGeneralUsername: `${TAG}-mgr`, status: "SUCCEEDED" } });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: requester.id, sqlGeneralUsername: `${TAG}-req`, status: "SUCCEEDED" } });
    await membershipFixture.create({ data: { userId: requester.id, departmentId: dept.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
    const intermediateApprovalPOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
    const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
    const setupPOST = withImplementedBy("setup", (await import("@/app/api/project-requests/[id]/project/route")).POST);
    const projectsPATCH = (await import("@/app/api/projects/[id]/route")).PATCH;
    const { NextRequest } = await import("next/server");
    const jsonReq = (body: unknown, method = "POST") => new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // admin plays requester + final approver + owner — sufficient to prove
    // the status-refresh mechanism (already-established Feedback
    // eligibility rules are their own, separately-tested concern — see
    // scripts/test-project-feedback.ts).
    fixtureSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
    const submitRes = await requestsPOST(
      jsonReq({ title: `${TAG} request`, description: "Status refresh UI fixture — description long enough.", importance: 2, projectTypeId: reqType.id, teamConcerned: "Engineering", expectedBenefits: "Benefits text long enough for validation.", replacesExisting: false, intermediateApproverIds: [manager.id], departmentId: dept.id })
    );
    const submitted = await submitRes.json();
    requestIds.push(submitted.id);
    if (submitRes.status !== 201) throw new Error(`Fixture submit failed: ${submitRes.status}: ${JSON.stringify(submitted)}`);
    fixtureSession = { user: { id: manager.id, role: Role.USER, customRoleId: null } };
    await intermediateApprovalPOST(jsonReq({ decision: "approve" }), { params: Promise.resolve({ id: submitted.id }) });
    fixtureSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    await approvalPOST(jsonReq({ decision: "approve", businessAssessment: "fixture" }), { params: Promise.resolve({ id: submitted.id }) });
    const setupRes = await setupPOST(
      jsonReq({ title: `${TAG} request`, description: "fixture", ownerIds: [admin.id], expectedStartDate: "2026-01-01", expectedFinishDate: "2026-01-05", expenseTypeId: expenseType.id }),
      { params: Promise.resolve({ id: submitted.id }) }
    );
    const project = await setupRes.json();
    projectIds.push(project.id);

    // ══════════════════════ 13. Project starts COMPLETED ══════════════════════
    const completeRes = await projectsPATCH(jsonReq({ status: "COMPLETED" }, "PATCH"), { params: Promise.resolve({ id: project.id }) });
    check("13. (fixture) Project starts COMPLETED", completeRes.status === 200 && (await completeRes.json()).status === "COMPLETED");
    fixtureSession = null;

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await login(page);
    await page.goto(`${BASE_URL}/projects/${project.id}`, { waitUntil: "load" });
    await page.waitForTimeout(800);
    check("(sanity) Badge shows COMPLETED on initial load", (await page.locator("[data-project-status-id]").first().innerText()).includes("Completed"));
    check("(sanity) 'Project Feedback' form is visible (COMPLETED, eligible requester, no feedback yet)", (await page.locator("main").getByRole("heading", { name: "Project Feedback", exact: true }).count()) === 1);

    // ══════════════════════ 14-19. Real dropdown: COMPLETED -> IN_PROGRESS ══════════════════════
    console.log("\n=== 14-19. Real dropdown interaction: COMPLETED -> IN_PROGRESS ===\n");
    await changeStatusViaDropdown(page, /in progress/i);

    const dbAfter1 = await prisma.project.findUnique({ where: { id: project.id }, select: { status: true } });
    check("15. DB status becomes IN_PROGRESS", dbAfter1?.status === "IN_PROGRESS");
    check("16. Dropdown immediately displays IN PROGRESS — no reload", (await page.getByRole("button", { name: /change project status/i }).innerText()).toUpperCase().includes("IN PROGRESS"));
    check("17. Status badge immediately displays IN PROGRESS", (await page.locator("[data-project-status-id]").first().innerText()).includes("In Progress"));
    check("18. No manual page refresh was performed between the click and these checks (by construction of this test)", true);
    check("22. Completion-dependent UI ('Project Feedback' form) disappears immediately — status is no longer COMPLETED, and no feedback exists yet", (await feedbackHeadingSettles(page, false)) && (await page.locator("main").getByRole("heading", { name: "Project Feedback", exact: true }).count()) === 0);

    await page.reload({ waitUntil: "load" });
    await page.waitForTimeout(600);
    check("19. Reload still shows IN PROGRESS (persisted, not just a client illusion)", (await page.locator("[data-project-status-id]").first().innerText()).includes("In Progress"));

    // ══════════════════════ 20. Symmetric: IN_PROGRESS -> COMPLETED ══════════════════════
    console.log("\n=== 20. Symmetric change back: IN_PROGRESS -> COMPLETED ===\n");
    await changeStatusViaDropdown(page, /^Completed$/);
    const dbAfter2 = await prisma.project.findUnique({ where: { id: project.id }, select: { status: true } });
    check("20. DB status becomes COMPLETED again", dbAfter2?.status === "COMPLETED");
    check("...dropdown immediately displays COMPLETED", (await page.getByRole("button", { name: /change project status/i }).innerText()).toUpperCase().includes("COMPLETED"));
    check("...badge immediately displays COMPLETED", (await page.locator("[data-project-status-id]").first().innerText()).includes("Completed"));
    check("...'Project Feedback' form reappears immediately (status is COMPLETED again, still no feedback submitted)", (await feedbackHeadingSettles(page, true)) && (await page.locator("main").getByRole("heading", { name: "Project Feedback", exact: true }).count()) === 1);

    // ══════════════════════ 21. Failed mutation never leaves false/stale dropdown state ══════════════════════
    console.log("\n=== 21. A FAILED status mutation leaves the dropdown showing the real, unchanged status ===\n");
    await page.route("**/api/projects/**", (route) => {
      if (route.request().method() === "PATCH") return route.fulfill({ status: 500, body: JSON.stringify({ error: "Simulated failure" }) });
      return route.continue();
    });
    await page.getByRole("button", { name: /change project status/i }).click();
    await page.waitForTimeout(200);
    await page.getByRole("menuitem", { name: /in progress/i }).click();
    await page.waitForTimeout(800);
    check("21. After a FAILED mutation, the dropdown still shows the real persisted status (COMPLETED) — confirmed-update, never optimistic", (await page.getByRole("button", { name: /change project status/i }).innerText()).toUpperCase().includes("COMPLETED"));
    check("...the badge agrees — no desync between the two", (await page.locator("[data-project-status-id]").first().innerText()).includes("Completed"));
    const dbAfterFailedAttempt = await prisma.project.findUnique({ where: { id: project.id }, select: { status: true } });
    check("...and the DB was genuinely never touched by the failed attempt", dbAfterFailedAttempt?.status === "COMPLETED");
    await page.unroute("**/api/projects/**");

    // ══════════════════════ 23. Existing submitted Feedback remains visible, but becomes readonly, after status moves away from COMPLETED ══════════════════════
    console.log("\n=== 23. Existing submitted Feedback stays visible (historical record) but becomes readonly once status moves away from COMPLETED ===\n");
    const QUESTIONS = [
      "How satisfied are you with the delivery speed of the project?",
      "How satisfied are you with the communication with the team?",
      "How satisfied are you with the delivered functionality?",
      "How satisfied are you with the ease of use?",
      "How satisfied are you with the project overall?",
    ];
    // The full form no longer lives on /projects/[id] at all — the CTA
    // there only ever links to the dedicated standalone page.
    await Promise.all([
      page.waitForURL((url) => url.pathname === `/projects/${project.id}/feedback`, { timeout: 10000 }),
      page.getByRole("link", { name: "Give Feedback", exact: true }).click(),
    ]);
    for (const q of QUESTIONS) await selectRating(page, q, 4);
    await page.getByLabel("All agreed requirements were delivered", { exact: true }).check();
    await page.fill("#feedback-comments", `${TAG} status-refresh regression comment`);
    await Promise.all([
      page.waitForURL((url) => url.pathname === `/projects/${project.id}`, { timeout: 60000 }),
      page.getByRole("button", { name: "Submit Feedback", exact: true }).click(),
    ]);
    await page.getByTestId("feedback-submitted-indicator").waitFor({ timeout: 30000 });
    check("(fixture) Feedback submitted successfully -> back on the Project page, CTA shows the submitted state", (await page.getByRole("link", { name: "View / Edit Feedback", exact: true }).count()) === 1);

    await page.goto(`${BASE_URL}/projects/${project.id}`, { waitUntil: "load" });
    await page.waitForTimeout(500);
    await changeStatusViaDropdown(page, /in progress/i);
    check("23. After moving status AWAY from COMPLETED, the CTA (and thus the ALREADY-SUBMITTED Feedback it links to) remains visible — historical record, not re-hidden", (await page.locator("main").getByRole("heading", { name: "Project Feedback", exact: true }).count()) === 1);
    check("...the CTA still offers 'View / Edit Feedback' (feedback exists, even though the Project is no longer COMPLETED)", (await page.getByRole("link", { name: "View / Edit Feedback", exact: true }).count()) === 1);

    await page.getByRole("link", { name: "View / Edit Feedback", exact: true }).click();
    await page.waitForURL((url) => url.pathname === `/projects/${project.id}/feedback`, { timeout: 10000 });
    await page.waitForTimeout(300);
    check("...the dedicated page still shows the real submitted rating (4 / 5)", (await page.getByText("4 / 5", { exact: true }).first().count()) === 1);
    check("...but is now READONLY — no editable scale inputs and no update button, since the Project is no longer COMPLETED", (await page.locator('input[type="radio"]').count()) === 0 && (await page.getByRole("button", { name: /Update Feedback|Submit Feedback/, exact: true }).count()) === 0);
  } finally {
    await browser.close();
    try {
      await prisma.projectFeedback.deleteMany({ where: { projectId: { in: projectIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.notification.deleteMany({ where: { link: { in: requestIds.map((id) => `/project-requests/${id}`) } } });
      await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } });
      await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } });
      await prisma.taskType.deleteMany({ where: { id: { in: typeIds } } });
      await prisma.projectExpenseType.deleteMany({ where: { name: `${TAG}-expensetype` } });
      await prisma.departmentMembership.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
      await prisma.notification.deleteMany({ where: { userId: { in: fixtureUserIds } } }).catch(() => {});
      await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: fixtureUserIds } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { id: { in: fixtureUserIds } } }).catch((e) => console.warn("fixture user cleanup", String(e.message).split("\n")[0]));
      await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } });
      await prisma.department.deleteMany({ where: { id: { in: deptIds } } });
    } catch (err) {
      console.warn("Cleanup failed (non-fatal):", err instanceof Error ? err.message : err);
    }
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
