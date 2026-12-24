/**
 * Browser verification — Total Actual Days for every Activity (synthetic data
 * only; ADMIN with All Workspaces + one temporary read-only VIEWER):
 *
 *  1. New Activity (standalone): "Total Actual Days" under Start/Due shows the
 *     calculated working days live; a manual value shows the manual hint and
 *     "Reset to calculated value"; Start after Due and a negative value are
 *     refused client-side; the saved manual value persists as overridden.
 *  2. Activity detail Timeline shows Total Actual Days "(manual)"; an inline
 *     Due Date edit keeps a manual value and recalculates an automatic one.
 *  3. Edit Activity (manual-Project Activity): the stored value is shown; a
 *     Due Date change previews the recalculation; a manual value survives a
 *     date change; Reset returns to automatic on save.
 *  4. Request-origin Activity: Actual Cost 0 while open; after completion the
 *     detail shows Actual Cost = cost × days; editing Total Actual Days on the
 *     Completed Activity updates Actual Cost; Expected Days untouched.
 *  5. Historical Completed Activity without a value: the edit form offers the
 *     explicit "calculate" action; saving it persists the calculated value.
 *  6. Read-only VIEWER sees Total Actual Days on the detail page, has no
 *     editable dates there, and cannot open the edit form's duration field.
 *  7. Mobile (390px): the new field causes no horizontal page overflow.
 *
 * Usage: VERIFY_EMAIL=… VERIFY_PASSWORD=… BASE_URL=http://localhost:3000 node --env-file=.env --experimental-test-module-mocks --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-activity-total-actual-days.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { ActivityStatus, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateActivity, fixtureCreateProject } from "./workspace-test-fixture";
import { calculateWorkingDays, type WorkingCalendar } from "@/lib/date-only";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const SHOTS = process.env.SCREENSHOT_DIR;
const RUN_ID = Date.now();
const T = `BVTAD ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error/i;
let CAL!: WorkingCalendar;
const wd = (a: string, b: string) => calculateWorkingDays(a, b, CAL)!;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function session(browser: Browser, email: string, password: string, width = 1440): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", password);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await ctx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
  return page;
}

async function main() {
  CAL = await loadWorkingCalendar();
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], taskTypes: [] as string[], subTypes: [] as string[], requests: [] as string[] };
  const browser = await chromium.launch();
  try {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvtad-a-${RUN_ID}` });
    ids.depts.push(A.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const subType = await prisma.taskSubType.create({ data: { name: `${T} subtype`, cost: 100 } });
    ids.subTypes.push(subType.id);
    const viewerPw = `Bvtad-${RUN_ID}-Pw!`;
    const viewer = await prisma.user.create({ data: { email: `bvtad-viewer-${RUN_ID}@kinsen.gr`, name: `${T} viewer`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(viewerPw, 10) } });
    ids.users.push(viewer.id);
    await membershipFixture.create({ data: { userId: viewer.id, departmentId: A.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const manualProject = await fixtureCreateProject(prisma, { data: { title: `${T} Manual Project`, departmentId: A.id, ownerId: admin.id, owners: { connect: [{ id: admin.id }] }, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [{ departmentId: A.id }] });
    ids.projects.push(manualProject.id);
    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: A.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const roProject = await fixtureCreateProject(prisma, { data: { title: `${T} RO Project`, departmentId: A.id, ownerId: admin.id, owners: { connect: [{ id: admin.id }] }, status: ProjectStatus.IN_PROGRESS, projectRequestId: request.id } }, { workspaces: [{ departmentId: A.id }] });
    ids.projects.push(roProject.id);
    const mpAct = await fixtureCreateActivity(prisma, { data: { title: `${T} manual-project act`, projectId: manualProject.id, departmentId: A.id, taskTypeId: taskType.id, startDate: d("2026-06-22"), dueDate: d("2026-06-26"), actualDays: 5, actualDaysOverridden: false } }, { workspaces: [{ departmentId: A.id }] });
    const roAct = await fixtureCreateActivity(prisma, { data: { title: `${T} ro act`, projectId: roProject.id, departmentId: A.id, taskTypeId: taskType.id, taskSubTypeId: subType.id, taskSubTypeCost: 100, ownerId: admin.id, expectedStartDate: d("2026-06-22"), expectedFinishDate: d("2026-07-03"), expectedDays: 10, startDate: d("2026-06-22"), dueDate: d("2026-06-26"), actualDays: 5, actualDaysOverridden: false } }, { workspaces: [{ departmentId: A.id }] });
    const histAct = await fixtureCreateActivity(prisma, { data: { title: `${T} historical completed`, projectId: roProject.id, departmentId: A.id, taskTypeId: taskType.id, taskSubTypeId: subType.id, taskSubTypeCost: 100, ownerId: admin.id, status: ActivityStatus.COMPLETED, isCompleted: true, completedAt: new Date("2026-07-01T10:00:00Z"), startDate: d("2026-06-22"), dueDate: d("2026-06-24"), actualDays: null } }, { workspaces: [{ departmentId: A.id }] });

    const page = await session(browser, ADMIN_EMAIL, ADMIN_PASSWORD);
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const actualField = () => page.locator("#actual-days");
    const reset = () => page.getByRole("button", { name: "Reset to calculated value" });
    const toastText = async () => (await page.locator("[data-sonner-toast]").allInnerTexts().catch(() => [])).join(" | ");
    const openDetail = async (id: string) => {
      await page.goto(`${BASE_URL}/activities/${id}`, { waitUntil: "load" });
      await page.getByTestId("activity-total-actual-days").waitFor({ timeout: 60000 });
    };
    const detailText = async () => (await page.getByTestId("activity-total-actual-days").innerText()).replace(/\s+/g, " ").trim();
    const openEdit = async (id: string) => {
      await page.goto(`${BASE_URL}/activities/${id}/edit`, { waitUntil: "load" });
      await actualField().waitFor({ timeout: 60000 });
    };
    const saveEdit = async (id: string) => {
      const res = page.waitForResponse((r) => r.url().includes(`/api/activities/${id}`) && r.request().method() === "PATCH", { timeout: 30000 });
      await page.getByRole("button", { name: /save changes/i }).click();
      const r = await res;
      const body = await r.json().catch(() => ({}));
      return { status: r.status(), body };
    };

    // ═══ 1. New Activity ═══
    console.log("\n=== 1. New Activity (standalone) ===\n");
    await page.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
    await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 60000 });
    check("New Activity renders without crash", !CRASH.test(await page.locator("main").innerText()));
    await page.locator("#activity-belongs-to").click();
    const bt = page.getByTestId("activity-belongs-to-field");
    await bt.locator('input[placeholder="Search departments…"]').fill(`${T} Dept A`);
    await bt.getByRole("option", { name: `${T} Dept A` }).click();
    await page.locator("#activity-implemented-by").click();
    await page.getByTestId("workspace-option").filter({ hasText: `${T} Dept A` }).click();
    await page.keyboard.press("Escape");
    if (await page.getByTestId("workspace-option").first().isVisible().catch(() => false)) await page.locator("#activity-implemented-by").click();
    await page.fill("#title", `${T} standalone`);
    await page.locator("#task-type").click();
    await page.getByRole("option", { name: `${T} type` }).click();
    check("Total Actual Days field is shown under Start/Due and editable", (await page.getByText("Total Actual Days", { exact: true }).count()) >= 1 && (await actualField().isEditable()));
    const fieldBox = await actualField().boundingBox();
    const dueBox = await page.locator("#dueDate").boundingBox();
    check("…positioned below the Start/Due Date row", !!fieldBox && !!dueBox && fieldBox.y > dueBox.y, JSON.stringify({ fieldBox, dueBox }));
    await page.fill("#startDate", "2026-06-22");
    await page.fill("#dueDate", "2026-07-03");
    check(`Live preview: 22 Jun → 3 Jul = ${wd("2026-06-22", "2026-07-03")} working days`, (await actualField().inputValue()) === String(wd("2026-06-22", "2026-07-03")), await actualField().inputValue());
    await page.fill("#dueDate", "2026-06-26");
    check("Preview follows a Due Date change (5)", (await actualField().inputValue()) === "5", await actualField().inputValue());
    check("No Reset action while automatic", (await reset().count()) === 0);
    await page.fill("#actual-days", "3");
    await reset().waitFor({ timeout: 5000 }).catch(() => {});
    const helper = async () => (await page.locator("#actual-days-helper").innerText().catch(() => "")).trim();
    check("Manual 3: 'Reset to calculated value' and the manual hint appear", (await actualField().inputValue()) === "3" && (await reset().count()) >= 1 && /Manually set \(working days\) — calculated value: 5 days/.test(await helper()), `value=${await actualField().inputValue()} reset=${await reset().count()} helper=${await helper()}`);
    await page.fill("#dueDate", "2026-07-03");
    check("Manual 3 survives a Due Date change", (await actualField().inputValue()) === "3");
    await reset().click();
    check(`Reset shows the calculated value for the new dates (${wd("2026-06-22", "2026-07-03")})`, (await actualField().inputValue()) === String(wd("2026-06-22", "2026-07-03")) && (await reset().count()) === 0);
    await page.fill("#actual-days", "-1");
    await page.getByRole("button", { name: /create activity/i }).click();
    await page.waitForTimeout(600);
    check("A negative manual value is refused before submitting (inline error, no Activity created)", page.url().endsWith("/activities/new") && /whole number of days|whole, non-negative/i.test((await helper()) + " " + (await toastText())) && (await prisma.projectActivity.count({ where: { title: `${T} standalone` } })) === 0, `helper=${await helper()} toast=${await toastText()}`);
    await page.fill("#actual-days", "2");
    await page.fill("#startDate", "2026-07-10");
    await page.getByRole("button", { name: /create activity/i }).click();
    await page.waitForTimeout(600);
    check("Start after Due is refused before submitting", page.url().endsWith("/activities/new") && /start date cannot be after due date/i.test(await toastText()), await toastText());
    await page.fill("#startDate", "2026-06-22");
    await page.getByRole("button", { name: /create activity/i }).click();
    await page.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 });
    const standaloneId = page.url().split("/").pop()!;
    let row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: standaloneId }, select: { actualDays: true, actualDaysOverridden: true } });
    check("Saved: manual 2 persisted as overridden", row.actualDays === 2 && row.actualDaysOverridden === true, JSON.stringify(row));

    // ═══ 2. Detail Timeline + inline date edit ═══
    console.log("\n=== 2. Activity detail Timeline + inline date edit ===\n");
    await openDetail(standaloneId);
    check("Timeline shows 'Total Actual Days 2 working day(s) (manual)'", /Total Actual Days\s*2 working day\(s\)\s*\(manual\)/.test(await detailText()), await detailText());
    // The Timeline grid holds the Start/Due inline editors next to Total Actual Days.
    const dueBlock = (p: Page) => p.getByTestId("activity-total-actual-days").locator("xpath=..").locator("p", { hasText: /^Due Date$/ }).locator("xpath=..");
    const inlineDue = async (value: string) => {
      const block = dueBlock(page);
      await block.getByRole("button").first().click();
      const res = page.waitForResponse((r) => r.url().includes("/api/activities/") && r.request().method() === "PATCH", { timeout: 30000 });
      await block.locator('input[type="text"]').fill(value);
      return (await res).status();
    };
    let st = await inlineDue("2026-07-10");
    await page.waitForTimeout(400);
    check("Inline Due Date edit keeps the manual value (still 2, manual)", st === 200 && /2 working day\(s\)\s*\(manual\)/.test(await detailText()), `${st} ${await detailText()}`);
    await openDetail(mpAct.id);
    check("Manual-Project Activity detail shows the automatic value (5, no manual tag)", /Total Actual Days\s*5 working day\(s\)$/.test(await detailText()), await detailText());
    st = await inlineDue("2026-07-03");
    await page.getByTestId("activity-total-actual-days").filter({ hasText: "10 working day" }).waitFor({ timeout: 15000 }).catch(() => {});
    check("Inline Due Date edit recalculates the automatic value without reload (22 Jun → 3 Jul = 10)", st === 200 && /10 working day\(s\)/.test(await detailText()), `${st} ${await detailText()}`);

    // ═══ 3. Edit Activity ═══
    console.log("\n=== 3. Edit Activity (manual-Project Activity) ===\n");
    await openEdit(mpAct.id);
    check("Edit shows the stored automatic value (10)", (await actualField().inputValue()) === "10" && (await reset().count()) === 0, await actualField().inputValue());
    await page.fill("#dueDate", "2026-07-10");
    check("Changing Due Date previews the recalculation (15)", (await actualField().inputValue()) === "15", await actualField().inputValue());
    await page.fill("#actual-days", "7");
    await reset().waitFor({ timeout: 5000 }).catch(() => {});
    await page.fill("#dueDate", "2026-07-17");
    check("Manual 7 survives a further Due Date change in the form", (await actualField().inputValue()) === "7");
    let saved = await saveEdit(mpAct.id);
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: mpAct.id }, select: { actualDays: true, actualDaysOverridden: true } });
    check("Save → manual 7 persisted (dates changed too)", saved.status === 200 && row.actualDays === 7 && row.actualDaysOverridden === true, JSON.stringify(row));
    await openEdit(mpAct.id);
    check("Re-opened edit form shows the manual value with Reset", (await actualField().inputValue()) === "7" && (await reset().count()) === 1);
    await reset().click();
    saved = await saveEdit(mpAct.id);
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: mpAct.id }, select: { actualDays: true, actualDaysOverridden: true } });
    check(`Reset + save → automatic again (22 Jun → 17 Jul = ${wd("2026-06-22", "2026-07-17")})`, saved.status === 200 && row.actualDays === wd("2026-06-22", "2026-07-17") && row.actualDaysOverridden === false, JSON.stringify(row));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/edit-activity-total-actual-days-1440.png`, fullPage: true });

    // ═══ 4. Request-origin financials ═══
    console.log("\n=== 4. Request-origin Activity: Actual Cost only when COMPLETED ===\n");
    const costText = async () => {
      const el = page.getByText("Actual Cost", { exact: true }).first().locator("xpath=..");
      return (await el.innerText()).replace(/\s+/g, " ");
    };
    await openDetail(roAct.id);
    check("Open request-origin Activity with 5 Total Actual Days: Actual Cost 0.00 EUR", /Actual Cost\s*0\.00 EUR/.test(await costText()), await costText());
    const statusBtn = page.getByRole("button", { name: /change activity status/i }).first();
    await statusBtn.click();
    const item = page.getByRole("menuitem", { name: /completed/i }).first();
    await item.waitFor({ timeout: 10000 });
    await Promise.all([page.waitForResponse((r) => r.url().includes(`/api/activities/${roAct.id}`) && r.request().method() === "PATCH", { timeout: 15000 }), item.click()]);
    await page.getByText("Actual Cost", { exact: true }).first().locator("xpath=..").filter({ hasText: "500.00 EUR" }).waitFor({ timeout: 15000 }).catch(() => {});
    check("Completing: Actual Cost 500.00 EUR (100 × 5), Total Actual Days unchanged (5)", /500\.00 EUR/.test(await costText()) && /5 working day\(s\)/.test(await detailText()), `${await costText()} / ${await detailText()}`);
    await openEdit(roAct.id);
    await page.fill("#actual-days", "8");
    saved = await saveEdit(roAct.id);
    await openDetail(roAct.id);
    check("Editing Total Actual Days of the Completed Activity to 8 → Actual Cost 800.00 EUR", saved.status === 200 && /800\.00 EUR/.test(await costText()) && /8 working day\(s\)\s*\(manual\)/.test(await detailText()), `${await costText()} / ${await detailText()}`);
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: roAct.id }, select: { expectedDays: true, taskSubTypeCost: true, status: true } }) as any;
    check("Expected Days (10), cost snapshot (100) and COMPLETED status unchanged", (row as any).expectedDays === 10 && Number((row as any).taskSubTypeCost) === 100 && (row as any).status === "COMPLETED", JSON.stringify(row));

    // ═══ 5. Historical Completed without a value ═══
    console.log("\n=== 5. Historical Completed Activity without Total Actual Days ===\n");
    await openDetail(histAct.id);
    check("Detail shows 'Not set' and Actual Cost 0.00 EUR (nothing fabricated)", /Total Actual Days\s*Not set/.test(await detailText()) && /0\.00 EUR/.test(await costText()), `${await detailText()} / ${await costText()}`);
    await openEdit(histAct.id);
    const calc = page.getByTestId("actual-days-calculate");
    check("Edit offers the explicit 'calculate from Start/Due Date' action", (await calc.count()) === 1);
    await page.fill("#title", `${T} historical completed renamed`);
    saved = await saveEdit(histAct.id);
    let h = await prisma.projectActivity.findUniqueOrThrow({ where: { id: histAct.id }, select: { actualDays: true } });
    check("An ordinary save without the action leaves it empty", saved.status === 200 && h.actualDays === null, String(h.actualDays));
    await openEdit(histAct.id);
    await page.getByTestId("actual-days-calculate").click();
    saved = await saveEdit(histAct.id);
    h = await prisma.projectActivity.findUniqueOrThrow({ where: { id: histAct.id }, select: { actualDays: true } });
    check(`Using the action and saving persists the calculated value (22–24 Jun = ${wd("2026-06-22", "2026-06-24")})`, saved.status === 200 && h.actualDays === wd("2026-06-22", "2026-06-24"), String(h.actualDays));
    check("No page errors in the admin session", errors.length === 0, errors.join(" | "));

    // ═══ 6. Read-only viewer ═══
    console.log("\n=== 6. Read-only VIEWER ===\n");
    const vPage = await session(browser, viewer.email, viewerPw);
    await vPage.goto(`${BASE_URL}/activities/${standaloneId}`, { waitUntil: "load" });
    await vPage.getByTestId("activity-total-actual-days").waitFor({ timeout: 60000 }).catch(() => {});
    const vText = (await vPage.getByTestId("activity-total-actual-days").innerText().catch(() => "")).replace(/\s+/g, " ");
    check("VIEWER sees Total Actual Days on the detail page (2, manual)", /2 working day\(s\)\s*\(manual\)/.test(vText), vText);
    const vDueBlock = dueBlock(vPage);
    check("…with read-only dates (no inline edit buttons)", (await vDueBlock.getByRole("button").count()) === 0);
    await vPage.goto(`${BASE_URL}/activities/${standaloneId}/edit`, { waitUntil: "load" });
    await vPage.locator("#actual-days").waitFor({ timeout: 60000 }).catch(() => {});
    const vEditable = (await vPage.locator("#actual-days").count()) > 0 && (await vPage.locator("#actual-days").isEditable().catch(() => false));
    check("VIEWER: Total Actual Days is read-only on the edit form (disabled, with a read-only note; PATCH also rejects)", (await vPage.locator("#actual-days").count()) === 1 && !vEditable && (await vPage.getByTestId("actual-days-readonly").count()) === 1 && (await vPage.getByRole("button", { name: "Reset to calculated value" }).isDisabled().catch(() => true)), vPage.url());
    await vPage.context().close();

    // ═══ 7. Mobile ═══
    console.log("\n=== 7. Mobile 390px ===\n");
    const mPage = await session(browser, ADMIN_EMAIL, ADMIN_PASSWORD, 390);
    for (const [path, name] of [[`/activities/${mpAct.id}/edit`, "edit"], [`/activities/new`, "new"], [`/activities/${roAct.id}`, "detail"]] as const) {
      await mPage.goto(`${BASE_URL}${path}`, { waitUntil: "load" });
      await mPage.locator(name === "detail" ? '[data-testid="activity-total-actual-days"]' : "#actual-days").waitFor({ timeout: 60000 });
      const overflow = await mPage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      check(`390px ${name}: no horizontal page overflow (${overflow}px)`, overflow <= 1);
      if (SHOTS) await mPage.screenshot({ path: `${SHOTS}/${name}-activity-total-actual-days-390.png`, fullPage: true });
    }
    await mPage.context().close();
    if (SHOTS) {
      await page.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
      await actualField().waitFor({ timeout: 60000 });
      await page.fill("#startDate", "2026-06-22");
      await page.fill("#dueDate", "2026-07-03");
      await page.screenshot({ path: `${SHOTS}/new-activity-total-actual-days-1440.png`, fullPage: true });
      await openDetail(roAct.id);
      await page.screenshot({ path: `${SHOTS}/detail-activity-total-actual-days-1440.png`, fullPage: true });
    }
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["task sub types", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

// A dangling waitForResponse from a failed step must not kill the process before cleanup.
process.on("unhandledRejection", (e) => { console.error("  ✗ (unhandled rejection)", e instanceof Error ? e.message.split("\n")[0] : e); failed++; });
main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
