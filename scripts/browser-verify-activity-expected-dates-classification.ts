/**
 * Browser verification — Expected Dates for every Activity + classification
 * (Extra Requirement / Day-to-Day Task), through the real UI:
 *   create (manual Project + request-origin Project), edit, detail view,
 *   Activities list filters, Expected Project Gantt and Expected Resource
 *   Planning. Synthetic data only.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-activity-expected-dates-classification.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { DepartmentRole, MembershipSource, ProjectStatus } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const T = `BVAEC ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error/i;

async function login(page: Page) {
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", ADMIN_EMAIL);
  await page.fill("#credentials-password", ADMIN_PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
}

async function main() {
  const ids = { depts: [] as string[], projects: [] as string[], requests: [] as string[], taskTypes: [] as string[], subTypes: [] as string[] };
  const browser = await chromium.launch();
  try {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true, name: true } });
    const dept = await createDepartment({ name: `${T} Dept`, slug: `bvaec-${RUN_ID}` });
    ids.depts.push(dept.id);
    await membershipFixture.create({ data: { userId: admin.id, departmentId: dept.id, role: DepartmentRole.DEPARTMENT_ADMIN, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const subType = await prisma.taskSubType.create({ data: { name: `${T} subtype`, cost: 100 } });
    ids.subTypes.push(subType.id);
    const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
    const manualProject = await fixtureCreateProject(prisma, { data: { title: `${T} Manual Project`, departmentId: dept.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, expectedStartDate: d("2026-06-01"), expectedFinishDate: d("2026-07-31") } }, { workspaces: [dept.id] });
    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: dept.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const roProject = await fixtureCreateProject(prisma, { data: { title: `${T} RO Project`, departmentId: dept.id, ownerId: admin.id, owners: { connect: [{ id: admin.id }] }, status: ProjectStatus.IN_PROGRESS, projectRequestId: request.id, expectedStartDate: d("2026-06-01"), expectedFinishDate: d("2026-07-31") } }, { workspaces: [dept.id] });
    ids.projects.push(manualProject.id, roProject.id);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    await login(page);
    await ctx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);

    const openNew = async (projectId: string, projectTitle: string) => {
      await page.goto(`${BASE_URL}/activities/new?projectId=${projectId}`, { waitUntil: "load" });
      await page.getByRole("combobox").filter({ hasText: projectTitle }).waitFor({ timeout: 60000 });
    };
    const fillCommon = async (title: string) => {
      await page.fill("#title", title);
      await page.locator("#task-type").click();
      await page.getByRole("option", { name: `${T} type` }).click();
      await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 30000 });
      await page.locator("#activity-implemented-by").click();
      // This test's own Department — never "whichever active Department sorts
      // first" (that made the Expected Gantt check below, which filters by
      // Implemented by = this Department, depend on unrelated data).
      await page.getByLabel("Search departments").fill(dept.name);
      await page.getByTestId("workspace-option").filter({ hasText: dept.name }).first().click();
      await page.keyboard.press("Escape");
    };
    const submitNew = async () => {
      await page.getByRole("button", { name: /create activity/i }).click();
      await page.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 });
      return page.url().split("/").pop()!;
    };

    // ═══ A. Manual Project: optional Expected dates + classification ═══
    console.log("\n=== A. Create — manual Project ===\n");
    await openNew(manualProject.id, manualProject.title);
    const block = page.getByTestId("activity-expected-dates");
    check("Expected Dates block shown for a manual-Project Activity", await block.isVisible());
    // Owner is shown for manual Activities too (owner-approved 2026-12-22) but
    // stays OPTIONAL there; Task Sub Type remains request-origin only.
    check("…dates are OPTIONAL (no required marker); no request-origin-only fields; Owner optional", !(await page.locator('label[for="expected-start"]').innerText()).includes("*") && !(await page.locator('label[for="expected-finish"]').innerText()).includes("*") && (await page.locator("#task-sub-type").count()) === 0 && (await page.locator("#owner").count()) === 1 && !(await page.locator('label[for="owner"]').innerText()).includes("*"));
    check("Classification checkboxes present and unchecked by default", (await page.locator("#isExtraRequirement").isChecked()) === false && (await page.locator("#isDayToDayTask").isChecked()) === false);
    await fillCommon(`${T} A manual dated`);
    await page.fill("#expected-start", "2026-06-22");
    await page.fill("#expected-finish", "2026-06-26");
    await page.waitForTimeout(200);
    check("Expected Days shows the calculated 5 (Mon 22 → Fri 26 June, both dates included) while automatic", (await page.locator("#expected-days").inputValue()) === "5", await page.locator("#expected-days").inputValue());
    await page.locator("#isExtraRequirement").check();
    const idA = await submitNew();
    let a = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idA } });
    check("Persisted: Expected 2026-06-22 → 2026-06-26, Expected Days 5, Extra Requirement only", a.expectedStartDate?.toISOString().slice(0, 10) === "2026-06-22" && a.expectedFinishDate?.toISOString().slice(0, 10) === "2026-06-26" && a.expectedDays === 5 && a.isExtraRequirement && !a.isDayToDayTask);
    await page.getByTestId("activity-classification-summary").waitFor({ timeout: 30000 });
    let text = await page.locator("main").innerText();
    check("Detail view: Expected Start/Finish/Days and Classification (Yes / No)", !CRASH.test(text) && text.includes("Expected Start") && text.includes("22/06/2026") && text.includes("26/06/2026") && text.includes("5 working day(s)") && (await page.getByTestId("activity-extra-requirement").innerText()) === "Yes" && (await page.getByTestId("activity-day-to-day-task").innerText()) === "No", text.slice(0, 400));

    console.log("\n=== B. Create — manual Project, no Expected dates ===\n");
    await openNew(manualProject.id, manualProject.title);
    await fillCommon(`${T} B manual plain`);
    const idB = await submitNew();
    const b = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idB } });
    check("Created without Expected dates or flags (all optional)", b.expectedStartDate === null && b.expectedFinishDate === null && b.expectedDays === null && !b.isExtraRequirement && !b.isDayToDayTask);

    // ═══ C. Request-origin: requirements unchanged ═══
    console.log("\n=== C. Create — request-origin Project ===\n");
    await openNew(roProject.id, roProject.title);
    check("Expected dates are REQUIRED (marked *) for a request-origin Activity", (await page.locator('label[for="expected-start"]').innerText()).includes("*") && (await page.locator('label[for="expected-finish"]').innerText()).includes("*"));
    await fillCommon(`${T} C request-origin`);
    const urlBefore = page.url();
    await page.getByRole("button", { name: /create activity/i }).click();
    await page.waitForTimeout(800);
    check("Submitting without Expected dates is blocked (stays on the form)", page.url() === urlBefore && (await prisma.projectActivity.count({ where: { title: `${T} C request-origin` } })) === 0);
    await page.fill("#expected-start", "2026-06-22");
    await page.fill("#expected-finish", "2026-07-03");
    await page.locator("#task-sub-type").click();
    await page.getByRole("option", { name: `${T} subtype` }).click();
    await page.locator("#owner").click();
    await page.getByRole("option").first().click();
    await page.locator("#isExtraRequirement").check();
    await page.locator("#isDayToDayTask").check();
    const idC = await submitNew();
    const c = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idC } });
    check("Persisted: Expected Days 10 (Mon 22 June → Fri 3 July, both dates included), cost 100, both flags", c.expectedDays === 10 && Number(c.taskSubTypeCost) === 100 && c.isExtraRequirement && c.isDayToDayTask);

    // ═══ D. Edit ═══
    console.log("\n=== D. Edit — manual Activity ===\n");
    await page.goto(`${BASE_URL}/activities/${idA}/edit`, { waitUntil: "load" });
    await page.locator("#isExtraRequirement").waitFor({ timeout: 60000 });
    await page.waitForFunction(() => (document.querySelector("#isExtraRequirement") as HTMLInputElement | null)?.checked === true, null, { timeout: 30000 });
    check("Edit form loads the stored flags and shows Expected Dates for a manual Activity", (await page.locator("#isExtraRequirement").isChecked()) && !(await page.locator("#isDayToDayTask").isChecked()) && (await page.getByTestId("activity-expected-dates").isVisible()));
    await page.fill("#expected-finish", "2026-07-03");
    await page.waitForTimeout(200);
    check("Edit preview recalculates Expected Days = 10 (automatic)", (await page.locator("#expected-days").inputValue()) === "10", await page.locator("#expected-days").inputValue());
    await page.locator("#isExtraRequirement").uncheck();
    await page.locator("#isDayToDayTask").check();
    await Promise.all([page.waitForResponse((r) => r.url().includes(`/api/activities/${idA}`) && r.request().method() === "PATCH"), page.getByRole("button", { name: /save/i }).first().click()]);
    await page.waitForTimeout(500);
    a = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idA } });
    check("Saved: Expected Days 10 (recalculated), flags Extra No / Day-to-Day Yes", a.expectedDays === 10 && a.expectedFinishDate?.toISOString().slice(0, 10) === "2026-07-03" && !a.isExtraRequirement && a.isDayToDayTask);

    // ═══ E. Filters ═══
    console.log("\n=== E. Activities list filters ===\n");
    // States: A (No, Yes) · B (No, No) · C (Yes, Yes)
    const listTitles = async (q: string) => {
      await page.goto(`${BASE_URL}/activities?search=${encodeURIComponent(T)}${q}`, { waitUntil: "load" });
      await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
      const t = await page.locator("main").innerText();
      return ["A manual dated", "B manual plain", "C request-origin"].filter((n) => t.includes(`${T} ${n}`));
    };
    check("No classification filter → A, B, C", JSON.stringify(await listTitles("")) === JSON.stringify(["A manual dated", "B manual plain", "C request-origin"]));
    check("Extra Requirement: Yes → C", JSON.stringify(await listTitles("&extraRequirement=yes")) === JSON.stringify(["C request-origin"]));
    check("Day-to-Day Task: Yes → A, C", JSON.stringify(await listTitles("&dayToDayTask=yes")) === JSON.stringify(["A manual dated", "C request-origin"]));
    check("Both No → B (filters independent)", JSON.stringify(await listTitles("&extraRequirement=no&dayToDayTask=no")) === JSON.stringify(["B manual plain"]));
    await listTitles("");
    await page.getByTestId("filter-day-to-day-task").click();
    await page.getByRole("option", { name: "Day-to-Day Task: Yes" }).click();
    await page.waitForURL((u) => u.search.includes("dayToDayTask=yes"), { timeout: 30000 });
    check("Choosing 'Day-to-Day Task: Yes' in the filter bar updates the URL, keeps the search", page.url().includes("search=") && page.url().includes("dayToDayTask=yes"));

    // ═══ E2. Classification badges next to titles (table + grid) ═══
    console.log("\n=== E2. Classification badges ===\n");
    await listTitles("");
    const tableRow = (n: string) => page.locator("tr", { has: page.getByRole("link", { name: `${T} ${n}`, exact: true }) }).first();
    const badgesOf = async (scope: ReturnType<typeof tableRow>) => ({ er: await scope.getByTestId("badge-extra-requirement").count(), dt: await scope.getByTestId("badge-day-to-day-task").count() });
    let ba = await badgesOf(tableRow("A manual dated")), bb = await badgesOf(tableRow("B manual plain")), bc = await badgesOf(tableRow("C request-origin"));
    check("Table: A shows only 'Day-to-Day Task'", ba.er === 0 && ba.dt === 1, JSON.stringify(ba));
    check("Table: B (no flags) shows no badge at all", bb.er === 0 && bb.dt === 0 && (await tableRow("B manual plain").getByTestId("activity-classification-badges").count()) === 0, JSON.stringify(bb));
    check("Table: C shows BOTH badges", bc.er === 1 && bc.dt === 1, JSON.stringify(bc));
    const headers = await page.locator("thead th").allInnerTexts();
    check("No dedicated table columns were added", !headers.some((h) => /Extra Requirement|Day-to-Day/i.test(h)), headers.join(" | "));
    const cTitle = (await tableRow("C request-origin").locator("td").first().boundingBox())!;
    check("Badges sit inside the Title cell, under the title", cTitle.height > 0 && (await tableRow("C request-origin").locator("td").first().getByTestId("activity-classification-badges").count()) === 1);
    await prisma.projectActivity.update({ where: { id: idB }, data: { isExtraRequirement: true } });
    await listTitles("");
    bb = await badgesOf(tableRow("B manual plain"));
    check("Table: an Activity with only Extra Requirement shows only that badge", bb.er === 1 && bb.dt === 0, JSON.stringify(bb));
    await page.goto(`${BASE_URL}/activities?search=${encodeURIComponent(T)}&view=grid`, { waitUntil: "load" });
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    const card = (n: string) => page.locator("div.rounded-xl, div[class*='card']", { has: page.getByText(`${T} ${n}`, { exact: true }) }).last();
    ba = await badgesOf(card("A manual dated")); bc = await badgesOf(card("C request-origin"));
    check("Grid view: A → Day-to-Day only; C → both badges", ba.er === 0 && ba.dt === 1 && bc.er === 1 && bc.dt === 1, JSON.stringify({ ba, bc }));
    const mobile = await ctx.newPage();
    await mobile.setViewportSize({ width: 390, height: 844 });
    await mobile.goto(`${BASE_URL}/activities?search=${encodeURIComponent(T)}`, { waitUntil: "load" });
    await mobile.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const mobBadge = mobile.getByTestId("badge-extra-requirement").first();
    check("Mobile (390px): badges render without widening the page", (await mobBadge.count()) > 0 && overflow <= 1, `overflow=${overflow}`);
    await mobile.close();

    // ═══ F. Expected Gantt / Resource Planning ═══
    console.log("\n=== F. Expected Gantt + Resource Planning ===\n");
    await prisma.projectActivity.update({ where: { id: idA }, data: { assignedUsers: { connect: [{ id: admin.id }] } } });
    const childRow = (title: string) => page.locator("[data-gantt-row]", { has: page.getByRole("link", { name: title, exact: true }) }).first();
    await page.goto(`${BASE_URL}/projects/gantt?departmentId=${dept.id}&timeline=expected`, { waitUntil: "load" });
    await page.waitForSelector('[data-testid="timeline-mode-toggle"][data-mode="expected"]', { timeout: 120000 });
    const rowA = childRow(`${T} A manual dated`);
    await rowA.waitFor({ timeout: 30000 });
    check("Expected Gantt: manual Activity A has a bar from its Expected dates", (await rowA.locator('[data-gantt-cell="timeline"]').locator("div.absolute.select-none").count()) > 0 && (await rowA.getByText("No Expected dates set").count()) === 0);
    check("Expected Gantt: manual Activity B (no Expected dates) → 'No Expected dates set'", await childRow(`${T} B manual plain`).getByText("No Expected dates set").isVisible());
    await page.goto(`${BASE_URL}/projects/resource-planning?departmentId=${dept.id}&view=month&from=2026-06-01&timeline=expected`, { waitUntil: "load" });
    const rpBar = page.locator('div.cursor-grab, a[href^="/activities/"]').filter({ hasText: `${manualProject.title} — ${T} A manual dated` }).first();
    await rpBar.waitFor({ timeout: 60000 }).catch(() => {});
    check("Expected Resource Planning: manual Activity A placed by its Expected dates", await rpBar.isVisible());
    text = await page.locator("body").innerText();
    check("No crash on Gantt / Resource Planning", !CRASH.test(text));
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { title: { startsWith: T } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["subtypes", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["tasktypes", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
