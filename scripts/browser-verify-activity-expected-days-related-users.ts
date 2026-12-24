/**
 * Browser verification — editable Expected Days + organization-wide Related
 * Users on New / Edit Activity (synthetic data only, ADMIN, All Workspaces):
 *
 *  1. Standalone create: Expected Days is calculated from the dates (4), a
 *     manual value (7) survives a date change, Reset shows the calculated
 *     value (9), then a manual 6 is saved (persisted as overridden).
 *     Related Users offers users from another Company and users with no
 *     membership; never inactive users. Selection persists.
 *  2. Edit: the manual 6 is shown and kept after a date change; Reset makes
 *     it automatic; a new manual 3 is saved. A Related User deactivated
 *     after selection is shown "(inactive)" and preserved on save.
 *  3. Request-origin create: Estimated Cost preview = Sub Type cost ×
 *     Expected Days (900.00 → 600.00 after a manual 6); persisted.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-activity-expected-days-related-users.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Browser, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { calculateWorkingDays, type WorkingCalendar } from "@/lib/date-only";
import { loadWorkingCalendar } from "@/lib/services/working-calendar-service";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const T = `BVEDRU ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error/i;
// The Working Days Calendar the server uses (active holidays of the default
// calendar) — loaded once in main(), so expectations equal what the app persists.
let CAL!: WorkingCalendar;
const wd = (a: string, b: string) => String(calculateWorkingDays(a, b, CAL));
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function session(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", ADMIN_EMAIL);
  await page.fill("#credentials-password", ADMIN_PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await ctx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
  return page;
}

async function main() {
  CAL = await loadWorkingCalendar();
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], taskTypes: [] as string[], subTypes: [] as string[], companies: [] as string[], requests: [] as string[] };
  const browser = await chromium.launch();
  try {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    const companyB = await prisma.company.create({ data: { name: `${T} Company B`, domain: `bvedru-b-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company B`) } });
    ids.companies.push(companyB.id);
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvedru-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `bvedru-b-${RUN_ID}`, companyId: companyB.id });
    ids.depts.push(A.id, B.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const subType = await prisma.taskSubType.create({ data: { name: `${T} subtype`, cost: 100 } });
    ids.subTypes.push(subType.id);
    const mkUser = async (tag: string, isActive = true) => {
      const u = await prisma.user.create({ data: { email: `bvedru-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive } });
      ids.users.push(u.id);
      return u;
    };
    const otherCompany = await mkUser("othercompany");
    await membershipFixture.create({ data: { userId: otherCompany.id, departmentId: B.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    const noMember = await mkUser("nomember");
    const laterInactive = await mkUser("laterinactive");
    const inactive = await mkUser("inactive", false);

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: A.id, requesterId: admin.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(request.id);
    const roProject = await fixtureCreateProject(prisma, { data: { title: `${T} RO Project`, departmentId: A.id, ownerId: admin.id, owners: { connect: [{ id: admin.id }] }, status: ProjectStatus.IN_PROGRESS, projectRequestId: request.id, expectedStartDate: d("2026-06-01"), expectedFinishDate: d("2026-07-31") } }, { workspaces: [A.id] });
    ids.projects.push(roProject.id);

    const page = await session(browser);
    const openNew = async (query = "") => {
      await page.goto(`${BASE_URL}/activities/new${query}`, { waitUntil: "load" });
      await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 60000 });
    };
    const pickBelongsTo = async (name: string) => {
      await page.locator("#activity-belongs-to").click();
      const popover = page.getByTestId("activity-belongs-to-field");
      await popover.locator('input[placeholder="Search departments…"]').fill(name);
      await popover.getByRole("option", { name }).click();
    };
    const pickImplementedBy = async (names: string[]) => {
      await page.locator("#activity-implemented-by").click();
      for (const n of names) await page.getByTestId("workspace-option").filter({ hasText: n }).click();
      await page.keyboard.press("Escape");
      if (await page.getByTestId("workspace-option").first().isVisible().catch(() => false)) await page.locator("#activity-implemented-by").click();
      await page.getByTestId("workspace-option").first().waitFor({ state: "hidden", timeout: 10000 });
    };
    const fillCommon = async (title: string) => {
      await page.fill("#title", title);
      await page.locator("#task-type").click();
      await page.getByRole("option", { name: `${T} type` }).click();
    };
    const submitNew = async () => {
      await page.getByRole("button", { name: /create activity/i }).click();
      await page.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 });
      return page.url().split("/").pop()!;
    };
    const days = () => page.locator("#expected-days").inputValue();
    const reset = () => page.getByRole("button", { name: "Reset to calculated value" });
    const related = () => page.getByTestId("activity-assigned-users");
    const searchRelated = async (q: string) => related().getByLabel("Search users by name or email").fill(q);
    const relatedOption = (name: string) => related().getByTestId("activity-assigned-users-option").filter({ hasText: name });

    // ═══ 1. Standalone create ═══
    console.log("\n=== 1. Standalone create ===\n");
    await openNew();
    check("New Activity renders without crash", !CRASH.test(await page.locator("main").innerText()));
    await pickBelongsTo(`${T} Dept A`);
    await pickImplementedBy([`${T} Dept A`]);
    await fillCommon(`${T} standalone`);
    await page.fill("#expected-start", "2026-06-01");
    await page.fill("#expected-finish", "2026-06-04");
    check("Expected Days is editable", await page.locator("#expected-days").isEditable());
    check(`Expected Days auto-calculated from the dates (06-01 → 06-04 = ${wd("2026-06-01", "2026-06-04")})`, (await days()) === wd("2026-06-01", "2026-06-04"), await days());
    check("No Reset button while automatic", (await reset().count()) === 0);
    await page.fill("#expected-days", "7");
    await reset().waitFor({ timeout: 5000 }).catch(() => {});
    check("Manual value 7 shown with the 'Reset to calculated value' action", (await days()) === "7" && (await reset().count()) === 1, `${await days()} / reset=${await reset().count()}`);
    await page.fill("#expected-finish", "2026-06-11");
    check("Manual 7 survives an Expected Finish change", (await days()) === "7", await days());
    await reset().click();
    check(`Reset → shows the recalculated value for the new dates (${wd("2026-06-01", "2026-06-11")})`, (await days()) === wd("2026-06-01", "2026-06-11"), await days());
    await page.fill("#expected-days", "6");

    // Related Users: whole organization, active only.
    await searchRelated(`${T}`);
    const offered = (await related().getByTestId("activity-assigned-users-option").allInnerTexts()).join("|");
    check("Related Users offers a user from another Company (VIEWER in Dept B)", offered.includes(`${T} othercompany`), offered);
    check("Related Users offers a user with no Department membership", offered.includes(`${T} nomember`), offered);
    check("Related Users never offers an inactive user", !offered.includes(`${T} inactive`), offered);
    for (const n of ["othercompany", "nomember", "laterinactive"]) await relatedOption(`${T} ${n}`).locator('input[type="checkbox"]').check();
    const standaloneId = await submitNew();
    let row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: standaloneId }, select: { expectedDays: true, expectedDaysOverridden: true, assignedUsers: { select: { id: true } } } });
    check("Created: Expected Days 6, flagged manual", row.expectedDays === 6 && row.expectedDaysOverridden === true, JSON.stringify(row));
    const relIds = new Set(row.assignedUsers.map((u) => u.id));
    check("Created: cross-Company + no-membership Related Users persisted", [otherCompany.id, noMember.id, laterInactive.id].every((id) => relIds.has(id)), JSON.stringify(row.assignedUsers));

    // ═══ 2. Edit ═══
    console.log("\n=== 2. Edit ===\n");
    await prisma.user.update({ where: { id: laterInactive.id }, data: { isActive: false } });
    const openEdit = async () => {
      await page.goto(`${BASE_URL}/activities/${standaloneId}/edit`, { waitUntil: "load" });
      await page.locator("#expected-days").waitFor({ timeout: 60000 });
      await page.waitForTimeout(500);
    };
    const saveEdit = async () => {
      await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/activities/${standaloneId}`) && r.request().method() === "PATCH", { timeout: 30000 }),
        page.getByRole("button", { name: /save changes/i }).click(),
      ]);
      await page.waitForTimeout(500);
    };
    await openEdit();
    check("Edit renders without crash", !CRASH.test(await page.locator("main").innerText()));
    check("Edit shows the manual 6 with Reset available", (await days()) === "6" && (await reset().count()) === 1, await days());
    await page.fill("#expected-finish", "2026-06-12");
    check("Manual 6 survives a date change on edit", (await days()) === "6", await days());
    await related().getByTestId("activity-assigned-users-option").filter({ hasText: `${T} othercompany` }).waitFor({ timeout: 15000 }).catch(() => {});
    const chips = (await related().getByTestId("activity-assigned-users-chip").allInnerTexts()).join("|");
    const inactiveSelected = (await related().locator('[data-testid="activity-assigned-users-option"][data-inactive="true"]').allInnerTexts()).join("|");
    check("A Related User deactivated later is still shown, marked (inactive)", inactiveSelected.includes(`${T} laterinactive`) && inactiveSelected.includes("(inactive)"), `${inactiveSelected} / ${chips}`);
    await saveEdit();
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: standaloneId }, select: { expectedDays: true, expectedDaysOverridden: true, assignedUsers: { select: { id: true } } } });
    check("Saved: manual 6 kept after the date change; inactive Related User preserved", row.expectedDays === 6 && row.expectedDaysOverridden && row.assignedUsers.some((u) => u.id === laterInactive.id), JSON.stringify(row));

    await openEdit();
    await reset().click();
    check(`Reset on edit → calculated value for 06-01 → 06-12 (${wd("2026-06-01", "2026-06-12")})`, (await days()) === wd("2026-06-01", "2026-06-12"), await days());
    await saveEdit();
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: standaloneId }, select: { expectedDays: true, expectedDaysOverridden: true, assignedUsers: { select: { id: true } } } });
    check("Saved: automatic value, flag cleared", String(row.expectedDays) === wd("2026-06-01", "2026-06-12") && row.expectedDaysOverridden === false, JSON.stringify(row));

    await openEdit();
    check("Automatic value shown without Reset", (await days()) === wd("2026-06-01", "2026-06-12") && (await reset().count()) === 0, await days());
    await page.fill("#expected-days", "3");
    await saveEdit();
    row = await prisma.projectActivity.findUniqueOrThrow({ where: { id: standaloneId }, select: { expectedDays: true, expectedDaysOverridden: true, assignedUsers: { select: { id: true } } } });
    check("Saved: manual 3 on edit", row.expectedDays === 3 && row.expectedDaysOverridden === true, JSON.stringify(row));

    // ═══ 3. Request-origin create ═══
    console.log("\n=== 3. Request-origin create ===\n");
    await openNew(`?projectId=${roProject.id}`);
    await page.locator("#task-sub-type").waitFor({ timeout: 30000 });
    await fillCommon(`${T} request-origin`);
    await page.fill("#expected-start", "2026-06-01");
    await page.fill("#expected-finish", "2026-06-11");
    await page.locator("#task-sub-type").click();
    await page.getByRole("option", { name: `${T} subtype` }).click();
    const roAuto = wd("2026-06-01", "2026-06-11");
    check(`Request-origin: Expected Days calculated (${roAuto})`, (await days()) === roAuto, await days());
    check(`Request-origin: Estimated Cost preview 100 × ${roAuto} = ${Number(roAuto) * 100}.00 EUR`, (await page.locator("#estimated-cost").inputValue()) === `${Number(roAuto) * 100}.00 EUR`, await page.locator("#estimated-cost").inputValue());
    await page.fill("#expected-days", "6");
    check("Request-origin: Estimated Cost follows the manual Expected Days (600.00 EUR)", (await page.locator("#estimated-cost").inputValue()) === "600.00 EUR", await page.locator("#estimated-cost").inputValue());
    if ((await page.locator("#activity-implemented-by").innerText()).includes(`${T} Dept A`) === false) await pickImplementedBy([`${T} Dept A`]);
    // Owner list is unchanged (implementing-department eligibility): the outsiders are NOT offered.
    await page.locator("#owner").click();
    const ownerOptions = (await page.getByRole("listbox").getByRole("option").allInnerTexts()).join("|");
    check("Owner list still excludes the other-Company / no-membership users", !ownerOptions.includes(`${T} othercompany`) && !ownerOptions.includes(`${T} nomember`), ownerOptions);
    await page.getByRole("option", { name: "System Administrator" }).first().click();
    await searchRelated(`${T}`);
    await relatedOption(`${T} othercompany`).locator('input[type="checkbox"]').check();
    const roId = await submitNew();
    const ro = await prisma.projectActivity.findUniqueOrThrow({ where: { id: roId }, select: { expectedDays: true, expectedDaysOverridden: true, taskSubTypeCost: true, projectId: true, assignedUsers: { select: { id: true } } } });
    check("Request-origin created: Expected Days 6 manual, Estimated Cost 600", ro.projectId === roProject.id && ro.expectedDays === 6 && ro.expectedDaysOverridden && Number(ro.taskSubTypeCost) * (ro.expectedDays ?? 0) === 600, JSON.stringify(ro));
    check("Request-origin: cross-Company Related User persisted", ro.assignedUsers.some((u) => u.id === otherCompany.id), JSON.stringify(ro.assignedUsers));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ title: { contains: T } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["sub types", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.subTypes } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
