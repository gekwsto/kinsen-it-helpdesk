/**
 * Browser verification — projectStatus.manage in the real UI.
 *
 *  1. Roles & Permissions: listed under "Projects" as projectStatus.manage /
 *     "Manage Project Statuses"; grantable to a GLOBAL role, disabled
 *     (Administrator-only) for a DEPARTMENT role.
 *  2. Granting it (checkbox) lets a non-admin see Administration -> Project
 *     Statuses and use the page.
 *  3. Revoking it (checkbox) removes the menu entry and page access.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-status-manage-permission.ts
 */
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, RoleScope } from "@prisma/client";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Psm-${RUN}-Pw!`;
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
const settle = (p: Page) => p.waitForLoadState("networkidle").catch(() => undefined).then(() => p.waitForTimeout(600));

async function main() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const admin = await prisma.user.create({ data: { email: `bvpsm-admin-${RUN}@kinsen.gr`, name: "BVPSM Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const globalRole = await prisma.customRole.create({ data: { key: `BVPSM_G_${RUN}`, name: `BVPSM Global ${RUN}`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
  const deptRole = await prisma.customRole.create({ data: { key: `BVPSM_D_${RUN}`, name: `BVPSM Dept ${RUN}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
  const user = await prisma.user.create({ data: { email: `bvpsm-user-${RUN}@kinsen.gr`, name: "BVPSM User", role: Role.USER, customRoleId: globalRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectStatus.manage" } });
  const granted = () => prisma.rolePermission.findUnique({ where: { roleKey_permissionId: { roleKey: globalRole.key, permissionId: perm.id } } });

  const browser = await chromium.launch();
  try {
    const actx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const apage = await actx.newPage();
    await loginAs(apage, admin.email);
    const openRole = async (name: string, tab: "Global Roles" | "Department Roles" = "Global Roles") => {
      await apage.goto(`${BASE}/admin/roles`, { waitUntil: "domcontentloaded" });
      await apage.getByRole("button", { name: tab }).first().waitFor({ timeout: 60000 });
      await settle(apage);
      if (tab === "Department Roles") {
        await apage.getByRole("button", { name: tab }).first().click();
        await apage.waitForTimeout(500);
      }
      await apage.getByText(name, { exact: true }).first().waitFor({ timeout: 30000 });
      await apage.getByText(name, { exact: true }).first().click();
      await apage.waitForTimeout(800);
    };
    const permRow = () => apage.locator("label").filter({ hasText: "projectStatus.manage" });

    console.log("\n=== 1. Roles & Permissions ===\n");
    await openRole(`BVPSM Global ${RUN}`);
    await permRow().waitFor({ timeout: 15000 });
    const card = apage.locator("div").filter({ has: permRow() }).filter({ hasText: "Projects" }).last();
    check("1a. listed under 'Projects' as projectStatus.manage with label 'Manage Project Statuses'", (await card.count()) > 0 && ((await permRow().textContent()) ?? "").includes("Manage Project Statuses"));
    check("1b. grantable (enabled, unchecked) for a GLOBAL role", (await permRow().locator('input[type="checkbox"]').isEnabled()) && !(await permRow().locator('input[type="checkbox"]').isChecked()));
    await openRole(`BVPSM Dept ${RUN}`, "Department Roles");
    await permRow().waitFor({ timeout: 15000 });
    check("1c. DEPARTMENT role: disabled, marked Administrator-only (global-only permission)", (await permRow().locator('input[type="checkbox"]').isDisabled()) && ((await permRow().textContent()) ?? "").includes("Administrator only"));

    console.log("\n=== 2. Grant -> non-admin can manage ===\n");
    const uctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const upage = await uctx.newPage();
    await loginAs(upage, user.email);
    await upage.goto(`${BASE}/admin/project-statuses`, { waitUntil: "domcontentloaded" });
    await upage.waitForURL((u) => !u.pathname.startsWith("/admin/project-statuses"), { timeout: 30000 }).catch(() => undefined);
    check("2a. before the grant: page redirects away", !new URL(upage.url()).pathname.startsWith("/admin/project-statuses"), upage.url());
    await openRole(`BVPSM Global ${RUN}`);
    await permRow().locator('input[type="checkbox"]').click();
    for (let i = 0; i < 40 && !(await granted()); i++) await apage.waitForTimeout(250);
    check("2b. checking it in Roles & Permissions grants it", !!(await granted()));
    await upage.goto(`${BASE}/dashboard`, { waitUntil: "domcontentloaded" });
    await settle(upage);
    await upage.getByRole("button", { name: "Administration" }).first().click().catch(() => undefined);
    await upage.waitForTimeout(400);
    check("2c. menu: Administration -> Project Statuses visible to the non-admin", (await upage.locator('a[href="/admin/project-statuses"]').count()) > 0);
    check("2d. ...but no unrelated admin entries (Users, Roles & Permissions)", (await upage.locator('a[href="/admin/users"]').count()) === 0 && (await upage.locator('a[href="/admin/roles"]').count()) === 0);
    await upage.goto(`${BASE}/admin/project-statuses`, { waitUntil: "domcontentloaded" });
    await upage.getByTestId("project-status-table").waitFor({ timeout: 60000 });
    check("2e. page opens with the status table and management controls", (await upage.getByRole("button", { name: "New Project Status" }).isVisible()));

    console.log("\n=== 3. Revoke ===\n");
    await openRole(`BVPSM Global ${RUN}`);
    await permRow().locator('input[type="checkbox"]').click();
    // Removing a permission asks for confirmation (existing Roles UI behavior).
    const dlg = apage.getByRole("dialog").filter({ hasText: "Remove Permission" });
    await dlg.waitFor({ timeout: 10000 });
    check("3a. unchecking asks for confirmation naming projectStatus.manage", ((await dlg.textContent()) ?? "").includes("projectStatus.manage"));
    await dlg.getByRole("button", { name: /Remove/ }).last().click();
    for (let i = 0; i < 40 && (await granted()); i++) await apage.waitForTimeout(250);
    check("3a. ...confirming revokes it", !(await granted()));
    await upage.goto(`${BASE}/admin/project-statuses`, { waitUntil: "domcontentloaded" });
    await upage.waitForURL((u) => !u.pathname.startsWith("/admin/project-statuses"), { timeout: 30000 }).catch(() => undefined);
    check("3b. page access removed", !new URL(upage.url()).pathname.startsWith("/admin/project-statuses"), upage.url());
    await settle(upage);
    await upage.getByRole("button", { name: "Administration" }).first().click().catch(() => undefined);
    await upage.waitForTimeout(400);
    check("3c. menu entry gone", (await upage.locator('a[href="/admin/project-statuses"]').count()) === 0);
    await uctx.close();
    await actx.close();
  } finally {
    await browser.close();
    await prisma.notification.deleteMany({ where: { userId: { in: [admin.id, user.id] } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, user.id] } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: [globalRole.key, deptRole.key] } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { id: { in: [globalRole.id, deptRole.id] } } }).catch((e) => console.warn("cleanup roles", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
