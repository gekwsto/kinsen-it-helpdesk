/**
 * Live browser verification for the Project/Activity FINANCIAL behavior UI:
 *
 *   A. Request-origin Project Overview (Financial Information) and Project
 *      Edit page: no Budget field anywhere; Estimated/Actual Cost shown
 *      read-only, both €0.00 before any Activity exists.
 *   B. Creating an Activity (Task Sub Type €150/day) shows a live Estimated
 *      Cost preview = 150 × Expected Days, and the Activity / Project pages
 *      show the same server-computed value after creation.
 *   C. Completing it (real quick-status control) shows a real Actual Cost
 *      on the Activity page and in the Project total.
 *   D. Reopening clears Actual Cost on both pages; Estimated Cost unchanged.
 *   E. Completing again after shifting the Start/Due dates shows a FRESH
 *      Actual Cost — never the old value added to the new one — while the
 *      request-origin manual Expected Days (and Estimated Cost) stay put.
 *   F. Bumping the Task Sub Type's MASTER cost never changes the existing
 *      Activity's costs; a manual Project/Activity never shows
 *      Activity-cost Financial Information at all.
 *
 * Durations are WORKING days (Mon–Fri, both days included, Working Days
 * Calendar holidays excluded,
 * UTC calendar dates). Total Actual Days come from the Activity's own
 * Start → Due Date (automatic) and Actual Cost is recognized only while
 * COMPLETED; every expected value here is computed with an independent
 * weekday count relative to the real "today", never hard-coded.
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { withImplementedBy } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let fixtureSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => fixtureSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvpaf-${RUN_ID}`;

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
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", ADMIN_EMAIL);
  await page.fill("#credentials-password", ADMIN_PASSWORD);
  await Promise.all([
    page.waitForURL((url) => !url.pathname.includes("/login"), { timeout: 15000 }),
    page.click('button:has-text("Sign in as Admin")'),
  ]);
}

const DAY_MS = 86400000;
/** Today's UTC calendar date — the server stores and computes date-only values in UTC. */
function todayUtc(): Date {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
}
/** YYYY-MM-DD, `offsetDays` UTC calendar days from today (negative = past). */
function dateOffset(offsetDays: number): string {
  return new Date(todayUtc().getTime() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}
/** Active holidays of the Working Days Calendar (loaded in main(), straight from the table). */
let HOLIDAYS = new Set<string>();
/** Independent reference for the app's working-day rule: Mon–Fri in [start, finish] minus calendar holidays, UTC calendar dates. */
function workingDays(startYmd: string, finishYmd: string): number {
  let n = 0;
  for (let t = Date.parse(`${startYmd}T00:00:00Z`); t <= Date.parse(`${finishYmd}T00:00:00Z`); t += DAY_MS) {
    const w = new Date(t).getUTCDay();
    if (w !== 0 && w !== 6 && !HOLIDAYS.has(new Date(t).toISOString().slice(0, 10))) n++;
  }
  return n;
}
const eur = (n: number) => `€${n.toFixed(2)}`; // Project pages (formatEUR)
const eurText = (n: number) => `${n.toFixed(2)} EUR`; // Activity pages

async function main() {
  await prisma.$connect().catch((err) => {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    process.exit(0);
  });
  HOLIDAYS = new Set((await prisma.workingCalendarHoliday.findMany({ where: { isActive: true, calendar: { isDefault: true } }, select: { date: true } })).map((h) => h.date.toISOString().slice(0, 10)));

  const deptIds: string[] = [];
  // Intermediate approver fixture user — the requester (admin) can never
  // approve their own request (application rule, enforced at submission).
  let fixtureApproverId: string | null = null;
  const typeIds: string[] = [];
  const requestIds: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const taskTypeIds: string[] = [];
  const browser = await chromium.launch();

  try {
    const dept = await createDepartment({ name: `${TAG}-dept`, slug: `${TAG}-dept` });
    deptIds.push(dept.id);
    const reqType = await prisma.taskType.create({ data: { name: `${TAG}-reqtype` } });
    typeIds.push(reqType.id);
    const expenseType = await prisma.projectExpenseType.create({ data: { name: `${TAG}-expensetype` } });
    const taskType = await prisma.taskSubType.create({ data: { name: `${TAG}-tasktype`, cost: 150 } });
    taskTypeIds.push(taskType.id);

    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    await membershipFixture.create({
      data: { userId: admin.id, departmentId: dept.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isPrimary: false, isActive: true },
    }).catch(() => {});

    const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
    const intermediateApprovalPOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
    const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
    const setupPOST = withImplementedBy("setup", (await import("@/app/api/project-requests/[id]/project/route")).POST);
    const { NextRequest } = await import("next/server");
    const jsonReq = (body: unknown) => new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const fixtureApprover = await prisma.user.create({ data: { email: `${TAG}-approver@kinsen.gr`, name: `${TAG} Approver`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    fixtureApproverId = fixtureApprover.id;

    fixtureSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    const submitRes = await requestsPOST(
      jsonReq({
        title: `${TAG} request`,
        description: "Financials UI fixture — description long enough for validation.",
        importance: 2,
        projectTypeId: reqType.id,
        teamConcerned: "Engineering",
        expectedBenefits: "Benefits text long enough for validation.",
        replacesExisting: false,
        intermediateApproverIds: [fixtureApprover.id],
        departmentId: dept.id,
      })
    );
    if (submitRes.status !== 201) throw new Error(`Fixture submit failed: ${submitRes.status}: ${JSON.stringify(await submitRes.json())}`);
    const submitted = await submitRes.json();
    requestIds.push(submitted.id);
    // The selected intermediate approver decides under their OWN session; final approval stays with the admin.
    fixtureSession = { user: { id: fixtureApprover.id, role: Role.USER, customRoleId: null } };
    const intermediateRes = await intermediateApprovalPOST(jsonReq({ decision: "approve" }), { params: Promise.resolve({ id: submitted.id }) });
    if (intermediateRes.status !== 200) throw new Error(`Fixture intermediate approval failed: ${intermediateRes.status}: ${JSON.stringify(await intermediateRes.json())}`);
    fixtureSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    await approvalPOST(jsonReq({ decision: "approve", businessAssessment: "fixture" }), { params: Promise.resolve({ id: submitted.id }) });
    const setupRes = await setupPOST(
      jsonReq({
        title: `${TAG} request`,
        description: "fixture",
        ownerIds: [admin.id],
        expectedStartDate: dateOffset(-30),
        expectedFinishDate: dateOffset(-18),
        expenseTypeId: expenseType.id,
      }),
      { params: Promise.resolve({ id: submitted.id }) }
    );
    if (setupRes.status !== 201) throw new Error(`Fixture setup failed: ${setupRes.status}: ${JSON.stringify(await setupRes.json())}`);
    const project = await setupRes.json();
    projectIds.push(project.id);

    // A manual Project + manual Activity, for the "completely unaffected
    // throughout" guarantee re-checked at the very end.
    const manualProject = await fixtureCreateProject(prisma, { data: { title: `${TAG} manual project`, departmentId: dept.id, ownerId: admin.id } });
    await attachOwnDepartmentWorkspaces({ projectIds: [manualProject.id] });
    projectIds.push(manualProject.id);
    const manualActivity = await fixtureCreateActivity(prisma, {
      data: { title: `${TAG} manual activity`, projectId: manualProject.id, departmentId: dept.id, createdById: admin.id },
    });
    await attachOwnDepartmentWorkspaces({ activityIds: [manualActivity.id] });
    activityIds.push(manualActivity.id);
    fixtureSession = null;

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await login(page);

    await page.goto(`${BASE_URL}/dashboard`, { waitUntil: "load" });
    const workspaceTrigger = page.locator("header button", { has: page.locator("text=Department") }).first();
    await workspaceTrigger.click();
    await page.waitForSelector('input[placeholder="Search departments..."]', { timeout: 5000 }).catch(() => {});
    await page.fill('input[placeholder="Search departments..."]', `${TAG}-dept`);
    await page.waitForTimeout(300);
    await Promise.all([
      page.waitForResponse((r) => r.url().includes("/api/workspace/active") && r.request().method() === "POST"),
      page.getByRole("menuitem", { name: new RegExp(`${TAG}-dept`) }).first().click(),
    ]);
    await page.waitForTimeout(200);

    // Value shown under an exact field label (the current UI renders "<label>" then "<value>" as sibling <p>s).
    const valueOf = (label: string) => page.locator(`xpath=//p[normalize-space()="${label}"]/following-sibling::p[1]`).first();
    const textOf = async (label: string) => ((await valueOf(label).count()) ? (await valueOf(label).innerText()).trim() : null);
    const openProject = async (id: string) => {
      await page.goto(`${BASE_URL}/projects/${id}`, { waitUntil: "load" });
      await page.getByRole("link", { name: "Edit", exact: true }).waitFor({ state: "visible", timeout: 60000 });
    };
    const openActivity = async (id: string) => {
      await page.goto(`${BASE_URL}/activities/${id}`, { waitUntil: "load" });
      await page.getByRole("button", { name: /change activity status/i }).waitFor({ state: "visible", timeout: 60000 });
    };
    const setStatus = async (activityId: string, name: RegExp) => {
      await page.getByRole("button", { name: /change activity status/i }).click();
      await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/activities/${activityId}`) && r.request().method() === "PATCH" && r.ok(), { timeout: 30000 }),
        page.getByRole("menuitem", { name }).first().click(),
      ]);
      await page.waitForTimeout(300);
    };
    const COST = 150;

    // ══════════════════════ A. Project Overview + Edit: no Budget; costs read-only, €0.00 ══════════════════════
    console.log("\n=== A. Request-origin Project with zero Activities: no Budget; Estimated/Actual Cost €0.00, read-only ===\n");
    await openProject(project.id);
    check("A. 'Budget' is not rendered anywhere on the Project detail page", (await page.getByText("Budget", { exact: true }).count()) === 0);
    check("A. The Overview's Financial Information section is shown for a request-origin Project", (await page.getByText("Financial Information", { exact: true }).count()) > 0);
    check("A. Estimated Cost and Actual Cost both show €0.00 (no Activities yet)", (await textOf("Estimated Cost")) === eur(0) && (await textOf("Actual Cost")) === eur(0), `${await textOf("Estimated Cost")} / ${await textOf("Actual Cost")}`);

    // A (edit page) — reached through the Project's own Edit button.
    await page.getByRole("link", { name: "Edit", exact: true }).click();
    await page.waitForURL((url) => url.pathname === `/projects/${project.id}/edit`, { timeout: 30000 });
    await page.getByText("Edit Project", { exact: true }).waitFor({ state: "visible", timeout: 30000 });
    await page.locator("#estimatedCost").waitFor({ state: "attached", timeout: 30000 });
    check("A. Edit page has NO Budget input at all", (await page.locator("#budget").count()) === 0);
    check("A. Edit page's Estimated Cost input is readOnly", await page.locator("#estimatedCost").evaluate((el) => (el as HTMLInputElement).readOnly));
    check("A. Edit page's Actual Cost input is readOnly", await page.locator("#actualCost").evaluate((el) => (el as HTMLInputElement).readOnly));

    // ══════════════════════ B. Activity creation: live Estimated Cost preview ══════════════════════
    console.log("\n=== B. Activity creation: Estimated Cost preview = Task Sub Type cost × Expected Days (working days) ===\n");
    const expStart = dateOffset(-9);
    const expFinish = dateOffset(3);
    const expectedDays = workingDays(expStart, expFinish);
    const estimated = COST * expectedDays;
    await page.goto(`${BASE_URL}/activities/new?projectId=${project.id}`, { waitUntil: "load" });
    await page.getByRole("combobox").filter({ hasText: `${TAG} request` }).waitFor({ timeout: 60000 });
    await page.fill("#title", `${TAG} Act1`);
    await page.fill("#expected-start", expStart);
    await page.fill("#expected-finish", expFinish);
    check(`B. Expected Days preview shows ${expectedDays} days (working days ${expStart} → ${expFinish})`, (await page.locator("#expected-days").inputValue()) === `${expectedDays}`, await page.locator("#expected-days").inputValue());
    // Total Actual Days (date-based since migration 20261227090000): Start → Due.
    const actStart = expStart;
    const actDue = dateOffset(-2);
    await page.fill("#startDate", actStart);
    await page.fill("#dueDate", actDue);
    check(`B. Total Actual Days preview shows ${workingDays(actStart, actDue)} (working days ${actStart} → ${actDue})`, (await page.locator("#actual-days").inputValue()) === `${workingDays(actStart, actDue)}`, await page.locator("#actual-days").inputValue());
    await page.locator("#task-type").click();
    await page.getByRole("option", { name: `${TAG}-reqtype` }).click();
    await page.locator("#task-sub-type").click();
    await page.getByRole("option", { name: `${TAG}-tasktype` }).click();
    await page.waitForTimeout(150);
    check(`B. Estimated Cost preview shows '${eurText(estimated)}' (150 × ${expectedDays}) BEFORE submitting — client preview only`, (await page.locator("#estimated-cost").inputValue()) === eurText(estimated), await page.locator("#estimated-cost").inputValue());
    await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 30000 });
    await page.locator("#activity-implemented-by").click();
    await page.getByTestId("workspace-option").first().click();
    await page.keyboard.press("Escape");
    await page.locator("#owner").click();
    await page.getByRole("option", { name: "System Administrator" }).first().click();
    await page.getByRole("button", { name: /create activity/i }).click();
    await page.waitForURL((url) => /\/activities\/[a-z0-9]+$/.test(url.pathname) && !url.pathname.endsWith("/activities/new"), { timeout: 30000 });
    const act1Id = page.url().split("/").pop()!;
    activityIds.push(act1Id);
    const act1 = await prisma.projectActivity.findUniqueOrThrow({ where: { id: act1Id } });
    check("B. Activity created with the server-computed Expected Days and the €150 cost snapshot", act1.expectedDays === expectedDays && Number(act1.taskSubTypeCost) === COST, `${act1.expectedDays} ${act1.taskSubTypeCost}`);

    await openActivity(act1Id);
    check(`B. Activity detail (Financial Information) shows Estimated Cost '${eurText(estimated)}' — same as the preview`, (await textOf("Estimated Cost")) === eurText(estimated), String(await textOf("Estimated Cost")));
    check(`B. Actual Cost is '0.00 EUR' before completion, although Total Actual Days (${workingDays(actStart, actDue)}) already exist`, (await textOf("Actual Cost")) === eurText(0) && act1.actualDays === workingDays(actStart, actDue), String(await textOf("Actual Cost")));
    await openProject(project.id);
    check(`B. Project Estimated Cost now shows '${eur(estimated)}' — reflects the one Activity`, (await textOf("Estimated Cost")) === eur(estimated), String(await textOf("Estimated Cost")));

    // ══════════════════════ C. Completion: real Actual Cost on both pages ══════════════════════
    console.log("\n=== C. Completing the Activity shows a real Actual Cost on both pages ===\n");
    const actualDays1 = workingDays(actStart, actDue); // Total Actual Days: Start → Due Date (never Expected Start / completion date)
    const actual1 = COST * actualDays1;
    await openActivity(act1Id);
    await setStatus(act1Id, /completed/i);
    await openActivity(act1Id);
    check(`C. Activity Actual Cost shows '${eurText(actual1)}' (150 × ${actualDays1} Total Actual Days, recognized on completion)`, (await textOf("Actual Cost")) === eurText(actual1), String(await textOf("Actual Cost")));
    check("C. …persisted Actual Days match", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: act1Id } })).actualDays === actualDays1);
    await openProject(project.id);
    check(`C. Project Actual Cost now shows '${eur(actual1)}' too`, (await textOf("Actual Cost")) === eur(actual1), String(await textOf("Actual Cost")));

    // ══════════════════════ D. Reopen: Actual Cost disappears immediately ══════════════════════
    console.log("\n=== D. Reopening clears Actual Cost on both pages ===\n");
    await openActivity(act1Id);
    await setStatus(act1Id, /in progress/i);
    check("D. Activity Actual Cost is back to '0.00 EUR' immediately after reopening (no reload)", (await textOf("Actual Cost")) === eurText(0), String(await textOf("Actual Cost")));
    await openProject(project.id);
    check("D. Project Actual Cost excludes the reopened Activity — back to €0.00", (await textOf("Actual Cost")) === eur(0), String(await textOf("Actual Cost")));
    check(`…while Estimated Cost is UNCHANGED at '${eur(estimated)}' (reopening never touches Estimated Cost)`, (await textOf("Estimated Cost")) === eur(estimated));

    // ══════════════════════ E. Re-complete: a NEW Actual Cost, never a sum ══════════════════════
    console.log("\n=== E. Completing again (after shifting the Start/Due and Expected dates) shows a fresh Actual Cost, never the old one added ===\n");
    const activitiesPATCH = (await import("@/app/api/activities/[id]/route")).PATCH;
    fixtureSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    const shift = await activitiesPATCH(jsonReq({ expectedStartDate: dateOffset(-12), expectedFinishDate: dateOffset(0), startDate: dateOffset(-12), dueDate: dateOffset(0) }), { params: Promise.resolve({ id: act1Id }) });
    fixtureSession = null;
    check("E. Expected and actual dates shifted through the real PATCH route (automatic Total Actual Days recalculated)", shift.status === 200);
    const actualDays2 = workingDays(dateOffset(-12), dateOffset(0));
    const actual2 = COST * actualDays2;
    // Act1 has NO manual Expected Days override, so its Expected Days follow
    // the shifted Expected Start/Finish (automatic) — Estimated Cost too.
    const estimated2 = COST * workingDays(dateOffset(-12), dateOffset(0));
    await openActivity(act1Id);
    await setStatus(act1Id, /completed/i);
    await openActivity(act1Id);
    check(`E. Activity Actual Cost is the FRESH '${eurText(actual2)}' (${actualDays2} days) — not the old '${eurText(actual1)}' nor the sum '${eurText(actual1 + actual2)}'`, (await textOf("Actual Cost")) === eurText(actual2) && actual2 !== actual1, String(await textOf("Actual Cost")));
    check(`E. Estimated Cost follows the recalculated (automatic) Expected Days: '${eurText(estimated2)}'`, (await textOf("Estimated Cost")) === eurText(estimated2), String(await textOf("Estimated Cost")));
    await openProject(project.id);
    check(`E. Project Actual Cost shows '${eur(actual2)}' — never '${eur(actual1 + actual2)}'`, (await textOf("Actual Cost")) === eur(actual2), String(await textOf("Actual Cost")));

    // ══════════════════════ F. Master cost bump never re-prices a COMPLETED Activity; manual ones untouched ══════════════════════
    console.log("\n=== F. Bumping the Task Sub Type's MASTER cost never changes this COMPLETED Activity's costs; manual Project/Activity unaffected ===\n");
    // Through the real admin route (which re-prices OPEN Activities only); act1 is COMPLETED (E).
    const bump = await page.request.patch(`${BASE_URL}/api/admin/task-sub-types/${taskType.id}`, { data: { cost: 9999 } });
    check("F. (fixture) Admin raises the MASTER cost to 9999 through the admin route", bump.status() === 200, String(bump.status()));
    await openActivity(act1Id);
    check(`F. Activity Estimated Cost is STILL '${eurText(estimated2)}' (COMPLETED: historical €150/day snapshot preserved)`, (await textOf("Estimated Cost")) === eurText(estimated2));
    check(`F. …and Actual Cost is STILL '${eurText(actual2)}'`, (await textOf("Actual Cost")) === eurText(actual2));
    // The edit form of this COMPLETED Activity shows its stored historical cost, not the new master (9999).
    await page.goto(`${BASE_URL}/activities/${act1Id}/edit`);
    const costLine = page.getByTestId("activity-task-sub-type-cost");
    await costLine.waitFor({ timeout: 60000 });
    const costText = (await costLine.innerText()).trim();
    check(`F. Closed Activity edit form shows the historical '${COST}.00 EUR', never the master 9999`, costText.startsWith(`Cost: ${COST}.00 EUR`) && /historical/.test(costText) && !costText.includes("9999"), costText);
    // Saving the form as-is (it resends the unchanged Task Sub Type) must not re-price the closed Activity.
    const patchRes = page.waitForResponse((r) => r.url().includes(`/api/activities/${act1Id}`) && r.request().method() === "PATCH", { timeout: 30000 });
    await page.getByRole("button", { name: "Save Changes" }).click();
    const saveRes = await patchRes;
    const sentSubType = (saveRes.request().postDataJSON() as { taskSubTypeId?: string }).taskSubTypeId;
    const afterSave = await prisma.projectActivity.findUniqueOrThrow({ where: { id: act1Id }, select: { taskSubTypeCost: true } });
    check(`F. Saving the closed Activity's form unchanged (Sub Type resent: ${sentSubType === taskType.id}) keeps the ${COST}.00 snapshot`, saveRes.ok() && Number(afterSave.taskSubTypeCost) === COST, `${saveRes.status()} ${String(afterSave.taskSubTypeCost)}`);
    await openProject(project.id);
    check("F. Project totals are unaffected by the master price bump", (await textOf("Estimated Cost")) === eur(estimated2) && (await textOf("Actual Cost")) === eur(actual2));
    await openProject(manualProject.id);
    check("F. The manual Project shows no Activity-cost Financial Information at all", (await page.getByText("Financial Information", { exact: true }).count()) === 0 && (await valueOf("Estimated Cost").count()) === 0);
    await openActivity(manualActivity.id);
    check("F. The manual Activity's detail page has no Financial Information section", (await page.getByText("Financial Information", { exact: true }).count()) === 0);
    check("F. The manual Activity has no cost data at all", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: manualActivity.id } })).taskSubTypeCost === null);
  } finally {
    await browser.close();
    try {
      await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } });
      await prisma.taskSubType.deleteMany({ where: { id: { in: taskTypeIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.notification.deleteMany({ where: { link: { in: requestIds.map((id) => `/project-requests/${id}`) } } });
      await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } });
      await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } });
      if (fixtureApproverId) {
        await prisma.notification.deleteMany({ where: { userId: fixtureApproverId } });
        await prisma.user.deleteMany({ where: { id: fixtureApproverId } });
      }
      await prisma.taskType.deleteMany({ where: { id: { in: typeIds } } });
      await prisma.projectExpenseType.deleteMany({ where: { name: `${TAG}-expensetype` } });
      await prisma.departmentMembership.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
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
