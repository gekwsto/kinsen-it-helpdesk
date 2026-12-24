/**
 * Live browser verification for the request-origin Activity creation UI:
 *
 *   /activities/new
 *
 * Verifies: a request-origin Project's Activity creation shows Expected
 * Start/Finish/Task Type/Owner (required, with asterisks) and Related Users
 * (relabeled, required); a manual Project shows NONE of it; and the detail
 * page shows Total Actual Days (date-based) unchanged by completion.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/browser-verify-activity-request-origin-ui.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { withImplementedBy } from "./workspace-test-fixture";
import { attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { calculateWorkingDays } from "@/lib/date-only";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";

let fixtureSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => fixtureSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvaro-${RUN_ID}`;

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

// Phase D: a Project option's accessible name is "<title> <Department · Company>" —
// match the title as the option's first line, inside the Project picker only.
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const projectOption = (page: Page, title: string) =>
  page.getByTestId("activity-project-picker").getByRole("option", { name: new RegExp(`^${escapeRe(title)}( |$)`) });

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
  const activityIds: string[] = [];
  const userIds: string[] = [];
  const taskTypeIds: string[] = [];
  const browser = await chromium.launch();

  try {
    const dept = await createDepartment({ name: `${TAG}-dept`, slug: `${TAG}-dept` });
    deptIds.push(dept.id);
    const reqType = await prisma.taskType.create({ data: { name: `${TAG}-reqtype` } });
    typeIds.push(reqType.id);
    const expenseType = await prisma.projectExpenseType.create({ data: { name: `${TAG}-expensetype` } });
    const taskType = await prisma.taskSubType.create({ data: { name: `${TAG}-tasktype`, cost: 77 } });
    taskTypeIds.push(taskType.id);

    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    await membershipFixture.upsert({
      where: { userId_departmentId: { userId: admin.id, departmentId: dept.id } },
      update: { isActive: true },
      create: { userId: admin.id, departmentId: dept.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isPrimary: false, isActive: true },
    }).catch(async () => {
      await membershipFixture.create({
        data: { userId: admin.id, departmentId: dept.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isPrimary: false, isActive: true },
      });
    });

    // Isolated, valid SQLGeneral identity fixture (no identity validation is
    // bypassed): a dedicated requester whose captured SQLGeneral username
    // resolves — through a stub of ONLY the SQLGeneral API client, for ONLY
    // these two fixture usernames — to a manager chain ending at a dedicated
    // fixture manager, who is therefore a genuine intermediate-approver
    // candidate. The shared admin account is never used as the requester.
    const realSql = await import("@/lib/sqlgeneral-api-client");
    const sqlRows = new Map<string, Record<string, unknown>>();
    const sqlRow = (username: string, manager: string | null) => ({ username, mail: null, hrDepartmentId: null, department: null, companyId: null, company: null, active: true, managerAMAccountName: manager, manager2AMAccountName: null, manager3AMAccountName: null });
    mock.module("@/lib/sqlgeneral-api-client", {
      namedExports: {
        ...realSql,
        findSqlGeneralUserByUsername: async (u: string) => (sqlRows.has(u) ? { outcome: "unique" as const, user: sqlRows.get(u) } : realSql.findSqlGeneralUserByUsername(u)),
      },
    });
    const requester = await prisma.user.create({ data: { email: `${TAG}-requester@kinsen.gr`, name: `${TAG} Requester`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    const manager = await prisma.user.create({ data: { email: `${TAG}-manager@kinsen.gr`, name: `${TAG} Manager`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(requester.id, manager.id);
    await membershipFixture.create({ data: { userId: requester.id, departmentId: dept.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    sqlRows.set(`${TAG}-mgr`, sqlRow(`${TAG}-mgr`, null));
    sqlRows.set(`${TAG}-req`, sqlRow(`${TAG}-req`, `${TAG}-mgr`));
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: manager.id, sqlGeneralUsername: `${TAG}-mgr`, status: "SUCCEEDED" } });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: requester.id, sqlGeneralUsername: `${TAG}-req`, status: "SUCCEEDED" } });

    const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
    const intermediateApprovalPOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
    const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
    const setupPOST = withImplementedBy("setup", (await import("@/app/api/project-requests/[id]/project/route")).POST);
    const { NextRequest } = await import("next/server");
    const jsonReq = (body: unknown) => new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    fixtureSession = { user: { id: requester.id, role: Role.USER, customRoleId: null } };
    const submitRes = await requestsPOST(
      jsonReq({
        title: `${TAG} request`,
        description: "Activity request-origin UI fixture — description long enough.",
        importance: 2,
        projectTypeId: reqType.id,
        teamConcerned: "Engineering",
        expectedBenefits: "Benefits text long enough for validation.",
        replacesExisting: false,
        intermediateApproverIds: [manager.id],
        departmentId: dept.id,
      })
    );
    if (submitRes.status !== 201) throw new Error(`Fixture submit failed: ${submitRes.status}: ${JSON.stringify(await submitRes.json())}`);
    const submitted = await submitRes.json();
    requestIds.push(submitted.id);
    fixtureSession = { user: { id: manager.id, role: Role.USER, customRoleId: null } };
    const intermediateRes = await intermediateApprovalPOST(jsonReq({ decision: "approve" }), { params: Promise.resolve({ id: submitted.id }) });
    if (intermediateRes.status !== 200) throw new Error(`Fixture intermediate approval failed: ${intermediateRes.status}: ${JSON.stringify(await intermediateRes.json())}`);
    fixtureSession = { user: { id: admin.id, role: Role.ADMIN, customRoleId: null } };
    await approvalPOST(jsonReq({ decision: "approve", businessAssessment: "fixture" }), { params: Promise.resolve({ id: submitted.id }) });
    const setupRes = await setupPOST(
      jsonReq({
        title: `${TAG} request`,
        description: "fixture",
        ownerIds: [admin.id],
        expectedStartDate: "2026-06-01",
        expectedFinishDate: "2026-06-10",
        expenseTypeId: expenseType.id,
      }),
      { params: Promise.resolve({ id: submitted.id }) }
    );
    if (setupRes.status !== 201) throw new Error(`Fixture setup failed: ${setupRes.status}: ${JSON.stringify(await setupRes.json())}`);
    const requestOriginProject = await setupRes.json();
    projectIds.push(requestOriginProject.id);

    const manualProject = await fixtureCreateProject(prisma, { data: { title: `${TAG} manual project`, departmentId: dept.id, ownerId: admin.id } });
    await attachOwnDepartmentWorkspaces({ projectIds: [manualProject.id] });
    projectIds.push(manualProject.id);
    fixtureSession = null;

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await login(page);

    // The standalone /activities/new form sends the ACTIVE WORKSPACE's
    // department explicitly (never relies on inferring it from whichever
    // Project gets picked) — switch to this fixture's own department first,
    // or POST /api/activities correctly rejects the department mismatch
    // between the active workspace and the selected request-origin Project.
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

    // ══════════════════════ 1. Request-origin create UI ══════════════════════
    console.log("\n=== Request-origin Activity creation UI ===\n");
    await page.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
    await page.waitForTimeout(500);

    // Owner is shown for EVERY Activity since the approved manual-ownership
    // change (optional unless request-origin) — only its asterisk is gated.
    check("(sanity) None of the request-origin-only fields show before a project is picked (Owner optional, Expected dates always shown)", (await page.locator("#task-sub-type").count()) === 0 && (await page.locator("#owner").count()) === 1 && !(await page.locator('label[for="owner"]').innerText()).includes("*") && (await page.locator("#expected-start").count()) === 1);
    check("Task Type field (NEW, universal) is present even before any Project is picked", (await page.locator("#task-type").count()) === 1);

    const projectSelect = page.getByRole("combobox").filter({ hasText: /no project/i });
    await projectSelect.click();
    await projectOption(page, `${TAG} request`).click();
    await page.waitForTimeout(400);

    check("Expected Start field appears for a request-origin Project", (await page.locator("#expected-start").count()) === 1);
    check("Expected Finish field appears", (await page.locator("#expected-finish").count()) === 1);
    check("Expected Days field appears", (await page.locator("#expected-days").count()) === 1);
    check("...and is editable (manual override allowed for every Activity)", await page.locator("#expected-days").isEditable());
    check("Task Sub Type field appears (request-origin-only, renamed from the old 'Task Type')", (await page.locator("#task-sub-type").count()) === 1);
    check("Owner field appears", (await page.locator("#owner").count()) === 1);
    check("Related Users (relabeled from Assigned Users) text appears", (await page.getByText("Related Users", { exact: false }).count()) > 0);

    // Task Type (NEW, universal) — always visible, independent of
    // request-origin status; must be selected for ANY Activity now.
    await page.locator("#task-type").click();
    await page.getByRole("option", { name: `${TAG}-reqtype` }).click();

    // Fill the whole request-origin block + submit.
    await page.fill("#title", `${TAG} RO Activity`);
    await page.fill("#expected-start", "2026-06-02");
    await page.fill("#expected-finish", "2026-06-09");
    const expectedDaysValue = await page.locator("#expected-days").inputValue();
    // Canonical working days (lib/date-only.ts, both days included, Working
    // Days Calendar holidays excluded): Tue 06-02 -> Tue 06-09 = 6.
    const canonicalPreviewDays = calculateWorkingDays("2026-06-02", "2026-06-09", await loadWorkingCalendar());
    check(`Expected Days preview shows the canonical working-day value (${canonicalPreviewDays} days)`, expectedDaysValue === `${canonicalPreviewDays}`, expectedDaysValue);

    await page.locator("#task-sub-type").click();
    await page.getByRole("option", { name: `${TAG}-tasktype` }).click();
    await page.waitForTimeout(150);
    check("Task Sub Type cost shown as informational text after selecting", (await page.getByText(/Cost: 77\.00 EUR/).count()) > 0);

    // Multi-Workspace: "Implemented by" is required and starts empty — pick one implementing Department.
    await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 30000 });
    await page.locator("#activity-implemented-by").click();
    // The fixture Department — Activity Gantt / Resource Planning filter by the
    // Activity's OWN implementation assignment, checked below under this Department.
    await page.getByTestId("workspace-option").first().waitFor({ timeout: 30000 });
    await page.getByTestId("workspace-option").filter({ hasText: `${TAG}-dept` }).first().click();
    await page.keyboard.press("Escape");
    await page.locator("#owner").click();
    await page.getByRole("option", { name: "System Administrator" }).first().click();

    // Related Users are OPTIONAL — none is ticked; the Activity is created without any.
    const relatedLabel = page.locator("label", { hasText: /^Related Users/ }).first();
    check("Related Users label carries NO required asterisk", (await relatedLabel.innerText()).trim() === "Related Users", await relatedLabel.innerText());
    check("No Related User checkbox is ticked before submit", (await page.locator('input[type="checkbox"]:checked').count()) === 0);

    await page.getByRole("button", { name: /create activity/i }).click();
    // Excludes "new" explicitly — the CURRENT url (before the click even
    // resolves) is already /activities/new, which a bare [a-z0-9]+ pattern
    // would also match, making waitForURL resolve immediately against the
    // STALE url instead of actually waiting for the real post-create
    // navigation.
    await page.waitForURL((url) => /\/activities\/[a-z0-9]+$/.test(url.pathname) && !url.pathname.endsWith("/activities/new"), { timeout: 10000 });
    const newActivityId = page.url().split("/").pop()!;
    activityIds.push(newActivityId);
    check("Submitting the request-origin form WITHOUT any Related User succeeds and navigates to the new Activity", true);
    const created = await prisma.projectActivity.findUniqueOrThrow({ where: { id: newActivityId }, select: { ownerId: true, taskSubTypeId: true, expectedStartDate: true, _count: { select: { assignedUsers: true } } } });
    check("...persisted with zero Related Users and all other request-origin fields set", created._count.assignedUsers === 0 && !!created.ownerId && !!created.taskSubTypeId && !!created.expectedStartDate);
    await page.getByText(`${TAG} RO Activity`, { exact: false }).first().waitFor({ timeout: 30000 });
    check("Activity Details renders the Activity with no Related Users", (await page.getByText(`${TAG} RO Activity`, { exact: false }).count()) > 0);

    console.log("\n=== Zero Related Users across Project Details, Gantt, Resource Planning ===\n");
    await page.goto(`${BASE_URL}/projects/${requestOriginProject.id}`, { waitUntil: "load" });
    await page.getByText(`${TAG} RO Activity`, { exact: false }).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("Project Details lists the Activity", (await page.getByText(`${TAG} RO Activity`, { exact: false }).count()) > 0);
    await page.goto(`${BASE_URL}/activities/gantt?departmentId=${dept.id}&projectId=${requestOriginProject.id}`, { waitUntil: "load" });
    await page.getByText(`${TAG} RO Activity`, { exact: false }).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("Activity Gantt renders the Activity", (await page.getByText(`${TAG} RO Activity`, { exact: false }).count()) > 0);
    await page.goto(`${BASE_URL}/projects/gantt?departmentId=${dept.id}`, { waitUntil: "load" });
    await page.getByText(`${TAG} request`, { exact: false }).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("Project Gantt renders the Project (no error with a zero-Related-Users Activity)", (await page.getByText(`${TAG} request`, { exact: false }).count()) > 0 && (await page.getByText(/application error|something went wrong/i).count()) === 0);
    await page.goto(`${BASE_URL}/projects/resource-planning?departmentId=${dept.id}&view=month&from=2026-06-01&timeline=expected`, { waitUntil: "load" });
    await page.getByText(`${TAG} RO Activity`, { exact: false }).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("Resource Planning surfaces the Activity (Unscheduled — no assignee, existing behaviour)", (await page.getByText(`${TAG} RO Activity`, { exact: false }).count()) > 0);

    console.log("\n=== Related Users added and removed after creation (Edit page) ===\n");
    const editAndSave = async (toggle: () => Promise<void>) => {
      await page.goto(`${BASE_URL}/activities/${newActivityId}/edit`, { waitUntil: "load" });
      const relSection = page.locator("div.space-y-2", { has: page.locator("label", { hasText: /^Related Users$/ }) }).last();
      await relSection.locator('input[type="checkbox"]').first().waitFor({ timeout: 30000 });
      await toggle();
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/activities/${newActivityId}`) && r.request().method() === "PATCH"),
        page.getByRole("button", { name: /save changes/i }).click(),
      ]);
      return { res, relSection };
    };
    const relCheckbox = () => page.locator("div.space-y-2", { has: page.locator("label", { hasText: /^Related Users$/ }) }).last().locator('input[type="checkbox"]').first();
    const addRes = (await editAndSave(async () => { await relCheckbox().check(); })).res;
    check("Adding a Related User via the Edit page saves (200) and persists", addRes.status() === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: newActivityId }, select: { _count: { select: { assignedUsers: true } } } }))._count.assignedUsers === 1);
    await page.waitForURL((u) => u.pathname === `/activities/${newActivityId}`, { timeout: 30000 }).catch(() => undefined);
    const removeRes = (await editAndSave(async () => { await relCheckbox().uncheck(); })).res;
    check("Removing it again saves (200) — back to zero Related Users", removeRes.status() === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: newActivityId }, select: { _count: { select: { assignedUsers: true } } } }))._count.assignedUsers === 0);
    await page.waitForURL((u) => u.pathname === `/activities/${newActivityId}`, { timeout: 30000 }).catch(() => undefined);

    // ══════════════════════ 2. Manual Project create UI (regression guard) ══════════════════════
    console.log("\n=== Manual Project Activity creation UI (regression guard) ===\n");
    await page.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
    await page.waitForTimeout(500);
    const projectSelect2 = page.getByRole("combobox").filter({ hasText: /no project/i });
    await projectSelect2.click();
    await projectOption(page, manualProject.title).click();
    await page.waitForTimeout(400);
    check("A manual Project shows NONE of the request-origin-only fields (no Task Sub Type; Owner OPTIONAL); Expected dates are shown as OPTIONAL", (await page.locator("#task-sub-type").count()) === 0 && (await page.locator("#owner").count()) === 1 && !(await page.locator('label[for="owner"]').innerText()).includes("*") && (await page.locator("#expected-start").count()) === 1 && !(await page.locator('label[for="expected-start"]').innerText()).includes("*"));
    check("...but Task Type (NEW, universal) is STILL shown — it's required for every Activity, manual or not", (await page.locator("#task-type").count()) === 1);
    check("...and the users section is still labeled 'Assigned Users', not 'Related Users'", (await page.getByText("Assigned Users", { exact: true }).count()) === 1);

    // ══════════════════════ 3. Completion -> Actual Days on the detail page ══════════════════════
    console.log("\n=== Activity detail page after completion ===\n");
    await page.goto(`${BASE_URL}/activities/${newActivityId}`, { waitUntil: "load" });
    // Deterministic readiness: the detail page loads its data client-side —
    // wait for its real content (the status control) instead of a fixed delay.
    await page.getByRole("button", { name: /change activity status/i }).first().waitFor({ state: "visible", timeout: 30000 });
    // The former "Project Request Setup" card is now the "Financial
    // Information" section, with the same request-origin-only gating.
    check("Request-origin-only Financial Information section appears on the detail page for a request-origin Activity", (await page.getByText("Financial Information", { exact: true }).count()) > 0);
    // Total Actual Days is date-based (Start/Due) since migration
    // 20261227090000 and shown in the Timeline for every Activity.
    const totalActual = page.getByTestId("activity-total-actual-days");
    const totalActualBefore = (await totalActual.innerText().catch(() => "")).trim();
    check("Total Actual Days is shown in the Timeline before completion (no 'Not set until completion' wording)", (await totalActual.count()) === 1 && /Total Actual Days/.test(totalActualBefore) && (await page.getByText(/Not set until completion/).count()) === 0, totalActualBefore);

    // Complete it via the quick-status dropdown (the same real UI control a
    // user would use — not a direct API call). It's a DropdownMenu
    // (role="menuitem" items), not a Select/Listbox (role="option").
    // The trigger's accessible name is its explicit aria-label
    // ("Change activity status" — see components/activities/
    // activity-quick-status.tsx), NOT its visible status-label text, which
    // Playwright's getByRole name-matching uses in preference to innerText.
    const statusControl = page.getByRole("button", { name: /change activity status/i });
    check("(sanity) The quick-status dropdown trigger is found on the detail page", (await statusControl.count()) > 0);
    await statusControl.click();
    const completedItem = page.getByRole("menuitem", { name: /completed/i }).first();
    await completedItem.waitFor({ state: "visible", timeout: 10000 });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/activities/${newActivityId}`) && r.request().method() === "PATCH", { timeout: 15000 }),
      completedItem.click(),
    ]);
    await page.getByRole("button", { name: /change activity status/i }).filter({ hasText: /completed/i }).first().waitFor({ state: "visible", timeout: 15000 }).catch(() => undefined);
    const totalActualAfter = (await totalActual.innerText().catch(() => "")).trim();
    check("After marking COMPLETED via the real quick-status control, Total Actual Days is unchanged (date-based, not derived from completion)", totalActualAfter === totalActualBefore, `${totalActualBefore} → ${totalActualAfter}`);
  } finally {
    await browser.close();
    try {
      await prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } });
      await prisma.taskSubType.deleteMany({ where: { id: { in: taskTypeIds } } });
      await prisma.project.deleteMany({ where: { id: { in: projectIds } } });
      await prisma.notification.deleteMany({ where: { link: { in: requestIds.map((id) => `/project-requests/${id}`) } } });
      await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } });
      await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } });
      await prisma.taskType.deleteMany({ where: { id: { in: typeIds } } });
      await prisma.projectExpenseType.deleteMany({ where: { name: `${TAG}-expensetype` } });
      await prisma.departmentMembership.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
      await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
      await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("user cleanup:", e instanceof Error ? e.message.split("\n")[0] : e));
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
