/**
 * Real browser verification (Playwright, against a running server) of the
 * owner-approved Project-linked Activity creation rule: Project access +
 * activity.create in ANY authorized scope — no longer activity.create in the
 * Project's own Department.
 *
 *  A. Project page → Add Activity → New Activity form, for a user whose
 *     activity.create is only in another Department (other Company too)
 *     and whose Project access comes from the Project's Audience, with the
 *     header set to yet another Department. Belongs To = Project's
 *     Department; Implemented By = the chosen Department.
 *  B. Ticket → Link Project / Activity → New: enabled although the user
 *     lacks activity.create in the ticket's Department; Project-required mode
 *     (no "No project"); creates the Project-linked Activity.
 *  C. Denials through the real API with a real session: no activity.create
 *     → 403 forbidden_activity_create; no Project access → 403
 *     forbidden_project. Mobile + dark rendering; no console errors.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-project-activity-cross-department.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/project-activity-cross-department/ — scripts/browser-artifacts.ts).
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
import { fixtureCreateProject } from "./workspace-test-fixture";
import { waitForHydrated } from "./browser-readiness";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const SHOTS = browserScreenshotDir("project-activity-cross-department");
const PASSWORD = "BvPacdPass123!";
const RUN_ID = Date.now();
const T = `BVPACD ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
function capture(page: Page, errors: string[]) {
  page.on("console", (m: ConsoleMessage) => { if (m.type() === "error") errors.push(`[console] ${m.text()}`); });
  page.on("pageerror", (e) => errors.push(`[pageerror] ${e.message}`));
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`[http ${r.status()}] ${new URL(r.url()).pathname}${new URL(r.url()).search}`); });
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
const MS = "activity-implemented-by";
async function pickImplementedBy(page: Page, label: string) {
  await page.locator(`[data-testid="${MS}-multiselect"][data-hydrated="true"]`).waitFor({ timeout: 120000 });
  await page.locator(`#${MS}`).click();
  await page.getByLabel("Search departments").fill(T);
  await page.getByTestId("workspace-option").filter({ hasText: label }).first().click();
  await page.keyboard.press("Escape");
}
async function pickTaskType(page: Page, name: string) {
  await page.locator("#task-type").click();
  await page.getByRole("option", { name }).click();
}
const wsOf = async (activityId: string) => (await prisma.activityImplementationWorkspace.findMany({ where: { activityId }, select: { departmentId: true } })).map((w) => w.departmentId).sort();

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], taskTypes: [] as string[], roles: [] as string[], roleKeys: [] as string[], tickets: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  try {
    // ── Fixtures ──
    const coA = await prisma.company.create({ data: { name: `${T} Co A`, normalizedName: normalizeCompanyName(`${T} Co A`) } });
    const coB = await prisma.company.create({ data: { name: `${T} Co B`, normalizedName: normalizeCompanyName(`${T} Co B`) } });
    ids.companies.push(coA.id, coB.id);
    const P = await createDepartment({ name: `${T} Project Dept`, slug: `bvpacd-p-${RUN_ID}`, companyId: coA.id });
    const D2 = await createDepartment({ name: `${T} Dept Two`, slug: `bvpacd-d2-${RUN_ID}`, companyId: coA.id });
    const DB = await createDepartment({ name: `${T} Dept B`, slug: `bvpacd-db-${RUN_ID}`, companyId: coB.id });
    ids.depts.push(P.id, D2.id, DB.id);
    const lbl = { D2: `${T} Dept Two · ${T} Co A`, DB: `${T} Dept B · ${T} Co B` };
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPACD_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const roleCreateView = await mkRole("CV", "DEPARTMENT", ["activity.create", "activity.view"]);
    const roleView = await mkRole("V", "DEPARTMENT", ["project.view", "activity.view"]);
    const roleActView = await mkRole("AV", "DEPARTMENT", ["activity.view"]);
    const roleCreate = await mkRole("C", "DEPARTMENT", ["activity.create"]);
    const globalLink = await mkRole("GLINK", "GLOBAL", ["ticket.create", "ticket.view", "ticket.linkProjectActivity"]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvpacd-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string, isPrimary = false) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isActive: true, isPrimary } });
    const admin = await prisma.user.create({ data: { email: `bvpacd-admin-${RUN_ID}@kinsen.gr`, name: `${T} admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    ids.users.push(admin.id);
    // A: activity.create only in DB (Company B); activity.view in D2; header = D2; Audience access.
    const cross = await mkUser("cross");
    await member(cross.id, DB.id, roleCreateView.id, true);
    await member(cross.id, D2.id, roleActView.id);
    // B: ticket user — project.view in the ticket's Department P, activity.create only in D2.
    const ticketUser = await mkUser("ticket", globalLink.id);
    await member(ticketUser.id, P.id, roleView.id, true);
    await member(ticketUser.id, D2.id, roleCreate.id);
    // C: denials.
    const noCreate = await mkUser("nocreate"); await member(noCreate.id, D2.id, roleView.id, true);
    const noAccess = await mkUser("noaccess"); await member(noAccess.id, D2.id, roleCreate.id, true);

    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: P.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, audience: { connect: [{ id: cross.id }, { id: noCreate.id }] } } }, { workspaces: [P.id] });
    ids.projects.push(project.id);
    const projectBefore = JSON.stringify(await prisma.project.findUniqueOrThrow({ where: { id: project.id }, select: { departmentId: true, ownerId: true, implementationWorkspaces: { select: { departmentId: true } } } }));

    // ══════════ A. Project page → Add Activity ══════════
    console.log("\n=== A. Cross-Department / cross-Company creation from the Project page ===\n");
    const page = await login(browser, cross.email, { activeDepartmentId: D2.id });
    capture(page, errors);
    await page.goto(`${BASE_URL}/projects/${project.id}`);
    const add = page.getByRole("link", { name: "Add Activity" });
    await add.waitFor({ timeout: 60000 });
    check("A1. Project page (Audience access, other Department & Company) shows Add Activity", await add.isVisible());
    await page.screenshot({ path: path.join(SHOTS, "A-project-page.png"), fullPage: true });
    await Promise.all([page.waitForURL((u) => u.pathname === "/activities/new", { timeout: 60000 }), add.click()]);
    await waitForHydrated(page, "#title", 120000);
    await page.waitForFunction((t) => (document.querySelector("#activity-project")?.textContent ?? "").includes(t), `${T} Project`, { timeout: 60000 });
    check("A2. New Activity form opens with the Project preselected (header = D2, no redirect)", new URL(page.url()).searchParams.get("projectId") === project.id);
    check("A3. Belongs To shows the Project's Department", (await page.locator("#activity-belongs-to").innerText()).includes(`${T} Project Dept`), await page.locator("#activity-belongs-to").innerText());
    await page.fill("#title", `${T} Cross`);
    await pickImplementedBy(page, lbl.DB);
    await pickTaskType(page, `${T} type`);
    await page.screenshot({ path: path.join(SHOTS, "A-form-filled.png"), fullPage: true });
    const resp = page.waitForResponse((r) => r.url().endsWith("/api/activities") && r.request().method() === "POST", { timeout: 60000 });
    await page.getByRole("button", { name: "Create Activity" }).click();
    const r = await resp;
    check("A4. POST /api/activities → 201", r.status() === 201, `${r.status()} ${await r.text().catch(() => "")}`);
    const createdId: string | undefined = r.status() === 201 ? (await r.json()).id : undefined;
    if (createdId) {
      ids.activities.push(createdId);
      await page.waitForURL((u) => u.pathname === `/activities/${createdId}`, { timeout: 60000 });
      const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id: createdId } });
      check("A5. Belongs To = Project's Department P; linked to the Project", a.departmentId === P.id && a.projectId === project.id);
      check("A6. Implemented By = DB (other Company), independent of Belongs To", JSON.stringify(await wsOf(createdId)) === JSON.stringify([DB.id]));
      check("A7. the creator lands on the Activity page (visible through activity.view in the implementing DB)", await page.getByText(`${T} Cross`).first().isVisible());
      await page.screenshot({ path: path.join(SHOTS, "A-created.png"), fullPage: true });
    }
    check("A8. Project unchanged", JSON.stringify(await prisma.project.findUniqueOrThrow({ where: { id: project.id }, select: { departmentId: true, ownerId: true, implementationWorkspaces: { select: { departmentId: true } } } })) === projectBefore);
    await page.context().close();

    // ══════════ B. Ticket inline New Activity ══════════
    console.log("\n=== B. Ticket → Link Project / Activity → New (Project-required) ===\n");
    const status = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: P.id, isDefault: true, systemKey: null } });
    const ticket = await prisma.ticket.create({ data: { title: `${T} Ticket`, description: "d", requesterId: ticketUser.id, departmentId: P.id, statusId: status.id } });
    ids.tickets.push(ticket.id);
    const tp = await login(browser, ticketUser.email);
    capture(tp, errors);
    await tp.goto(`${BASE_URL}/tickets/${ticket.id}`);
    const linkBtn = tp.getByRole("button", { name: "Link Project / Activity" });
    await linkBtn.waitFor({ timeout: 60000 });
    await waitForHydrated(tp, "main button", 60000);
    await linkBtn.click();
    const linkDialog = tp.getByRole("dialog");
    await linkDialog.waitFor();
    const newButtons = linkDialog.getByRole("button", { name: "New" });
    const activityNew = newButtons.last();
    check("B1. inline New (Activity) enabled without activity.create in the ticket's Department", await activityNew.isEnabled());
    await tp.screenshot({ path: path.join(SHOTS, "B-link-dialog.png") });
    await activityNew.click();
    const actDialog = tp.getByRole("dialog").filter({ hasText: "New Activity" });
    await actDialog.waitFor({ timeout: 30000 });
    await waitForHydrated(tp, "#title", 60000);
    check("B2. Project field is required (label 'Project', not '(optional)')", (await actDialog.locator('label[for="activity-project"]').innerText()).trim() === "Project");
    await actDialog.locator("#activity-project").click();
    // Phase D: each Project option is "<title>\n<Department · Company>" — compare the title line.
    const opts = (await tp.getByRole("option").allInnerTexts()).map((x) => x.trim());
    const optTitles = opts.map((x) => x.split("\n")[0].trim());
    check(
      "B3. no 'No project' option; the Project is offered (with its Department · Company label)",
      !optTitles.some((x) => x.startsWith("No project")) && optTitles.includes(`${T} Project`) && opts.some((x) => x.startsWith(`${T} Project\n`) && x.includes(" · ")),
      JSON.stringify(opts)
    );
    await tp.getByRole("option", { name: `${T} Project` }).click();
    await tp.fill("#title", `${T} From Ticket`);
    await pickImplementedBy(tp, lbl.D2);
    await pickTaskType(tp, `${T} type`);
    await tp.screenshot({ path: path.join(SHOTS, "B-inline-form.png") });
    const tr = tp.waitForResponse((x) => x.url().endsWith("/api/activities") && x.request().method() === "POST", { timeout: 60000 });
    await actDialog.getByRole("button", { name: "Create Activity" }).click();
    const tres = await tr;
    check("B4. inline Project-linked create → 201", tres.status() === 201, `${tres.status()} ${await tres.text().catch(() => "")}`);
    if (tres.status() === 201) {
      const id = (await tres.json()).id as string;
      ids.activities.push(id);
      const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id } });
      check("B5. Belongs To P, linked to the Project, Implemented By D2", a.departmentId === P.id && a.projectId === project.id && JSON.stringify(await wsOf(id)) === JSON.stringify([D2.id]));
    }
    // Owner-approved (Department management round): activity.create held anywhere allows ANY active Belongs To for a standalone Activity too.
    const sa = await tp.request.post(`${BASE_URL}/api/activities`, { data: { title: `${T} standalone`, taskTypeId: taskType.id, departmentId: P.id, implementationWorkspaces: [{ departmentId: D2.id }] } });
    const sab = await sa.json().catch(() => ({}));
    if (sab?.id) ids.activities.push(sab.id);
    check("B6. standalone in P with the same session (activity.create held in D2 only) → 201, Belongs To P", sa.status() === 201 && sab.departmentId === P.id, String(sa.status()));
    await tp.context().close();

    // ══════════ C. Denials via real sessions ══════════
    console.log("\n=== C. Denials ===\n");
    const nc = await login(browser, noCreate.email);
    const ncr = await nc.request.post(`${BASE_URL}/api/activities`, { data: { title: `${T} nocreate`, taskTypeId: taskType.id, projectId: project.id, implementationWorkspaces: [{ departmentId: D2.id }] } });
    const ncb = await ncr.json().catch(() => ({}));
    check("C1. Project access, no activity.create → 403 forbidden_activity_create", ncr.status() === 403 && ncb.code === "forbidden_activity_create", `${ncr.status()} ${JSON.stringify(ncb)}`);
    await nc.context().close();
    const na = await login(browser, noAccess.email, { activeDepartmentId: P.id });
    const nar = await na.request.post(`${BASE_URL}/api/activities`, { data: { title: `${T} noaccess`, taskTypeId: taskType.id, projectId: project.id, departmentId: P.id, implementationWorkspaces: [{ departmentId: D2.id }] } });
    const nab = await nar.json().catch(() => ({}));
    check("C2. activity.create but no Project access (header + body forged to P) → 403 forbidden_project", nar.status() === 403 && nab.code === "forbidden_project", `${nar.status()} ${JSON.stringify(nab)}`);
    check("C3. nothing created by the refused requests", (await prisma.projectActivity.count({ where: { title: { in: [`${T} nocreate`, `${T} noaccess`] } } })) === 0);
    await na.context().close();

    // ══════════ D. Mobile + dark ══════════
    console.log("\n=== D. Mobile / dark ===\n");
    const m = await login(browser, cross.email, { viewport: { width: 390, height: 844 }, colorScheme: "dark", activeDepartmentId: D2.id });
    capture(m, errors);
    await m.goto(`${BASE_URL}/activities/new?projectId=${project.id}`);
    await waitForHydrated(m, "#title", 120000);
    await m.waitForFunction((t) => (document.querySelector("#activity-project")?.textContent ?? "").includes(t), `${T} Project`, { timeout: 60000 });
    const overflow = await m.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    check("D1. mobile dark: form renders with the Project preselected, no horizontal overflow", Number(overflow) <= 1, String(overflow));
    await m.screenshot({ path: path.join(SHOTS, "D-mobile-dark.png"), fullPage: true });
    await m.context().close();

    check("E1. no unexpected browser console errors", errors.length === 0, errors.join(" | "));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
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
