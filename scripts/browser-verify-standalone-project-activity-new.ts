/**
 * Regression check for the standalone /projects/new and /activities/new
 * pages after refactoring ProjectForm / ActivityNewForm to also support an
 * inline mode (components/projects/project-form.tsx, components/activities/
 * activity-new-form.tsx) — both are called with no `mode` prop from their
 * standalone pages, defaulting to "standalone", so this proves that default
 * path still creates and redirects exactly as before.
 *
 * Uses its own test-owned Department and Task Type (never existing data or
 * list positions); fills every currently-required field (Department Belongs
 * to, Implemented by, Task Type) through field-specific locators.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-standalone-project-activity-new.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { waitForAppShellReady, waitForHydrated } from "./browser-readiness";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const RUN_ID = Date.now();
const TAG = `bvspa-${RUN_ID}`;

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
  await page.context().addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
  await waitForAppShellReady(page);
}

/** Picks `name` in a single-select department combobox (scoped to its own field — never a page-wide search box). */
async function pickCombobox(page: Page, triggerId: string, name: string) {
  const field = page.locator(`#${triggerId}`).locator("xpath=..");
  await page.locator(`#${triggerId}`).click();
  await field.locator('input[placeholder="Search departments…"]').fill(name);
  await field.getByRole("option", { name }).click();
}

/** Picks `name` in an "Implemented by" multi-select, then closes it. */
async function pickMulti(page: Page, id: string, name: string) {
  await page.locator(`[data-testid="${id}-multiselect"][data-hydrated="true"]`).waitFor({ timeout: 30000 });
  await page.locator(`#${id}`).click();
  await page.getByTestId("workspace-option").filter({ hasText: name }).click();
  await page.keyboard.press("Escape");
  if (await page.getByTestId("workspace-option").first().isVisible().catch(() => false)) await page.locator(`#${id}`).click();
}

async function main() {
  await prisma.$connect().catch((err) => {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    process.exit(0);
  });

  const projectIds: string[] = [];
  const activityIds: string[] = [];
  const deptIds: string[] = [];
  const taskTypeIds: string[] = [];
  const browser = await chromium.launch();

  try {
    const dept = await createDepartment({ name: `${TAG} Dept`, slug: `${TAG}-dept` });
    deptIds.push(dept.id);
    const taskType = await prisma.taskType.create({ data: { name: `${TAG} type` } });
    taskTypeIds.push(taskType.id);

    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    await login(page);

    console.log("\n=== /projects/new — standalone creation still redirects to /projects/{id} ===\n");
    await page.goto(`${BASE_URL}/projects/new`);
    await waitForHydrated(page, "#project-belongs-to");
    check('Standalone form shows "Project Details" header (Card chrome intact, not the stripped inline layout)', (await page.locator("text=Project Details").count()) > 0);
    check("Department Belongs to is a real searchable combobox (not the inline read-only badge)", (await page.locator('#project-belongs-to[role="combobox"]').count()) === 1);
    await page.fill("#title", `${TAG} Standalone Project`);
    await pickCombobox(page, "project-belongs-to", dept.name);
    await pickMulti(page, "project-implemented-by", dept.name);
    await Promise.all([
      page.waitForURL((url) => /^\/projects\/[a-z0-9]+$/.test(url.pathname) && url.pathname !== "/projects/new", { timeout: 30000 }),
      page.getByRole("button", { name: "Create Project" }).click(),
    ]);
    check(
      "Redirected to the new project's detail page",
      /^\/projects\/[a-z0-9]+$/.test(new URL(page.url()).pathname) && new URL(page.url()).pathname !== "/projects/new"
    );
    const projectId = page.url().split("/").pop()!;
    projectIds.push(projectId);
    const createdProject = await prisma.project.findUnique({ where: { id: projectId }, select: { title: true, departmentId: true, implementationWorkspaces: { select: { departmentId: true } } } });
    check("Project really was created with the submitted title", createdProject?.title === `${TAG} Standalone Project`);
    check("…in the chosen Department, implemented by it", createdProject?.departmentId === dept.id && createdProject.implementationWorkspaces.length === 1 && createdProject.implementationWorkspaces[0].departmentId === dept.id, JSON.stringify(createdProject));

    console.log("\n=== /activities/new — standalone creation still redirects to /activities/{id} ===\n");
    await page.goto(`${BASE_URL}/activities/new`);
    await waitForHydrated(page, "#activity-belongs-to");
    check('Standalone form shows "Create Activity" header (Card chrome intact)', (await page.locator("text=Create Activity").count()) > 0);
    await page.fill("#title", `${TAG} Standalone Activity`);
    await pickCombobox(page, "activity-belongs-to", dept.name);
    await pickMulti(page, "activity-implemented-by", dept.name);
    await page.locator("#task-type").click();
    await page.getByRole("option", { name: `${TAG} type` }).click();
    await Promise.all([
      page.waitForURL((url) => /^\/activities\/[a-z0-9]+$/.test(url.pathname) && url.pathname !== "/activities/new", { timeout: 30000 }),
      page.getByRole("button", { name: "Create Activity" }).click(),
    ]);
    check(
      "Redirected to the new activity's detail page",
      /^\/activities\/[a-z0-9]+$/.test(new URL(page.url()).pathname) && new URL(page.url()).pathname !== "/activities/new"
    );
    const activityId = page.url().split("/").pop()!;
    activityIds.push(activityId);
    const createdActivity = await prisma.projectActivity.findUnique({ where: { id: activityId }, select: { title: true, progress: true, status: true, departmentId: true } });
    check("Activity really was created with the submitted title", createdActivity?.title === `${TAG} Standalone Activity`);
    check("…in the chosen Department", createdActivity?.departmentId === dept.id);
    check("Activity progress was derived from its status (ActivityProgressConfig), not left unset", typeof createdActivity?.progress === "number");

    await context.close();
  } finally {
    await browser.close();
    await prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: activityIds } }, { title: { startsWith: TAG } }] } }).catch(() => {});
    await prisma.project.deleteMany({ where: { OR: [{ id: { in: projectIds } }, { title: { startsWith: TAG } }] } }).catch(() => {});
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { startsWith: TAG } } }).catch(() => {});
    await prisma.taskType.deleteMany({ where: { id: { in: taskTypeIds } } }).catch(() => {});
    await prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.subDepartment.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch(() => {});
    await prisma.$disconnect();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Browser verification crashed:", err);
  process.exit(1);
});
