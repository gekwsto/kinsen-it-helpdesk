/**
 * Browser verification — independent Activity "Implemented by" (real sign-in,
 * real UI; synthetic users/Companies/Departments, removed afterwards).
 *
 *  1. Create standalone: options = every active Department of every Company
 *     labelled "Department · Company" (inactive excluded), selected first;
 *     Departments of another Company can be chosen; saved exactly.
 *  2. Edit standalone: change Implemented by; an existing association whose
 *     Department became inactive is preserved (shown, kept on save).
 *  3. Create Project-linked: starts empty (no auto-assignment); a Department
 *     absent from the Project can be chosen; the Project is unchanged.
 *  4. Edit Project-linked: add a Department absent from the Project; the
 *     Project is unchanged.
 *  5. Unauthorized (activity rights only in an implementing Department):
 *     create / Implemented by change refused through the running app.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-activity-independent-implemented-by.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { waitForHydrated } from "./browser-readiness";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const PASSWORD = "BvAibPass123!";
const RUN_ID = Date.now();
const T = `BVAIB ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
async function login(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}
const MS = "activity-implemented-by";
async function openMulti(page: Page) {
  await page.locator(`[data-testid="${MS}-multiselect"][data-hydrated="true"]`).waitFor({ timeout: 120000 });
  await page.locator(`#${MS}`).click();
  await page.getByLabel("Search departments").fill(T);
}
async function optionTexts(page: Page) {
  await openMulti(page);
  await page.getByTestId("workspace-option").first().waitFor({ timeout: 30000 });
  const t = (await page.getByTestId("workspace-option").allInnerTexts()).map((x) => x.trim());
  await page.keyboard.press("Escape");
  return t;
}
async function pick(page: Page, label: string) {
  await openMulti(page);
  await page.getByTestId("workspace-option").filter({ hasText: label }).first().click();
  await page.keyboard.press("Escape");
}
const chips = async (page: Page) => (await page.getByTestId(`${MS}-multiselect`).getByTestId("workspace-chip").allInnerTexts()).map((x) => x.trim());
async function pickCombobox(page: Page, triggerId: string, name: string) {
  const field = page.locator(`#${triggerId}`).locator("xpath=..");
  await page.locator(`#${triggerId}`).click();
  await field.locator('input[placeholder="Search departments…"]').fill(name);
  await field.getByRole("option", { name }).first().click();
}
async function pickTaskType(page: Page, name: string) {
  await page.locator("#task-type").click();
  await page.getByRole("option", { name }).click();
}
async function createActivity(page: Page): Promise<string> {
  await Promise.all([
    page.waitForURL((u) => /^\/activities\/[a-z0-9]+$/.test(u.pathname) && u.pathname !== "/activities/new", { timeout: 60000 }),
    page.getByRole("button", { name: "Create Activity" }).click(),
  ]);
  return new URL(page.url()).pathname.split("/").pop()!;
}
async function saveEdit(page: Page, id: string) {
  const resp = page.waitForResponse((r) => r.url().endsWith(`/api/activities/${id}`) && r.request().method() === "PATCH", { timeout: 60000 });
  await page.getByRole("button", { name: "Save Changes" }).click();
  const r = await resp;
  if (r.status() !== 200) throw new Error(`Save failed: ${r.status()} ${await r.text()}`);
  await page.waitForURL((u) => u.pathname === `/activities/${id}`, { timeout: 60000 });
}
const wsOf = async (activityId: string) => (await prisma.activityImplementationWorkspace.findMany({ where: { activityId }, select: { departmentId: true } })).map((w) => w.departmentId).sort();
const projectWs = async (projectId: string) => (await prisma.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true } })).map((w) => w.departmentId).sort();

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], taskTypes: [] as string[] };
  const browser = await chromium.launch();
  try {
    const coA = await prisma.company.create({ data: { name: `${T} Co A`, normalizedName: normalizeCompanyName(`${T} Co A`) } });
    const coB = await prisma.company.create({ data: { name: `${T} Co B`, normalizedName: normalizeCompanyName(`${T} Co B`) } });
    ids.companies.push(coA.id, coB.id);
    const B = await createDepartment({ name: `${T} Business`, slug: `bvaib-b-${RUN_ID}`, companyId: coA.id });
    const X = await createDepartment({ name: `${T} Impl X`, slug: `bvaib-x-${RUN_ID}`, companyId: coB.id });
    const Y = await createDepartment({ name: `${T} Impl Y`, slug: `bvaib-y-${RUN_ID}`, companyId: coB.id });
    const Z = await createDepartment({ name: `${T} Inactive Z`, slug: `bvaib-z-${RUN_ID}`, companyId: coA.id });
    ids.depts.push(B.id, X.id, Y.id, Z.id);
    await prisma.department.update({ where: { id: Z.id }, data: { isActive: false } });
    const lbl = { B: `${T} Business · ${T} Co A`, X: `${T} Impl X · ${T} Co B`, Y: `${T} Impl Y · ${T} Co B`, Z: `${T} Inactive Z` };
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, dept: string) => {
      const u = await prisma.user.create({ data: { email: `bvaib-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      await membershipFixture.create({ data: { userId: u.id, departmentId: dept, role: DepartmentRole.PROJECT_MANAGER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
      return u;
    };
    const pmB = await mkUser("pm-b", B.id);
    const pmX = await mkUser("pm-x", X.id);
    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: B.id, ownerId: pmB.id } }, { workspaces: [B.id] });
    ids.projects.push(project.id);
    const projBefore = await projectWs(project.id);

    const page = await login(browser, pmB.email);

    console.log("\n1. Create standalone");
    await page.goto(`${BASE_URL}/activities/new`);
    await waitForHydrated(page, "#activity-belongs-to");
    let opts = await optionTexts(page);
    check("1a. options: every active Department of both Companies as 'Department · Company'; inactive Z excluded", [lbl.B, lbl.X, lbl.Y].every((l) => opts.includes(l)) && !opts.some((o) => o.includes(lbl.Z)), JSON.stringify(opts));
    await page.fill("#title", `${T} Standalone`);
    await pickCombobox(page, "activity-belongs-to", `${T} Business`);
    await pick(page, lbl.Y);
    await pick(page, lbl.X);
    opts = await optionTexts(page);
    check("1b. selected Departments are listed first", opts.slice(0, 2).every((o) => o === lbl.X || o === lbl.Y) && opts.includes(lbl.B), JSON.stringify(opts));
    check("1c. chips show the cross-Company selection", JSON.stringify((await chips(page)).sort()) === JSON.stringify([lbl.X, lbl.Y].sort()), JSON.stringify(await chips(page)));
    await pickTaskType(page, `${T} type`);
    const sId = await createActivity(page);
    ids.activities.push(sId);
    const s = await prisma.projectActivity.findUniqueOrThrow({ where: { id: sId } });
    check("1d. created in B, implemented by exactly X + Y (another Company, no rights there)", s.departmentId === B.id && JSON.stringify(await wsOf(sId)) === JSON.stringify([X.id, Y.id].sort()));

    console.log("\n2. Edit standalone (incl. a preserved inactive association)");
    await prisma.department.update({ where: { id: X.id }, data: { isActive: false } });
    await page.goto(`${BASE_URL}/activities/${sId}/edit`);
    await page.locator(`[data-testid="${MS}-multiselect"][data-hydrated="true"]`).waitFor({ timeout: 120000 });
    const editChips = await chips(page);
    check("2a. the now-inactive X stays selected (preserved)", editChips.some((c) => c.includes(`${T} Impl X`)), JSON.stringify(editChips));
    opts = await optionTexts(page);
    check("2b. inactive Z is still not offered", !opts.some((o) => o.includes(lbl.Z)), JSON.stringify(opts));
    await page.getByRole("button", { name: `Remove ${lbl.Y}` }).click();
    await pick(page, lbl.B);
    await saveEdit(page, sId);
    check("2c. saved: inactive X kept, Y removed, B added", JSON.stringify(await wsOf(sId)) === JSON.stringify([B.id, X.id].sort()), JSON.stringify(await wsOf(sId)));
    await prisma.department.update({ where: { id: X.id }, data: { isActive: true } });

    console.log("\n3. Create Project-linked");
    await page.goto(`${BASE_URL}/activities/new?projectId=${project.id}`);
    await page.locator(`[data-testid="${MS}-multiselect"][data-hydrated="true"]`).waitFor({ timeout: 120000 });
    await page.waitForFunction((t) => (document.body.textContent ?? "").includes(t), `${T} Project`, { timeout: 60000 });
    check("3a. Implemented by starts empty (no auto-assignment)", (await chips(page)).length === 0);
    opts = await optionTexts(page);
    check("3b. Departments absent from the Project (X, Y) are offered alongside B", [lbl.B, lbl.X, lbl.Y].every((l) => opts.includes(l)), JSON.stringify(opts));
    await page.fill("#title", `${T} Linked`);
    await pick(page, lbl.X);
    await pickTaskType(page, `${T} type`);
    const pId = await createActivity(page);
    ids.activities.push(pId);
    const p = await prisma.projectActivity.findUniqueOrThrow({ where: { id: pId } });
    check("3c. created in the Project (inherits B), implemented by X only", p.projectId === project.id && p.departmentId === B.id && JSON.stringify(await wsOf(pId)) === JSON.stringify([X.id]));
    check("3d. the parent Project is unchanged", JSON.stringify(await projectWs(project.id)) === JSON.stringify(projBefore), JSON.stringify(await projectWs(project.id)));

    console.log("\n4. Edit Project-linked");
    await page.goto(`${BASE_URL}/activities/${pId}/edit`);
    await pick(page, lbl.Y);
    await saveEdit(page, pId);
    check("4a. Y (absent from the Project) added", JSON.stringify(await wsOf(pId)) === JSON.stringify([X.id, Y.id].sort()), JSON.stringify(await wsOf(pId)));
    check("4b. the parent Project is still unchanged", JSON.stringify(await projectWs(project.id)) === JSON.stringify(projBefore));
    await page.context().close();

    console.log("\n5. Unauthorized (rights only in the implementing X)");
    const xp = await login(browser, pmX.email);
    const patch = await xp.request.patch(`${BASE_URL}/api/activities/${pId}`, { data: { implementationWorkspaces: [{ departmentId: X.id }] } });
    check("5a. changing Implemented by without activity.edit in B → 403", patch.status() === 403, String(patch.status()));
    const post = await xp.request.post(`${BASE_URL}/api/activities`, { data: { title: `${T} forged`, taskTypeId: taskType.id, projectId: project.id, implementationWorkspaces: [{ departmentId: X.id }] } });
    // Owner-approved Project-linked rule: activity.create anywhere suffices,
    // but Project access is still required — pmX has none for this Project.
    const postBody = await post.json().catch(() => ({}));
    check("5b. creating in the Project (B) without access to it → 403 forbidden_project", post.status() === 403 && postBody.code === "forbidden_project", `${post.status()} ${JSON.stringify(postBody)}`);
    check("5c. nothing changed", JSON.stringify(await wsOf(pId)) === JSON.stringify([X.id, Y.id].sort()) && (await prisma.projectActivity.count({ where: { title: `${T} forged` } })) === 0);
    await xp.context().close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error("Crashed:", err); process.exit(1); });
