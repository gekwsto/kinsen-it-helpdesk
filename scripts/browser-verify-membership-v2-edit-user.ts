/**
 * Browser acceptance — Admin → Users → Edit User membership editor (membership v2).
 *
 *  1. The dialog loads the CURRENT server state (placement, every grant
 *     source, legacy access, revoked rows) — not the list's cached copy.
 *  2. Restore a revoked membership -> MANUAL grant, persisted immediately.
 *  3. Change a role on a SQLGeneral-granted department -> MANUAL grant; the
 *     SQLGeneral grant and placement provenance are untouched.
 *  4. Block a department (reason required) -> persistent suppression.
 *  5. Stale view: a sync changes the user while the dialog is open -> the next
 *     action gets a 409, the dialog shows the fresh state, nothing is written.
 *  6. Primary change with "Keep access to the previous primary" (default ON).
 *  7. Membership history lists the changes with actors.
 *  8. The restored membership survives the user's next Microsoft login.
 *
 * Usage: BASE_URL=http://localhost:3000 node --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-membership-v2-edit-user.ts [screenshotDir]
 */
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, OrganizationNodeSource } from "@prisma/client";
import { mutateMemberships, getMembershipState } from "@/lib/services/membership/membership-service";
import { normalizeCompanyName, normalizeDepartmentName } from "@/lib/services/organization-normalization";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.argv[2];
const RUN = Date.now();
const PASSWORD = `Mv2-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false }); };

async function main() {
  const deptIds: string[] = [];
  const co = await prisma.company.create({ data: { name: `MV2UI Co ${RUN}`, normalizedName: normalizeCompanyName(`MV2UI Co ${RUN}`), importSource: OrganizationNodeSource.SQLGENERAL } });
  const mk = async (n: string) => {
    const d = await prisma.department.create({ data: { name: `${n} ${RUN}`, normalizedName: normalizeDepartmentName(`${n} ${RUN}`), slug: `mv2ui-${n.toLowerCase()}-${RUN}`, companyId: co.id } });
    deptIds.push(d.id);
    return d;
  };
  const finance = await mk("Finance"), legal = await mk("Legal"), hrA = await mk("HRA"), revoked = await mk("Revoked"), legacyDept = await mk("Legacy");
  const hash = await bcrypt.hash(PASSWORD, 10);
  const admin = await prisma.user.create({ data: { email: `mv2ui-admin-${RUN}@kinsen.gr`, name: "MV2UI Admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  const target = await prisma.user.create({ data: { email: `mv2ui-target-${RUN}@kinsen.gr`, name: `MV2UI Target ${RUN}`, role: Role.USER, authProvider: AuthProvider.MICROSOFT, isActive: true } });

  // Target: Microsoft placement in Finance, a SQLGeneral HR grant in HRA, a migrated legacy grant, and a revoked (inactive) row.
  await mutateMemberships(target.id, { type: "MICROSOFT_LOGIN" }, [{ kind: "setPlacement", departmentId: finance.id, source: "MICROSOFT", role: DepartmentRole.REQUESTER }]);
  await mutateMemberships(target.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: hrA.id, role: DepartmentRole.REQUESTER }] }]);
  await mutateMemberships(target.id, { type: "SYSTEM" }, [
    { kind: "fixtureMaterialize", departmentId: revoked.id, row: { role: DepartmentRole.AGENT_ASSIGNEE, source: "SQLGENERAL_DEPARTMENT", isActive: false } },
  ]);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('app.membership_writer','v2',true)`);
    await tx.departmentAccessGrant.create({ data: { userId: target.id, departmentId: legacyDept.id, source: "LEGACY_UNVERIFIED", role: DepartmentRole.VIEWER, sourceDetail: "MICROSOFT_GROUP", reason: "migration_backfill" } });
    await tx.departmentMembership.create({ data: { userId: target.id, departmentId: legacyDept.id, role: DepartmentRole.VIEWER, source: "MICROSOFT_GROUP" } });
  });
  const row = (departmentId: string) => prisma.departmentMembership.findUnique({ where: { userId_departmentId: { userId: target.id, departmentId } } });

  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await page.goto(`${BASE}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", admin.email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);

    const openEdit = async () => {
      await page.goto(`${BASE}/admin/users?search=${encodeURIComponent(target.email)}`);
      const tr = page.locator("tr", { hasText: target.email });
      await tr.waitFor({ timeout: 120000 });
      await tr.locator("button").last().click();
      await page.getByTestId("user-department-memberships").waitFor({ timeout: 60000 });
      await page.waitForTimeout(500);
    };
    const rowEl = (deptId: string) => page.locator(`[data-testid="membership-row"][data-department-id="${deptId}"]`);
    const waitAction = (method = "POST") => page.waitForResponse((r) => r.url().includes(`/api/admin/users/${target.id}/memberships`) && r.request().method() === method, { timeout: 30000 });

    console.log("\n=== 1. Fresh state on open ===\n");
    await openEdit();
    const finTxt = await rowEl(finance.id).innerText();
    const hrTxt = await rowEl(hrA.id).innerText();
    const legTxt = await rowEl(legacyDept.id).innerText();
    const revTxt = await rowEl(revoked.id).innerText();
    check("1a. Finance: Primary · Microsoft, access from Primary placement", /Primary · Microsoft/.test(finTxt) && /Primary placement/.test(finTxt), finTxt);
    check("1b. HRA: access from SQLGeneral HR department", /SQLGeneral HR department/.test(hrTxt), hrTxt);
    check("1c. Legacy department: Legacy — unverified, with Confirm / Remove legacy actions", /Legacy — unverified/.test(legTxt) && /Confirm legacy access/.test(legTxt), legTxt);
    check("1d. Revoked row shown as Revoked with a Restore action", /Revoked/.test(revTxt) && /Restore/.test(revTxt), revTxt);
    await shot(page, "mv2-edit-user-open");

    console.log("\n=== 2. Restore ===\n");
    const [r2] = await Promise.all([waitAction(), rowEl(revoked.id).getByRole("button", { name: "Restore" }).click()]);
    const rr = await row(revoked.id);
    check("2. Restore -> 200; DB row active, MANUAL, original role kept (persisted immediately, before Save)", r2.status() === 200 && rr?.isActive === true && rr.source === "MANUAL" && rr.role === "AGENT_ASSIGNEE");

    console.log("\n=== 3. Role change on a SQLGeneral-granted department ===\n");
    await rowEl(hrA.id).getByRole("combobox").click();
    const [r3] = await Promise.all([waitAction(), page.getByRole("option", { name: "Agent / Assignee", exact: true }).click()]);
    const grants = await prisma.departmentAccessGrant.findMany({ where: { userId: target.id, departmentId: hrA.id }, orderBy: { source: "asc" } });
    check("3a. role change -> MANUAL grant added; the SQLGeneral HR grant is untouched", r3.status() === 200 && grants.map((g) => `${g.source}:${g.role}`).join(",") === "MANUAL:AGENT_ASSIGNEE,SQLGENERAL_HR:REQUESTER", grants.map((g) => g.source));
    check("3b. placement provenance unchanged (still MICROSOFT)", (await prisma.userDepartmentPlacement.findUnique({ where: { userId: target.id } }))?.source === "MICROSOFT");
    await page.waitForTimeout(300);
    check("3c. the row now lists Manual (admin) + SQLGeneral HR department", /Manual \(admin\)[\s\S]*SQLGeneral HR department/.test(await rowEl(hrA.id).innerText()));

    console.log("\n=== 4. Block ===\n");
    await rowEl(legacyDept.id).getByRole("button", { name: /Block/ }).click();
    const dlg = page.getByRole("dialog").filter({ hasText: "Block " });
    await dlg.getByLabel("Block reason").fill("Contractor left");
    const [r4] = await Promise.all([waitAction(), dlg.getByRole("button", { name: "Block access" }).click()]);
    check("4. block with reason -> suppression persisted; row shows Blocked + Unblock", r4.status() === 200 && !!(await prisma.departmentAccessSuppression.findUnique({ where: { userId_departmentId: { userId: target.id, departmentId: legacyDept.id } } })) && /Blocked[\s\S]*Unblock/.test(await rowEl(legacyDept.id).innerText()));
    await shot(page, "mv2-edit-user-after-actions");

    console.log("\n=== 5. Stale view -> 409 + fresh state, nothing written ===\n");
    // A SQLGeneral sync changes the user while the dialog stays open.
    await mutateMemberships(target.id, { type: "SQLGENERAL_WORKER" }, [{ kind: "reconcileSourceGrants", source: "SQLGENERAL_HR", desired: [{ departmentId: legal.id, role: DepartmentRole.REQUESTER }] }]);
    const manualBefore = await prisma.departmentAccessGrant.count({ where: { userId: target.id, source: "MANUAL" } });
    const [r5] = await Promise.all([waitAction(), rowEl(revoked.id).getByRole("button", { name: "Remove manual access" }).click()]);
    await page.waitForTimeout(500);
    check("5a. the stale action gets 409 (membership_version_conflict)", r5.status() === 409);
    check("5b. nothing was written (manual grants unchanged)", (await prisma.departmentAccessGrant.count({ where: { userId: target.id, source: "MANUAL" } })) === manualBefore && (await row(revoked.id))?.isActive === true);
    check("5c. the dialog now shows the fresh state (the sync's new Legal grant appears)", (await rowEl(legal.id).count()) === 1 && /SQLGeneral HR department/.test(await rowEl(legal.id).innerText()));
    check("5d. the dialog's version matches the server", (await page.getByTestId("user-department-memberships").getAttribute("data-version")) === (await getMembershipState(target.id)).version);

    console.log("\n=== 6. Primary change with keep-previous-access (default ON) ===\n");
    const dialog = page.getByRole("dialog").first();
    await dialog.getByRole("combobox").filter({ hasText: finance.name }).first().click();
    await page.getByRole("option", { name: legal.name, exact: true }).click();
    const keep = page.getByTestId("keep-previous-access");
    check("6a. keep-previous-access option appears, checked by default", (await keep.isVisible()) && (await keep.locator("input").isChecked()));
    const [r6] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/admin/users/${target.id}`) && r.request().method() === "PATCH", { timeout: 30000 }),
      page.getByRole("button", { name: "Save Changes" }).click(),
    ]);
    await page.waitForTimeout(800);
    const p = await prisma.userDepartmentPlacement.findUnique({ where: { userId: target.id } });
    const fin = await row(finance.id);
    check("6b. Save -> 200; placement Legal (MANUAL); Finance kept as a MANUAL grant", r6.status() === 200 && p?.departmentId === legal.id && p.source === "MANUAL" && fin?.isActive === true && fin.source === "MANUAL");
    check("6c. User.departmentId mirrors the new primary", (await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).departmentId === legal.id);

    console.log("\n=== 7. History ===\n");
    await openEdit();
    check("7a. re-opened dialog shows Legal as Primary · set by admin", /Primary · set by admin/.test(await rowEl(legal.id).innerText()));
    await page.getByRole("button", { name: /Show membership history/ }).click();
    const hist = page.getByTestId("membership-history");
    await hist.locator("li", { hasText: /grant created/ }).first().waitFor({ timeout: 20000 });
    const histTxt = await hist.innerText();
    check("7b. history lists admin actions (grant created / suppression created / placement set) with the admin's name and SQLGeneral sync", /grant created/.test(histTxt) && /suppression created/.test(histTxt) && /placement set/.test(histTxt) && histTxt.includes("MV2UI Admin") && /SQLGeneral sync/.test(histTxt), histTxt.slice(0, 400));
    await shot(page, "mv2-edit-user-history");

    console.log("\n=== 8. Restored membership survives a Microsoft login ===\n");
    await mutateMemberships(target.id, { type: "MICROSOFT_LOGIN" }, [{ kind: "reconcileSourceGrants", source: "MICROSOFT_MAPPING", desired: [] }], { observed: { source: "MICROSOFT", observedAt: new Date() } });
    const after = await row(revoked.id);
    check("8. after the login's mapping sync the restored membership is still active (MANUAL)", after?.isActive === true && after.source === "MANUAL");

    console.log("\n=== Mobile layout ===\n");
    const mob = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    await mob.goto(`${BASE}/login`);
    await mob.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await mob.fill("#credentials-email", admin.email);
    await mob.fill("#credentials-password", PASSWORD);
    await Promise.all([mob.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), mob.click('button:has-text("Sign in as Admin")')]);
    await mob.goto(`${BASE}/admin/users?search=${encodeURIComponent(target.email)}`);
    const mtr = mob.locator("tr", { hasText: target.email });
    await mtr.waitFor({ timeout: 120000 });
    await mtr.locator("button").last().click();
    await mob.getByTestId("user-department-memberships").waitFor({ timeout: 60000 });
    const overflow = await mob.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("M. mobile: memberships editor renders without horizontal page overflow", overflow <= 0, overflow);
    await shot(mob, "mv2-edit-user-mobile");
  } finally {
    await browser.close();
    await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: [admin.id, target.id] } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: [admin.id, target.id] } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [admin.id, target.id] } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
    await prisma.company.delete({ where: { id: co.id } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
