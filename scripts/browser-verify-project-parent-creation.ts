/**
 * Browser verification — optional "Project Parent (Optional)" during Project
 * creation (New Project + Complete Project Setup). Synthetic users,
 * Departments, roles and Parents only; all removed afterwards.
 *
 *  1. New Project, projectParent.manage holder: field shown, default "No
 *     Project Parent", searchable, selection survives unrelated edits, can be
 *     cleared; created Project carries the Parent; Project Details and
 *     Projects -> Project Parent (count + linked Projects) show it.
 *  2. Same user: select then clear -> unassociated Project, no parentId sent.
 *  3. Creator without projectParent.manage: field absent, options never fetched.
 *  4. Setup, approver with project.edit in A only: field shown for A; switching
 *     Belongs to to B (no project.edit) hides it, back to A shows it cleared;
 *     created Project carries the selected Parent.
 *  5. Setup, approver without project.edit: field absent; setup completes
 *     without a Parent.
 *  6. 390 px: no horizontal page overflow with the field open.
 *
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --import tsx scripts/browser-verify-project-parent-creation.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { join } from "node:path";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, Role, RoleScope } from "@prisma/client";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.env.SCREENSHOT_DIR || "";
const RUN_ID = Date.now();
const T = `BVPPC ${RUN_ID}`;
const PASSWORD = `Ppc-${RUN_ID}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw new Error("BASE_URL must be a local URL");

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
const parentField = (page: Page) => page.getByTestId("project-parent-create-field");
const parentTrigger = (page: Page) => page.locator("#project-parent");
async function pickParent(page: Page, name: string, search?: string) {
  await parentTrigger(page).click();
  if (search) await parentField(page).getByPlaceholder("Search Project Parents…").fill(search);
  await parentField(page).getByRole("option", { name }).click();
}
async function pickBelongsTo(page: Page, name: string) {
  await page.locator("#project-belongs-to").click();
  await page.getByRole("listbox").getByRole("option", { name: new RegExp(name) }).first().click();
}
async function pickImplementedBy(page: Page, name: string) {
  const impl = page.getByTestId("project-implemented-by-multiselect");
  await impl.and(page.locator('[data-hydrated="true"]')).waitFor({ timeout: 30000 });
  await impl.locator("#project-implemented-by").click();
  await impl.getByTestId("workspace-option").filter({ hasText: name }).first().click();
  await page.keyboard.press("Escape");
}
async function fillSetupRequired(page: Page, ownerEmail: string, expenseName: string) {
  await page.locator('input[placeholder="Search by name or email…"]').first().fill(ownerEmail);
  await page.locator("#project-owners").getByRole("checkbox").first().check();
  await page.fill("#expected-start", "2027-01-04");
  await page.fill("#expected-finish", "2027-01-15");
  await page.locator("#expense-type").click();
  await page.getByRole("option", { name: expenseName }).click();
}
async function submitCreate(page: Page, urlPart: string) {
  const [req] = await Promise.all([
    page.waitForRequest((r) => r.url().includes(urlPart) && r.method() === "POST", { timeout: 30000 }),
    page.getByRole("button", { name: "Create Project" }).click(),
  ]);
  await page.waitForURL((u) => /^\/projects\/[a-z0-9]+$/.test(u.pathname) && u.pathname !== "/projects/new", { timeout: 60000 });
  return { body: req.postDataJSON() as Record<string, unknown>, id: new URL(page.url()).pathname.split("/").pop()! };
}
const detailParentText = async (page: Page) => {
  await page.getByTestId("project-parent-field").waitFor({ timeout: 60000 });
  return (await page.getByTestId("project-parent-field").innerText()).trim();
};

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], roleKeys: [] as string[], requests: [] as string[], parents: [] as string[], expense: [] as string[] };
  const browser = await chromium.launch();
  try {
    const A = await createDepartment({ name: `${T} Alpha`, slug: `bvppc-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${T} Beta`, slug: `bvppc-b-${RUN_ID}` });
    ids.depts.push(A.id, B.id);
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkRole = async (tag: string, scope: any, keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPPC_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope, isActive: true } });
      ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const mkUser = async (tag: string, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvppc-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash, customRoleId } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string, isPrimary = false) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary, isActive: true } });

    const gPP = await mkRole("GPP", RoleScope.GLOBAL, ["projectParent.manage"]);
    const dCreate = await mkRole("DCREATE", RoleScope.DEPARTMENT, ["project.create", "project.view", "project.edit"]);
    const dApproveEdit = await mkRole("DAPPEDIT", RoleScope.DEPARTMENT, ["projectRequest.approve", "project.view", "project.edit"]);
    const dCreateOnly = await mkRole("DCREATEONLY", RoleScope.DEPARTMENT, ["project.create", "project.view"]);
    const dApprove = await mkRole("DAPPROVE", RoleScope.DEPARTMENT, ["projectRequest.approve", "project.view"]);
    const ppUser = await mkUser("pp", gPP.id); await member(ppUser.id, A.id, dCreate.id, true);
    const creator = await mkUser("creator"); await member(creator.id, A.id, dCreate.id, true);
    const setupUser = await mkUser("setup"); await member(setupUser.id, A.id, dApproveEdit.id, true); await member(setupUser.id, B.id, dCreateOnly.id);
    const approver = await mkUser("approver"); await member(approver.id, A.id, dApprove.id, true);

    const mkParent = async (name: string) => { const p = await prisma.projectParent.create({ data: { name: `${T} ${name}`, normalizedName: `${T} ${name}`.toLowerCase() } }); ids.parents.push(p.id); return p; };
    const parentAlpha = await mkParent("Parent Alpha");
    const parentBeta = await mkParent("Parent Beta");
    const expense = await prisma.projectExpenseType.create({ data: { name: `${T} Expense` } });
    ids.expense.push(expense.id);
    const mkRequest = async (tag: string) => {
      const pr = await prisma.projectRequest.create({ data: { title: `${T} Request ${tag}`, description: "x", importance: 2, departmentId: A.id, requesterId: creator.id, approverId: setupUser.id, approvedAt: new Date(), status: "APPROVED", source: "STANDARD" } });
      ids.requests.push(pr.id);
      return pr;
    };

    // ═══ 1. New Project with a Parent ═══
    console.log("\n1. New Project — projectParent.manage holder");
    let page = await login(browser, ppUser.email);
    await page.goto(`${BASE}/projects/new`);
    await parentField(page).waitFor({ timeout: 120000 });
    check("1a. 'Project Parent (Optional)' shown, defaults to 'No Project Parent'", (await parentField(page).innerText()).includes("Project Parent (Optional)") && (await parentTrigger(page).innerText()).includes("No Project Parent"));
    await parentTrigger(page).click();
    await parentField(page).getByPlaceholder("Search Project Parents…").fill(`${T} Parent Be`);
    const searched = await parentField(page).getByRole("option").allInnerTexts();
    check("1b. search narrows the options to matching Parent names", searched.some((t) => t.includes(parentBeta.name)) && !searched.some((t) => t.includes(parentAlpha.name)), searched);
    await page.keyboard.press("Escape");
    await pickParent(page, parentAlpha.name, `${T} Parent Al`);
    check("1c. selected Parent shown in the trigger", (await parentTrigger(page).innerText()).includes(parentAlpha.name));
    await page.fill("#title", `${T} Manual With Parent`);
    await pickBelongsTo(page, `${T} Alpha`);
    await pickImplementedBy(page, `${T} Alpha`);
    await page.fill("#description", "unrelated edit");
    check("1d. selection survives unrelated field changes (title, Belongs to, Implemented by, description)", (await parentTrigger(page).innerText()).includes(parentAlpha.name));
    await pickParent(page, "No Project Parent");
    check("1e. 'No Project Parent' clears the selection", (await parentTrigger(page).innerText()).includes("No Project Parent"));
    await pickParent(page, parentAlpha.name, `${T} Parent Al`);
    if (SHOTS) { await parentField(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, "new-project-parent-1440.png") }); }
    let created = await submitCreate(page, "/api/projects");
    check("1f. POST /api/projects carries parentId", created.body.parentId === parentAlpha.id, created.body.parentId);
    let row: { parentId: string | null; title?: string; projectRequestId?: string | null } = await prisma.project.findUniqueOrThrow({ where: { id: created.id }, select: { parentId: true, title: true } });
    check("1g. created Project is linked to the selected Parent", row.parentId === parentAlpha.id && row.title === `${T} Manual With Parent`);
    check("1h. Project Details shows the Parent", (await detailParentText(page)).includes(parentAlpha.name));
    const manualWithParent = created.id;

    // ═══ 2. Select then clear ═══
    console.log("\n2. New Project — selection cleared");
    await page.goto(`${BASE}/projects/new`);
    await parentField(page).waitFor({ timeout: 120000 });
    await page.fill("#title", `${T} Manual Cleared`);
    await pickBelongsTo(page, `${T} Alpha`);
    await pickImplementedBy(page, `${T} Alpha`);
    await pickParent(page, parentBeta.name, `${T} Parent Be`);
    await pickParent(page, "No Project Parent");
    created = await submitCreate(page, "/api/projects");
    row = await prisma.project.findUniqueOrThrow({ where: { id: created.id }, select: { parentId: true, title: true } });
    check("2a. cleared selection: no parentId sent, Project unassociated", !("parentId" in created.body) && row.parentId === null, created.body.parentId);
    check("2b. Project Details shows 'Not linked'", (await detailParentText(page)).includes("Not linked"));

    // Management interface (same user holds projectParent.manage)
    await page.goto(`${BASE}/projects/project-parents`);
    const alphaRow = page.locator(`tr[data-parent-id="${parentAlpha.id}"]`);
    await alphaRow.waitFor({ timeout: 60000 });
    check("1i. Projects -> Project Parent lists Parent Alpha with 1 linked Project", (await alphaRow.getByTestId("project-count").innerText()).trim() === "1");
    await alphaRow.getByRole("button", { name: `Manage Projects of ${parentAlpha.name}` }).click();
    const linked = page.getByTestId("linked-projects");
    await linked.locator(`[data-linked-project-id="${manualWithParent}"]`).waitFor({ timeout: 30000 });
    check("1j. ...and its linked Projects include the newly created one", (await linked.locator(`[data-linked-project-id="${manualWithParent}"]`).count()) === 1);
    await page.keyboard.press("Escape");
    await page.context().close();

    // ═══ 3. Creator without projectParent.manage ═══
    console.log("\n3. New Project — no projectParent.manage");
    page = await login(browser, creator.email);
    const parentFetches: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/api/project-parents")) parentFetches.push(r.url()); });
    await page.goto(`${BASE}/projects/new`);
    await page.locator("#project-belongs-to").waitFor({ timeout: 120000 });
    await pickBelongsTo(page, `${T} Alpha`);
    await page.waitForTimeout(1500); // a fetch would have started on mount
    check("3a. field absent and Parent options never fetched", (await parentField(page).count()) === 0 && parentFetches.length === 0, parentFetches);
    await page.context().close();

    // ═══ 4. Setup with project.edit in A only ═══
    console.log("\n4. Complete Project Setup — project.edit in the final Department");
    const req1 = await mkRequest("editor");
    page = await login(browser, setupUser.email);
    await page.goto(`${BASE}/projects/new?projectRequestId=${req1.id}`);
    await page.waitForSelector("#expected-start", { timeout: 120000 });
    await parentField(page).waitFor({ timeout: 30000 });
    check("4a. field shown for the request's Department (A, project.edit)", await parentField(page).isVisible());
    await pickParent(page, parentAlpha.name, `${T} Parent Al`);
    await pickBelongsTo(page, `${T} Beta`);
    await page.waitForTimeout(300);
    check("4b. Belongs to -> B (no project.edit): field hidden", (await parentField(page).count()) === 0);
    await pickBelongsTo(page, `${T} Alpha`);
    await parentField(page).waitFor({ timeout: 30000 });
    check("4c. back to A: field shown again, previous selection cleared", (await parentTrigger(page).innerText()).includes("No Project Parent"));
    await pickParent(page, parentBeta.name, `${T} Parent Be`);
    await pickImplementedBy(page, `${T} Alpha`);
    await fillSetupRequired(page, setupUser.email, expense.name);
    created = await submitCreate(page, `/api/project-requests/${req1.id}/project`);
    row = await prisma.project.findUniqueOrThrow({ where: { id: created.id }, select: { parentId: true, projectRequestId: true } });
    check("4d. setup POST carries parentId; request-origin Project linked to Parent Beta", created.body.parentId === parentBeta.id && row.parentId === parentBeta.id && row.projectRequestId === req1.id, { body: created.body.parentId, row });
    check("4e. Project Details shows the Parent", (await detailParentText(page)).includes(parentBeta.name));
    await page.context().close();

    // ═══ 5. Approver without project.edit ═══
    console.log("\n5. Complete Project Setup — approver without project.edit");
    const req2 = await mkRequest("approver");
    page = await login(browser, approver.email);
    const fetches2: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/api/project-parents")) fetches2.push(r.url()); });
    await page.goto(`${BASE}/projects/new?projectRequestId=${req2.id}`);
    await page.waitForSelector("#expected-start", { timeout: 120000 });
    await page.waitForTimeout(1000);
    check("5a. field absent, options never fetched", (await parentField(page).count()) === 0 && fetches2.length === 0, fetches2);
    await pickImplementedBy(page, `${T} Alpha`);
    await fillSetupRequired(page, approver.email, expense.name);
    created = await submitCreate(page, `/api/project-requests/${req2.id}/project`);
    row = await prisma.project.findUniqueOrThrow({ where: { id: created.id }, select: { parentId: true } });
    check("5b. setup completes without a Parent (no parentId sent)", !("parentId" in created.body) && row.parentId === null);
    await page.context().close();

    // ═══ 6. Responsive ═══
    console.log("\n6. Responsive (390 px)");
    page = await login(browser, ppUser.email, 390);
    await page.goto(`${BASE}/projects/new`);
    await parentField(page).waitFor({ timeout: 120000 });
    await parentTrigger(page).click();
    await parentField(page).getByRole("option").first().waitFor({ timeout: 30000 });
    check("6a. no horizontal page overflow at 390 px with the Parent picker open", (await overflow(page)) <= 1, await overflow(page));
    if (SHOTS) await page.screenshot({ path: join(SHOTS, "new-project-parent-390.png") });
    await page.context().close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ title: { startsWith: T } }, { projectRequestId: { in: ids.requests } }] } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { startsWith: T } } })],
      ["reminders", () => prisma.projectRequestSetupReminder.deleteMany({ where: { projectRequestId: { in: ids.requests } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["parents", () => prisma.projectParent.deleteMany({ where: { id: { in: ids.parents } } })],
      ["expense", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: ids.expense } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["sessions", () => prisma.session.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { key: { in: ids.roleKeys } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["depts", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [l, fn] of steps) { try { await fn(); } catch (e: any) { console.warn(`cleanup ${l} failed: ${String(e.message).split("\n")[0]}`); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
