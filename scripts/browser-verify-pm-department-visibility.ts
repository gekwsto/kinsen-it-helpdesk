/**
 * Real browser verification (Playwright, against a running server) of
 * Department-scoped Project Management Visibility: the administrator →
 * executive workflow.
 *
 *  1. Administrator opens User Management → the executive → Project
 *     Management Access, adds Software Engineering (Company-qualified — a
 *     same-named Department exists in another Company) and Data Analytics,
 *     ticks the four relationships, saves.
 *  2. Executive (no memberships) sees exactly the authorized Projects /
 *     Activities on All Projects, Project detail (Activities filtered),
 *     All Activities ("Restricted project" for a hidden parent), Activity
 *     detail, Project + Activity Gantt, Resource Planning (read-only board);
 *     mutation controls are absent; direct URLs / API calls for hidden or
 *     mutating requests are refused.
 *  3. Administrator adds Commercial Finance → visibility expands; removes it
 *     → revoked.
 *  Extras: configured-but-not-effective grant; user without Gantt; user with
 *  memberships + grants and a different header Department; search; export;
 *  desktop / mobile; light / dark; no unexpected console errors.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-pm-department-visibility.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/pm-department-visibility/ — scripts/browser-artifacts.ts).
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { chromium, type Browser, type Page, type ConsoleMessage } from "playwright";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateActivity, fixtureCreateProject } from "./workspace-test-fixture";
import { waitForHydrated } from "./browser-readiness";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("pm-department-visibility");
const PASSWORD = "BvPmvPass123!";
const RUN_ID = Date.now();
const T = `BVPMV ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
function capture(page: Page, errors: string[]) {
  page.on("console", (m: ConsoleMessage) => { if (m.type() === "error") errors.push(`[console] ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`[http ${r.status()}] ${new URL(r.url()).pathname}`); });
}
async function login(browser: Browser, email: string, opts: { colorScheme?: "light" | "dark"; viewport?: { width: number; height: number }; activeDepartmentId?: string } = {}): Promise<Page> {
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 1000 }, colorScheme: opts.colorScheme ?? "light" });
  if (opts.activeDepartmentId) await ctx.addCookies([{ name: "active_department_id", value: opts.activeDepartmentId, url: BASE_URL }]);
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.waitForLoadState("load");
  return page;
}
/** Text of the rendered page once streaming has finished (no loading skeleton left in <main>). */
const bodyText = async (page: Page) => {
  await page.waitForFunction(() => {
    const main = document.querySelector("main");
    return !!main && main.innerText.trim().length > 0 && main.querySelectorAll(".animate-pulse").length === 0;
  }, undefined, { timeout: 90000 }).catch(() => {});
  return (await page.locator("main").innerText().catch(() => "")) || (await page.locator("body").innerText());
};
/** Waits for a client- or server-side redirect away from `fragment`. */
const leftPage = async (page: Page, fragment: string) => {
  await page.waitForURL((u) => !u.href.includes(fragment), { timeout: 60000 }).catch(() => {});
  return !page.url().includes(fragment);
};

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  const expectedErrors: RegExp[] = [];
  try {
    // ── Fixtures ──
    const coA = await prisma.company.create({ data: { name: `${T} Co A`, normalizedName: normalizeCompanyName(`${T} Co A`) } });
    const coB = await prisma.company.create({ data: { name: `${T} Co B`, normalizedName: normalizeCompanyName(`${T} Co B`) } });
    ids.companies.push(coA.id, coB.id);
    const mkDept = async (name: string, slug: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${name}`, slug: `bvpmv-${slug}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const SE = await mkDept("Software Engineering", "se", coA.id);
    const DA = await mkDept("Data Analytics", "da", coA.id);
    const ITI = await mkDept("IT Infrastructure", "iti", coA.id);
    const ACC = await mkDept("Accounting", "acc", coA.id);
    const CF = await mkDept("Commercial Finance", "cf", coA.id);
    const SEB = await mkDept("Software Engineering", "seb", coB.id);
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPMV_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const VIS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
    const gExec = await mkRole("EXEC", "GLOBAL", [...VIS, "gantt.view", "resourcePlanning.view"]);
    const gVisOnly = await mkRole("VISONLY", "GLOBAL", VIS);
    const gNone = await mkRole("NONE", "GLOBAL", ["ticket.view"]);
    const dOps = await mkRole("OPS", "DEPARTMENT", ["project.view", "project.edit", "activity.view", "activity.edit", "activity.create"]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvpmv-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id); return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const exec = await mkUser("exec", Role.USER, gExec.id);
    const noGantt = await mkUser("nogantt", Role.USER, gVisOnly.id);
    const noPerm = await mkUser("noperm", Role.USER, gNone.id);
    const withMember = await mkUser("member", Role.USER, gExec.id);
    await membershipFixture.create({ data: { userId: withMember.id, departmentId: CF.id, role: DepartmentRole.VIEWER, customRoleId: dOps.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
    const assignee = await mkUser("assignee", Role.USER);
    await membershipFixture.create({ data: { userId: assignee.id, departmentId: SE.id, role: DepartmentRole.VIEWER, customRoleId: dOps.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });

    const proj = async (tag: string, belongs: string, impl: string[]) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${tag}`, departmentId: belongs, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, startDate: new Date("2027-01-01"), endDate: new Date("2027-01-31") } }, { workspaces: impl });
      ids.projects.push(p.id); return p;
    };
    const act = async (tag: string, projectId: string | null, belongs: string, impl: string[], assigned: string[] = []) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${tag}`, projectId, departmentId: belongs, startDate: new Date("2027-01-04"), dueDate: new Date("2027-01-08"), expectedStartDate: new Date("2027-01-04"), expectedFinishDate: new Date("2027-01-08"), ownerId: assigned[0] ?? null, assignedUsers: { connect: assigned.map((id) => ({ id })) } } as any }, { workspaces: impl });
      ids.activities.push(a.id); return a;
    };
    const P1 = await proj("P1 Accounting impl SE", ACC.id, [SE.id]);
    const P2 = await proj("P2 Data Analytics", DA.id, [DA.id]);
    const P3 = await proj("P3 SE impl ITI", SE.id, [ITI.id]);
    const P5 = await proj("P5 Commercial Finance", CF.id, [ITI.id]);
    const P6 = await proj("P6 Accounting only", ACC.id, [ACC.id]);
    const P7 = await proj("P7 Other Company SE", SEB.id, [SEB.id]);
    const A1 = await act("A1 visible impl SE", P1.id, ACC.id, [SE.id], [assignee.id]);
    const A2 = await act("A2 hidden Accounting", P1.id, ACC.id, [ACC.id]);
    const A3 = await act("A3 SE under hidden project", P6.id, SE.id, [ACC.id]);
    const A4 = await act("A4 Data Analytics", P2.id, DA.id, [DA.id]);
    const A5 = await act("A5 Commercial Finance", P5.id, CF.id, [CF.id]);
    for (const [pid, wsIds] of [[P1.id, [SE.id]], [P2.id, [DA.id]], [P3.id, [ITI.id]], [P5.id, [ITI.id]], [P6.id, [ACC.id]], [P7.id, [SEB.id]]] as [string, string[]][]) {
      await prisma.projectImplementationWorkspace.deleteMany({ where: { projectId: pid, departmentId: { notIn: wsIds } } });
    }

    // ── 1. Administrator configures the executive ──
    console.log("\n1. Administrator → User Management → Project Management Access");
    const adminPage = await login(browser, admin.email);
    capture(adminPage, errors);
    const openEdit = async (page: Page, email: string) => {
      await page.goto(`${BASE_URL}/admin/users?search=${encodeURIComponent(email)}`);
      const row = page.locator("tr", { hasText: email }).first();
      await row.waitFor({ timeout: 60000 });
      await waitForHydrated(page, "table button");
      await row.getByRole("button").last().click();
      await page.getByTestId("pm-access-section").waitFor({ timeout: 60000 });
      await page.getByTestId("pm-access").waitFor({ timeout: 60000 });
    };
    const addDept = async (page: Page, label: string) => {
      await page.locator("#pm-access-add-department").click();
      await page.getByPlaceholder("Search departments…").fill(T);
      await page.getByRole("option", { name: label, exact: false }).first().click();
    };
    await openEdit(adminPage, exec.email);
    check("1a Project Management Access section is in the existing Edit User dialog", await adminPage.getByTestId("pm-access-section").isVisible());
    check("1b empty state shown before any grant", await adminPage.getByTestId("pm-access-empty").isVisible());
    await adminPage.locator("#pm-access-add-department").click();
    await adminPage.getByPlaceholder("Search departments…").fill(`${T} Software Engineering`);
    const seOptions = await adminPage.getByRole("option").allInnerTexts();
    check("1c same-named Departments are Company-qualified in the picker", seOptions.some((t) => t.includes(`${T} Co A`)) && seOptions.some((t) => t.includes(`${T} Co B`)), JSON.stringify(seOptions));
    await adminPage.getByRole("option", { name: `${T} Software Engineering · ${T} Co A` }).click();
    await addDept(adminPage, `${T} Data Analytics`);
    check("1d two Departments added, unsaved indicator shown", (await adminPage.getByTestId("pm-access-row").count()) === 2 && (await adminPage.getByTestId("pm-access-unsaved").isVisible()));
    for (const row of await adminPage.getByTestId("pm-access-row").all()) {
      for (const k of ["projectBelongsTo", "projectImplementedBy", "activityBelongsTo", "activityImplementedBy"]) await row.getByTestId(`pm-flag-${k}`).check();
    }
    await adminPage.screenshot({ path: path.join(SHOTS, "A-admin-pm-access-desktop-light.png"), fullPage: true });
    await adminPage.getByTestId("pm-access-save").click();
    await adminPage.getByTestId("pm-access-unsaved").waitFor({ state: "detached", timeout: 60000 });
    const rows = await prisma.projectManagementDepartmentGrant.findMany({ where: { userId: exec.id } });
    check("1e saved: two grants with all four relationships, stable Department ids", rows.length === 2 && rows.every((r) => r.viewProjectsBelongsTo && r.viewProjectsImplementedBy && r.viewActivitiesBelongsTo && r.viewActivitiesImplementedBy) && new Set(rows.map((r) => r.departmentId)).has(SE.id) && new Set(rows.map((r) => r.departmentId)).has(DA.id));
    check("1f no Department membership was created", (await prisma.departmentMembership.count({ where: { userId: exec.id } })) === 0);
    check("1g effective permission chips shown (Gantt + Resource Planning)", (await adminPage.getByTestId("pm-access-permissions").innerText()).length > 0 && !(await adminPage.getByTestId("pm-flag-not-effective").count()));
    await adminPage.screenshot({ path: path.join(SHOTS, "B-admin-pm-access-saved.png"), fullPage: true });

    // Configured but not effective.
    await prisma.projectManagementDepartmentGrant.create({ data: { userId: noPerm.id, departmentId: SE.id, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true, createdById: admin.id } });
    await openEdit(adminPage, noPerm.email);
    check("1h configured grant without the permission is flagged as not effective", (await adminPage.getByTestId("pm-flag-not-effective").count()) === 4 && (await adminPage.getByTestId("pm-access-missing-permissions").isVisible()));
    const notEffText = await adminPage.getByTestId("pm-flag-not-effective").first().innerText();
    check("1i explanation names the missing permission", /requires View Projects by Owning Department/.test(notEffText), notEffText);
    await adminPage.screenshot({ path: path.join(SHOTS, "C-admin-configured-not-effective.png"), fullPage: true });

    // Dark + mobile renderings of the admin section.
    const adminDark = await login(browser, admin.email, { colorScheme: "dark" });
    capture(adminDark, errors);
    await openEdit(adminDark, exec.email);
    await adminDark.screenshot({ path: path.join(SHOTS, "D-admin-pm-access-desktop-dark.png"), fullPage: true });
    const adminMobile = await login(browser, admin.email, { viewport: { width: 390, height: 844 } });
    capture(adminMobile, errors);
    await openEdit(adminMobile, exec.email);
    const overflow = await adminMobile.evaluate(() => { const el = document.querySelector('[data-testid="pm-access"]'); return el ? el.scrollWidth - el.clientWidth : 0; });
    check("1j mobile: section fits the viewport (no horizontal overflow)", overflow <= 1, `overflow=${overflow}`);
    await adminMobile.screenshot({ path: path.join(SHOTS, "E-admin-pm-access-mobile-light.png"), fullPage: true });
    const adminMobileDark = await login(browser, admin.email, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
    capture(adminMobileDark, errors);
    await openEdit(adminMobileDark, exec.email);
    await adminMobileDark.screenshot({ path: path.join(SHOTS, "F-admin-pm-access-mobile-dark.png"), fullPage: true });

    // ── 2. Executive ──
    console.log("\n2. Executive (no memberships)");
    const ep = await login(browser, exec.email);
    capture(ep, errors);
    await ep.goto(`${BASE_URL}/projects?pageSize=100`);
    let text = await bodyText(ep);
    check("2a All Projects: authorized Projects shown (P1 P2 P3)", [P1, P2, P3].every((p) => text.includes(p.title)));
    check("2b All Projects: unauthorized Projects absent (P5 P6 P7)", [P5, P6, P7].every((p) => !text.includes(p.title)));
    check("2c no New Project button for a read-only viewer", (await ep.getByRole("link", { name: /New Project/i }).count()) === 0);
    await ep.screenshot({ path: path.join(SHOTS, "G-exec-all-projects.png"), fullPage: true });

    await ep.goto(`${BASE_URL}/projects/${P1.id}`);
    await ep.getByTestId("project-read-only-badge").waitFor({ timeout: 60000 });
    text = await bodyText(ep);
    check("2d Project detail: read-only badge, Activities filtered (A1 shown, A2 hidden)", text.includes(A1.title) && !text.includes(A2.title));
    check("2e Project detail: no Edit / Add Activity controls", (await ep.getByRole("link", { name: /^Edit$/ }).count()) === 0 && (await ep.getByRole("link", { name: /Add Activity/ }).count()) === 0);
    await ep.screenshot({ path: path.join(SHOTS, "H-exec-project-detail.png"), fullPage: true });

    await ep.goto(`${BASE_URL}/activities?pageSize=100`);
    text = await bodyText(ep);
    check("2f All Activities: A1 A3 A4 shown; A2 A5 hidden", [A1, A3, A4].every((a) => text.includes(a.title)) && [A2, A5].every((a) => !text.includes(a.title)));
    check("2g hidden parent shown as 'Restricted project', never its title", text.includes("Restricted project") && !text.includes(P6.title));
    await ep.screenshot({ path: path.join(SHOTS, "I-exec-all-activities.png"), fullPage: true });

    await ep.goto(`${BASE_URL}/activities/${A3.id}`);
    await ep.getByTestId("activity-read-only-badge").waitFor({ timeout: 60000 });
    check("2h Activity detail: read-only badge, no Edit, restricted parent label", (await ep.getByRole("button", { name: /^Edit$/ }).count()) === 0 && (await ep.getByTestId("activity-project-restricted").isVisible()));
    await ep.screenshot({ path: path.join(SHOTS, "J-exec-activity-detail-restricted-parent.png"), fullPage: true });

    await ep.goto(`${BASE_URL}/projects/gantt?departmentId=all`);
    text = await bodyText(ep);
    check("2i Project Gantt: authorized Projects only", text.includes(P1.title) && text.includes(P3.title) && !text.includes(P5.title) && !text.includes(P6.title));
    check("2j Project Gantt: hidden child Activity not leaked", !text.includes(A2.title));
    await ep.screenshot({ path: path.join(SHOTS, "K-exec-project-gantt.png"), fullPage: true });
    await ep.goto(`${BASE_URL}/activities/gantt`);
    text = await bodyText(ep);
    check("2k Activity Gantt opens without a workspace; authorized Activities only", text.includes(A1.title) && !text.includes(A2.title) && !text.includes(A5.title));
    check("2l Activity Gantt groups the hidden parent as 'Restricted project'", text.includes("Restricted project") && !text.includes(P6.title));
    await ep.screenshot({ path: path.join(SHOTS, "L-exec-activity-gantt.png"), fullPage: true });

    await ep.goto(`${BASE_URL}/projects/resource-planning?departmentId=${SE.id}&from=2027-01-04`);
    await ep.getByTestId("rp-read-only-grant").waitFor({ timeout: 60000 });
    text = await bodyText(ep);
    check("2m Resource Planning: read-only grant board for a granted Department", text.includes(assignee.name!) && !text.includes(A2.title));
    await ep.screenshot({ path: path.join(SHOTS, "M-exec-resource-planning.png"), fullPage: true });

    // Department filter options on Project Gantt.
    await ep.goto(`${BASE_URL}/projects/gantt?departmentId=${CF.id}`);
    text = await bodyText(ep);
    check("2n forged Gantt Department filter (not granted) → Access denied", /Access denied/.test(text));
    expectedErrors.push(/\[http 403\]/);

    // Direct URLs / API.
    await ep.goto(`${BASE_URL}/projects/${P6.id}`);
    check("2o direct URL to a hidden Project redirects away", await leftPage(ep, P6.id));
    const api = ep.request;
    check("2p GET hidden Project / Activity → 403", (await api.get(`${BASE_URL}/api/projects/${P5.id}`)).status() === 403 && (await api.get(`${BASE_URL}/api/activities/${A2.id}`)).status() === 403);
    const patchP1 = await api.patch(`${BASE_URL}/api/projects/${P1.id}`, { data: { title: "Renamed by a viewer" } });
    check("2q PATCH granted Project → 403 (read-only)", patchP1.status() === 403, `status=${patchP1.status()} ${(await patchP1.text()).slice(0, 200)}`);
    check("2q' Project title unchanged", (await prisma.project.findUniqueOrThrow({ where: { id: P1.id } })).title === P1.title);
    check("2r PATCH granted Activity (dates) → 403", (await api.patch(`${BASE_URL}/api/activities/${A1.id}`, { data: { startDate: "2027-02-01", dueDate: "2027-02-03" } })).status() === 403);
    check("2s POST note on a granted Activity → 403", (await api.post(`${BASE_URL}/api/activities/${A1.id}/notes`, { data: { content: "x" } })).status() === 403);
    const search = await (await api.get(`${BASE_URL}/api/command-palette/search?q=${encodeURIComponent(T)}`)).text();
    check("2t search returns authorized Projects only", search.includes(P1.id) && !search.includes(P5.id) && !search.includes(P6.id) && !search.includes(P7.id));
    const exp = await api.get(`${BASE_URL}/api/projects/export`);
    check("2u Excel export available to the viewer (authorized scope)", exp.status() === 200);
    check("2v single-Project export of a hidden Project → 403", (await api.get(`${BASE_URL}/api/projects/${P6.id}/export`)).status() === 403);

    // Mobile + dark for the executive.
    const epMobileDark = await login(browser, exec.email, { viewport: { width: 390, height: 844 }, colorScheme: "dark" });
    capture(epMobileDark, errors);
    await epMobileDark.goto(`${BASE_URL}/projects?pageSize=100`);
    text = await bodyText(epMobileDark);
    check("2w mobile/dark: All Projects renders the authorized set", text.includes(P1.title) && !text.includes(P5.title));
    await epMobileDark.screenshot({ path: path.join(SHOTS, "N-exec-projects-mobile-dark.png"), fullPage: true });

    // ── 3. Expand + revoke ──
    console.log("\n3. Expand and revoke");
    await openEdit(adminPage, exec.email);
    await addDept(adminPage, `${T} Commercial Finance`);
    const cfRow = adminPage.locator(`[data-testid="pm-access-row"][data-department-id="${CF.id}"]`);
    await cfRow.getByTestId("pm-flag-projectBelongsTo").check();
    await cfRow.getByTestId("pm-flag-activityBelongsTo").check();
    await adminPage.getByTestId("pm-access-save").click();
    await adminPage.getByTestId("pm-access-unsaved").waitFor({ state: "detached", timeout: 60000 });
    await ep.goto(`${BASE_URL}/projects?pageSize=100`);
    check("3a after granting Commercial Finance, P5 becomes visible", (await bodyText(ep)).includes(P5.title));
    await openEdit(adminPage, exec.email);
    await adminPage.getByRole("button", { name: `Remove ${T} Commercial Finance` }).click();
    await adminPage.getByTestId("pm-access-save").click();
    await adminPage.getByTestId("pm-access-unsaved").waitFor({ state: "detached", timeout: 60000 });
    await ep.goto(`${BASE_URL}/projects?pageSize=100`);
    check("3b after removal, P5 is hidden again", !(await bodyText(ep)).includes(P5.title));
    check("3c revoked access enforced on the API immediately", (await ep.request.get(`${BASE_URL}/api/projects/${P5.id}`)).status() === 403);
    const audit = await prisma.projectManagementGrantAuditEvent.findMany({ where: { userId: exec.id }, select: { action: true, actorUserId: true } });
    check("3d audit trail: CREATED ×3 and REMOVED ×1 by the administrator", audit.filter((a) => a.action === "CREATED").length === 3 && audit.filter((a) => a.action === "REMOVED").length === 1 && audit.every((a) => a.actorUserId === admin.id));

    // ── 4. Extras ──
    console.log("\n4. Other users");
    await prisma.projectManagementDepartmentGrant.create({ data: { userId: noGantt.id, departmentId: SE.id, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true, createdById: admin.id } });
    const ng = await login(browser, noGantt.email);
    capture(ng, errors);
    await ng.goto(`${BASE_URL}/projects/gantt`);
    check("4a user without gantt.view cannot open Project Gantt", await leftPage(ng, "/projects/gantt"));
    await ng.goto(`${BASE_URL}/projects/resource-planning`);
    check("4b user without resourcePlanning.view cannot open Resource Planning", await leftPage(ng, "/resource-planning"));
    await ng.goto(`${BASE_URL}/projects?pageSize=100`);
    check("4c the same user still sees granted Projects in the list", (await bodyText(ng)).includes(P1.title));

    await prisma.projectManagementDepartmentGrant.create({ data: { userId: withMember.id, departmentId: SE.id, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true, createdById: admin.id } });
    const wm = await login(browser, withMember.email, { activeDepartmentId: CF.id });
    capture(wm, errors);
    await wm.goto(`${BASE_URL}/projects?pageSize=100`);
    text = await bodyText(wm);
    check("4d membership (CF) + grant (SE), header on CF: both populations visible", text.includes(P5.title) && text.includes(P1.title) && !text.includes(P6.title));
    await wm.goto(`${BASE_URL}/activities?pageSize=100`);
    text = await bodyText(wm);
    check("4e header Department does not hide granted Activities", text.includes(A1.title) && text.includes(A5.title), `A1=${text.includes(A1.title)} A5=${text.includes(A5.title)} url=${wm.url()} ${text.slice(0, 300)}`);
    await wm.goto(`${BASE_URL}/projects/${P5.id}`);
    await bodyText(wm);
    check("4f own-Department Project keeps operational controls (Add Activity)", (await wm.getByRole("link", { name: /Add Activity/ }).count()) === 1);
    await wm.goto(`${BASE_URL}/projects/${P1.id}`);
    await wm.getByTestId("project-read-only-badge").waitFor({ timeout: 60000 });
    check("4g granted-only Project stays read-only for the same user", (await wm.getByRole("link", { name: /Add Activity/ }).count()) === 0);
    // Regression (owner acceptance): the header's workspace (CF) must not hide
    // granted records on the default (no ?departmentId=) Project Gantt and the
    // Projects dashboard — the header can never select a grant-only Department.
    // Same URL shape as check 2 (no date range); the Gantt is implementation-
    // based, so P1 (implemented by granted SE) must appear and P6 (Accounting,
    // ungranted, not CF) must not.
    await wm.goto(`${BASE_URL}/projects/gantt`);
    text = await bodyText(wm);
    check("4h Project Gantt (header CF, no Department filter) shows the granted SE Project", text.includes(P1.title) && !text.includes(P6.title), `P1=${text.includes(P1.title)} P6=${text.includes(P6.title)} url=${wm.url()}`);
    check("4i … without any department-access error", !/don.t have access|Access denied/i.test(text));
    await wm.goto(`${BASE_URL}/dashboard?tab=projects`);
    text = await bodyText(wm);
    check("4j Projects dashboard (header CF) includes the granted SE Project", text.includes(P1.title) && !/don.t have access|Access denied/i.test(text), text.slice(0, 300));

    const unexpected = errors.filter((e) => !expectedErrors.some((re) => re.test(e)) && !/\[http 307\]|\[http 404\] \/_next/.test(e));
    check("5a no unexpected console / page errors", unexpected.length === 0, unexpected.slice(0, 8).join(" | ") + " || all: " + errors.filter((e) => e.startsWith("[http")).join(" | "));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["grant audit", () => prisma.projectManagementGrantAuditEvent.deleteMany({ where: { userId: { in: ids.users } } })],
      ["grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["sessions", () => prisma.session.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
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
