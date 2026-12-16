/**
 * Browser verification — Project Request destination Department.
 *
 *  1. Single-membership user: the Department dropdown is ALWAYS shown
 *     (required, searchable) and offers Departments of other Companies.
 *  2. Required: submitting with no Department is blocked client-side.
 *  3. Submit to another Company's Department -> stored as destination.
 *  4. Skip Final Approval follows the selected Department: offered for the
 *     Department where the user holds the grant, hidden + cleared when
 *     switching to one where they don't.
 *  5. No-membership user: same dropdown, can submit.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-request-destination-department.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, DepartmentRole, MembershipSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Prd-${RUN}-Pw!`;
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

async function main() {
  const deptIds: string[] = [], companyIds: string[] = [], requestIds: string[] = [];
  const coA = await prisma.company.create({ data: { name: `BVPRD Alpha ${RUN}`, normalizedName: `bvprd alpha ${RUN}` } });
  const coB = await prisma.company.create({ data: { name: `BVPRD Beta ${RUN}`, normalizedName: `bvprd beta ${RUN}` } });
  companyIds.push(coA.id, coB.id);
  const home = await createDepartment({ name: `BVPRD Home ${RUN}`, slug: `bvprd-home-${RUN}` });
  const target = await createDepartment({ name: `BVPRD Target ${RUN}`, slug: `bvprd-target-${RUN}` });
  deptIds.push(home.id, target.id);
  await prisma.department.update({ where: { id: home.id }, data: { companyId: coA.id } });
  await prisma.department.update({ where: { id: target.id }, data: { companyId: coB.id } });
  const role = await prisma.customRole.create({ data: { key: `BVPRD_${RUN}`, name: `BVPRD ${RUN}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
  const skipPerm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.skipFinalApproval" } });
  await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: skipPerm.id } });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const single = await prisma.user.create({ data: { email: `bvprd-single-${RUN}@kinsen.gr`, name: "BVPRD Single", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  await membershipFixture.create({ data: { userId: single.id, departmentId: home.id, role: DepartmentRole.VIEWER, customRoleId: role.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const none = await prisma.user.create({ data: { email: `bvprd-none-${RUN}@kinsen.gr`, name: "BVPRD None", role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    await loginAs(page, single.email);
    const openForm = async (p: Page) => {
      await p.goto(`${BASE}/project-requests/new`, { waitUntil: "domcontentloaded" });
      await p.waitForSelector("#title", { timeout: 60000 });
      await p.waitForLoadState("networkidle").catch(() => undefined);
      await p.waitForTimeout(500);
    };
    const pick = async (p: Page, text: string) => {
      await p.click("#departmentId");
      await p.getByPlaceholder("Search departments...").fill(text);
      await p.locator('[role="listbox"] [role="option"]').filter({ hasText: text }).first().click();
    };
    const fill = async (p: Page, title: string) => {
      await p.fill("#title", title);
      await p.fill("#description", "A description that is definitely long enough for validation.");
      await p.check("#skipIntermediateApproval");
    };
    const submit = async (p: Page) => {
      const [res] = await Promise.all([
        p.waitForResponse((r) => r.url().endsWith("/api/project-requests") && r.request().method() === "POST", { timeout: 30000 }),
        p.getByRole("button", { name: "Submit Request" }).click(),
      ]);
      const body = await res.json();
      if (body.id) requestIds.push(body.id);
      return { status: res.status(), id: body.id as string };
    };

    console.log("\n=== 1. Always-visible, required, searchable destination ===\n");
    await openForm(page);
    const label = (await page.locator('label[for="departmentId"]').innerText()).trim();
    check("1a. single-membership user still sees the Department dropdown, marked required", (await page.locator("#departmentId").isVisible()) && label.includes("*"), label);
    await page.click("#departmentId");
    await page.getByPlaceholder("Search departments...").fill("BVPRD");
    const opts = (await page.locator('[role="listbox"] [role="option"]').allTextContents()).map((t) => t.trim());
    check("1b. search finds Departments of BOTH Companies (not just the user's own)", opts.includes(`BVPRD Home ${RUN}`) && opts.includes(`BVPRD Target ${RUN}`), opts);
    check("1c. search placeholder reads 'Search departments...'", (await page.getByPlaceholder("Search departments...").count()) === 1);
    await page.getByPlaceholder("Search departments...").fill(`zzz-no-such-department-${RUN}`);
    await page.waitForTimeout(200);
    // The pre-selected Department (the active header Department) stays
    // pinned at the top of the list even when it doesn't match the search
    // (WorkspaceCombobox, fd69eaa), so a no-match query shows ONLY that
    // selection — the "No departments found" message itself is verified in
    // 5d, where nothing is pre-selected.
    const noMatchOpts = await page.locator('[role="listbox"] [role="option"]').evaluateAll((els) => els.map((e) => ({ text: (e.textContent ?? "").trim(), selected: e.getAttribute("aria-selected") === "true" })));
    check("1d. no matches -> only the pinned pre-selected Department remains (no other Department, no stale results)", noMatchOpts.length === 1 && noMatchOpts[0].selected && noMatchOpts[0].text === `BVPRD Home ${RUN}`, noMatchOpts);
    await page.keyboard.press("Escape");

    console.log("\n=== 4. Skip Final Approval follows the selected Department ===\n");
    await pick(page, `BVPRD Home ${RUN}`);
    await page.waitForTimeout(300);
    check("4a. own Department with the grant: Skip Final Approval offered", await page.locator("#skipFinalApproval").isVisible());
    await page.check("#skipFinalApproval");
    await pick(page, `BVPRD Target ${RUN}`);
    await page.waitForTimeout(300);
    check("4b. switching to a Department without the grant hides it (selection cleared)", (await page.locator("#skipFinalApproval").count()) === 0 || !(await page.locator("#skipFinalApproval").isChecked()));

    console.log("\n=== 2/3. Required + cross-company submit ===\n");
    await openForm(page);
    await page.evaluate(() => undefined);
    const preset = ((await page.locator("#departmentId").textContent()) ?? "").trim();
    if (!/Select the department/.test(preset)) {
      // Pre-selected from the active workspace — clear by reloading with "All Workspaces"? Not possible via UI;
      // instead verify required-ness on the no-membership user below (no pre-selection there).
    }
    await fill(page, `BVPRD Cross ${RUN}`);
    await pick(page, `BVPRD Target ${RUN}`);
    let r = await submit(page);
    let row = await prisma.projectRequest.findUnique({ where: { id: r.id } });
    check("3a. submitted to another Company's Department -> 201, stored as the destination", r.status === 201 && row?.departmentId === target.id, r);
    check("3b. no membership granted by submitting", (await prisma.departmentMembership.count({ where: { userId: single.id, departmentId: target.id } })) === 0);

    console.log("\n=== 5. No-membership user ===\n");
    const npage = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
    await loginAs(npage, none.email);
    await openForm(npage);
    check("5a. no empty state; dropdown shown with the placeholder 'Select department' (nothing pre-selected)", (await npage.locator("#departmentId").isVisible()) && ((await npage.locator("#departmentId").textContent()) ?? "").trim() === "Select department");
    await npage.click("#departmentId");
    await npage.getByPlaceholder("Search departments...").fill(`zzz-no-such-department-${RUN}`);
    await npage.waitForTimeout(200);
    check("5d. nothing selected + no matches -> 'No departments found' and no options", (await npage.locator('[role="listbox"]').getByText("No departments found", { exact: true }).count()) === 1 && (await npage.locator('[role="listbox"] [role="option"]').count()) === 0);
    await npage.keyboard.press("Escape");
    await fill(npage, `BVPRD None ${RUN}`);
    let blocked = true;
    npage.on("request", (rq) => { if (rq.url().endsWith("/api/project-requests") && rq.method() === "POST") blocked = false; });
    await npage.getByRole("button", { name: "Submit Request" }).click();
    await npage.waitForTimeout(1200);
    check("2a. submitting without a Department is blocked client-side with an error", blocked && (await npage.getByText("Select the department this request is for", { exact: false }).count()) >= 1);
    await pick(npage, `BVPRD Target ${RUN}`);
    r = await submit(npage);
    row = await prisma.projectRequest.findUnique({ where: { id: r.id } });
    check("5b. no-membership user submits to the selected Department -> 201", r.status === 201 && row?.departmentId === target.id && row?.requesterId === none.id, r);
    await npage.goto(`${BASE}/project-requests/${r.id}`, { waitUntil: "domcontentloaded" });
    await npage.getByText(`BVPRD Target ${RUN}`).first().waitFor({ timeout: 60000 }).catch(() => undefined);
    check("5c. the requester can open their own submitted request", new URL(npage.url()).pathname === `/project-requests/${r.id}` && (await npage.getByText(`BVPRD None ${RUN}`).count()) > 0);
  } finally {
    await browser.close();
    await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: [single.id, none.id] } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: [single.id, none.id] } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [single.id, none.id] } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.rolePermission.deleteMany({ where: { roleKey: role.key } }).catch(() => {});
    await prisma.customRole.delete({ where: { id: role.id } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
