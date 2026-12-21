/**
 * Browser verification — Project Parent.
 *
 *  1. Navigation under Projects (/projects/project-parents): not under
 *     Administration any more; /admin/project-parents redirects there;
 *     non-holder: no nav item, redirected; a user holding ONLY
 *     projectParent.manage (no project.view) sees Projects -> Project Parent
 *     and can open the page.
 *  2. Admin CRUD: create, duplicate-name error, edit, search.
 *  3. Linked Projects: link across Workspaces (incl. manual), reassignment
 *     confirmation naming both Parents, unlink.
 *  4. Delete safeguard (count shown) and deleting an unused Parent.
 *  5. Project Details (request-origin, project.edit): Link to Parent next to
 *     Add Activity; link / change (confirm) / remove; Overview refreshes in
 *     place; manual Project shows "Not linked" and no button.
 *  6. Stale association: changed elsewhere -> error + current Parent shown.
 *  7. Mobile (390px): admin table, dialogs and Overview fit.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-parents.ts
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, DepartmentRole, MembershipSource, ProjectStatus, ProjectRequestStatus, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const TAG = `BVPP ${RUN_ID}`;
const PASSWORD = `Pp-${RUN_ID}-Pw!`;
const SHOTS = browserScreenshotDir("project-parents");
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
async function loginAs(page: Page, email: string) {
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 60000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 60000 }), page.click('button:has-text("Sign in as Admin")')]);
}
const dialog = (page: Page) => page.getByRole("dialog");
const parentOf = async (id: string) => (await prisma.project.findUniqueOrThrow({ where: { id }, select: { parentId: true } })).parentId;
const settle = (page: Page) => page.waitForLoadState("networkidle").catch(() => undefined).then(() => page.waitForTimeout(600));

async function main() {
  const deptA = await createDepartment({ name: `${TAG} A`, slug: `bvpp-a-${RUN_ID}` });
  const deptB = await createDepartment({ name: `${TAG} B`, slug: `bvpp-b-${RUN_ID}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const admin = await prisma.user.create({ data: { email: `bvpp-admin-${RUN_ID}@kinsen.gr`, name: "BVPP Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const pm = await prisma.user.create({ data: { email: `bvpp-pm-${RUN_ID}@kinsen.gr`, name: "BVPP PM", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  await membershipFixture.create({ data: { userId: pm.id, departmentId: deptA.id, role: DepartmentRole.PROJECT_MANAGER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
  // Test-only GLOBAL custom role holding ONLY projectParent.manage (no project.view) — own fixture, removed in finally.
  const ppPerm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectParent.manage" } });
  const ppRole = await prisma.customRole.create({ data: { key: `bvpp-pponly-${RUN_ID}`, name: `${TAG} PP only`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
  await prisma.rolePermission.create({ data: { roleKey: ppRole.key, permissionId: ppPerm.id } });
  const ppOnly = await prisma.user.create({ data: { email: `bvpp-pponly-${RUN_ID}@kinsen.gr`, name: "BVPP PP Only", role: Role.USER, customRoleId: ppRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  // Collapsed-sidebar fixtures: GLOBAL test-only roles holding only resourcePlanning.view, and resourcePlanning.view + projectParent.manage.
  const rpPerm = await prisma.permission.findUniqueOrThrow({ where: { key: "resourcePlanning.view" } });
  const rpRole = await prisma.customRole.create({ data: { key: `bvpp-rponly-${RUN_ID}`, name: `${TAG} RP only`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
  await prisma.rolePermission.create({ data: { roleKey: rpRole.key, permissionId: rpPerm.id } });
  const rpPpRole = await prisma.customRole.create({ data: { key: `bvpp-rppp-${RUN_ID}`, name: `${TAG} RP + PP`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
  for (const perm of [rpPerm, ppPerm]) await prisma.rolePermission.create({ data: { roleKey: rpPpRole.key, permissionId: perm.id } });
  const rpOnly = await prisma.user.create({ data: { email: `bvpp-rponly-${RUN_ID}@kinsen.gr`, name: "BVPP RP Only", role: Role.USER, customRoleId: rpRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const rpPp = await prisma.user.create({ data: { email: `bvpp-rppp-${RUN_ID}@kinsen.gr`, name: "BVPP RP PP", role: Role.USER, customRoleId: rpPpRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const allUserIds = [admin.id, pm.id, ppOnly.id, rpOnly.id, rpPp.id];
  const mkProject = async (deptId: string, t: string, fromRequest: boolean) => {
    const pr = fromRequest
      ? await prisma.projectRequest.create({ data: { title: `${TAG} ${t}`, description: "x", importance: 2, teamConcerned: "IT", expectedBenefits: "x", requesterId: admin.id, departmentId: deptId, status: ProjectRequestStatus.APPROVED } })
      : null;
    return fixtureCreateProject(prisma, { data: { title: `${TAG} ${t}`, ownerId: admin.id, departmentId: deptId, status: ProjectStatus.IN_PROGRESS, projectRequestId: pr?.id ?? null } });
  };
  const reqA = await mkProject(deptA.id, "Req A", true);
  const reqB = await mkProject(deptB.id, "Req B", true);
  const manual = await mkProject(deptA.id, "Manual A", false);
  const projectIds = [reqA.id, reqB.id, manual.id];

  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const page = await ctx.newPage();
    await loginAs(page, admin.email);

    console.log("\n=== 1. Navigation + access ===\n");
    await page.goto(`${BASE}/projects/project-parents`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Project Parent" }).waitFor({ timeout: 60000 });
    await settle(page);
    // Sidebar groups start collapsed (except Tickets) — expand the one under test.
    const nav = page.locator("aside nav").first();
    const expand = async (scope: ReturnType<Page["locator"]>, label: string, probeHref: string) => {
      if ((await scope.locator(`a[href="${probeHref}"]`).count()) === 0) await scope.getByRole("button", { name: label, exact: true }).click();
      await scope.locator(`a[href="${probeHref}"]`).first().waitFor({ timeout: 10000 });
    };
    const projectsLinks = async (p: Page) => {
      const n = p.locator("aside nav").first();
      await expand(n, "Projects", "/projects/project-parents");
      return (await n.locator('a[href^="/projects"], a[href="/my-projects"]').allInnerTexts()).map((t) => t.trim());
    };
    const order = await projectsLinks(page);
    check("1a. Projects menu: All Projects, My Projects, New Project, Project Gantt, Resource Planning, Project Parent (in that order)",
      JSON.stringify(order) === JSON.stringify(["All Projects", "My Projects", "New Project", "Project Gantt", "Resource Planning", "Project Parent"]), order);
    const ppLink = nav.locator('a[href="/projects/project-parents"]');
    check("1a. Project Parent is the active (highlighted) item on its page", (await ppLink.getAttribute("class"))?.includes("bg-sidebar-primary") === true && !((await nav.locator('a[href="/projects"]').getAttribute("class")) ?? "").includes("bg-sidebar-primary"));
    await expand(nav, "Administration", "/admin/users");
    check("1a. Administration no longer lists Project Parent", (await nav.locator('a[href="/admin/project-parents"]').count()) === 0 && (await nav.getByRole("link", { name: "Project Parent", exact: true }).count()) === 1);
    await page.goto(`${BASE}/admin/project-parents`, { waitUntil: "domcontentloaded" });
    await page.waitForURL((u) => u.pathname === "/projects/project-parents", { timeout: 30000 }).catch(() => undefined);
    check("1d. legacy /admin/project-parents redirects to /projects/project-parents", new URL(page.url()).pathname === "/projects/project-parents", page.url());

    // A user holding ONLY projectParent.manage (no project.view).
    const octx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const opage = await octx.newPage();
    await loginAs(opage, ppOnly.email);
    await opage.goto(`${BASE}/projects/project-parents`, { waitUntil: "domcontentloaded" });
    const opened = await opage.getByTestId("project-parent-table").waitFor({ timeout: 60000 }).then(() => true).catch(() => false);
    const oLinks = await projectsLinks(opage);
    check("1e. projectParent.manage-only user: page opens and Projects shows only Project Parent", opened && JSON.stringify(oLinks) === JSON.stringify(["Project Parent"]), { opened, oLinks, url: opage.url() });
    await opage.goto(`${BASE}/projects`, { waitUntil: "domcontentloaded" });
    await opage.waitForURL((u) => u.pathname !== "/projects", { timeout: 30000 }).catch(() => undefined);
    check("1e. ...the permission grants no Project list access (/projects redirects away)", new URL(opage.url()).pathname !== "/projects", opage.url());
    // Mobile drawer: same entry.
    await opage.setViewportSize({ width: 390, height: 844 });
    await opage.goto(`${BASE}/projects/project-parents`, { waitUntil: "domcontentloaded" });
    await opage.getByTestId("project-parent-table").waitFor({ timeout: 60000 });
    await opage.getByRole("button", { name: /open (menu|navigation|sidebar)/i }).first().click();
    const drawer = opage.getByRole("dialog");
    await drawer.waitFor({ timeout: 10000 });
    await expand(drawer.locator("nav").first(), "Projects", "/projects/project-parents");
    const drawerLink = drawer.locator('a[href="/projects/project-parents"]');
    check("1f. mobile menu: Projects -> Project Parent present and active", (await drawerLink.count()) === 1 && ((await drawerLink.getAttribute("class")) ?? "").includes("bg-sidebar-primary"));
    await octx.close();

    // Collapsed desktop sidebar: the Projects icon goes to an accessible Projects page for each permission set.
    const collapsedProjects = async (email: string, startPath: string) => {
      const c = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      const p = await c.newPage();
      await loginAs(p, email);
      await p.goto(`${BASE}${startPath}`, { waitUntil: "domcontentloaded" });
      await p.getByRole("button", { name: "Collapse sidebar" }).click();
      const icon = p.locator('aside nav a[title="Projects"]');
      await icon.waitFor({ timeout: 10000 });
      const href = await icon.getAttribute("href");
      await icon.click();
      await p.waitForURL((u) => u.pathname === href, { timeout: 30000 }).catch(() => undefined);
      await settle(p);
      const landed = new URL(p.url()).pathname;
      const active = ((await p.locator('aside nav a[title="Projects"]').getAttribute("class")) ?? "").includes("bg-sidebar-primary");
      const expanded = await p.getByRole("button", { name: "Expand sidebar" }).count();
      await c.close();
      return { href, landed, active, expanded };
    };
    const cAdmin = await collapsedProjects(admin.email, "/dashboard");
    check("1g. collapsed: user with All Projects access -> Projects icon goes to /projects", cAdmin.href === "/projects" && cAdmin.landed === "/projects" && cAdmin.active && cAdmin.expanded === 1, cAdmin);
    const cPm = await collapsedProjects(pm.email, "/dashboard");
    check("1g. collapsed: department Project Manager (project.view) -> /projects", cPm.href === "/projects" && cPm.landed === "/projects" && cPm.active, cPm);
    const cPp = await collapsedProjects(ppOnly.email, "/dashboard");
    check("1g. collapsed: projectParent.manage-only -> /projects/project-parents (no redirect away)", cPp.href === "/projects/project-parents" && cPp.landed === "/projects/project-parents" && cPp.active, cPp);
    const cRp = await collapsedProjects(rpOnly.email, "/dashboard");
    check("1g. collapsed: resourcePlanning.view-only -> /projects/resource-planning (no redirect away)", cRp.href === "/projects/resource-planning" && cRp.landed === "/projects/resource-planning" && cRp.active, cRp);
    const cRpPp = await collapsedProjects(rpPp.email, "/dashboard");
    check("1g. collapsed: Resource Planning + Project Parent -> first accessible in menu order (/projects/resource-planning)", cRpPp.href === "/projects/resource-planning" && cRpPp.landed === "/projects/resource-planning", cRpPp);
    // Expanded menus are unchanged for these users (no access broadened).
    const ectx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const epage = await ectx.newPage();
    await loginAs(epage, rpOnly.email);
    await epage.goto(`${BASE}/projects/resource-planning`, { waitUntil: "domcontentloaded" });
    const eLinks = await (async () => { const n = epage.locator("aside nav").first(); await expand(n, "Projects", "/projects/resource-planning"); return (await n.locator('a[href^="/projects"], a[href="/my-projects"]').allInnerTexts()).map((t) => t.trim()); })();
    check("1g. expanded menu unchanged: resourcePlanning-only user sees only Resource Planning", JSON.stringify(eLinks) === JSON.stringify(["Resource Planning"]), eLinks);
    await epage.goto(`${BASE}/projects/project-parents`, { waitUntil: "domcontentloaded" });
    await epage.waitForURL((u) => u.pathname !== "/projects/project-parents", { timeout: 30000 }).catch(() => undefined);
    check("1g. ...and still cannot open Project Parent", new URL(epage.url()).pathname !== "/projects/project-parents", epage.url());
    await ectx.close();

    console.log("\n=== 2. Admin CRUD ===\n");
    const createParent = async (name: string, description = "") => {
      await page.getByRole("button", { name: "New Project Parent" }).click();
      await page.fill("#project-parent-name", name);
      if (description) await page.fill("#project-parent-description", description);
      await dialog(page).getByRole("button", { name: "Save" }).click();
    };
    await createParent(`${TAG} Alpha`, "First initiative");
    await dialog(page).waitFor({ state: "hidden" });
    await createParent(`${TAG} Beta`);
    await dialog(page).waitFor({ state: "hidden" });
    await page.waitForTimeout(500);
    const alpha = await prisma.projectParent.findFirstOrThrow({ where: { name: `${TAG} Alpha` } });
    const beta = await prisma.projectParent.findFirstOrThrow({ where: { name: `${TAG} Beta` } });
    check("2a. two Parents created and listed", (await page.locator(`[data-parent-id="${alpha.id}"]`).isVisible()) && (await page.locator(`[data-parent-id="${beta.id}"]`).isVisible()));
    await createParent(`  ${TAG.toLowerCase()} ALPHA `);
    await page.getByText(/already exists/).first().waitFor({ timeout: 5000 }).catch(() => undefined);
    check("2b. duplicate name (case/space variant) rejected with a clear message, dialog stays open", (await page.getByText(/already exists/).count()) > 0 && (await dialog(page).isVisible()));
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await page.locator(`[data-parent-id="${beta.id}"]`).getByRole("button", { name: /Edit/ }).click();
    await page.fill("#project-parent-name", `${TAG} Beta Renamed`);
    await dialog(page).getByRole("button", { name: "Save" }).click();
    await dialog(page).waitFor({ state: "hidden" });
    await page.waitForTimeout(400);
    check("2c. edit renames the Parent", (await prisma.projectParent.findUniqueOrThrow({ where: { id: beta.id } })).name === `${TAG} Beta Renamed` && (await page.locator(`[data-parent-id="${beta.id}"]`).getByText(`${TAG} Beta Renamed`).isVisible()));
    await page.getByLabel("Search Parents").fill(`${TAG} alpha`);
    await page.waitForTimeout(900);
    check("2d. search filters the list", (await page.locator(`[data-parent-id="${alpha.id}"]`).isVisible()) && (await page.locator(`[data-parent-id="${beta.id}"]`).count()) === 0);
    await page.getByLabel("Search Parents").fill("");
    await page.waitForTimeout(900);

    console.log("\n=== 3. Linked Projects ===\n");
    const openManage = async (parentId: string) => {
      await page.locator(`[data-parent-id="${parentId}"]`).getByRole("button", { name: /Manage Projects/ }).click();
      await dialog(page).waitFor();
    };
    const linkFromSearch = async (title: string) => {
      await page.fill("#link-project-search", title);
      const row = page.locator("[data-linkable-project-id]").filter({ hasText: title });
      await row.first().waitFor({ timeout: 10000 });
      await row.first().getByRole("button", { name: /^Link / }).click();
    };
    await openManage(alpha.id);
    await linkFromSearch(`${TAG} Req A`);
    await page.waitForTimeout(800);
    await linkFromSearch(`${TAG} Req B`);
    await page.waitForTimeout(800);
    await linkFromSearch(`${TAG} Manual A`);
    await page.waitForTimeout(800);
    check("3a. three Projects (Workspaces A + B, incl. a manual one) linked to Alpha", (await parentOf(reqA.id)) === alpha.id && (await parentOf(reqB.id)) === alpha.id && (await parentOf(manual.id)) === alpha.id);
    check("3b. Linked Projects list shows 3 with Workspace + origin", (await page.locator("[data-linked-project-id]").count()) === 3 && (await page.getByTestId("linked-projects").getByText(/· Manual$/).count()) === 1);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(600);
    check("3c. count column shows 3", (await page.locator(`[data-parent-id="${alpha.id}"]`).getByTestId("project-count").textContent())?.trim() === "3");
    await openManage(beta.id);
    await linkFromSearch(`${TAG} Req B`);
    await dialog(page).getByText("Move Project to this Parent?").waitFor();
    check("3d. reassignment asks for confirmation naming current and new Parent", (await dialog(page).getByText(`${TAG} Alpha`).isVisible()) && (await dialog(page).getByText(`${TAG} Beta Renamed`).isVisible()) && (await parentOf(reqB.id)) === alpha.id);
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    check("3e. Cancel keeps the existing Parent", (await parentOf(reqB.id)) === alpha.id);
    await linkFromSearch(`${TAG} Req B`);
    await dialog(page).getByRole("button", { name: "Move Project" }).click();
    await page.waitForTimeout(800);
    check("3f. confirmed reassignment moves the Project", (await parentOf(reqB.id)) === beta.id);
    await page.locator(`[data-linked-project-id="${reqB.id}"]`).getByRole("button", { name: /Unlink/ }).click();
    await page.waitForTimeout(800);
    check("3g. unlink clears the association; Project still exists", (await parentOf(reqB.id)) === null && !!(await prisma.project.findUnique({ where: { id: reqB.id } })));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);

    console.log("\n=== 4. Delete safeguards ===\n");
    await page.locator(`[data-parent-id="${alpha.id}"]`).getByRole("button", { name: /Delete/ }).click();
    await dialog(page).getByRole("button", { name: "Delete" }).click();
    await dialog(page).getByRole("alert").waitFor({ timeout: 5000 }).catch(() => undefined);
    check("4a. deleting a used Parent shows the linked-Project count and keeps it", /2 linked Projects/.test((await dialog(page).getByRole("alert").textContent().catch(() => "")) ?? "") && !!(await prisma.projectParent.findUnique({ where: { id: alpha.id } })));
    await dialog(page).getByRole("button", { name: "Cancel" }).click();
    await page.locator(`[data-parent-id="${beta.id}"]`).getByRole("button", { name: /Delete/ }).click();
    await dialog(page).getByRole("button", { name: "Delete" }).click();
    await dialog(page).waitFor({ state: "hidden" });
    await page.waitForTimeout(500);
    check("4b. unused Parent deleted", !(await prisma.projectParent.findUnique({ where: { id: beta.id } })) && (await page.locator(`[data-parent-id="${beta.id}"]`).count()) === 0);
    const gamma = await prisma.projectParent.create({ data: { name: `${TAG} Gamma`, normalizedName: `${TAG} Gamma`.toLowerCase() } });

    console.log("\n=== 5. Project Details (project.edit user) ===\n");
    const pctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const ppage = await pctx.newPage();
    await loginAs(ppage, pm.email);
    await ppage.goto(`${BASE}/projects/project-parents`, { waitUntil: "domcontentloaded" });
    await ppage.waitForURL((u) => u.pathname !== "/projects/project-parents", { timeout: 30000 }).catch(() => undefined);
    check("1b. user without projectParent.manage is redirected away from the page", new URL(ppage.url()).pathname !== "/projects/project-parents", ppage.url());
    await ppage.goto(`${BASE}/admin/project-parents`, { waitUntil: "domcontentloaded" });
    await ppage.waitForURL((u) => !["/admin/project-parents", "/projects/project-parents"].includes(u.pathname), { timeout: 30000 }).catch(() => undefined);
    check("1b. ...also via the legacy URL", !["/admin/project-parents", "/projects/project-parents"].includes(new URL(ppage.url()).pathname), ppage.url());
    await ppage.goto(`${BASE}/projects`, { waitUntil: "domcontentloaded" });
    await expand(ppage.locator("aside nav").first(), "Projects", "/my-projects");
    const adminBtn = ppage.locator("aside nav").first().getByRole("button", { name: "Administration", exact: true });
    if (await adminBtn.count()) await adminBtn.click();
    check("1c. ...and sees no 'Project Parent' nav item anywhere (Projects expanded)", (await ppage.locator('a[href="/projects/project-parents"], a[href="/admin/project-parents"]').count()) === 0);
    const field = () => ppage.getByTestId("project-parent-field");
    await ppage.goto(`${BASE}/projects/${reqA.id}`, { waitUntil: "domcontentloaded" });
    await field().waitFor({ timeout: 60000 });
    await settle(ppage);
    const projectUrl = ppage.url();
    check("5a. Overview shows the linked Parent", ((await field().textContent()) ?? "").includes(`${TAG} Alpha`));
    const btns = await ppage.evaluate(() => Array.from(document.querySelectorAll("a,button")).map((b) => b.textContent?.trim()));
    check("5b. 'Link to Parent' sits right after 'Add Activity'", btns.indexOf("Link to Parent") === btns.indexOf("Add Activity") + 1, btns.filter((b) => b && /Activity|Parent|Edit/.test(b)));
    await ppage.getByRole("button", { name: "Link to Parent" }).click();
    await dialog(ppage).waitFor();
    check("5c. dialog shows the current Parent", (await dialog(ppage).getByText(`Currently linked to ${TAG} Alpha`).count()) > 0 || ((await dialog(ppage).textContent()) ?? "").includes(`Currently linked to ${TAG} Alpha`));
    check("5d. picker lists Parent names only (no Projects)", (await dialog(ppage).getByText(`${TAG} Req B`).count()) === 0 && (await dialog(ppage).getByText(`${TAG} Manual A`).count()) === 0);
    await dialog(ppage).getByLabel("Search Project Parents").fill(`${TAG} gam`);
    await ppage.locator(`[data-parent-option="${TAG} Gamma"]`).waitFor({ timeout: 10000 });
    await ppage.locator(`[data-parent-option="${TAG} Gamma"]`).click();
    await dialog(ppage).getByText("Move to another Parent?").waitFor();
    check("5e. changing the Parent asks for confirmation", (await parentOf(reqA.id)) === alpha.id);
    await dialog(ppage).getByRole("button", { name: "Move Project" }).click();
    await dialog(ppage).waitFor({ state: "hidden" });
    await ppage.waitForFunction((t) => document.querySelector('[data-testid="project-parent-field"]')?.textContent?.includes(t), `${TAG} Gamma`, { timeout: 15000 }).catch(() => undefined);
    check("5f. moved; Overview refreshed in place (same URL)", (await parentOf(reqA.id)) === gamma.id && ((await field().textContent()) ?? "").includes(`${TAG} Gamma`) && ppage.url() === projectUrl);
    await ppage.getByRole("button", { name: "Link to Parent" }).click();
    await dialog(ppage).getByRole("button", { name: "Remove from Parent" }).click();
    await dialog(ppage).waitFor({ state: "hidden" });
    await ppage.waitForFunction(() => document.querySelector('[data-testid="project-parent-field"]')?.textContent?.includes("Not linked"), undefined, { timeout: 15000 }).catch(() => undefined);
    check("5g. removed; Overview shows 'Not linked'", (await parentOf(reqA.id)) === null && ((await field().textContent()) ?? "").includes("Not linked"));
    await ppage.getByRole("button", { name: "Link to Parent" }).click();
    await ppage.locator(`[data-parent-option="${TAG} Alpha"]`).waitFor({ timeout: 10000 });
    await ppage.locator(`[data-parent-option="${TAG} Alpha"]`).click();
    await dialog(ppage).waitFor({ state: "hidden" });
    await ppage.waitForTimeout(800);
    check("5h. linking an unlinked Project needs no confirmation", (await parentOf(reqA.id)) === alpha.id);

    console.log("\n=== 6. Stale association ===\n");
    await ppage.reload({ waitUntil: "domcontentloaded" });
    await field().waitFor();
    await settle(ppage);
    await ppage.getByRole("button", { name: "Link to Parent" }).click();
    await dialog(ppage).waitFor();
    await prisma.project.update({ where: { id: reqA.id }, data: { parentId: gamma.id } }); // changed elsewhere meanwhile
    await dialog(ppage).getByRole("button", { name: "Remove from Parent" }).click();
    await ppage.getByText(/changed by someone else/).first().waitFor({ timeout: 10000 }).catch(() => undefined);
    check("6a. stale write rejected with a clear message; association untouched", (await ppage.getByText(/changed by someone else/).count()) > 0 && (await parentOf(reqA.id)) === gamma.id);
    check("6b. dialog now shows the actual current Parent", ((await dialog(ppage).textContent()) ?? "").includes(`Currently linked to ${TAG} Gamma`));
    await dialog(ppage).getByRole("button", { name: "Cancel" }).click();

    await ppage.goto(`${BASE}/projects/${manual.id}`, { waitUntil: "domcontentloaded" });
    await field().waitFor({ timeout: 60000 });
    await prisma.project.update({ where: { id: manual.id }, data: { parentId: null } });
    await ppage.reload({ waitUntil: "domcontentloaded" });
    await field().waitFor();
    check("5i. manual Project: 'Not linked' and no Link to Parent button", ((await field().textContent()) ?? "").includes("Not linked") && (await ppage.getByRole("button", { name: "Link to Parent" }).count()) === 0);

    console.log("\n=== 7. Mobile ===\n");
    const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
    const mpage = await mctx.newPage();
    await loginAs(mpage, pm.email);
    await mpage.goto(`${BASE}/projects/${reqA.id}`, { waitUntil: "domcontentloaded" });
    await mpage.getByTestId("project-parent-field").waitFor({ timeout: 60000 });
    await settle(mpage);
    const noHScroll = async (p: Page) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    check("7a. mobile Project page: Parent field + button visible, no horizontal scroll", (await mpage.getByTestId("project-parent-field").isVisible()) && (await mpage.getByRole("button", { name: "Link to Parent" }).isVisible()) && (await noHScroll(mpage)));
    await mpage.getByRole("button", { name: "Link to Parent" }).click();
    await dialog(mpage).waitFor();
    await mpage.waitForTimeout(500);
    const box = await dialog(mpage).boundingBox();
    check("7b. mobile picker dialog fits the viewport", !!box && box.x >= 0 && box.x + box.width <= 391, box);
    await mpage.screenshot({ path: `${SHOTS}/pp-mobile-picker.png` });
    await mctx.close();
    const actx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const apage = await actx.newPage();
    await loginAs(apage, admin.email);
    await apage.goto(`${BASE}/projects/project-parents`, { waitUntil: "domcontentloaded" });
    await apage.getByTestId("project-parent-table").waitFor({ timeout: 60000 });
    await settle(apage);
    check("7c. mobile admin page: no horizontal page scroll", await noHScroll(apage));
    await apage.locator(`[data-parent-id="${alpha.id}"]`).getByRole("button", { name: /Manage Projects/ }).click();
    await dialog(apage).waitFor();
    await apage.waitForTimeout(500);
    const mbox = await dialog(apage).boundingBox();
    check("7d. mobile Manage Projects dialog fits", !!mbox && mbox.x >= 0 && mbox.x + mbox.width <= 391, mbox);
    await apage.screenshot({ path: `${SHOTS}/pp-mobile-admin.png` });
    await actx.close();
    await pctx.close();
  } finally {
    await browser.close();
    await prisma.project.updateMany({ where: { id: { in: projectIds } }, data: { parentId: null } }).catch(() => {});
    await prisma.projectParent.deleteMany({ where: { name: { startsWith: TAG } } }).catch((e) => console.warn("cleanup parents", e.message));
    const reqIds = (await prisma.project.findMany({ where: { id: { in: projectIds } }, select: { projectRequestId: true } })).map((p) => p.projectRequestId).filter(Boolean) as string[];
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch((e) => console.warn("cleanup projects", e.message));
    await prisma.projectRequest.deleteMany({ where: { id: { in: reqIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: allUserIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: allUserIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: allUserIds } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const r of [ppRole, rpRole, rpPpRole]) {
      await prisma.rolePermission.deleteMany({ where: { roleKey: r.key } }).catch(() => {});
      await prisma.customRole.delete({ where: { id: r.id } }).catch((e) => console.warn("cleanup role", e.message));
    }
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"] as const) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: [deptA.id, deptB.id] } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: [deptA.id, deptB.id] } } }).catch((e) => console.warn("cleanup depts", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
