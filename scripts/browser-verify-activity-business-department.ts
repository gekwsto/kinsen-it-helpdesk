/**
 * Browser verification — Activity "Department Belongs to" + "Implemented by"
 * on New / Edit Activity, through the real UI (synthetic data only):
 *
 *  A. ADMIN under "All Workspaces" (the reported failure): both fields shown
 *     consecutively (Belongs to first), Project-form helper texts, no
 *     preselection, submit blocked until Belongs to is chosen, then creation
 *     with Belongs to B + Implemented by [B, X] succeeds.
 *  B. A specific Workspace preselects Belongs to (same as New Project).
 *  C. Non-admin multi-department user (no primary) under All Workspaces:
 *     Belongs to lists EVERY active department (same as Projects), and
 *     choosing one without activity.create there is accepted (owner-approved:
 *     activity.create held anywhere suffices); Implemented by offers every active department too (no
 *     permission needed in an implementing department).
 *  D. Project-linked creation (?projectId=): Belongs to preselected to the
 *     Project's department, Project preselected; inherits it.
 *  E. Edit: standalone Belongs to is editable and persists; a Project
 *     Activity shows it fixed (for users without activity.department.manage;
 *     ADMIN holds every permission and gets the picker).
 *  F. Department-dependent data, deterministic: Status options = the global
 *     enabled Activity Status configuration (order + default); Sub-department
 *     options match the selected department and a department change clears an
 *     incompatible one; the Project picker offers every Project the user may
 *     create Activities in (not filtered by department — approved Project-
 *     linked creation rules) while still refusing Projects without access;
 *     standalone creation persists the new department + sub-department.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-activity-business-department.ts
 */
import { browserTestEmail, browserTestPassword } from "./browser-test-credentials";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { getEnabledActivityStatusesForDepartment } from "@/lib/services/activity-status-config";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const ADMIN_EMAIL = browserTestEmail();
const ADMIN_PASSWORD = browserTestPassword();
const PASSWORD = "BvabdPass123!";
const RUN_ID = Date.now();
const T = `BVABD ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error/i;

async function session(browser: Browser, email: string, password: string, workspace: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", password);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await ctx.addCookies([{ name: "active_department_id", value: workspace, url: BASE_URL }]);
  return page;
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], taskTypes: [] as string[] };
  const browser = await chromium.launch();
  try {
    const admin = await prisma.user.findFirstOrThrow({ where: { email: ADMIN_EMAIL }, select: { id: true } });
    const B = await createDepartment({ name: `${T} Belongs B`, slug: `bvabd-b-${RUN_ID}` });
    const X = await createDepartment({ name: `${T} Impl X`, slug: `bvabd-x-${RUN_ID}` });
    const Y = await createDepartment({ name: `${T} Viewer Y`, slug: `bvabd-y-${RUN_ID}` });
    ids.depts.push(B.id, X.id, Y.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const pm = await prisma.user.create({ data: { email: `bvabd-pm-${RUN_ID}@kinsen.gr`, name: `${T} PM`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(PASSWORD, 10) } });
    ids.users.push(pm.id);
    for (const [deptId, role] of [[B.id, DepartmentRole.PROJECT_MANAGER], [X.id, DepartmentRole.PROJECT_MANAGER], [Y.id, DepartmentRole.VIEWER]] as const) {
      await membershipFixture.create({ data: { userId: pm.id, departmentId: deptId, role, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    }
    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: B.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [B.id, X.id] });
    const projectX = await fixtureCreateProject(prisma, { data: { title: `${T} Project X`, departmentId: X.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [X.id] });
    const Z = await createDepartment({ name: `${T} NoAccess Z`, slug: `bvabd-z-${RUN_ID}` });
    ids.depts.push(Z.id);
    const projectZ = await fixtureCreateProject(prisma, { data: { title: `${T} Project Z`, departmentId: Z.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [Z.id] });
    ids.projects.push(project.id, projectX.id, projectZ.id);
    const subB = await prisma.subDepartment.create({ data: { name: `${T} Sub B`, departmentId: B.id } });
    const subX = await prisma.subDepartment.create({ data: { name: `${T} Sub X`, departmentId: X.id } });

    const belongsField = (page: Page) => page.getByTestId("activity-belongs-to-field");
    const openNew = async (page: Page, query = "") => {
      await page.goto(`${BASE_URL}/activities/new${query}`, { waitUntil: "load" });
      await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 60000 });
    };
    const pickBelongsTo = async (page: Page, name: string) => {
      await page.locator("#activity-belongs-to").click();
      const popover = belongsField(page);
      await popover.locator('input[placeholder="Search departments…"]').fill(name);
      await popover.getByRole("option", { name }).click();
    };
    const pickImplementedBy = async (page: Page, names: string[]) => {
      await page.locator("#activity-implemented-by").click();
      for (const n of names) await page.getByTestId("workspace-option").filter({ hasText: n }).click();
      await page.keyboard.press("Escape");
    };
    const fillCommon = async (page: Page, title: string) => {
      await page.fill("#title", title);
      await page.locator("#task-type").click();
      await page.getByRole("option", { name: `${T} type` }).click();
    };
    const submit = async (page: Page) => {
      await page.getByRole("button", { name: /create activity/i }).click();
      await page.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 });
      return page.url().split("/").pop()!;
    };
    // Opens a Radix Select by trigger id, returns its option texts, closes it.
    const selectOptions = async (page: Page, triggerId: string) => {
      await page.locator(`#${triggerId}`).click();
      const listbox = page.getByRole("listbox");
      await listbox.waitFor({ timeout: 10000 });
      const texts = (await listbox.getByRole("option").allInnerTexts()).map((t) => t.trim());
      await page.keyboard.press("Escape");
      await listbox.waitFor({ state: "hidden", timeout: 10000 });
      return texts;
    };
    const chooseOption = async (page: Page, triggerId: string, name: string) => {
      await page.locator(`#${triggerId}`).click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    const triggerText = async (page: Page, triggerId: string) => (await page.locator(`#${triggerId}`).innerText()).trim();
    const workspacesOf = async (id: string) => (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: id }, select: { departmentId: true } })).map((w) => w.departmentId).sort().join();

    // ═══ A. ADMIN, All Workspaces ═══
    console.log("\n=== A. ADMIN — All Workspaces ===\n");
    const adminPage = await session(browser, ADMIN_EMAIL, ADMIN_PASSWORD, "ALL");
    await openNew(adminPage);
    check("Page renders without crash", !CRASH.test(await adminPage.locator("main").innerText()));
    const order = await adminPage.evaluate(() => {
      const b = document.querySelector('[data-testid="activity-belongs-to-field"]');
      const i = document.querySelector('[data-testid="activity-implemented-by-field"]');
      return { bothExist: !!b && !!i, consecutive: b?.nextElementSibling === i };
    });
    check("'Department Belongs to' is immediately followed by 'Implemented by'", order.bothExist && order.consecutive, JSON.stringify(order));
    const bText = await belongsField(adminPage).innerText();
    check("Belongs to: label (required *) + helper 'The department to which this activity belongs.'", bText.includes("Department Belongs to") && bText.includes("*") && bText.includes("The department to which this activity belongs."), bText);
    const iText = await adminPage.getByTestId("activity-implemented-by-field").innerText();
    check("Implemented by: label (required *) + helper 'Select the department(s) responsible for implementing this activity.'", iText.includes("Implemented by") && iText.includes("*") && iText.includes("Select the department(s) responsible for implementing this activity."), iText);
    check("No preselection under All Workspaces (placeholder shown)", (await adminPage.locator("#activity-belongs-to").innerText()).includes("Select a department"));

    await fillCommon(adminPage, `${T} A admin`);
    await pickImplementedBy(adminPage, [B.name, X.name]);
    await adminPage.getByRole("button", { name: /create activity/i }).click();
    await adminPage.waitForTimeout(800);
    check("Submit without Belongs to is blocked with a field error (no request, no record)", adminPage.url().endsWith("/activities/new") && (await belongsField(adminPage).innerText()).includes("Select the department this activity belongs to.") && (await prisma.projectActivity.count({ where: { title: `${T} A admin` } })) === 0);
    await pickBelongsTo(adminPage, B.name);
    check("Belongs to shows the selected department", (await adminPage.locator("#activity-belongs-to").innerText()).includes(B.name));
    const idA = await submit(adminPage);
    const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idA }, select: { departmentId: true, projectId: true } });
    check("Created standalone: departmentId = B; Implemented by = [B, X]", a.departmentId === B.id && a.projectId === null && (await workspacesOf(idA)) === [B.id, X.id].sort().join());

    // ═══ B. Specific Workspace preselection ═══
    console.log("\n=== B. ADMIN — specific Workspace ===\n");
    await adminPage.context().addCookies([{ name: "active_department_id", value: X.id, url: BASE_URL }]);
    await openNew(adminPage);
    check("Active Workspace X preselects Belongs to = X", (await adminPage.locator("#activity-belongs-to").innerText()).includes(X.name), await adminPage.locator("#activity-belongs-to").innerText());
    await fillCommon(adminPage, `${T} B admin ws`);
    await pickImplementedBy(adminPage, [X.name]);
    const idB = await submit(adminPage);
    const bRow = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idB }, select: { departmentId: true } });
    check("Created with departmentId = X", bRow.departmentId === X.id);

    // ═══ C. Non-admin multi-department user ═══
    console.log("\n=== C. Non-admin multi-department user — All Workspaces ===\n");
    const pmPage = await session(browser, pm.email, PASSWORD, "ALL");
    await openNew(pmPage);
    await pmPage.locator("#activity-belongs-to").click();
    await belongsField(pmPage).locator('input[placeholder="Search departments…"]').fill(T);
    const offered = await belongsField(pmPage).getByRole("option").allInnerTexts();
    check("Belongs to lists every active department — B, X AND Y (VIEWER only), same as Projects", offered.some((o) => o.includes(B.name)) && offered.some((o) => o.includes(X.name)) && offered.some((o) => o.includes(Y.name)), offered.join(" | "));
    await pmPage.keyboard.press("Escape");
    await pmPage.locator("#activity-implemented-by").click();
    await pmPage.getByLabel("Search departments").fill(T);
    await pmPage.getByTestId("workspace-option").filter({ hasText: Y.name }).first().waitFor({ timeout: 30000 }).catch(() => {});
    const implOffered = await pmPage.getByTestId("workspace-option").allInnerTexts();
    check("Implemented by offers every active department too — incl. Y (no rights needed in an implementing department)", [B.name, X.name, Y.name].every((n) => implOffered.some((o) => o.includes(n))), implOffered.join(" | "));
    await pmPage.keyboard.press("Escape");
    // Owner-approved (Department management round): an activity.create holder may choose ANY active Belongs to.
    await pickBelongsTo(pmPage, Y.name);
    await fillCommon(pmPage, `${T} C pm denied`);
    await pickImplementedBy(pmPage, [X.name]);
    const deniedResp = pmPage.waitForResponse((r) => r.url().endsWith("/api/activities") && r.request().method() === "POST", { timeout: 30000 });
    await pmPage.getByRole("button", { name: /create activity/i }).click();
    const denied = await deniedResp;
    await pmPage.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 }).catch(() => undefined);
    const yRow = await prisma.projectActivity.findFirst({ where: { title: `${T} C pm denied` }, select: { departmentId: true } });
    check("Belongs to Y (activity.create held elsewhere, none in Y) -> 201, persisted Y; membership in Y unchanged (still VIEWER only)", denied.status() === 201 && yRow?.departmentId === Y.id && (await prisma.departmentMembership.count({ where: { userId: pm.id, departmentId: Y.id, role: { not: "VIEWER" } } })) === 0 && (await prisma.departmentMembership.count({ where: { userId: pm.id, departmentId: Y.id } })) === 1, String(denied.status()));
    await openNew(pmPage);
    await pickBelongsTo(pmPage, X.name);
    await fillCommon(pmPage, `${T} C pm`);
    await pickImplementedBy(pmPage, [B.name, X.name]);
    const idC = await submit(pmPage);
    const cRow = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idC }, select: { departmentId: true } });
    check("Created: Belongs to X, Implemented by [B, X] (independent)", cRow.departmentId === X.id && (await workspacesOf(idC)) === [B.id, X.id].sort().join());

    // ═══ D. Project-linked ═══
    console.log("\n=== D. Project-linked creation ===\n");
    await pmPage.goto(`${BASE_URL}/activities/new?projectId=${project.id}`, { waitUntil: "load" });
    await pmPage.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 60000 });
    await pmPage.waitForFunction((title) => document.querySelector("#activity-project")?.textContent?.includes(title), project.title, { timeout: 30000 });
    check("Belongs to preselected to the Project's department (B); Project preselected", (await pmPage.locator("#activity-belongs-to").innerText()).includes(B.name) && (await triggerText(pmPage, "activity-project")).includes(project.title));
    check("Project help explains the inheritance", (await pmPage.getByTestId("activity-project-help").innerText()).includes("inherits the project's department"));
    await fillCommon(pmPage, `${T} D project`);
    await pickImplementedBy(pmPage, [X.name]);
    const idD = await submit(pmPage);
    const dRow = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idD }, select: { departmentId: true, projectId: true } });
    check("Created under the Project, departmentId inherited = B", dRow.projectId === project.id && dRow.departmentId === B.id);

    // ═══ E. Edit ═══
    console.log("\n=== E. Edit ===\n");
    await adminPage.goto(`${BASE_URL}/activities/${idA}/edit`, { waitUntil: "load" });
    await adminPage.locator("#activity-belongs-to").waitFor({ timeout: 60000 });
    await adminPage.waitForFunction((name) => document.querySelector("#activity-belongs-to")?.textContent?.includes(name), B.name, { timeout: 30000 });
    const editOrder = await adminPage.evaluate(() => document.querySelector('[data-testid="activity-belongs-to-field"]')?.nextElementSibling === document.querySelector('[data-testid="activity-implemented-by-field"]'));
    check("Edit (standalone): Belongs to selector shows B, immediately before Implemented by", editOrder);
    await pickBelongsTo(adminPage, X.name);
    await Promise.all([adminPage.waitForResponse((r) => r.url().includes(`/api/activities/${idA}`) && r.request().method() === "PATCH"), adminPage.getByRole("button", { name: /save/i }).first().click()]);
    await adminPage.waitForTimeout(500);
    const aAfter = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idA }, select: { departmentId: true } });
    check("Edit saved: departmentId B -> X; Implemented by unchanged", aAfter.departmentId === X.id && (await workspacesOf(idA)) === [B.id, X.id].sort().join());
    await adminPage.goto(`${BASE_URL}/activities/${idD}/edit`, { waitUntil: "load" });
    // Department management round: ADMIN holds every permission, incl. activity.department.manage, so a
    // Project Activity's Belongs to is offered as an editable picker showing its persisted Department
    // (users without that permission keep the fixed display — browser-verify-department-manage-permissions).
    await adminPage.locator("#activity-belongs-to").waitFor({ timeout: 60000 });
    await adminPage.waitForFunction((name) => document.querySelector("#activity-belongs-to")?.textContent?.includes(name), B.name, { timeout: 30000 }).catch(() => {});
    check("Edit (Project Activity, ADMIN): Belongs to offered as a picker showing the persisted department", (await adminPage.getByTestId("activity-belongs-to-fixed").count()) === 0 && (await adminPage.locator("#activity-belongs-to").innerText()).includes(B.name) && (await adminPage.locator("#activity-belongs-to").isEnabled()), await adminPage.locator("#activity-belongs-to").innerText());

    // ═══ F. Department-dependent data ═══
    console.log("\n=== F. Department-dependent data ===\n");
    await adminPage.context().addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
    await openNew(adminPage);
    const expectedStatuses = (await getEnabledActivityStatusesForDepartment(B.id)).map((r) => r.label);
    // Superseded expectations (confirmed against the committed form, see
    // components/activities/activity-new-form.tsx "Project options"): since
    // the owner-approved Project-linked creation rules (Phase D) the Project
    // picker is a searchable list of EVERY Project the user may operationally
    // create Activities in (GET /api/activities/creatable-projects), across
    // Departments and Companies — it is no longer filtered by the Activity's
    // Belongs to, and (Department management round) a Belongs-to change no
    // longer clears the selected Project. Legitimate Project access is still
    // enforced — asserted below with a Project the user cannot access.
    const projectOptions = async (page: Page, query?: string): Promise<string[]> => {
      const field = page.getByTestId("activity-project-picker");
      if (!(await field.locator('input[placeholder="Search projects…"]').isVisible().catch(() => false))) await page.locator("#activity-project").click();
      if (query !== undefined) await field.locator('input[placeholder="Search projects…"]').fill(query);
      await page.waitForFunction(() => !document.querySelector('[data-testid="activity-project-picker"]')?.textContent?.includes("Loading projects"), undefined, { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(800); // remote search debounce
      return (await field.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim());
    };
    const pickProject = async (page: Page, title: string) => {
      await projectOptions(page, title);
      await page.getByTestId("activity-project-picker").getByRole("option").filter({ hasText: title }).first().click();
    };
    const projectHelpBefore = await adminPage.getByTestId("activity-project-help").innerText();
    check("No department yet: Project help describes the cross-department Project picker", projectHelpBefore.includes("Projects you can add activities to, from any department or company"), projectHelpBefore);
    check("No department yet: Sub-department field not shown", (await adminPage.locator("#activity-sub-department").count()) === 0);
    await pickBelongsTo(adminPage, B.name);
    await adminPage.locator("#activity-sub-department").waitFor({ timeout: 30000 });
    await adminPage.waitForFunction((first) => document.querySelector("#activity-status")?.textContent?.trim() === first, expectedStatuses[0], { timeout: 30000 });
    const statusOpts = await selectOptions(adminPage, "activity-status");
    check("Status options = global enabled Activity Status configuration, same order", JSON.stringify(statusOpts) === JSON.stringify(expectedStatuses), `${statusOpts.join(",")} vs ${expectedStatuses.join(",")}`);
    check("Default Status = first enabled status", (await triggerText(adminPage, "activity-status")) === expectedStatuses[0]);
    const projOptsB = await projectOptions(adminPage, T);
    await adminPage.keyboard.press("Escape");
    check("Belongs to B: the Project picker offers every eligible Project — B's AND X's (not filtered by the Activity's department)", projOptsB.some((o) => o.includes(project.title)) && projOptsB.some((o) => o.includes(projectX.title)), projOptsB.join(" | "));
    const subOptsB = await selectOptions(adminPage, "activity-sub-department");
    check("Belongs to B: Sub-department options = None + B's sub-department only", subOptsB.includes(subB.name) && !subOptsB.includes(subX.name) && subOptsB.includes("None"), subOptsB.join(" | "));
    await pickProject(adminPage, project.title);
    await chooseOption(adminPage, "activity-sub-department", subB.name);
    check("Selected Project B + Sub-department B", (await triggerText(adminPage, "activity-project")).includes(project.title) && (await triggerText(adminPage, "activity-sub-department")) === subB.name);

    await pickBelongsTo(adminPage, X.name);
    await adminPage.waitForFunction(() => document.querySelector("#activity-sub-department")?.textContent?.trim() === "None", null, { timeout: 30000 });
    check("Department change keeps the explicitly selected Project (an Activity may belong to another department than its Project)", (await triggerText(adminPage, "activity-project")).includes(project.title));
    check("Department change clears the incompatible Sub-department", (await triggerText(adminPage, "activity-sub-department")) === "None");
    let subOptsX: string[] = [];
    for (let i = 0; i < 20 && !subOptsX.includes(subX.name); i++) { subOptsX = await selectOptions(adminPage, "activity-sub-department"); if (!subOptsX.includes(subX.name)) await adminPage.waitForTimeout(500); }
    check("Belongs to X: Sub-department options = None + X's sub-department only", subOptsX.includes(subX.name) && !subOptsX.includes(subB.name), subOptsX.join(" | "));
    check("Status options unchanged after the department change (global configuration)", JSON.stringify(await selectOptions(adminPage, "activity-status")) === JSON.stringify(expectedStatuses));
    await chooseOption(adminPage, "activity-sub-department", subX.name);
    await projectOptions(adminPage);
    await adminPage.getByTestId("activity-project-picker").getByRole("option").filter({ hasText: "No project (standalone)" }).first().click();
    await fillCommon(adminPage, `${T} F standalone`);
    await pickImplementedBy(adminPage, [X.name]);
    const idF = await submit(adminPage);
    const fRow = await prisma.projectActivity.findUniqueOrThrow({ where: { id: idF }, select: { departmentId: true, projectId: true, subDepartmentId: true, status: true } });
    const expectedStatusKey = (await getEnabledActivityStatusesForDepartment(X.id))[0].status;
    check("Standalone created without a Project: department X, sub-department X, default status", fRow.projectId === null && fRow.departmentId === X.id && fRow.subDepartmentId === subX.id && fRow.status === expectedStatusKey, JSON.stringify(fRow));

    // Legitimate Project access is still enforced by the picker (and its API).
    const pmF = await session(browser, pm.email, PASSWORD, "ALL");
    await openNew(pmF);
    const pmOpts = await projectOptions(pmF, T);
    check("Project picker (non-admin): offers the Projects of B and X (operational access) but NOT the Project of Z (no access)", pmOpts.some((o) => o.includes(project.title)) && pmOpts.some((o) => o.includes(projectX.title)) && !pmOpts.some((o) => o.includes(projectZ.title)), pmOpts.join(" | "));
    const zApi = await pmF.request.get(`${BASE_URL}/api/activities/creatable-projects?take=50&q=${encodeURIComponent(projectZ.title)}`);
    const zBody = await zApi.json().catch(() => null);
    const zList: any[] = Array.isArray(zBody) ? zBody : Array.isArray(zBody?.projects) ? zBody.projects : [];
    check("…and GET /api/activities/creatable-projects does not return the inaccessible Project", zApi.ok() && !zList.some((p) => p.id === projectZ.id), `${zApi.status()} ${JSON.stringify(zBody).slice(0, 200)}`);
    const zPost = await pmF.request.post(`${BASE_URL}/api/activities`, { data: { title: `${T} F forged Z`, taskTypeId: taskType.id, projectId: projectZ.id, departmentId: B.id, implementationWorkspaces: [{ departmentId: B.id }] } });
    check("…and creating an Activity in it directly is refused (403)", zPost.status() === 403 && (await prisma.projectActivity.count({ where: { title: `${T} F forged Z` } })) === 0, String(zPost.status()));
    await pmF.context().close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ title: { contains: T } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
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
