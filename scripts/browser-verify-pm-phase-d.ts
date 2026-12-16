/**
 * Real browser verification (Playwright, against a running server) of
 * Project Management Phase D:
 *
 *  1. Creator navigation — a creator WITHOUT view permission submits
 *     /activities/new and is taken to the readable Project (never to an
 *     inaccessible Activity page), with an explanatory toast; a creator WITH
 *     activity.view elsewhere lands on the Activity, read-only.
 *  2. Project selector — searchable, lists Audience / implementing /
 *     request-origin Owner Projects with "Department · Company" labels,
 *     excludes Projects reachable only through a visibility grant.
 *  3. Dependency privacy — a grant viewer sees "Restricted activity" (no
 *     link, no hidden title) for an unauthorized endpoint.
 *  4. Gantt beyond 150 rows — the last row is reachable by scrolling.
 *  Desktop / mobile; light / dark; no unexpected console errors.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-pm-phase-d.ts
 * Screenshots: $SCREENSHOT_DIR (default: reports/browser/screenshots/pm-phase-d/ — scripts/browser-artifacts.ts).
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
const SHOTS = browserScreenshotDir("pm-phase-d");
const PASSWORD = "BvPmdPass123!";
const RUN_ID = Date.now();
const T = `BVPMD ${RUN_ID}`;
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
async function login(browser: Browser, email: string, errors: string[], opts: { colorScheme?: "light" | "dark"; viewport?: { width: number; height: number }; activeDepartmentId?: string } = {}): Promise<Page> {
  const ctx = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 1000 }, colorScheme: opts.colorScheme ?? "light" });
  if (opts.activeDepartmentId) await ctx.addCookies([{ name: "active_department_id", value: opts.activeDepartmentId, url: BASE_URL }]);
  const page = await ctx.newPage();
  capture(page, errors);
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await page.waitForLoadState("load");
  return page;
}
const bodyText = async (page: Page) => {
  await page.waitForFunction(() => {
    const main = document.querySelector("main");
    return !!main && main.innerText.trim().length > 0 && main.querySelectorAll(".animate-pulse").length === 0;
  }, undefined, { timeout: 90000 }).catch(() => {});
  return (await page.locator("main").innerText().catch(() => "")) || (await page.locator("body").innerText());
};
async function pickMulti(page: Page, id: string, name: string) {
  await page.locator(`[data-testid="${id}-multiselect"][data-hydrated="true"]`).waitFor({ timeout: 30000 });
  await page.locator(`#${id}`).click();
  await page.getByTestId("workspace-option").filter({ hasText: name }).first().click();
  await page.keyboard.press("Escape");
  if (await page.getByTestId("workspace-option").first().isVisible().catch(() => false)) await page.locator(`#${id}`).click();
}
/** Opens the Project picker and returns the option texts (after an optional search). */
async function projectOptions(page: Page, query?: string): Promise<string[]> {
  await waitForHydrated(page, "#activity-project");
  const field = page.getByTestId("activity-project-picker");
  if (!(await field.locator('input[placeholder="Search projects…"]').isVisible().catch(() => false))) await page.locator("#activity-project").click();
  if (query !== undefined) await field.locator('input[placeholder="Search projects…"]').fill(query);
  await page.waitForFunction(() => !document.querySelector('[data-testid="activity-project-picker"]')?.textContent?.includes("Loading projects"), undefined, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(600); // remote search debounce
  return (await field.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim());
}
async function pickProject(page: Page, title: string) {
  const opts = await projectOptions(page, title);
  const field = page.getByTestId("activity-project-picker");
  await field.getByRole("option").filter({ hasText: title }).first().click();
  return opts;
}
async function fillActivity(page: Page, title: string, implName: string, taskTypeName: string) {
  await page.fill("#title", title);
  await pickMulti(page, "activity-implemented-by", implName);
  await page.locator("#task-type").click();
  await page.getByRole("option", { name: taskTypeName, exact: true }).click();
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[], taskTypes: [] as string[] };
  const browser = await chromium.launch();
  const errors: string[] = [];
  // 403s the UI itself is expected to trigger: none for these flows.
  const expectedErrors: RegExp[] = [];
  try {
    // ── Fixtures ──
    const coA = await prisma.company.create({ data: { name: `${T} Co A`, normalizedName: normalizeCompanyName(`${T} Co A`) } });
    const coB = await prisma.company.create({ data: { name: `${T} Co B`, normalizedName: normalizeCompanyName(`${T} Co B`) } });
    ids.companies.push(coA.id, coB.id);
    const mkDept = async (name: string, slug: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${name}`, slug: `bvpmd-${slug}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const DA = await mkDept("Dept A", "a", coA.id);
    const DB = await mkDept("Dept B", "b", coA.id);
    const DC = await mkDept("Dept C", "c", coB.id);
    const DG = await mkDept("Gantt", "g", coA.id);
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPMD_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const VIS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
    const gTicketOnly = await mkRole("GTICKET", "GLOBAL", ["ticket.view"]);
    const gVis = await mkRole("GVIS", "GLOBAL", [...VIS, "gantt.view"]);
    const dCreateNoView = await mkRole("CREATE_NOVIEW", "DEPARTMENT", ["project.view", "activity.create"]);
    const dActView = await mkRole("ACTVIEW", "DEPARTMENT", ["activity.view"]);
    const dCreator = await mkRole("CREATOR", "DEPARTMENT", ["project.view", "activity.view", "activity.create"]);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvpmd-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id); return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string) => membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isActive: true, isPrimary: false } });
    const admin = await mkUser("admin", Role.ADMIN);
    const creatorNoView = await mkUser("creatornoview", Role.USER, gTicketOnly.id); await member(creatorNoView.id, DB.id, dCreateNoView.id);
    const creatorWithView = await mkUser("creatorview", Role.USER, gTicketOnly.id); await member(creatorWithView.id, DB.id, dCreateNoView.id); await member(creatorWithView.id, DC.id, dActView.id);
    const selU = await mkUser("selector", Role.USER, gVis.id); await member(selU.id, DB.id, dCreator.id);
    const gv = await mkUser("grantviewer", Role.USER, gVis.id);
    const taskType = await prisma.taskType.create({ data: { name: `${T} type` } });
    ids.taskTypes.push(taskType.id);

    const proj = async (tag: string, belongs: string, impl: string[], extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${tag}`, departmentId: belongs, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, startDate: new Date("2027-01-01"), endDate: new Date("2027-01-31"), ...extra } as any }, { workspaces: impl });
      ids.projects.push(p.id); return p;
    };
    const act = async (tag: string, projectId: string | null, belongs: string, impl: string[], extra: Record<string, unknown> = {}) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} ${tag}`, projectId, departmentId: belongs, taskTypeId: taskType.id, startDate: new Date("2027-01-04"), dueDate: new Date("2027-01-08"), expectedStartDate: new Date("2027-01-04"), expectedFinishDate: new Date("2027-01-08"), ...extra } as any }, { workspaces: impl });
      ids.activities.push(a.id); return a;
    };
    const PB = await proj("PB own", DB.id, [DB.id]);
    const PA = await proj("PA grant only", DA.id, [DA.id]);
    const PImpl = await proj("PImpl implemented by B", DA.id, [DB.id]);
    const PAud = await proj("PAud audience B", DA.id, [DA.id], { audienceDepartments: { connect: [{ id: DB.id }] } });
    const pr = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: DA.id } });
    ids.requests.push(pr.id);
    const POwner = await proj("POwner request origin", DA.id, [DA.id], { projectRequestId: pr.id, owners: { connect: [{ id: selU.id }] } });
    const PC = await proj("PC other company", DC.id, [DC.id]);
    const AV = await act("AV visible", PA.id, DA.id, [DA.id]);
    const BH = await act("BH HIDDEN-SECRET", PB.id, DB.id, [DB.id]);
    for (const [pid, ws] of [[PB.id, [DB.id]], [PA.id, [DA.id]], [PImpl.id, [DB.id]], [PAud.id, [DA.id]], [POwner.id, [DA.id]], [PC.id, [DC.id]]] as [string, string[]][]) {
      await prisma.projectImplementationWorkspace.deleteMany({ where: { projectId: pid, departmentId: { notIn: ws } } });
    }
    await prisma.activityDependency.create({ data: { predecessorId: AV.id, successorId: BH.id, type: "FINISH_TO_START", createdById: admin.id } });
    const grant = async (userId: string, departmentId: string) =>
      prisma.projectManagementDepartmentGrant.create({ data: { userId, departmentId, viewProjectsBelongsTo: true, viewProjectsImplementedBy: true, viewActivitiesBelongsTo: true, viewActivitiesImplementedBy: true } });
    await grant(selU.id, DA.id);
    await grant(gv.id, DA.id);
    // Gantt > 150 rows.
    const N = 160;
    const PG = await proj("PG gantt", DG.id, [DG.id]);
    for (let i = 0; i < N; i++) {
      const day = new Date(Date.UTC(2027, 0, 1 + (i % 25)));
      const a = await fixtureCreateActivity(prisma, { data: { title: `${T} G row ${String(i).padStart(3, "0")}`, projectId: PG.id, departmentId: DG.id, taskTypeId: taskType.id, expectedStartDate: day, expectedFinishDate: day, startDate: day, dueDate: day } as any, select: { id: true } }, { workspaces: [DG.id] });
      ids.activities.push(a.id);
    }

    // ── 1. Creator navigation ──
    console.log("\n1. Creator navigation");
    {
      const page = await login(browser, creatorNoView.email, errors);
      await page.goto(`${BASE_URL}/activities/new`);
      await waitForHydrated(page, "#title");
      await pickProject(page, PB.title);
      await fillActivity(page, `${T} created without view`, DA.name, taskType.name);
      await page.getByRole("button", { name: "Create Activity" }).click();
      await page.waitForURL((u) => u.pathname === `/projects/${PB.id}`, { timeout: 60000 }).catch(() => {});
      check("1a creator WITHOUT view permission is taken to the readable Project, never the Activity", new URL(page.url()).pathname === `/projects/${PB.id}`, page.url());
      const toast = await page.locator("[data-sonner-toast]").allInnerTexts().catch(() => []);
      check("1b ...with a toast explaining why", toast.join(" ").includes("don't have permission to view it"), JSON.stringify(toast));
      const created = await prisma.projectActivity.findFirst({ where: { title: `${T} created without view` }, select: { id: true, createdById: true, ownerId: true, assignedUsers: { select: { id: true } } } });
      if (created) ids.activities.push(created.id);
      check("1c the Activity exists, created by the user, who is NOT Owner/assignee", !!created && created.createdById === creatorNoView.id && created.ownerId !== creatorNoView.id && !created.assignedUsers.some((u) => u.id === creatorNoView.id));
      await page.screenshot({ path: path.join(SHOTS, "1-creator-no-view-redirect.png") });
      await page.context().close();

      const page2 = await login(browser, creatorWithView.email, errors);
      await page2.goto(`${BASE_URL}/activities/new`);
      await waitForHydrated(page2, "#title");
      await pickProject(page2, PB.title);
      await fillActivity(page2, `${T} created with view`, DA.name, taskType.name);
      await page2.getByRole("button", { name: "Create Activity" }).click();
      await page2.waitForURL((u) => /^\/activities\/[a-z0-9]+$/.test(u.pathname) && u.pathname !== "/activities/new", { timeout: 60000 }).catch(() => {});
      const createdId = new URL(page2.url()).pathname.split("/").pop()!;
      const c2 = await prisma.projectActivity.findFirst({ where: { title: `${T} created with view` }, select: { id: true } });
      if (c2) ids.activities.push(c2.id);
      check("1d creator WITH activity.view elsewhere lands on the new Activity", !!c2 && createdId === c2.id, page2.url());
      const txt = await bodyText(page2);
      check("1e ...which renders read-only (title shown, no Edit / Delete controls)", txt.includes(`${T} created with view`) && (await page2.getByRole("button", { name: /^Edit$/ }).count()) === 0 && (await page2.getByRole("button", { name: /Delete/ }).count()) === 0);
      await page2.screenshot({ path: path.join(SHOTS, "1-creator-with-view-detail.png") });
      await page2.context().close();
    }

    // ── 2. Project selector ──
    console.log("\n2. Project selector");
    for (const variant of [{ name: "desktop light", viewport: { width: 1440, height: 1000 }, colorScheme: "light" as const }, { name: "mobile dark", viewport: { width: 390, height: 844 }, colorScheme: "dark" as const }]) {
      const page = await login(browser, selU.email, errors, { viewport: variant.viewport, colorScheme: variant.colorScheme });
      await page.goto(`${BASE_URL}/activities/new`);
      await waitForHydrated(page, "#title");
      const opts = await projectOptions(page, T);
      const has = (p: { title: string }) => opts.some((o) => o.includes(p.title));
      check(`2a [${variant.name}] lists own, implementing, Audience and request-origin Owner Projects`, [PB, PImpl, PAud, POwner].every(has), JSON.stringify(opts));
      check(`2b [${variant.name}] excludes the grant-only Project and another Company's inaccessible Project`, !has(PA) && !has(PC), JSON.stringify(opts));
      check(`2c [${variant.name}] options carry "Department · Company" labels`, opts.some((o) => o.includes(PAud.title) && o.includes(DA.name) && o.includes(coA.name)), JSON.stringify(opts.filter((o) => o.includes(PAud.title))));
      const narrowed = await projectOptions(page, "PImpl implemented");
      check(`2d [${variant.name}] search narrows the list`, narrowed.some((o) => o.includes(PImpl.title)) && !narrowed.some((o) => o.includes(PB.title)), JSON.stringify(narrowed));
      await page.getByTestId("activity-project-picker").getByRole("option").filter({ hasText: PImpl.title }).first().click();
      const belongsFixed = await page.locator('[data-testid="activity-belongs-to-field"]').innerText();
      check(`2e [${variant.name}] selecting a Project shows its department as "Belongs to"`, belongsFixed.includes(DA.name), belongsFixed);
      await page.screenshot({ path: path.join(SHOTS, `2-selector-${variant.name.replace(" ", "-")}.png`), fullPage: true });
      await page.context().close();
    }

    // ── 3. Dependency privacy ──
    console.log("\n3. Dependency privacy (grant viewer)");
    for (const scheme of ["light", "dark"] as const) {
      const page = await login(browser, gv.email, errors, { colorScheme: scheme });
      await page.goto(`${BASE_URL}/activities/${AV.id}`);
      await page.getByTestId("dependency-restricted").first().waitFor({ timeout: 60000 }).catch(() => {});
      const restricted = page.getByTestId("dependency-restricted");
      check(`3a [${scheme}] the unauthorized dependency endpoint shows "Restricted activity"`, (await restricted.count()) > 0 && (await restricted.first().innerText()).includes("Restricted activity"));
      check(`3b [${scheme}] ...as plain text, not a link`, (await restricted.first().evaluate((el) => el.closest("a") === null)));
      const html = await page.content();
      check(`3c [${scheme}] the hidden Activity's title and id never reach the page`, !html.includes("HIDDEN-SECRET") && !html.includes(BH.id));
      await page.screenshot({ path: path.join(SHOTS, `3-dependency-restricted-${scheme}.png`) });
      await page.context().close();
    }

    // ── 4. Gantt beyond 150 rows ──
    console.log("\n4. Gantt beyond 150 rows");
    {
      const page = await login(browser, admin.email, errors, { activeDepartmentId: "ALL" });
      await page.goto(`${BASE_URL}/activities/gantt?departmentId=${DG.id}`);
      await page.locator('[data-testid="gantt-scroll"]').first().waitFor({ timeout: 90000 });
      const header = await bodyText(page);
      check(`4a Activity Gantt reports all ${N} rows`, header.includes(`${N} activities`), header.slice(0, 200));
      const last = `${T} G row ${String(N - 1).padStart(3, "0")}`;
      let found = false;
      for (let i = 0; i < 80 && !found; i++) {
        found = await page.evaluate((t) => document.body.innerText.includes(t), last);
        if (found) break;
        const atBottom = await page.evaluate(() => { const el = document.querySelector('[data-testid="gantt-scroll"]') as HTMLElement | null; if (!el) return true; const before = el.scrollTop; el.scrollTop += el.clientHeight * 0.8; return el.scrollTop === before; });
        await page.waitForTimeout(150);
        if (atBottom) { found = await page.evaluate((t) => document.body.innerText.includes(t), last); break; }
      }
      check("4b the row past 150 (the last one) is reachable by scrolling", found);
      await page.screenshot({ path: path.join(SHOTS, "4-gantt-last-row.png") });
      await page.context().close();
    }

    const unexpected = errors.filter((e) => !expectedErrors.some((re) => re.test(e)));
    check("No unexpected console errors / failed requests", unexpected.length === 0, unexpected.slice(0, 10).join(" | "));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["dependencies", () => prisma.activityDependency.deleteMany({ where: { OR: [{ predecessorId: { in: ids.activities } }, { successorId: { in: ids.activities } }] } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }, { title: { startsWith: T } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { startsWith: T } } })],
      ["grant audit", () => prisma.projectManagementGrantAuditEvent.deleteMany({ where: { userId: { in: ids.users } } })],
      ["grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["sessions", () => (prisma as any).session?.deleteMany?.({ where: { userId: { in: ids.users } } }) ?? Promise.resolve()],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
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
