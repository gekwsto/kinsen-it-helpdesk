/**
 * Browser regression — the MANUALLY CREATED local user scenario, end to end
 * through the real Admin UI and the real local credentials sign-in
 * (synthetic data only, removed afterwards).
 *
 *  Admin (real UI clicks):
 *   - Admin > Roles: creates a custom GLOBAL "Global Project Manager" role
 *     and ticks its permissions (scope keys + view/edit actions).
 *   - Admin > Users: creates regular users with a password and a Department
 *     Membership in Department A only; assigns / re-saves / removes the
 *     Global Role in the Edit User dialog; blocks a user.
 *  User (real credentials sign-in, real cookies):
 *   - an EXISTING session gets the role while signed in; a FRESH login of a
 *     user created with the role; All Departments in the header; Projects of
 *     Department B and of another Company; direct URLs; editing; Activities,
 *     Project Requests, both Gantts, Resource Planning, dashboard, exports;
 *     Tickets stay membership-scoped; read-only actions refused; scope and
 *     role revocation while signed in; deactivation ends the session.
 *
 * The only direct database writes are the organization fixtures
 * (Companies, Departments, the Department role, Projects/Activities/
 * Request/Tickets, the Administrator) and one disclosed legacy-state setup
 * (section R: globalRoleSource reset to SYSTEM to reproduce a custom role
 * persisted BEFORE role changes were protected).
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-global-scope-manual-user.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, GlobalRoleSource, ProjectStatus, Role, RoleScope } from "@prisma/client";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const ADMIN_PASSWORD = "BvgsmAdmin123!";
const USER_PASSWORD = "BvgsmUser123!";
const RUN_ID = Date.now();
const T = `BVGSM ${RUN_ID}`;
const GPM_NAME = `BVGSM GPM ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function login(browser: Browser, email: string, password: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", password);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}
async function visit(page: Page, path: string): Promise<string> {
  await page.goto(`${BASE_URL}${path}`, { waitUntil: "load" });
  await page.waitForLoadState("networkidle").catch(() => {});
  return page.locator("body").innerText();
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ── Admin UI helpers (real clicks) ──────────────────────────────────────────
async function permissionCheckbox(admin: Page, key: string) {
  return admin.locator("label").filter({ has: admin.locator("p.text-sm.font-medium", { hasText: new RegExp(`^${esc(key)}(Scope|Assignable|$|\\s)`) }) }).locator('input[type="checkbox"]').first();
}
async function openRole(admin: Page, name: string) {
  await visit(admin, "/admin/roles");
  await admin.getByText(name, { exact: true }).first().click();
  await admin.getByPlaceholder("Search permissions by key or description…").waitFor();
}
async function tickPermission(admin: Page, key: string): Promise<number> {
  const box = await permissionCheckbox(admin, key);
  if (await box.isChecked()) return 200;
  const [res] = await Promise.all([admin.waitForResponse((r) => r.url().includes("/permissions/") && r.request().method() === "POST"), box.click()]);
  await box.waitFor();
  return res.status();
}
async function untickPermission(admin: Page, key: string): Promise<number> {
  const box = await permissionCheckbox(admin, key);
  await box.click();
  const [res] = await Promise.all([admin.waitForResponse((r) => r.url().includes("/permissions/") && r.request().method() === "DELETE"), admin.getByRole("button", { name: "Remove Permission" }).click()]);
  return res.status();
}
async function pickOption(admin: Page, trigger: ReturnType<Page["locator"]>, optionName: string | RegExp) {
  await trigger.click();
  await admin.getByRole("option", { name: optionName }).first().click();
}
async function createUserViaUi(admin: Page, opts: { name: string; email: string; deptName: string; deptRoleLabel: string; globalRoleLabel?: string }): Promise<number> {
  await visit(admin, "/admin/users");
  await admin.getByRole("button", { name: /Add User/ }).first().click();
  const dialog = admin.getByRole("dialog");
  await dialog.getByPlaceholder("Jane Smith").fill(opts.name);
  await dialog.getByPlaceholder("jane@example.com").fill(opts.email);
  await dialog.getByPlaceholder("Min. 8 characters").fill(USER_PASSWORD);
  if (opts.globalRoleLabel) await pickOption(admin, dialog.getByRole("combobox").nth(0), opts.globalRoleLabel);
  await dialog.getByRole("button", { name: /Add Department/ }).click();
  const combos = dialog.getByRole("combobox");
  await pickOption(admin, combos.nth(1), opts.deptName);
  await pickOption(admin, combos.nth(2), opts.deptRoleLabel);
  const [res] = await Promise.all([admin.waitForResponse((r) => r.url().endsWith("/api/admin/users") && r.request().method() === "POST"), dialog.getByRole("button", { name: /Create User/ }).click()]);
  return res.status();
}
async function openEditUser(admin: Page, email: string) {
  await visit(admin, `/admin/users?search=${encodeURIComponent(email)}`);
  const row = admin.locator("tr", { hasText: email });
  await row.waitFor();
  await row.locator("button").last().click();
  await admin.getByRole("dialog").getByText("Global Role").first().waitFor();
}
async function saveEditUser(admin: Page): Promise<number> {
  const [res] = await Promise.all([admin.waitForResponse((r) => r.url().includes("/api/admin/users/") && r.request().method() === "PATCH"), admin.getByRole("button", { name: "Save Changes" }).click()]);
  return res.status();
}
async function setGlobalRoleViaUi(admin: Page, email: string, roleLabel: string | RegExp): Promise<number> {
  await openEditUser(admin, email);
  const dialog = admin.getByRole("dialog");
  const globalRoleTrigger = dialog.locator("div.space-y-1\\.5", { has: admin.getByText("Global Role", { exact: true }) }).getByRole("combobox");
  await pickOption(admin, globalRoleTrigger, roleLabel);
  return saveEditUser(admin);
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], tickets: [] as string[], roleKeys: [] as string[], roleIds: [] as string[] };
  const browser = await chromium.launch();
  const persisted = (email: string) => prisma.user.findUnique({ where: { email }, select: { id: true, role: true, customRoleId: true, globalRoleSource: true, authProvider: true, isActive: true, departmentMemberships: { where: { isActive: true }, select: { departmentId: true } } } });
  try {
    // ── Organization fixtures ─────────────────────────────────────────────
    const coX = await prisma.company.create({ data: { name: `${T} Company X`, normalizedName: normalizeCompanyName(`${T} Company X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Company Y`, normalizedName: normalizeCompanyName(`${T} Company Y`) } });
    ids.companies.push(coX.id, coY.id);
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvgsm-a-${RUN_ID}`, companyId: coX.id });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `bvgsm-b-${RUN_ID}`, companyId: coX.id });
    const C = await createDepartment({ name: `${T} Dept C`, slug: `bvgsm-c-${RUN_ID}`, companyId: coY.id });
    ids.depts.push(A.id, B.id, C.id);
    const admin = await prisma.user.create({ data: { email: `bvgsm-admin-${RUN_ID}@kinsen.gr`, name: `${T} Admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: await bcrypt.hash(ADMIN_PASSWORD, 10) } });
    const owner = await prisma.user.create({ data: { email: `bvgsm-owner-${RUN_ID}@kinsen.gr`, name: `${T} Owner`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(admin.id, owner.id);
    // Department role used for the memberships: Projects/Activities/Tickets in that Department.
    const deptRole = await prisma.customRole.create({ data: { key: `BVGSM_DEPT_${RUN_ID}`, name: `${T} Dept member`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roleIds.push(deptRole.id); ids.roleKeys.push(deptRole.key);
    for (const key of ["project.view", "activity.view", "gantt.view", "ticket.view", "ticket.view.all"]) {
      await prisma.rolePermission.create({ data: { roleKey: deptRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key } })).id } });
    }
    const mkProject = async (deptId: string, tag: string) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} Project ${tag}`, departmentId: deptId, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS, startDate: new Date(), endDate: new Date(Date.now() + 20 * 864e5) } });
      ids.projects.push(p.id);
      return p;
    };
    const pA = await mkProject(A.id, "A");
    const pB = await mkProject(B.id, "B");
    const pC = await mkProject(C.id, "C");
    const actC = await fixtureCreateActivity(prisma, { data: { title: `${T} Activity C`, departmentId: C.id, projectId: pC.id, startDate: new Date(), dueDate: new Date(Date.now() + 5 * 864e5), assignedUsers: { connect: { id: owner.id } } } });
    const reqC = await prisma.projectRequest.create({ data: { title: `${T} Request C`, description: "Manual-user fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: owner.id, departmentId: C.id, status: "APPROVED" } });
    ids.requests.push(reqC.id);
    const statusA = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: A.id }, orderBy: { order: "asc" }, select: { id: true } });
    const statusC = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: C.id }, orderBy: { order: "asc" }, select: { id: true } });
    const ticketA = await prisma.ticket.create({ data: { title: `${T} Ticket A`, description: "Membership ticket.", statusId: statusA.id, requesterId: owner.id, departmentId: A.id } });
    const ticketC = await prisma.ticket.create({ data: { title: `${T} Ticket C`, description: "Out-of-scope ticket.", statusId: statusC.id, requesterId: owner.id, departmentId: C.id } });
    ids.tickets.push(ticketA.id, ticketC.id);

    const adminPage = await login(browser, admin.email, ADMIN_PASSWORD);

    // ── 1. Admin > Roles: create the custom Global role and tick permissions ──
    console.log("\n1. Admin > Roles (real UI): create the Global Project Manager role and grant permissions");
    await visit(adminPage, "/admin/roles");
    await adminPage.getByRole("button", { name: /New Role/ }).click();
    await adminPage.getByPlaceholder("e.g. Support Manager").fill(GPM_NAME);
    const [createRes] = await Promise.all([adminPage.waitForResponse((r) => r.url().endsWith("/api/admin/roles") && r.request().method() === "POST"), adminPage.getByRole("button", { name: "Create Role" }).click()]);
    const gpm = await prisma.customRole.findFirst({ where: { name: GPM_NAME }, select: { id: true, key: true, scope: true } });
    if (gpm) { ids.roleIds.push(gpm.id); ids.roleKeys.push(gpm.key); }
    check("1a. role created through the Roles page (201, GLOBAL)", createRes.status() === 201 && gpm?.scope === RoleScope.GLOBAL, `status ${createRes.status()}`);
    await openRole(adminPage, GPM_NAME);
    const GPM_KEYS = ["project.scope.all", "project.view", "project.create", "project.edit", "gantt.view", "activity.scope.all", "activity.view", "resourcePlanning.view", "projectRequest.scope.all"];
    const grantStatuses: number[] = [];
    for (const key of GPM_KEYS) grantStatuses.push(await tickPermission(adminPage, key));
    const grantedKeys = (await prisma.rolePermission.findMany({ where: { roleKey: gpm!.key }, select: { permission: { select: { key: true } } } })).map((r) => r.permission.key).sort();
    check("1b. every permission ticked on the Roles page is persisted on the role", grantStatuses.every((s) => s === 200 || s === 201) && GPM_KEYS.every((k) => grantedKeys.includes(k)), `${JSON.stringify(grantStatuses)} ${grantedKeys.join(",")}`);

    // ── 2. Admin > Users: create the user (no custom role yet), membership in A only ──
    console.log("\n2. Admin > Users (real UI): create a regular local user with membership in Department A only");
    const earlyEmail = `bvgsm-early-${RUN_ID}@kinsen.gr`;
    const createEarly = await createUserViaUi(adminPage, { name: `${T} Early`, email: earlyEmail, deptName: `${T} Dept A`, deptRoleLabel: `${T} Dept member (Custom)` });
    const early0 = await persisted(earlyEmail);
    if (early0) ids.users.push(early0.id);
    check("2a. created through Add User (201): CREDENTIALS, role USER, no custom role, one membership (A)", createEarly === 201 && early0?.authProvider === AuthProvider.CREDENTIALS && early0.role === Role.USER && early0.customRoleId === null && early0.departmentMemberships.length === 1 && early0.departmentMemberships[0].departmentId === A.id, `status ${createEarly} ${JSON.stringify(early0)}`);

    // ── 3. The user signs in (local credentials) BEFORE having the role ──
    console.log("\n3. Local credentials sign-in before the role is assigned");
    const earlyPage = await login(browser, earlyEmail, USER_PASSWORD);
    let text = await visit(earlyPage, "/projects");
    check("3a. membership only: sees Department A's Project, not B or C", text.includes(`${T} Project A`) && !text.includes(`${T} Project B`) && !text.includes(`${T} Project C`));

    // ── 4. Assign the role in Edit User while the user stays signed in ──
    console.log("\n4. Admin assigns the Global role in the Edit User dialog; the user's EXISTING session picks it up");
    const assignStatus = await setGlobalRoleViaUi(adminPage, earlyEmail, GPM_NAME);
    const early1 = await persisted(earlyEmail);
    check("4a. Save Changes -> 200; persisted { role USER, customRoleId GPM, globalRoleSource MANUAL }, membership unchanged", assignStatus === 200 && early1?.customRoleId === gpm!.id && early1.role === Role.USER && early1.globalRoleSource === GlobalRoleSource.MANUAL && early1.departmentMemberships.length === 1, `status ${assignStatus} ${JSON.stringify(early1)}`);

    const verifyOrgWide = async (page: Page, who: string) => {
      console.log(`\n   Organization-wide access — ${who}`);
      await visit(page, "/projects");
      await page.getByRole("button", { name: new RegExp(`${esc(T)} Dept A|All Departments`) }).first().click();
      const allItem = page.getByRole("menuitem", { name: "All Departments" });
      const offered = await allItem.isVisible().catch(() => false);
      const [sel] = offered ? await Promise.all([page.waitForResponse((r) => r.url().includes("/api/workspace/active")), allItem.click()]) : [null];
      check(`${who}: the Projects header offers All Departments and selecting it succeeds`, offered && sel?.status() === 200, `offered ${offered} status ${sel?.status()}`);
      text = await visit(page, "/projects");
      check(`${who}: All Departments shows Projects of A, B (no membership) and C (other Company)`, text.includes("All Departments") && text.includes(`${T} Project A`) && text.includes(`${T} Project B`) && text.includes(`${T} Project C`), text.slice(0, 300));
      await page.getByRole("button", { name: /All Departments/ }).first().click();
      await page.getByPlaceholder("Search departments...").fill(`${T} Dept C`);
      const cItem = page.getByRole("menuitem", { name: `${T} Dept C` });
      await cItem.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      const [selC] = (await cItem.isVisible().catch(() => false)) ? await Promise.all([page.waitForResponse((r) => r.url().includes("/api/workspace/active")), cItem.click()]) : [null];
      text = await visit(page, "/projects/gantt");
      check(`${who}: selects non-member Department C in the header; Project Gantt shows C's Project`, selC?.status() === 200 && text.includes(`${T} Dept C`) && text.includes(`${T} Project C`), `status ${selC?.status()}`);
      text = await visit(page, `/projects/${pC.id}`);
      const patchB = await page.request.patch(`${BASE_URL}/api/projects/${pB.id}`, { data: { title: `${T} Project B` } });
      check(`${who}: direct URL opens Project C; editing Project B (project.edit) -> 200`, text.includes(`${T} Project C`) && patchB.status() === 200, `patch ${patchB.status()}`);
      const delB = await page.request.delete(`${BASE_URL}/api/projects/${pB.id}`);
      const patchAct = await page.request.patch(`${BASE_URL}/api/activities/${actC.id}`, { data: { title: `${T} hijack` } });
      check(`${who}: actions not granted stay refused (DELETE Project -> 403, PATCH Activity -> 403)`, delB.status() === 403 && patchAct.status() === 403, `delete ${delB.status()} patch ${patchAct.status()}`);
      text = await visit(page, "/activities");
      const actApi = await page.request.get(`${BASE_URL}/api/activities/${actC.id}`);
      check(`${who}: Activities list and direct API include Department C's Activity`, text.includes(`${T} Activity C`) && actApi.status() === 200, `api ${actApi.status()}`);
      text = await visit(page, "/activities/gantt");
      check(`${who}: Activity Gantt renders C's Activity`, text.includes(`${T} Activity C`));
      text = await visit(page, `/projects/resource-planning?departmentId=${C.id}`);
      check(`${who}: Resource Planning opens for Department C`, page.url().includes("/projects/resource-planning") && !/Application error/i.test(text), page.url());
      text = await visit(page, "/project-requests?tab=history");
      check(`${who}: Project Requests History lists Department C's Request (projectRequest.scope.all)`, text.includes(`${T} Request C`));
      text = await visit(page, "/dashboard?tab=projects");
      check(`${who}: Projects dashboard renders`, page.url().includes("/dashboard") && !/Application error/i.test(text));
      const exp = await page.request.get(`${BASE_URL}/api/projects/export?departmentId=${C.id}`);
      const exp1 = await page.request.get(`${BASE_URL}/api/projects/${pC.id}/export`);
      check(`${who}: Excel exports (list for C, single Project C) -> 200`, exp.status() === 200 && exp1.status() === 200, `${exp.status()} ${exp1.status()}`);
      const picker = await page.request.get(`${BASE_URL}/api/departments?permission=project.create`);
      const pickerBody = picker.ok() ? JSON.stringify(await picker.json()) : "";
      check(`${who}: Project creation Department picker offers non-member Department C`, pickerBody.includes(C.id), `status ${picker.status()}`);
      text = await visit(page, "/tickets");
      const tApi = await page.request.get(`${BASE_URL}/api/tickets/${ticketC.id}`);
      check(`${who}: Tickets stay membership-scoped (Ticket A listed, Ticket C not; GET Ticket C refused)`, text.includes(`${T} Ticket A`) && !text.includes(`${T} Ticket C`) && [403, 404].includes(tApi.status()), `ticket api ${tApi.status()}`);
    };
    await verifyOrgWide(earlyPage, "4b. existing session");

    // ── 5. Fresh login of a user created WITH the role ─────────────────────
    console.log("\n5. Add User with the custom Global role selected; fresh local sign-in");
    const freshEmail = `bvgsm-fresh-${RUN_ID}@kinsen.gr`;
    const createFresh = await createUserViaUi(adminPage, { name: `${T} Fresh`, email: freshEmail, deptName: `${T} Dept A`, deptRoleLabel: `${T} Dept member (Custom)`, globalRoleLabel: GPM_NAME });
    const fresh0 = await persisted(freshEmail);
    if (fresh0) ids.users.push(fresh0.id);
    check("5a. created (201) with the custom Global role, marked MANUAL, membership A only", createFresh === 201 && fresh0?.customRoleId === gpm!.id && fresh0.globalRoleSource === GlobalRoleSource.MANUAL && fresh0.departmentMemberships.length === 1, `status ${createFresh} ${JSON.stringify(fresh0)}`);
    const freshPage = await login(browser, freshEmail, USER_PASSWORD);
    await verifyOrgWide(freshPage, "5b. fresh login");

    // ── 6. Scope revocation while both sessions stay signed in ─────────────
    console.log("\n6. Admin unticks project.scope.all on the Roles page; signed-in sessions lose it on the next request");
    await openRole(adminPage, GPM_NAME);
    const revokeStatus = await untickPermission(adminPage, "project.scope.all");
    check("6a. Remove Permission -> 2xx", revokeStatus >= 200 && revokeStatus < 300, `status ${revokeStatus}`);
    for (const [who, page] of [["early", earlyPage], ["fresh", freshPage]] as const) {
      text = await visit(page, "/projects");
      const getB = await page.request.get(`${BASE_URL}/api/projects/${pB.id}`);
      const selAll = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: "ALL", permissionKey: "project.view" } });
      check(`6b. ${who}: Projects B/C gone, A kept (membership); GET B -> 403; All Departments for Projects -> 403`, text.includes(`${T} Project A`) && !text.includes(`${T} Project B`) && !text.includes(`${T} Project C`) && getB.status() === 403 && selAll.status() === 403, `get ${getB.status()} all ${selAll.status()}`);
      const act = await page.request.get(`${BASE_URL}/api/activities/${actC.id}`);
      check(`6c. ${who}: Activity scope is independent and still applies (Activity C -> 200)`, act.status() === 200, `got ${act.status()}`);
    }

    // ── 7. Role removal while signed in ────────────────────────────────────
    console.log("\n7. Admin removes the custom Global role (back to User) in Edit User; the session loses it");
    const removeStatus = await setGlobalRoleViaUi(adminPage, earlyEmail, /^User$/);
    const early2 = await persisted(earlyEmail);
    check("7a. Save Changes -> 200; customRoleId cleared, MANUAL, membership kept", removeStatus === 200 && early2?.customRoleId === null && early2.globalRoleSource === GlobalRoleSource.MANUAL && early2.departmentMemberships.length === 1, `status ${removeStatus} ${JSON.stringify(early2)}`);
    const actAfter = await earlyPage.request.get(`${BASE_URL}/api/activities/${actC.id}`);
    text = await visit(earlyPage, "/projects");
    check("7b. early: Activity C -> 403; Project A (membership) still listed", actAfter.status() === 403 && text.includes(`${T} Project A`), `act ${actAfter.status()}`);

    // ── R. Repair an existing, unprotected custom role without changing it ──
    console.log("\nR. Existing unprotected custom Global role repaired through Edit User (Keep this Global Role)");
    // Disclosed legacy-state setup: reproduce a row written by the pre-fix
    // route (custom role persisted, globalRoleSource left SYSTEM).
    await prisma.user.update({ where: { id: fresh0!.id }, data: { globalRoleSource: GlobalRoleSource.SYSTEM } });
    await openEditUser(adminPage, freshEmail);
    const protect = adminPage.getByTestId("protect-global-role");
    const offered = await protect.isVisible().catch(() => false);
    if (offered) await protect.locator('input[type="checkbox"]').check();
    const repairStatus = await saveEditUser(adminPage);
    const fresh1 = await persisted(freshEmail);
    check("R1. the Edit dialog offers \"Keep this Global Role\"; saving it -> 200, same customRoleId, now MANUAL", offered && repairStatus === 200 && fresh1?.customRoleId === gpm!.id && fresh1.globalRoleSource === GlobalRoleSource.MANUAL, `offered ${offered} status ${repairStatus} ${JSON.stringify(fresh1)}`);
    await openEditUser(adminPage, freshEmail);
    check("R2. once protected the option is no longer shown", !(await adminPage.getByTestId("protect-global-role").isVisible().catch(() => false)));
    await adminPage.keyboard.press("Escape");

    // ── 8. Deactivation ends the signed-in session ─────────────────────────
    console.log("\n8. Admin blocks the user in Admin > Users; the signed-in session ends");
    await visit(adminPage, `/admin/users?search=${encodeURIComponent(freshEmail)}`);
    const row = adminPage.locator("tr", { hasText: freshEmail });
    const [blockRes] = await Promise.all([adminPage.waitForResponse((r) => r.url().includes("/api/admin/users/") && r.request().method() === "PATCH"), row.getByTitle("Block user").click()]);
    const fresh2 = await persisted(freshEmail);
    check("8a. Block user -> 200, isActive false", blockRes.status() === 200 && fresh2?.isActive === false, `status ${blockRes.status()}`);
    const blockedApi = await freshPage.request.get(`${BASE_URL}/api/projects/${pA.id}`);
    await freshPage.goto(`${BASE_URL}/projects`, { waitUntil: "load" });
    check("8b. the blocked user's existing session no longer authorizes anything (API 401/403, page redirected to sign-in)", [401, 403].includes(blockedApi.status()) && freshPage.url().includes("/login"), `api ${blockedApi.status()} url ${freshPage.url()}`);

    await Promise.all([earlyPage, freshPage, adminPage].map((p) => p.context().close()));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["ticketHistory", () => prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ids.tickets } } })],
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ title: { contains: T } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["users (late lookup)", async () => { const extra = await prisma.user.findMany({ where: { email: { startsWith: "bvgsm-" }, AND: { email: { contains: String(RUN_ID) } } }, select: { id: true } }); ids.users.push(...extra.map((u) => u.id)); }],
      ["membershipAudit", () => (prisma as any).membershipAuditEvent?.deleteMany?.({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roleIds } } })],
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
