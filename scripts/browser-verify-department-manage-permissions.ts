/**
 * Browser verification — Project & Activity Department management
 * (project.department.manage / activity.department.manage) and Activity
 * creation with any active Department, through the real UI (synthetic data):
 *
 *  1. Project Edit, implementing editor WITHOUT the permission: both
 *     Department selectors read-only with the updated explanation.
 *  2. Project Edit, implementing editor WITH the Department-scoped permission:
 *     both selectors editable ("Department · Company"); a cross-Company
 *     Belongs to + an added Implemented by save through the confirmation
 *     dialog — persisted, no membership created.
 *  3. New Activity (standalone), creator with activity.create in OWN only:
 *     cross-Company Belongs to + Implemented by — persisted.
 *  4. New Activity from a Project: Belongs to defaults to the Project's and
 *     stays editable; an explicit other Department is kept — persisted, the
 *     Project unchanged.
 *  5. Edit Activity (Project Activity), editor WITHOUT the permission:
 *     Belongs to fixed, Implemented by read-only.
 *  6. Edit Activity, editor WITH the permission: both selectors editable;
 *     cross-Company change persisted, Project / business data untouched.
 *  7. Losing access through the change: success message, sent to the list.
 *  8. Combined Project move + Department change in one save: with the
 *     permission the explicit Belongs to is kept (picker defaults to the new
 *     Project's Department until changed); without it the legacy
 *     inherit-the-Project rule and display remain, and a forged combined
 *     request is refused.
 *
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-department-manage-permissions.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { ActivityStatus, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { browserScreenshotDir } from "./browser-artifacts";
import path from "node:path";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVDMP ${RUN_ID}`;
const PASSWORD = `Bvdmp-${RUN_ID}-Pw!`;
const SHOTS = browserScreenshotDir("department-manage-permissions");
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }).catch(() => undefined);

async function session(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await ctx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
  return page;
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[], activities: [] as string[], taskTypes: [] as string[] };
  const browser = await chromium.launch();
  try {
    const coA = await prisma.company.create({ data: { name: `${T} CoA`, normalizedName: normalizeCompanyName(`${T} CoA`) } });
    const coB = await prisma.company.create({ data: { name: `${T} CoB`, normalizedName: normalizeCompanyName(`${T} CoB`) } });
    ids.companies.push(coA.id, coB.id);
    const mkDept = async (tag: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvdmp-${tag.toLowerCase()}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN", coA.id);
    const IMPL = await mkDept("IMPL", coA.id);
    const DEST = await mkDept("DEST", coB.id);
    const DEST2 = await mkDept("DEST2", coB.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);

    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVDMP_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const EDIT = ["project.view", "project.edit", "activity.view", "activity.edit"];
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", EDIT);
    const dEditorM = await mkRole("D_EDITOR_M", "DEPARTMENT", [...EDIT, "project.department.manage", "activity.department.manage"]);
    const dCreator = await mkRole("D_CREATOR", "DEPARTMENT", ["project.view", "activity.view", "activity.create", "activity.edit"]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bvdmp-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId: gNone.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const implEd = await mkUser("implEd"); await member(implEd.id, IMPL.id, dEditor.id);
    const implEdM = await mkUser("implEdM"); await member(implEdM.id, IMPL.id, dEditorM.id);
    const creator = await mkUser("creator"); await member(creator.id, OWN.id, dCreator.id);
    // Movers: edit through IMPL + activity.create in IMPL (the existing right to move into an IMPL Project).
    const dMoverM = await mkRole("D_MOVER_M", "DEPARTMENT", [...EDIT, "activity.create", "activity.department.manage"]);
    const dMover = await mkRole("D_MOVER", "DEPARTMENT", [...EDIT, "activity.create"]);
    const moverM = await mkUser("moverM"); await member(moverM.id, IMPL.id, dMoverM.id);
    const mover = await mkUser("mover"); await member(mover.id, IMPL.id, dMover.id);
    const owner = await mkUser("owner");

    const P = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: OWN.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [IMPL.id] });
    const PC = await fixtureCreateProject(prisma, { data: { title: `${T} Parent`, departmentId: OWN.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [OWN.id, IMPL.id] });
    const PQ = await fixtureCreateProject(prisma, { data: { title: `${T} Destination`, departmentId: IMPL.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [IMPL.id] });
    ids.projects.push(P.id, PC.id, PQ.id);
    const mkActivity = async (tag: string, ws: string[]) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${tag}`, departmentId: OWN.id, projectId: PC.id, status: ActivityStatus.IN_PROGRESS, progress: 50, taskTypeId: taskType.id, ownerId: owner.id, startDate: new Date("2026-12-01"), dueDate: new Date("2026-12-20"), expectedDays: 5 } as any }, { workspaces: ws });
      ids.activities.push(a.id);
      return a;
    };
    const AE = await mkActivity("AE", [IMPL.id]);
    const AL = await mkActivity("AL loses access", [IMPL.id]);
    const AM1 = await mkActivity("AM1 combined", [IMPL.id]);
    const AM2 = await mkActivity("AM2 legacy move", [IMPL.id]);
    const AM3 = await mkActivity("AM3 forged", [IMPL.id]);
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });
    const wsOfProject = async (id: string) => (await prisma.projectImplementationWorkspace.findMany({ where: { projectId: id }, select: { departmentId: true } })).map((w) => w.departmentId).sort().join();
    const wsOfActivity = async (id: string) => (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: id }, select: { departmentId: true } })).map((w) => w.departmentId).sort().join();
    const pickCombo = async (page: Page, field: ReturnType<Page["getByTestId"]>, triggerSelector: string, name: string) => {
      await page.locator(triggerSelector).click();
      await field.locator('input[placeholder="Search departments…"]').fill(name);
      await field.getByRole("option", { name: new RegExp(name) }).first().click();
    };
    const addImplementedBy = async (page: Page, triggerId: string, name: string) => {
      await page.locator(`#${triggerId}`).click();
      await page.getByLabel("Search departments").fill(name);
      await page.getByTestId("workspace-option").filter({ hasText: name }).first().click();
      await page.keyboard.press("Escape");
    };
    const openProjectEdit = async (page: Page, id: string) => {
      await page.goto(`${BASE_URL}/projects/${id}/edit`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("project-workspace-field").waitFor({ timeout: 60000 });
      await page.waitForFunction((t) => (document.querySelector("#title") as HTMLInputElement | null)?.value === t, (await prisma.project.findUniqueOrThrow({ where: { id } })).title, { timeout: 60000 });
      await page.waitForLoadState("networkidle").catch(() => undefined);
    };
    const openActivityEdit = async (page: Page, id: string) => {
      await page.goto(`${BASE_URL}/activities/${id}/edit`, { waitUntil: "domcontentloaded" });
      await page.getByTestId("activity-belongs-to-field").waitFor({ timeout: 60000 });
      await page.waitForFunction((t) => (document.querySelector("#title") as HTMLInputElement | null)?.value === t, (await prisma.projectActivity.findUniqueOrThrow({ where: { id } })).title, { timeout: 60000 });
      await page.waitForLoadState("networkidle").catch(() => undefined);
    };

    // ═══ 1. Project Edit without the permission ═══
    console.log("\n=== 1. Project Edit — implementing editor WITHOUT project.department.manage ===\n");
    const pNo = await session(browser, implEd.email);
    await openProjectEdit(pNo, P.id);
    const bField = pNo.getByTestId("project-workspace-field");
    check("1a. Belongs to read-only", await bField.getByRole("combobox").isDisabled());
    check("1b. Implemented by read-only", await pNo.locator("#project-implemented-by").isDisabled());
    check("1c. explanation mentions the permission to manage project departments", (await bField.innerText()).includes("or the permission to manage project departments") && (await pNo.getByTestId("project-implemented-by-field").innerText()).includes("or the permission to manage project departments"));
    await shot(pNo, "1-project-edit-without-permission");
    await pNo.context().close();

    // ═══ 2. Project Edit with the permission ═══
    console.log("\n=== 2. Project Edit — implementing editor WITH project.department.manage (scoped at IMPL) ===\n");
    const pYes = await session(browser, implEdM.email);
    await openProjectEdit(pYes, P.id);
    const bField2 = pYes.getByTestId("project-workspace-field");
    check("2a. Belongs to editable", await bField2.getByRole("combobox").isEnabled());
    check("2b. Implemented by editable", await pYes.locator("#project-implemented-by").isEnabled());
    check("2c. helper: any active department of any company", (await bField2.innerText()).includes("Any active department of any company can be selected."));
    await pickCombo(pYes, bField2, "#project-belongs-to", DEST.name);
    check("2d. Belongs to shows the cross-Company destination", (await bField2.getByRole("combobox").innerText()).includes(DEST.name));
    await addImplementedBy(pYes, "project-implemented-by", DEST2.name);
    check("2e. Implemented by option labelled Department · Company", (await pYes.getByTestId("project-implemented-by-field").innerText()).includes(coB.name));
    await shot(pYes, "2-project-edit-with-permission");
    await pYes.getByRole("button", { name: "Save Changes" }).click();
    const dialog = pYes.getByTestId("workspace-transfer-dialog");
    await dialog.waitFor({ state: "visible", timeout: 15000 });
    const [patch] = await Promise.all([
      pYes.waitForResponse((r) => r.url().endsWith(`/api/projects/${P.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      dialog.getByRole("button", { name: "Change and save" }).click(),
    ]);
    const pAfter = await prisma.project.findUniqueOrThrow({ where: { id: P.id }, select: { departmentId: true } });
    check("2f. saved (200): Belongs to DEST (other Company), Implemented by IMPL + DEST2 — no destination membership needed", patch.status() === 200 && pAfter.departmentId === DEST.id && (await wsOfProject(P.id)) === [IMPL.id, DEST2.id].sort().join(), `${patch.status()} ${pAfter.departmentId}`);
    await pYes.waitForURL((u) => u.pathname === `/projects/${P.id}`, { timeout: 30000 }).catch(() => undefined);
    check("2g. still has access through Implemented by IMPL → back on the Project", pYes.url().endsWith(`/projects/${P.id}`), pYes.url());

    // ═══ 3./4. New Activity ═══
    console.log("\n=== 3. New Activity (standalone) — creator with activity.create in OWN only ===\n");
    const pc = await session(browser, creator.email);
    await pc.goto(`${BASE_URL}/activities/new`, { waitUntil: "load" });
    await pc.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 60000 });
    const cField = pc.getByTestId("activity-belongs-to-field");
    await pickCombo(pc, cField, "#activity-belongs-to", DEST.name);
    check("3a. Belongs to shows Department · Company", (await pc.locator("#activity-belongs-to").innerText()).includes(`${DEST.name} · ${coB.name}`), await pc.locator("#activity-belongs-to").innerText());
    await pc.fill("#title", `${T} C standalone`);
    await pc.locator("#task-type").click();
    await pc.getByRole("option", { name: `${T} type` }).click();
    await addImplementedBy(pc, "activity-implemented-by", DEST2.name);
    await shot(pc, "3-new-activity-standalone");
    await pc.getByRole("button", { name: /create activity/i }).click();
    await pc.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 }).catch(() => undefined);
    const c1 = await prisma.projectActivity.findFirst({ where: { title: `${T} C standalone` }, select: { id: true, departmentId: true, projectId: true } });
    if (c1) ids.activities.push(c1.id);
    check("3b. created: Belongs to DEST (other Company, no membership), Implemented by DEST2", !!c1 && c1.departmentId === DEST.id && c1.projectId === null && (await wsOfActivity(c1.id)) === DEST2.id, JSON.stringify(c1));

    console.log("\n=== 4. New Activity from a Project ===\n");
    await pc.goto(`${BASE_URL}/activities/new?projectId=${PC.id}`, { waitUntil: "load" });
    await pc.locator('[data-testid="activity-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 60000 });
    await pc.waitForFunction((title) => document.querySelector("#activity-project")?.textContent?.includes(title), PC.title, { timeout: 30000 });
    await pc.waitForFunction((name) => document.querySelector("#activity-belongs-to")?.textContent?.includes(name), OWN.name, { timeout: 30000 }).catch(() => undefined);
    check("4a. Belongs to defaults to the Project's department and stays editable", (await pc.locator("#activity-belongs-to").innerText()).includes(OWN.name) && (await pc.locator("#activity-belongs-to").isEnabled()));
    await pickCombo(pc, pc.getByTestId("activity-belongs-to-field"), "#activity-belongs-to", DEST.name);
    await pc.fill("#title", `${T} C from project`);
    await pc.locator("#task-type").click();
    await pc.getByRole("option", { name: `${T} type` }).click();
    await addImplementedBy(pc, "activity-implemented-by", DEST2.name);
    check("4b. the explicit selection is not overwritten by the Project", (await pc.locator("#activity-belongs-to").innerText()).includes(DEST.name));
    await shot(pc, "4-new-activity-from-project");
    await pc.getByRole("button", { name: /create activity/i }).click();
    await pc.waitForURL((u) => /\/activities\/[a-z0-9]+$/.test(u.pathname) && !u.pathname.endsWith("/activities/new"), { timeout: 30000 }).catch(() => undefined);
    const c2 = await prisma.projectActivity.findFirst({ where: { title: `${T} C from project` }, select: { id: true, departmentId: true, projectId: true } });
    if (c2) ids.activities.push(c2.id);
    check("4c. created under the Project with Belongs to DEST; the Project unchanged", !!c2 && c2.projectId === PC.id && c2.departmentId === DEST.id && (await prisma.project.findUniqueOrThrow({ where: { id: PC.id }, select: { departmentId: true } })).departmentId === OWN.id && (await wsOfProject(PC.id)) === [OWN.id, IMPL.id].sort().join(), JSON.stringify(c2));
    await pc.context().close();

    // ═══ 5. Edit Activity without the permission ═══
    console.log("\n=== 5. Edit Activity — editor WITHOUT activity.department.manage ===\n");
    const aNo = await session(browser, implEd.email);
    await openActivityEdit(aNo, AE.id);
    check("5a. Project Activity: Belongs to fixed (no picker) with the explanation", (await aNo.locator("#activity-belongs-to").count()) === 0 && (await aNo.getByTestId("activity-belongs-to-field").innerText()).includes("requires the permission to manage activity departments"));
    check("5b. Implemented by read-only", await aNo.locator("#activity-implemented-by").isDisabled());
    await shot(aNo, "5-activity-edit-without-permission");
    await aNo.context().close();

    // ═══ 6. Edit Activity with the permission ═══
    console.log("\n=== 6. Edit Activity — editor WITH activity.department.manage (scoped at IMPL) ===\n");
    const aYes = await session(browser, implEdM.email);
    const before = await prisma.projectActivity.findUniqueOrThrow({ where: { id: AE.id }, select: { status: true, progress: true, startDate: true, dueDate: true, expectedDays: true, taskTypeId: true, ownerId: true, projectId: true } });
    await openActivityEdit(aYes, AE.id);
    check("6a. Belongs to picker editable", await aYes.locator("#activity-belongs-to").isEnabled());
    check("6b. Implemented by editable", await aYes.locator("#activity-implemented-by").isEnabled());
    await pickCombo(aYes, aYes.getByTestId("activity-belongs-to-field"), "#activity-belongs-to", DEST.name);
    await addImplementedBy(aYes, "activity-implemented-by", DEST2.name);
    await shot(aYes, "6-activity-edit-with-permission");
    const [aPatch] = await Promise.all([
      aYes.waitForResponse((r) => r.url().endsWith(`/api/activities/${AE.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      aYes.getByRole("button", { name: /save/i }).first().click(),
    ]);
    const after = await prisma.projectActivity.findUniqueOrThrow({ where: { id: AE.id }, select: { departmentId: true, status: true, progress: true, startDate: true, dueDate: true, expectedDays: true, taskTypeId: true, ownerId: true, projectId: true } });
    check("6c. saved: Belongs to DEST, Implemented by IMPL + DEST2", aPatch.status() === 200 && after.departmentId === DEST.id && (await wsOfActivity(AE.id)) === [IMPL.id, DEST2.id].sort().join(), `${aPatch.status()} ${after.departmentId}`);
    const { departmentId: _d, ...afterRest } = after;
    check("6d. business data and Project link unchanged", JSON.stringify(afterRest) === JSON.stringify(before), `${JSON.stringify(before)} → ${JSON.stringify(afterRest)}`);
    check("6e. parent Project unchanged", (await prisma.project.findUniqueOrThrow({ where: { id: PC.id }, select: { departmentId: true } })).departmentId === OWN.id && (await wsOfProject(PC.id)) === [OWN.id, IMPL.id].sort().join());

    // ═══ 7. Losing access through the change ═══
    console.log("\n=== 7. Losing access through the Department change ===\n");
    await openActivityEdit(aYes, AL.id);
    await pickCombo(aYes, aYes.getByTestId("activity-belongs-to-field"), "#activity-belongs-to", DEST.name);
    await addImplementedBy(aYes, "activity-implemented-by", DEST2.name);
    // Remove IMPL (the user's only access path).
    await aYes.getByTestId("activity-implemented-by-field").getByRole("button", { name: new RegExp(`^Remove .*${IMPL.name}`) }).first().click();
    const [lPatch] = await Promise.all([
      aYes.waitForResponse((r) => r.url().endsWith(`/api/activities/${AL.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      aYes.getByRole("button", { name: /save/i }).first().click(),
    ]);
    await aYes.waitForURL((u) => u.pathname === "/activities", { timeout: 30000 }).catch(() => undefined);
    const toastText = await aYes.getByText("You no longer have access to this activity").first().innerText({ timeout: 10000 }).catch(() => "");
    check("7a. saved (200), persisted DEST / DEST2 only", lPatch.status() === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: AL.id }, select: { departmentId: true } })).departmentId === DEST.id && (await wsOfActivity(AL.id)) === DEST2.id, String(lPatch.status()));
    check("7b. graceful: sent to the Activities list with an explanatory success message", new URL(aYes.url()).pathname === "/activities" && toastText.length > 0, `${aYes.url()} "${toastText}"`);
    await shot(aYes, "7-access-lost");
    await aYes.context().close();

    // ═══ 8. Combined Project move + Department change ═══
    console.log("\n=== 8. Combined Project move + Department change in one save ===\n");
    const chooseProject = async (page: Page, title: string) => {
      await page.locator("#activity-project").click();
      await page.getByRole("option", { name: title, exact: true }).click();
    };
    const mM = await session(browser, moverM.email);
    await openActivityEdit(mM, AM1.id);
    await chooseProject(mM, PQ.title);
    await mM.waitForFunction((name) => document.querySelector("#activity-belongs-to")?.textContent?.includes(name), IMPL.name, { timeout: 30000 }).catch(() => undefined);
    check("8a. with the permission: after choosing another Project the Belongs to picker stays editable, defaulting to the new Project's Department", (await mM.locator("#activity-belongs-to").isEnabled()) && (await mM.locator("#activity-belongs-to").innerText()).includes(IMPL.name), await mM.locator("#activity-belongs-to").innerText().catch(() => "(none)"));
    await pickCombo(mM, mM.getByTestId("activity-belongs-to-field"), "#activity-belongs-to", DEST.name);
    await addImplementedBy(mM, "activity-implemented-by", DEST2.name);
    await shot(mM, "8-combined-move-with-permission");
    const [mPatch] = await Promise.all([
      mM.waitForResponse((r) => r.url().endsWith(`/api/activities/${AM1.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      mM.getByRole("button", { name: /save/i }).first().click(),
    ]);
    const am1 = await prisma.projectActivity.findUniqueOrThrow({ where: { id: AM1.id }, select: { projectId: true, departmentId: true } });
    check("8b. one save: moved to the new Project, explicit cross-Company Belongs to kept (not the Project's), Implemented by updated", mPatch.status() === 200 && am1.projectId === PQ.id && am1.departmentId === DEST.id && (await wsOfActivity(AM1.id)) === [IMPL.id, DEST2.id].sort().join(), `${mPatch.status()} ${JSON.stringify(am1)}`);
    check("8c. both Projects unchanged", (await prisma.project.findUniqueOrThrow({ where: { id: PQ.id }, select: { departmentId: true } })).departmentId === IMPL.id && (await wsOfProject(PQ.id)) === IMPL.id && (await prisma.project.findUniqueOrThrow({ where: { id: PC.id }, select: { departmentId: true } })).departmentId === OWN.id);
    await mM.context().close();

    const mL = await session(browser, mover.email);
    await openActivityEdit(mL, AM2.id);
    await chooseProject(mL, PQ.title);
    await mL.getByTestId("activity-belongs-to-fixed").waitFor({ timeout: 30000 }).catch(() => undefined);
    check("8d. without the permission: Belongs to stays a fixed display, inherited from the selected Project", (await mL.locator("#activity-belongs-to").count()) === 0 && (await mL.getByTestId("activity-belongs-to-field").innerText()).includes("inherited from the selected project"));
    const [lPatch2] = await Promise.all([
      mL.waitForResponse((r) => r.url().endsWith(`/api/activities/${AM2.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      mL.getByRole("button", { name: /save/i }).first().click(),
    ]);
    const am2 = await prisma.projectActivity.findUniqueOrThrow({ where: { id: AM2.id }, select: { projectId: true, departmentId: true } });
    check("8e. legacy move unchanged: moved, Belongs to inherited from the destination Project", lPatch2.status() === 200 && am2.projectId === PQ.id && am2.departmentId === IMPL.id, `${lPatch2.status()} ${JSON.stringify(am2)}`);
    const am3Before = JSON.stringify(await prisma.projectActivity.findUniqueOrThrow({ where: { id: AM3.id }, select: { projectId: true, departmentId: true, title: true } }));
    const forged = await mL.request.patch(`${BASE_URL}/api/activities/${AM3.id}`, { data: { title: `${T} AM3 forged`, projectId: PQ.id, departmentId: DEST.id } });
    check("8f. forged combined request without the permission refused, nothing persisted", forged.status() === 400 && JSON.stringify(await prisma.projectActivity.findUniqueOrThrow({ where: { id: AM3.id }, select: { projectId: true, departmentId: true, title: true } })) === am3Before, String(forged.status()));
    await mL.context().close();

    check("X1 no membership created by any operation", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    await browser.close().catch(() => undefined);
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { contains: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["sessions", () => (prisma as any).session?.deleteMany?.({ where: { userId: { in: ids.users } } }) ?? Promise.resolve()],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.error(`Cleanup step "${label}" failed:`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } })) + (await prisma.projectActivity.count({ where: { title: { contains: T } } }));
    check("Cleanup: no fixture Department / user / Project / Activity left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
