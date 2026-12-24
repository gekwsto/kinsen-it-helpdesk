/**
 * Browser verification — Editable Owners for MANUAL Projects and Activities
 * (owner-approved 2026-12-22). Synthetic users/Departments only, removed
 * afterwards.
 *
 *  1. New Project: Owner(s) picker shown, creator preselected; creator
 *     removed + another user selected -> stored as the only Owner.
 *  2. Edit Project: stored Owner preselected; add one -> both stored,
 *     primary kept.
 *  3. New Activity (standalone): optional Owner ("No owner"), eligible user
 *     selected -> stored; ineligible users not offered.
 *  4. Edit Activity: stored Owner preselected; cleared -> null.
 *  5. Owner-only user (no Department, no module permission): sidebar shows
 *     Projects/Activities lists only; All Projects / My Projects / All
 *     Activities / My Activities list the owned records; detail pages load
 *     read-only (no Edit / Add Activity); parent Project of an owned Activity
 *     is masked; forged PATCH -> 403.
 *  6. 390 / 1440: no horizontal page overflow on the four forms; screenshots
 *     of the four Add/Edit forms ($SCREENSHOT_DIR).
 *
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --import tsx scripts/browser-verify-manual-ownership.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { waitForHydrated } from "./browser-readiness";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { join } from "node:path";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, DepartmentRole, MembershipSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.env.SCREENSHOT_DIR || "";
const RUN_ID = Date.now();
const T = `BVMO ${RUN_ID}`;
const PASSWORD = `Mo-${RUN_ID}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function login(browser: Browser, email: string, width = 1440): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height: 1000 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const shot = async (page: Page, name: string, focusTestId?: string) => {
  if (!SHOTS) return;
  if (focusTestId) await page.getByTestId(focusTestId).first().evaluate((el) => el.scrollIntoView({ block: "center" })).catch(() => undefined);
  await page.screenshot({ path: join(SHOTS, name) });
};
const ownersSection = (page: Page) => page.getByTestId("project-owners");
async function ownerCheckbox(page: Page, name: string) {
  const section = ownersSection(page);
  const search = section.locator("input[type=text], input[type=search], input:not([type])").first();
  if (await search.count()) await search.fill(name);
  return section.locator("label", { hasText: name }).locator('input[type="checkbox"]');
}
async function clearOwnerSearch(page: Page) {
  const search = ownersSection(page).locator("input[type=text], input[type=search], input:not([type])").first();
  if (await search.count()) await search.fill("");
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[], taskTypes: [] as string[] };
  const browser = await chromium.launch();
  try {
    const A = await createDepartment({ name: `${T} Alpha`, slug: `bvmo-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Beta`, slug: `bvmo-b-${RUN_ID}` });
    ids.depts.push(A.id, B.id);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const noop = await prisma.customRole.create({ data: { key: `BVMO_NOOP_${RUN_ID}`, name: `${T} noop`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    ids.roles.push(noop.id); ids.roleKeys.push(noop.key);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const mk = async (tag: string, dept: string | null, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvmo-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash, customRoleId } });
      ids.users.push(u.id);
      if (dept) await membershipFixture.create({ data: { userId: u.id, departmentId: dept, role: DepartmentRole.PROJECT_MANAGER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
      return u;
    };
    const creator = await mk("creator", A.id);
    const eligible = await mk("eligible", A.id);
    const outsiderPm = await mk("pm-beta", B.id);
    const owner = await mk("owneronly", null, noop.id);

    const page = await login(browser, creator.email);

    // ═══ 1. New Project ═══
    console.log("\n1. New Project — Owner(s)");
    await page.goto(`${BASE}/projects/new`);
    await ownersSection(page).waitFor({ timeout: 120000 });
    const creatorPre = ownersSection(page).locator("label", { hasText: creator.name! }).locator('input[type="checkbox"]');
    await creatorPre.waitFor({ timeout: 60000 });
    await page.waitForFunction((n) => [...document.querySelectorAll('[data-testid="project-owners"] label')].some((l) => l.textContent?.includes(n) && (l.querySelector("input") as HTMLInputElement)?.checked), creator.name!, { timeout: 30000 }).catch(() => undefined);
    check("1a. Owner(s) picker shown on the manual New Project form, creator preselected", await creatorPre.isChecked());
    await page.fill("#title", `${T} Manual Project`);
    await page.locator("#project-belongs-to").click();
    await page.locator('[role="option"]', { hasText: `${T} Alpha` }).first().click();
    const field = page.getByTestId("project-implemented-by-multiselect");
    await field.and(page.locator('[data-hydrated="true"]')).waitFor({ timeout: 30000 });
    await page.locator("#project-implemented-by").click();
    await field.locator('[data-testid="workspace-option"]', { hasText: `${T} Alpha` }).first().click();
    await page.keyboard.press("Escape");
    const ownerBox = await ownerCheckbox(page, owner.name!);
    await ownerBox.check();
    await clearOwnerSearch(page);
    const creatorBox = await ownerCheckbox(page, creator.name!);
    await creatorBox.uncheck();
    await clearOwnerSearch(page);
    check("1b. Any active user (no membership anywhere) can be selected as Owner", await ownerBox.isChecked());
    await shot(page, "form-new-project-1440.png", "project-owners");
    check("1c. No horizontal page overflow (1440)", (await overflow(page)) <= 1);
    await Promise.all([
      page.waitForURL((u) => /^\/projects\/[a-z0-9]+$/.test(u.pathname) && u.pathname !== "/projects/new", { timeout: 60000 }),
      page.getByRole("button", { name: "Create Project" }).click(),
    ]);
    const pid = new URL(page.url()).pathname.split("/").pop()!;
    ids.projects.push(pid);
    let p = await prisma.project.findUniqueOrThrow({ where: { id: pid }, include: { owners: { select: { id: true } }, members: { select: { id: true } } } });
    check("1d. Saved: owners = [owner-only user], primary = that user, creator removed, not added to Members", p.ownerId === owner.id && p.owners.map((o) => o.id).join() === owner.id && p.members.length === 0, { ownerId: p.ownerId, owners: p.owners });

    // ═══ 2. Edit Project ═══
    console.log("\n2. Edit Project — Owner(s)");
    await page.goto(`${BASE}/projects/${pid}/edit`);
    await ownersSection(page).waitFor({ timeout: 120000 });
    await page.waitForFunction((n) => [...document.querySelectorAll('[data-testid="project-owners"] label')].some((l) => l.textContent?.includes(n) && (l.querySelector("input") as HTMLInputElement)?.checked), owner.name!, { timeout: 60000 }).catch(() => undefined);
    const checkedNow = await ownersSection(page).locator("label").filter({ has: page.locator('input[type="checkbox"]:checked') }).allInnerTexts();
    check("2a. Edit preselects the stored Owner (only)", checkedNow.length === 1 && checkedNow[0].includes(owner.name!), checkedNow);
    const cb = await ownerCheckbox(page, creator.name!);
    await cb.check();
    await clearOwnerSearch(page);
    await shot(page, "form-edit-project-1440.png", "project-owners");
    check("2b. No horizontal page overflow (1440)", (await overflow(page)) <= 1);
    const patchResp = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${pid}`) && r.request().method() === "PATCH", { timeout: 60000 });
    await page.getByRole("button", { name: "Save Changes" }).click();
    const pr = await patchResp;
    p = await prisma.project.findUniqueOrThrow({ where: { id: pid }, include: { owners: { select: { id: true } }, members: { select: { id: true } } } });
    check("2c. Saved: owners = both, primary unchanged (still selected)", pr.status() === 200 && p.ownerId === owner.id && p.owners.map((o) => o.id).sort().join() === [owner.id, creator.id].sort().join(), { status: pr.status(), owners: p.owners });

    // ═══ 2L. Legacy manual Projects: primary ownerId only, empty owners ═══
    console.log("\n2L. Edit Project — legacy Owner (ownerId only, no owners set)");
    const legacyOwner = await mk("legacy-owner", null, noop.id);
    const legacyInactive = await mk("legacy-inactive", null, noop.id);
    await prisma.user.update({ where: { id: legacyInactive.id }, data: { isActive: false } });
    for (const [tag, lo] of [["active", legacyOwner], ["inactive", legacyInactive]] as const) {
      const lp = await fixtureCreateProject(prisma, { data: { title: `${T} Legacy ${tag}`, departmentId: A.id, ownerId: lo.id } }, { workspaces: [A.id] });
      ids.projects.push(lp.id);
      await page.goto(`${BASE}/projects/${lp.id}/edit`);
      await ownersSection(page).waitFor({ timeout: 120000 });
      await page.waitForFunction((n) => [...document.querySelectorAll('[data-testid="project-owners"] label')].some((l) => l.textContent?.includes(n) && (l.querySelector("input") as HTMLInputElement)?.checked), lo.name!, { timeout: 60000 }).catch(() => undefined);
      const legacyChecked = await ownersSection(page).locator("label").filter({ has: page.locator('input[type="checkbox"]:checked') }).allInnerTexts();
      check(`2L-${tag}a. Edit preselects the legacy primary Owner${tag === "inactive" ? " (labelled inactive)" : ""}`, legacyChecked.length === 1 && legacyChecked[0].includes(lo.name!) && (tag === "active" || /inactive/i.test(legacyChecked[0])), legacyChecked);
      await page.fill("#title", `${T} Legacy ${tag} renamed`);
      const lResp = page.waitForResponse((r) => r.url().endsWith(`/api/projects/${lp.id}`) && r.request().method() === "PATCH", { timeout: 60000 });
      await page.getByRole("button", { name: "Save Changes" }).click();
      const lr = await lResp;
      const saved = await prisma.project.findUniqueOrThrow({ where: { id: lp.id }, include: { owners: { select: { id: true } } } });
      check(`2L-${tag}b. Unrelated change saves without reselecting: 200, primary kept, owners persisted = [legacy owner]`, lr.status() === 200 && saved.title === `${T} Legacy ${tag} renamed` && saved.ownerId === lo.id && saved.owners.map((o) => o.id).join() === lo.id, { status: lr.status(), ownerId: saved.ownerId, owners: saved.owners });
    }

    // ═══ 3. New Activity ═══
    console.log("\n3. New Activity — optional Owner");
    await page.goto(`${BASE}/activities/new`);
    await waitForHydrated(page, "#activity-belongs-to");
    await page.fill("#title", `${T} Manual Activity`);
    await page.locator("#activity-belongs-to").click();
    const blField = page.locator("#activity-belongs-to").locator("xpath=..");
    await blField.locator('input[placeholder="Search departments…"]').fill(`${T} Alpha`);
    await blField.getByRole("option", { name: new RegExp(`${T} Alpha`) }).first().click();
    await page.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.locator("#activity-implemented-by").click();
    await page.getByLabel("Search departments").fill(T);
    await page.getByTestId("workspace-option").filter({ hasText: `${T} Alpha` }).first().click();
    await page.keyboard.press("Escape");
    await page.locator("#task-type").click();
    await page.getByRole("option", { name: `${T} type` }).click();
    await page.getByTestId("activity-owner-select").click();
    await page.getByRole("option", { name: eligible.name! }).waitFor({ timeout: 30000 });
    const optTexts = (await page.getByRole("option").allInnerTexts()).map((t) => t.trim());
    check("3a. Owner is optional ('No owner') and lists Activity-assignable users of the selected Implemented by", optTexts.includes("No owner") && optTexts.includes(eligible.name!), optTexts);
    check("3b. Users not assignable there are not offered (owner-only user, Beta PM)", !optTexts.includes(owner.name!) && !optTexts.includes(outsiderPm.name!), optTexts);
    await page.getByRole("option", { name: eligible.name! }).click();
    await shot(page, "form-new-activity-1440.png", "activity-owner-select");
    check("3c. No horizontal page overflow (1440)", (await overflow(page)) <= 1);
    await Promise.all([
      page.waitForURL((u) => /^\/activities\/[a-z0-9]+$/.test(u.pathname) && u.pathname !== "/activities/new", { timeout: 60000 }),
      page.getByRole("button", { name: "Create Activity" }).click(),
    ]);
    const aid = new URL(page.url()).pathname.split("/").pop()!;
    ids.activities.push(aid);
    check("3d. Saved with the selected Owner; no Task Sub Type required", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid } })).ownerId === eligible.id);
    await page.getByTestId("activity-owner").waitFor({ timeout: 60000 });
    check("3e. Activity Details: People section shows the Owner of a standalone Activity", (await page.getByTestId("activity-owner").innerText()).includes(eligible.name!));

    // ═══ 4. Edit Activity ═══
    console.log("\n4. Edit Activity — change / clear Owner");
    await page.goto(`${BASE}/activities/${aid}/edit`);
    await page.getByTestId("activity-owner-select").waitFor({ timeout: 120000 });
    await page.waitForFunction((n) => (document.querySelector('[data-testid="activity-owner-select"]')?.textContent ?? "").includes(n), eligible.name!, { timeout: 30000 });
    check("4a. Edit preselects the stored Owner", (await page.getByTestId("activity-owner-select").innerText()).includes(eligible.name!));
    // An eligible stored Owner is never labelled "(not eligible)" — neither
    // while the eligible list loads nor after it has loaded.
    const ownerTextEarly = await page.getByTestId("activity-owner-select").innerText();
    await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => undefined);
    const ownerTextLoaded = await page.getByTestId("activity-owner-select").innerText();
    check("4a2. Eligible stored Owner is not labelled (not eligible)", !ownerTextEarly.includes("not eligible") && !ownerTextLoaded.includes("not eligible") && ownerTextLoaded.includes(eligible.name!), { ownerTextEarly, ownerTextLoaded });
    await shot(page, "form-edit-activity-1440.png", "activity-owner-select");
    check("4b. No horizontal page overflow (1440)", (await overflow(page)) <= 1);
    await page.getByTestId("activity-owner-select").click();
    await page.getByRole("option", { name: "None" }).click();
    const ar = page.waitForResponse((r) => r.url().endsWith(`/api/activities/${aid}`) && r.request().method() === "PATCH", { timeout: 60000 });
    await page.getByRole("button", { name: "Save Changes" }).click();
    check("4c. Cleared -> saved, ownerId null", (await ar).status() === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid } })).ownerId === null);

    // Responsive (390) for the four forms.
    console.log("\n6. Responsive 390");
    const mobile = await login(browser, creator.email, 390);
    for (const [url, name, ready] of [
      [`/projects/new`, "form-new-project-390.png", "project-owners"],
      [`/projects/${pid}/edit`, "form-edit-project-390.png", "project-owners"],
      [`/activities/new`, "form-new-activity-390.png", "activity-owner-select"],
      [`/activities/${aid}/edit`, "form-edit-activity-390.png", "activity-owner-select"],
    ] as const) {
      await mobile.goto(`${BASE}${url}`);
      await mobile.getByTestId(ready).waitFor({ timeout: 120000 });
      await shot(mobile, name, ready);
      check(`6. ${url}: no horizontal page overflow at 390`, (await overflow(mobile)) <= 1, await overflow(mobile));
    }

    // ═══ 5. Owner-only user ═══
    console.log("\n5. Owner-only user (read-only)");
    const secretParent = await fixtureCreateProject(prisma, { data: { title: `${T} Secret Parent`, departmentId: A.id, ownerId: creator.id, owners: { connect: [{ id: creator.id }] } } }, { workspaces: [A.id] });
    ids.projects.push(secretParent.id);
    const owned = await fixtureCreateActivity(prisma, { data: { title: `${T} Owned Child`, departmentId: A.id, projectId: secretParent.id, ownerId: owner.id } }, { workspaces: [A.id] });
    ids.activities.push(owned.id);
    const sibling = await fixtureCreateActivity(prisma, { data: { title: `${T} Sibling`, departmentId: A.id, projectId: secretParent.id } }, { workspaces: [A.id] });
    ids.activities.push(sibling.id);
    const o = await login(browser, owner.email);
    await o.goto(`${BASE}/dashboard`);
    const nav = o.locator("aside, nav").first();
    await nav.waitFor({ timeout: 60000 });
    // Sections are collapsible — expand Projects and Activities first.
    for (const [sec, child] of [["Projects", "All Projects"], ["Activities", "All Activities"]]) {
      if (!(await o.getByRole("link", { name: child }).first().isVisible().catch(() => false))) {
        await o.getByRole("button", { name: sec, exact: true }).first().click().catch(() => undefined);
        await o.getByRole("link", { name: child }).first().waitFor({ timeout: 10000 }).catch(() => undefined);
      }
    }
    await o.getByRole("link", { name: "My Activities" }).first().waitFor({ timeout: 15000 }).catch(() => undefined);
    const navText = await o.locator("body").innerText();
    check("5a. Sidebar shows All Projects / My Projects / All Activities / My Activities", ["All Projects", "My Projects", "All Activities", "My Activities"].every((t) => navText.includes(t)), navText.slice(0, 600));
    check("5b. ...but no New Project / New Activity / Gantt / Resource Planning", !navText.includes("New Project") && !navText.includes("New Activity") && !navText.includes("Project Gantt") && !navText.includes("Resource Planning"));
    await o.goto(`${BASE}/projects`);
    await o.getByRole("link", { name: `${T} Manual Project`, exact: true }).waitFor({ timeout: 60000 }).catch(() => undefined);
    const projText = await o.locator("main").innerText();
    check("5c. All Projects lists the owned Project only (not the secret parent)", projText.includes(`${T} Manual Project`) && !projText.includes(`${T} Secret Parent`));
    await o.goto(`${BASE}/my-projects`);
    await o.getByText(`${T} Manual Project`).first().waitFor({ timeout: 60000 }).catch(() => undefined);
    check("5d. My Projects lists it", (await o.locator("main").innerText()).includes(`${T} Manual Project`));
    await o.goto(`${BASE}/projects/${pid}`);
    await o.getByText(`${T} Manual Project`).first().waitFor({ timeout: 60000 });
    check("5e. Project detail opens read-only: no Edit link, no Add Activity", (await o.locator(`a[href="/projects/${pid}/edit"]`).count()) === 0 && (await o.getByRole("button", { name: /Add Activity/i }).count()) === 0 && (await o.getByRole("link", { name: /Add Activity/i }).count()) === 0);
    const forged = await o.request.patch(`${BASE}/api/projects/${pid}`, { data: { ownerIds: [owner.id] } });
    check("5f. Forged Owner PATCH by the read-only owner -> 403", forged.status() === 403, forged.status());
    await o.goto(`${BASE}/activities`);
    await o.getByRole("link", { name: `${T} Owned Child`, exact: true }).waitFor({ timeout: 60000 }).catch(() => undefined);
    const actText = await o.locator("main").innerText();
    check("5g. All Activities lists the owned Activity, not its sibling; parent Project title hidden", actText.includes(`${T} Owned Child`) && !actText.includes(`${T} Sibling`) && !actText.includes(`${T} Secret Parent`));
    await o.goto(`${BASE}/my-activities`);
    await o.getByText(`${T} Owned Child`).first().waitFor({ timeout: 60000 }).catch(() => undefined);
    const myText = await o.locator("main").innerText();
    check("5h. My Activities lists the owned Activity (owned, not assigned); parent masked", myText.includes(`${T} Owned Child`) && !myText.includes(`${T} Secret Parent`), myText.slice(0, 600));
    await o.goto(`${BASE}/activities/${owned.id}`);
    await o.getByTestId("activity-owner").waitFor({ timeout: 60000 });
    const detail = await o.locator("main").innerText();
    check("5i. Activity detail opens read-only, Owner shown, parent Project title hidden", detail.includes(`${T} Owned Child`) && !detail.includes(`${T} Secret Parent`) && (await o.locator(`a[href="/activities/${owned.id}/edit"]`).count()) === 0);
    const forgedA = await o.request.patch(`${BASE}/api/activities/${owned.id}`, { data: { title: "hijack" } });
    check("5j. Forged Activity PATCH -> 403", forgedA.status() === 403, forgedA.status());
    const sib = await o.request.get(`${BASE}/api/activities/${sibling.id}`);
    check("5k. Sibling Activity API -> 403/404", [403, 404].includes(sib.status()), sib.status());
    // Read list APIs in a real session (the same endpoints the pickers use).
    const lpApi = await o.request.get(`${BASE}/api/projects?limit=100`);
    const lpIds = ((await lpApi.json().catch(() => ({})))?.projects ?? []).map((p: any) => p.id);
    const laApi = await o.request.get(`${BASE}/api/activities`);
    const laRows: any[] = await laApi.json().catch(() => []);
    const laChild = laRows.find((a) => a.id === owned.id);
    check("5k2. GET /api/projects + /api/activities return the owned records only; parent title masked", lpApi.status() === 200 && lpIds.includes(pid) && !lpIds.includes(secretParent.id) && laApi.status() === 200 && !!laChild && !laRows.some((a) => a.id === sibling.id) && laChild.project?.title !== secretParent.title, { lp: lpApi.status(), lpIds: lpIds.length, la: laApi.status(), parent: laChild?.project });
    // No Gantt / Resource Planning from ownership: the pages send the user away.
    const away: string[] = [];
    for (const path of ["/projects/gantt", "/activities/gantt", "/projects/resource-planning"]) {
      await o.goto(`${BASE}${path}`);
      await o.waitForURL((u) => u.pathname !== path, { timeout: 30000 }).catch(() => undefined);
      away.push(`${path} -> ${new URL(o.url()).pathname}`);
    }
    check("5k3. Project Gantt / Activity Gantt / Resource Planning redirect the owner-only user to /dashboard", away.every((x) => x.endsWith("-> /dashboard")), away);
    // Ownership removed -> gone.
    await prisma.projectActivity.update({ where: { id: owned.id }, data: { ownerId: null } });
    await prisma.project.update({ where: { id: pid }, data: { ownerId: creator.id, owners: { set: [{ id: creator.id }] } } });
    const gone = await o.request.get(`${BASE}/api/activities/${owned.id}`);
    const goneP = await o.request.get(`${BASE}/api/projects/${pid}`);
    check("5l. Ownership removed -> both records 403/404 immediately", [403, 404].includes(gone.status()) && [403, 404].includes(goneP.status()), [gone.status(), goneP.status()]);
    const lpGone = ((await (await o.request.get(`${BASE}/api/projects?limit=100`)).json().catch(() => ({})))?.projects ?? []).map((p: any) => p.id);
    const laGone: any[] = await (await o.request.get(`${BASE}/api/activities`)).json().catch(() => []);
    check("5m. ...and both list APIs no longer return them", !lpGone.includes(pid) && !laGone.some((a) => a.id === owned.id));
    await o.goto(`${BASE}/my-activities`);
    // With no other route in, the page itself is no longer available (the
    // no-access state); either way the formerly owned Activity is gone.
    await o.getByText(/No activities assigned to or owned by you\.|No department access yet/).first().waitFor({ timeout: 60000 }).catch(() => undefined);
    const myActText = await o.locator("main").innerText().catch(() => "");
    check("5n. My Activities no longer shows the formerly owned Activity (no-access / empty state)", !myActText.includes(`${T} Owned Child`) && /No activities assigned to or owned by you\.|No department access yet/.test(myActText), myActText.slice(0, 300));
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [l, fn] of steps) { try { await fn(); } catch (e) { console.warn(`Cleanup ${l} failed:`, e instanceof Error ? e.message : e); } }
    await browser.close();
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Browser verification crashed:", e); process.exit(1); });
