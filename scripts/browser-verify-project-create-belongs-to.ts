/**
 * Real-browser regression for New Project with the header on "All
 * Departments" (components/projects/project-form.tsx,
 * components/projects/workspace-combobox.tsx).
 *
 * Root cause (reproduced before the fix): pressing Enter in the "Department
 * Belongs to" search box submitted the whole Project <form>. The typed
 * department only LOOKED selected, so the form went out with whatever the
 * field already held: nothing under "All Departments" ("Choose the
 * department this project belongs to." toast), or, worse, the header
 * Department silently, when the header pointed at one.
 *
 * Covers, as a non-admin user with a GLOBAL Project role (the user shape
 * that gets "All Departments"):
 *  1. All Departments + Belongs to picked (click) + Implemented by → created in Belongs to.
 *  2. All Departments + Belongs to typed + Enter → option selected, form NOT
 *     submitted; then Create → created in the typed department.
 *  3. Header Department A + Belongs to B (typed + Enter) → Project belongs to B, never A.
 *  4. Missing Belongs to → inline error, aria-invalid, focus on the field, no POST.
 *  5. Header change after an explicit choice never overwrites it.
 *  6. Members: gated on / loaded from Implemented by (not Belongs to).
 *  7. Enter in the Implemented by search never submits.
 *  8. An unauthorized destination is still rejected by POST /api/projects (403).
 *  9. Shared search lists (components/shared/searchable-check-list.tsx):
 *     Enter in Members / Audience / Responsible People search never submits;
 *     filtering, Space-to-select and Enter-in-Title submission still work.
 * 10. The same shared list on New Activity (Assigned Users).
 *
 * Usage: BASE_URL=http://localhost:3001 npx tsx scripts/browser-verify-project-create-belongs-to.ts
 */
import { chromium, type BrowserContext, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, Role, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const T = `BVPCB ${RUN}`;
const PASSWORD = `Bvpcb-${RUN}-Pw!`;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
}

async function main() {
  const A = await createDepartment({ name: `${T} Dept A`, slug: `bvpcb-a-${RUN}` });
  const B = await createDepartment({ name: `${T} Dept B`, slug: `bvpcb-b-${RUN}` });
  const C = await createDepartment({ name: `${T} Dept C`, slug: `bvpcb-c-${RUN}` });
  const deptIds = [A.id, B.id, C.id];
  const hash = await bcrypt.hash(PASSWORD, 10);
  const perm = async (key: string) => (await prisma.permission.findUniqueOrThrow({ where: { key } })).id;

  // Global Project role (organization-wide scope) — "All Departments" in the header.
  const globalRole = await prisma.customRole.create({ data: { key: `BVPCB_G_${RUN}`, name: `${T} Global`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
  for (const k of ["project.create", "project.view", "project.edit", "project.scope.all", "activity.create", "activity.view"]) await prisma.rolePermission.create({ data: { roleKey: globalRole.key, permissionId: await perm(k) } });
  // Department-scoped creator: may create Projects in A only.
  const deptRole = await prisma.customRole.create({ data: { key: `BVPCB_D_${RUN}`, name: `${T} Dept creator`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
  for (const k of ["project.create", "project.view"]) await prisma.rolePermission.create({ data: { roleKey: deptRole.key, permissionId: await perm(k) } });

  const user = await prisma.user.create({ data: { email: `bvpcb-user-${RUN}@kinsen.gr`, name: `${T} Planner`, role: Role.USER, customRoleId: globalRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const memberA = await prisma.user.create({ data: { email: `bvpcb-member-a-${RUN}@kinsen.gr`, name: `${T} Member A`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  const memberB = await prisma.user.create({ data: { email: `bvpcb-member-b-${RUN}@kinsen.gr`, name: `${T} Member B`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
  const limited = await prisma.user.create({ data: { email: `bvpcb-limited-${RUN}@kinsen.gr`, name: `${T} Limited`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const userIds = [user.id, memberA.id, memberB.id, limited.id];
  await membershipFixture.create({ data: { userId: user.id, departmentId: A.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
  await membershipFixture.create({ data: { userId: memberA.id, departmentId: A.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
  await membershipFixture.create({ data: { userId: memberB.id, departmentId: B.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
  await membershipFixture.create({ data: { userId: limited.id, departmentId: A.id, role: DepartmentRole.REQUESTER, customRoleId: deptRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });

  const browser = await chromium.launch();
  const login = async (email: string, header: string): Promise<{ ctx: BrowserContext; page: Page }> => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    await ctx.addCookies([{ name: "active_department_id", value: header, url: BASE }]);
    return { ctx, page };
  };
  const posts: { departmentId?: string }[] = [];
  const openForm = async (page: Page, title: string) => {
    await page.goto(`${BASE}/projects/new`);
    await page.locator('[data-testid="project-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#title", title);
  };
  const belongsTo = (page: Page) => page.locator("#project-belongs-to");
  const pickBelongsToByClick = async (page: Page, name: string) => {
    await belongsTo(page).click();
    await page.getByPlaceholder("Search departments…").first().fill(name);
    await page.getByRole("option", { name }).first().click();
  };
  const typeBelongsToAndEnter = async (page: Page, name: string) => {
    await belongsTo(page).click();
    await page.getByPlaceholder("Search departments…").first().fill(name);
    await page.keyboard.press("Enter");
  };
  const pickImplementedBy = async (page: Page, name: string) => {
    await page.locator("#project-implemented-by").click();
    await page.getByLabel("Search departments").fill(name);
    await page.getByTestId("workspace-option").filter({ hasText: name }).click();
    await page.keyboard.press("Escape");
  };
  const submitAndWaitCreated = async (page: Page, title: string) => {
    await Promise.all([page.waitForURL((u) => /\/projects\/[^/]+$/.test(u.pathname) && !u.pathname.endsWith("/new"), { timeout: 60000 }), page.getByRole("button", { name: "Create Project" }).click()]);
    return prisma.project.findFirst({ where: { title }, select: { id: true, departmentId: true, implementationWorkspaces: { select: { departmentId: true } } } });
  };
  const headerSwitch = async (page: Page, id: string) => {
    await page.evaluate(async (dep) => {
      const r = await fetch("/api/workspace/active", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ departmentId: dep, permissionKey: "project.create" }) });
      if (!r.ok) throw new Error(`switch ${r.status}`);
      (window as unknown as { next: { router: { refresh: () => void } } }).next.router.refresh();
    }, id);
    await page.waitForTimeout(2500);
  };

  try {
    const { ctx, page } = await login(user.email, "ALL");
    page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/projects") posts.push(r.postDataJSON()); });

    console.log("\n=== 1. All Departments + Belongs to (click) + Implemented by → created in Belongs to ===\n");
    const t1 = `${T} P1`;
    await openForm(page, t1);
    const headerText = await page.locator("header").first().innerText();
    check("1a. Header shows All Departments; Belongs to starts empty", headerText.includes("All Departments") && (await belongsTo(page).innerText()).trim() === "Select a department");
    await pickBelongsToByClick(page, B.name);
    await pickImplementedBy(page, A.name);
    check("1b. Trigger shows the chosen destination", (await belongsTo(page).innerText()).trim() === B.name);
    const p1 = await submitAndWaitCreated(page, t1);
    check("1c. Project created and belongs to B (submitted departmentId = B), implemented by A", !!p1 && p1.departmentId === B.id && posts.at(-1)?.departmentId === B.id && p1.implementationWorkspaces.map((w) => w.departmentId).join() === A.id, p1);

    console.log("\n=== 2. All Departments + typed Belongs to + Enter → selected, not submitted ===\n");
    const t2 = `${T} P2`;
    await openForm(page, t2);
    await pickImplementedBy(page, A.name);
    const postsBefore = posts.length;
    await typeBelongsToAndEnter(page, B.name);
    await page.waitForTimeout(1200);
    const toasts2 = await page.locator("[data-sonner-toast]").allInnerTexts();
    check("2a. Enter selected the typed department (trigger shows it, dropdown closed)", (await belongsTo(page).innerText()).trim() === B.name && (await page.getByRole("listbox").count()) === 0);
    check("2b. Enter did NOT submit the form (no POST, no 'belongs to' toast, still on /projects/new)", posts.length === postsBefore && !toasts2.some((t) => /belongs to/i.test(t)) && page.url().endsWith("/projects/new"), { toasts2, url: page.url() });
    const p2 = await submitAndWaitCreated(page, t2);
    check("2c. Create → Project belongs to the typed department B", p2?.departmentId === B.id && posts.at(-1)?.departmentId === B.id, p2);

    console.log("\n=== 3. Header Department A + Belongs to B → Project belongs to B ===\n");
    await headerSwitch(page, A.id);
    const t3 = `${T} P3`;
    await openForm(page, t3);
    check("3a. Header A seeds Belongs to with A (initial default only)", (await belongsTo(page).innerText()).trim() === A.name);
    await typeBelongsToAndEnter(page, B.name);
    await page.waitForTimeout(800);
    check("3b. Typed B + Enter selects B — no silent submit with the header Department", (await belongsTo(page).innerText()).trim() === B.name && page.url().endsWith("/projects/new") && !(await prisma.project.findFirst({ where: { title: t3 } })));
    await pickImplementedBy(page, A.name);
    const p3 = await submitAndWaitCreated(page, t3);
    check("3c. Project belongs to B (not the header's A); submitted departmentId = B", p3?.departmentId === B.id && posts.at(-1)?.departmentId === B.id, p3);

    console.log("\n=== 4. Missing Belongs to → inline validation, focus, no request ===\n");
    await headerSwitch(page, "ALL");
    const t4 = `${T} P4`;
    await openForm(page, t4);
    await pickImplementedBy(page, A.name);
    await page.mouse.wheel(0, 2000);
    const postsBefore4 = posts.length;
    await page.getByRole("button", { name: "Create Project" }).click();
    await page.waitForTimeout(1200);
    const help = page.locator("#project-belongs-to-help");
    check("4a. Inline error under the field", (await help.innerText()).trim() === "Select the department this project belongs to." && /text-destructive/.test((await help.getAttribute("class")) ?? ""));
    check("4b. Field marked invalid and focused, scrolled into view", (await belongsTo(page).getAttribute("aria-invalid")) === "true" && (await page.evaluate(() => document.activeElement?.id)) === "project-belongs-to" && (await belongsTo(page).isVisible()) && await belongsTo(page).evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; }));
    check("4c. No POST was sent and nothing was created", posts.length === postsBefore4 && !(await prisma.project.findFirst({ where: { title: t4 } })));
    await pickBelongsToByClick(page, C.name);
    check("4d. Choosing a department clears the error", (await belongsTo(page).getAttribute("aria-invalid")) === null && (await help.innerText()).trim() === "The department to which this project belongs.");
    await openForm(page, "x"); // fresh form: too-short title AND no Belongs to
    await page.getByRole("button", { name: "Create Project" }).click();
    await page.waitForTimeout(800);
    check("4e. Schema errors and a missing Belongs to are flagged together", (await page.locator("#project-belongs-to-help").innerText()).trim() === "Select the department this project belongs to." && (await page.getByText("Title must be at least 3 characters").count()) === 1);

    console.log("\n=== 5. Header change never overwrites an explicit destination ===\n");
    const t5 = `${T} P5`;
    await openForm(page, t5);
    await pickBelongsToByClick(page, B.name);
    await pickImplementedBy(page, A.name);
    await headerSwitch(page, A.id);
    check("5a. After switching the header to A, Belongs to still shows B", (await belongsTo(page).innerText()).trim() === B.name);
    await headerSwitch(page, "ALL");
    check("5b. ...and after switching back to All Departments, still B", (await belongsTo(page).innerText()).trim() === B.name);
    const p5 = await submitAndWaitCreated(page, t5);
    check("5c. Project belongs to B; submitted departmentId = B", p5?.departmentId === B.id && posts.at(-1)?.departmentId === B.id, p5);

    console.log("\n=== 6. Members follow Implemented by ===\n");
    await openForm(page, `${T} P6`);
    const members = page.getByTestId("project-members");
    check("6a. No Implemented by → Members helper, no list", (await page.getByText("Select an implementing department to see its members.").count()) === 1 && (await members.count()) === 0);
    await pickImplementedBy(page, A.name);
    await members.getByText(`${T} Member A`).waitFor({ timeout: 15000 }).catch(() => undefined);
    const m6 = await members.innerText().catch(() => "");
    check("6b. Implemented by A, Belongs to still EMPTY → Members lists A's members (not B's)", m6.includes(`${T} Member A`) && !m6.includes(`${T} Member B`) && (await belongsTo(page).innerText()).trim() === "Select a department", m6);
    await pickBelongsToByClick(page, B.name);
    await page.waitForTimeout(800);
    const m6b = await members.innerText();
    check("6c. Choosing Belongs to B does not change Members (still Implemented by A's)", m6b.includes(`${T} Member A`) && !m6b.includes(`${T} Member B`));
    await members.locator("label", { hasText: `${T} Member A` }).locator('input[type="checkbox"]').check();
    const t6 = `${T} P6`;
    const p6 = await submitAndWaitCreated(page, t6);
    const p6Members = p6 ? await prisma.project.findUnique({ where: { id: p6.id }, select: { members: { select: { id: true } } } }) : null;
    check("6d. Created in B with Member A (eligible via Implemented by A — API accepts it)", p6?.departmentId === B.id && !!p6Members?.members.some((m) => m.id === memberA.id), p6Members);

    console.log("\n=== 7. Enter in the Implemented by search never submits ===\n");
    await openForm(page, `${T} P7`);
    await pickBelongsToByClick(page, B.name);
    const postsBefore7 = posts.length;
    await page.locator("#project-implemented-by").click();
    await page.getByLabel("Search departments").fill(A.name);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(1000);
    check("7a. No POST, still on /projects/new", posts.length === postsBefore7 && page.url().endsWith("/projects/new"));

    console.log("\n=== 9. Shared search lists (Members / Audience): Enter filters, never submits ===\n");
    const t9 = `${T} P9`;
    await openForm(page, t9);
    await pickBelongsToByClick(page, B.name);
    await pickImplementedBy(page, A.name);
    await page.getByTestId("project-members").getByText(`${T} Member A`).waitFor({ timeout: 15000 });
    const postsBefore9 = posts.length;
    for (const label of ["Search members", "Search audience users", "Search audience departments", "Search responsible people"]) {
      const box = page.getByLabel(label, { exact: true });
      await box.fill(label === "Search audience departments" ? A.name : `${T} Member A`);
      await box.press("Enter");
    }
    await page.waitForTimeout(1200);
    check("9a. Enter in Members / Audience users / Audience departments / Responsible People search → no POST, still on the form", posts.length === postsBefore9 && page.url().endsWith("/projects/new") && !(await prisma.project.findFirst({ where: { title: t9 } })));
    const memberBox = page.getByTestId("project-members").locator("label", { hasText: `${T} Member A` }).locator('input[type="checkbox"]');
    check("9b. The search still filters (Member A visible for its query)", await memberBox.isVisible());
    await memberBox.focus();
    await page.keyboard.press("Space");
    check("9c. Keyboard selection still works (Space toggles the checkbox)", await memberBox.isChecked());
    await Promise.all([page.waitForURL((u) => /\/projects\/[^/]+$/.test(u.pathname) && !u.pathname.endsWith("/new"), { timeout: 60000 }), page.locator("#title").press("Enter")]);
    const p9 = await prisma.project.findFirst({ where: { title: t9 }, select: { departmentId: true, members: { select: { id: true } } } });
    check("9d. Intentional submission still works (Enter in Title) → created in B with Member A", p9?.departmentId === B.id && !!p9?.members.some((m) => m.id === memberA.id), p9);

    console.log("\n=== 10. Same shared list on the New Activity form ===\n");
    await page.goto(`${BASE}/activities/new`);
    const assigned = page.getByTestId("activity-assigned-users");
    await assigned.waitFor({ timeout: 120000 });
    const postsA: string[] = [];
    page.on("request", (r) => { if (r.method() === "POST" && new URL(r.url()).pathname === "/api/activities") postsA.push(r.url()); });
    await assigned.locator("input:not([type=checkbox])").first().fill("zzz");
    await assigned.locator("input:not([type=checkbox])").first().press("Enter");
    await page.waitForTimeout(1200);
    check("10a. Enter in the Assigned Users search → no POST /api/activities, still on /activities/new", postsA.length === 0 && page.url().includes("/activities/new"));
    await ctx.close();

    console.log("\n=== 8. Unauthorized destination still rejected by the API ===\n");
    const lim = await login(limited.email, "ALL");
    await lim.page.goto(`${BASE}/projects/new`);
    await lim.page.locator('[data-testid="project-implemented-by-multiselect"][data-hydrated="true"]').waitFor({ timeout: 120000 });
    await lim.page.locator("#project-belongs-to").click();
    const offered = await lim.page.getByRole("option").allInnerTexts();
    check("8a. Belongs to offers only Departments where the user may create (A, not B/C)", offered.some((o) => o.includes(A.name)) && !offered.some((o) => o.includes(B.name) || o.includes(C.name)), offered);
    const forged = await lim.page.request.post(`${BASE}/api/projects`, { data: { title: `${T} Forged`, priority: 2, departmentId: C.id, implementationWorkspaces: [{ departmentId: A.id }], memberEligibilitySource: "workspaceMembership" } });
    const forgedBody = await forged.json().catch(() => ({}));
    check("8b. POST /api/projects to a Department without project.create → 403 forbidden_department, nothing created", forged.status() === 403 && forgedBody.code === "forbidden_department" && !(await prisma.project.findFirst({ where: { title: `${T} Forged` } })), { status: forged.status(), forgedBody });
    const ok = await lim.page.request.post(`${BASE}/api/projects`, { data: { title: `${T} Allowed`, priority: 2, departmentId: A.id, implementationWorkspaces: [{ departmentId: A.id }], memberEligibilitySource: "workspaceMembership" } });
    check("8c. ...while the authorized destination A is accepted (201)", ok.status() === 201, ok.status());
    await lim.ctx.close();
  } finally {
    await browser.close();
    const projects = await prisma.project.findMany({ where: { title: { startsWith: T } }, select: { id: true } });
    const pids = projects.map((p) => p.id);
    await prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityId: { in: pids } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { id: { in: pids } } }).catch((e) => console.warn("cleanup projects", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await (prisma as any).departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: [globalRole.key, deptRole.key] } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { id: { in: [globalRole.id, deptRole.id] } } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) {
      await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    }
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup departments", e.message));
    const left = await prisma.project.count({ where: { title: { startsWith: T } } }) + await prisma.department.count({ where: { id: { in: deptIds } } }) + await prisma.user.count({ where: { id: { in: userIds } } });
    console.log(`\nCleanup: ${left} fixture rows left`);
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
