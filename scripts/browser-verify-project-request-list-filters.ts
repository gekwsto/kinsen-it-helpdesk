/**
 * Browser verification — shared Project Request filters on all four tabs for
 * every user (real sign-in, real UI; synthetic data, removed afterwards).
 *
 *  1. Administrator, Director, requester, intermediate approver and final
 *     approver: the shared filter bar is on every tab; the Administrator
 *     indicator only on the Administrator's History.
 *  2. Requester: searchable dropdowns; Company narrows Department; options
 *     labelled "Department · Company"; a filter change resets pagination;
 *     switching tabs keeps the filters; Clear filters resets everything.
 *  3. Mobile width: no page-level horizontal overflow.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-project-request-list-filters.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const PASSWORD = "BvPrlfPass123!";
const RUN_ID = Date.now();
const T = `BVPRLF ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
async function login(browser: Browser, email: string, viewport = { width: 1440, height: 1000 }): Promise<Page> {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}
async function visit(page: Page, path: string) {
  await page.goto(`${BASE_URL}${path}`, { waitUntil: "load" });
  await page.getByTestId("project-request-filters").waitFor({ timeout: 120000 });
}
async function pick(page: Page, triggerId: string, search: string, optionText: string, param: string) {
  await page.locator(`#${triggerId}`).click();
  await page.locator(`#${triggerId}`).locator("xpath=..").getByRole("textbox").fill(search);
  await Promise.all([page.waitForURL((u) => u.searchParams.has(param), { timeout: 60000 }), page.getByRole("option", { name: optionText, exact: true }).click()]);
  await page.getByTestId("project-request-filters").waitFor();
}
const optionTexts = async (page: Page, triggerId: string) => {
  await page.locator(`#${triggerId}`).click();
  const t = await page.getByRole("listbox").getByRole("option").allInnerTexts();
  await page.keyboard.press("Escape");
  return t.map((x) => x.trim());
};

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], requests: [] as string[], roleIds: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    const coX = await prisma.company.create({ data: { name: `${T} Co X`, normalizedName: normalizeCompanyName(`${T} Co X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Co Y`, normalizedName: normalizeCompanyName(`${T} Co Y`) } });
    ids.companies.push(coX.id, coY.id);
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvprlf-a-${RUN_ID}`, companyId: coX.id });
    const C = await createDepartment({ name: `${T} Dept C`, slug: `bvprlf-c-${RUN_ID}`, companyId: coY.id });
    ids.depts.push(A.id, C.id);
    const approveRole = await prisma.customRole.create({ data: { key: `BVPRLF_APPROVE_${RUN_ID}`, name: `${T} approve`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roleIds.push(approveRole.id); ids.roleKeys.push(approveRole.key);
    await prisma.rolePermission.create({ data: { roleKey: approveRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.approve" } })).id } });
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `bvprlf-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const director = await mkUser("director", Role.DIRECTOR);
    const requester = await mkUser("requester");
    const inter = await mkUser("intermediate");
    const fin = await mkUser("final");
    await membershipFixture.create({ data: { userId: fin.id, departmentId: A.id, role: DepartmentRole.VIEWER, customRoleId: approveRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
    let n = 0;
    const mk = async (departmentId: string, status: any, extra: Record<string, unknown> = {}) => {
      const r = await prisma.projectRequest.create({ data: { title: `${T} #${String(++n).padStart(2, "0")}`, importance: 2, requesterId: requester.id, departmentId, status, source: "STANDARD", ...extra } });
      ids.requests.push(r.id);
      return r;
    };
    const q1 = await mk(A.id, "PENDING_INTERMEDIATE_APPROVAL");
    await prisma.projectRequestIntermediateApprover.create({ data: { projectRequestId: q1.id, approverId: inter.id, status: "PENDING" } });
    await mk(A.id, "PENDING_APPROVAL");
    for (let i = 0; i < 22; i++) await mk(C.id, "REJECTED", { approverId: admin.id, rejectedAt: new Date() });

    console.log("\n1. Shared filter bar on every tab, every persona");
    const TABS = ["mine", "awaitingIntermediate", "awaiting", "history"];
    for (const [label, u] of [["Administrator", admin], ["Director", director], ["requester", requester], ["intermediate approver", inter], ["final approver", fin]] as const) {
      const page = await login(browser, u.email);
      const seen: string[] = [];
      const indicatorOn: string[] = [];
      for (const tab of TABS) {
        await visit(page, `/project-requests?tab=${tab}`);
        if ((await page.getByTestId("project-request-filters").count()) === 1) seen.push(tab);
        if ((await page.getByTestId("admin-history-indicator").count()) > 0) indicatorOn.push(tab);
      }
      check(`1. ${label}: filters on all four tabs; Administrator indicator ${label === "Administrator" ? "only on History" : "never"}`, seen.length === 4 && JSON.stringify(indicatorOn) === JSON.stringify(label === "Administrator" ? ["history"] : []), JSON.stringify({ seen, indicatorOn }));
      if (label === "intermediate approver") {
        await visit(page, "/project-requests?tab=awaitingIntermediate");
        const depts = await optionTexts(page, "pr-filter-department");
        check("1b. intermediate approver: Department options only from their tab's records (All + Dept A · Co X)", JSON.stringify(depts) === JSON.stringify(["All departments", `${T} Dept A · ${T} Co X`]), JSON.stringify(depts));
      }
      await page.context().close();
    }

    console.log("\n2. Requester: search, Company -> Department, pagination reset, tab switch, Clear filters");
    const rp = await login(browser, requester.email);
    await visit(rp, "/project-requests?tab=mine&page=2");
    let depts = await optionTexts(rp, "pr-filter-department");
    check("2a. Department options labelled 'Department · Company' (both Companies before a Company is chosen)", depts.includes(`${T} Dept A · ${T} Co X`) && depts.includes(`${T} Dept C · ${T} Co Y`), JSON.stringify(depts));
    await pick(rp, "pr-filter-company", "Co Y", `${T} Co Y`, "companyId");
    check("2b. choosing a Company resets pagination (no page param)", !new URL(rp.url()).searchParams.has("page"), rp.url());
    depts = await optionTexts(rp, "pr-filter-department");
    check("2c. Company Y narrows Department to C only", JSON.stringify(depts) === JSON.stringify(["All departments", `${T} Dept C · ${T} Co Y`]), JSON.stringify(depts));
    await pick(rp, "pr-filter-department", "Dept C", `${T} Dept C · ${T} Co Y`, "departmentId");
    const text = await rp.locator("body").innerText();
    check("2d. combined filters applied server-side with pagination over the filtered set (20 of 22)", /Showing 1–20 of 22/.test(text), text.match(/Showing[^\n]*/)?.[0]);
    await Promise.all([rp.waitForURL((u) => u.searchParams.get("tab") === "history", { timeout: 60000 }), rp.getByRole("link", { name: "History" }).click()]);
    await rp.getByTestId("project-request-filters").waitFor();
    const u = new URL(rp.url());
    check("2e. switching to History keeps the filters (companyId, departmentId)", u.searchParams.get("companyId") === coY.id && u.searchParams.get("departmentId") === C.id, rp.url());
    await Promise.all([rp.waitForURL((x) => !x.searchParams.has("companyId") && !x.searchParams.has("departmentId"), { timeout: 60000 }), rp.getByRole("button", { name: "Clear filters" }).click()]);
    await rp.getByTestId("project-request-filters").waitFor();
    check("2f. Clear filters resets every filter to All (button disappears)", (await rp.getByRole("button", { name: "Clear filters" }).count()) === 0 && (await rp.locator("#pr-filter-company").innerText()).includes("All companies"));
    await rp.context().close();

    console.log("\n3. Mobile width");
    const mob = await login(browser, requester.email, { width: 390, height: 844 });
    await visit(mob, "/project-requests?tab=mine");
    check("3a. no page-level horizontal overflow at 390px", (await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await mob.context().close();
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["approvers", () => prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: ids.requests } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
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
