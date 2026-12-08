/**
 * Browser verification — global ADMIN management of Project Requests.
 *
 *  B1  ADMIN History: every request across companies/departments/statuses
 *      (the admin has no memberships at all), filter bar narrows via URL.
 *  B2  Department Manager History: unchanged (no admin filters, no Manage,
 *      only their decided in-scope requests); direct admin API → 403.
 *  B3  Manage a request assigned to ANOTHER intermediate approver: reassign
 *      (reason mandatory) — removed assignment kept and labelled; audit shown.
 *  B4  Administrative Override (approve intermediate) with confirmation +
 *      reason → Pending Final Approval; audit; then the EXISTING Final
 *      Approval dialog approves and hands over to Project setup.
 *  B5  Edit request + change destination department; audit lists the move.
 *  B6  Terminal request (rejected): no administrative actions offered.
 *  B7  Mobile (390px): History filters and the admin panel/dialog fit.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-request-admin-management.ts [screenshotDir]
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { membershipFixture } from "./membership-test-fixture";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const SHOTS = process.argv[2];
const RUN = Date.now();
const PASSWORD = `Am-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function session(browser: Browser, email: string, viewport = { width: 1440, height: 950 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`);
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return { page, close: () => ctx.close() };
}
const rowTitles = (page: Page) => page.locator("tbody tr td:first-child button").allInnerTexts();
const adminPanel = (page: Page) => page.getByTestId("pr-admin-panel");
async function openDetail(page: Page, id: string) {
  await page.goto(`${BASE}/project-requests/${id}`);
  await page.locator("h1").first().waitFor({ timeout: 120000 });
  await page.waitForFunction(() => document.readyState === "complete");
}
/** Opens an admin action, fills the mandatory reason (checking confirm is disabled without one), confirms, waits for the API response. */
async function runAdminAction(page: Page, button: string, confirmLabel: string, reason: string, before?: (dialog: ReturnType<Page["getByRole"]>) => Promise<void>) {
  await adminPanel(page).getByRole("button", { name: button }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  if (before) await before(dialog);
  const confirm = dialog.getByRole("button", { name: confirmLabel, exact: true });
  const disabledWithoutReason = await confirm.isDisabled();
  await dialog.locator("#pr-admin-reason").fill(reason);
  const resp = page.waitForResponse((r) => r.url().includes("/admin") && r.request().method() === "POST", { timeout: 30000 });
  await confirm.click();
  const res = await resp;
  await dialog.waitFor({ state: "hidden", timeout: 30000 });
  return { status: res.status(), disabledWithoutReason };
}

async function main() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const userIds: string[] = [];
  const requestIds: string[] = [];
  const companyIds: string[] = [];
  const mk = async (tag: string, role: Role = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `bvam-${tag}-${RUN}@kinsen.gr`, name: `BVAM ${tag} ${RUN}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    userIds.push(u.id);
    return u;
  };
  const c1 = await prisma.company.create({ data: { name: `BVAM C1 ${RUN}`, normalizedName: `bvam c1 ${RUN}` } });
  const c2 = await prisma.company.create({ data: { name: `BVAM C2 ${RUN}`, normalizedName: `bvam c2 ${RUN}` } });
  companyIds.push(c1.id, c2.id);
  const deptA = await createDepartment({ name: `BVAM A ${RUN}`, slug: `bvam-a-${RUN}` });
  const deptB = await createDepartment({ name: `BVAM B ${RUN}`, slug: `bvam-b-${RUN}` });
  await prisma.department.update({ where: { id: deptA.id }, data: { companyId: c1.id } });
  await prisma.department.update({ where: { id: deptB.id }, data: { companyId: c2.id } });
  const adminU = await mk("admin", Role.ADMIN);
  const manager = await mk("manager", Role.DEPARTMENT_MANAGER);
  const requester = await mk("requester");
  const mgr1 = await mk("mgr1"), mgr2 = await mk("mgr2");
  const role = await prisma.customRole.create({ data: { key: `BVAM_APPROVE_${RUN}`, name: `BVAM Approve ${RUN}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
  const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.approve" } });
  await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: perm.id } });
  await membershipFixture.create({ data: { userId: manager.id, departmentId: deptA.id, role: DepartmentRole.DEPARTMENT_MANAGER, customRoleId: role.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const mkReq = async (tag: string, data: Record<string, unknown>, approvers: string[] = []) => {
    const r = await prisma.projectRequest.create({
      data: { title: `BVAM ${tag} ${RUN}`, description: `Description of ${tag} request.`, importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits text here.", requesterId: requester.id, departmentId: deptA.id,
        intermediateApprovers: { create: approvers.map((approverId) => ({ approverId })) }, ...data },
    });
    requestIds.push(r.id);
    return r;
  };
  const rInter = await mkReq("Intermediate", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id]);
  const rFinalB = await mkReq("FinalB", { status: "PENDING_APPROVAL", departmentId: deptB.id });
  const rRejected = await mkReq("Rejected", { status: "REJECTED", rejectedAt: new Date(), approverId: manager.id });
  const rEdit = await mkReq("EditMe", { status: "PENDING_APPROVAL" });
  const rOverrideFinal = await mkReq("OverrideFinal", { status: "PENDING_APPROVAL" });
  // ADMIN without an ORDINARY approve grant: active custom role lacking projectRequest.approve.
  const noApproveRole = await prisma.customRole.create({ data: { key: `BVAM_NOAPPROVE_${RUN}`, name: `BVAM NoApprove ${RUN}`, isBuiltIn: false, scope: "GLOBAL" as any, isActive: true } });
  const adminNoGrant = await prisma.user.create({ data: { email: `bvam-admin-nogrant-${RUN}@kinsen.gr`, name: `BVAM admin-nogrant ${RUN}`, role: Role.ADMIN, customRoleId: noApproveRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
  userIds.push(adminNoGrant.id);
  const T = (r: { title: string }) => r.title;

  const browser = await chromium.launch();
  try {
    const a = await session(browser, adminU.email);
    const page = a.page;

    console.log("\n=== B1. ADMIN History ===\n");
    await page.goto(`${BASE}/project-requests?tab=history`);
    await page.getByTestId("project-request-filters").waitFor({ timeout: 120000 });
    let titles = await rowTitles(page);
    check("B1a. all four fixture requests (2 companies, every status) listed for an admin with no memberships", [rInter, rFinalB, rRejected, rEdit].every((r) => titles.includes(T(r))), titles.length);
    check("B1b. rows offer Manage", (await page.getByTestId("pr-manage-link").count()) >= 4);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/am-history.png` });
    check("B1a-2. the shared filter bar is shown; the removed \"Administrator view\" indicator is not", (await page.getByTestId("project-request-filters").count()) === 1 && (await page.getByText("Administrator view").count()) === 0);
    await page.locator("#pr-filter-company").click();
    await Promise.all([page.waitForURL((u) => u.searchParams.get("companyId") === c2.id, { timeout: 60000 }), page.getByRole("option", { name: c2.name, exact: true }).click()]);
    await page.getByRole("button", { name: T(rFinalB), exact: true }).waitFor({ timeout: 60000 });
    titles = await rowTitles(page);
    check("B1c. Company filter (UI → URL) narrows to company 2", titles.includes(T(rFinalB)) && !titles.includes(T(rInter)), titles);
    await page.locator("#pr-filter-status").click();
    await Promise.all([page.waitForURL((u) => u.searchParams.get("status") === "REJECTED", { timeout: 60000 }), page.getByRole("option", { name: "Rejected", exact: true }).click()]);
    await page.getByText("No Project Requests match these filters.").waitFor({ timeout: 60000 });
    check("B1d. combined filters (company 2 + Rejected) → empty state", true);

    console.log("\n=== B2. Department Manager — unchanged ===\n");
    const m = await session(browser, manager.email);
    await m.page.goto(`${BASE}/project-requests?tab=history&status=PENDING_APPROVAL`);
    await m.page.locator("table").waitFor({ timeout: 120000 });
    const mTitles = await rowTitles(m.page);
    check("B2a. no Administrator indicator, no Manage links — but the shared filter bar (every user)", (await m.page.getByText("Administrator view").count()) === 0 && (await m.page.getByTestId("pr-manage-link").count()) === 0 && (await m.page.getByTestId("project-request-filters").count()) === 1);
    check("B2b. History still only their decided in-scope requests (a ?status the tab doesn't contain is dropped)", mTitles.includes(T(rRejected)) && !mTitles.includes(T(rInter)) && !mTitles.includes(T(rEdit)) && !mTitles.includes(T(rFinalB)), mTitles);
    const forged = await m.page.request.post(`${BASE}/api/project-requests/${rEdit.id}/admin`, { data: { action: "skip_final", reason: "Not an admin." } });
    check("B2c. direct admin API call → 403, request unchanged", forged.status() === 403 && (await prisma.projectRequest.findUniqueOrThrow({ where: { id: rEdit.id } })).status === "PENDING_APPROVAL");
    await m.close();

    console.log("\n=== B3. Reassign (request assigned to another approver) ===\n");
    await page.goto(`${BASE}/project-requests?tab=history`);
    await page.getByTestId("project-request-filters").waitFor({ timeout: 120000 });
    await Promise.all([page.waitForURL((u) => u.pathname === `/project-requests/${rInter.id}`, { timeout: 60000 }), page.locator("tbody tr", { hasText: T(rInter) }).getByTestId("pr-manage-link").click()]);
    await adminPanel(page).waitFor({ timeout: 60000 });
    check("B3a. Manage opens the request with the Administration panel", await adminPanel(page).isVisible());
    const ra = await runAdminAction(page, "Reassign intermediate approvers", "Reassign approvers", "mgr1 is on extended leave.", async (dialog) => {
      await dialog.getByRole("button", { name: `Remove ${mgr1.name}` }).click();
      await dialog.getByLabel("Search users").fill(`BVAM mgr2 ${RUN}`);
      await dialog.getByTestId("pr-admin-user-option").first().click();
    });
    check("B3b. confirm disabled until a reason is given; reassignment 200", ra.disabledWithoutReason && ra.status === 200, ra);
    await page.getByTestId("pr-audit-history").waitFor({ timeout: 30000 });
    const body3 = await page.locator("main").innerText();
    check("B3c. mgr1 kept on record as 'Removed by administrator'; mgr2 Pending", body3.includes("Removed by administrator") && body3.includes(mgr2.name!));
    check("B3d. Administrative history shows the reassignment, the admin and the reason", body3.includes("Intermediate approvers reassigned") && body3.includes(adminU.name!) && body3.includes("mgr1 is on extended leave."));

    console.log("\n=== B4. Administrative Override → Final Approval (existing) ===\n");
    const ov = await runAdminAction(page, "Override: approve intermediate", "Override and approve", "Business-critical deadline; approver unreachable.");
    check("B4a. override confirmed with mandatory reason → 200", ov.disabledWithoutReason && ov.status === 200, ov);
    await page.getByText("Pending Final Approval").first().waitFor({ timeout: 30000 }).catch(() => {});
    const body4 = await page.locator("main").innerText();
    const dbInter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: rInter.id }, include: { intermediateApprovers: true } });
    check("B4b. request now awaiting Final Approval; mgr2's obligation 'Superseded by Administrative Override'; no approver impersonated",
      dbInter.status === "PENDING_APPROVAL" && dbInter.intermediateApprovers.every((x) => x.status !== "APPROVED") && body4.includes("Superseded by Administrative Override"));
    check("B4c. audit lists the override", body4.includes("Intermediate Approval approved by Administrative Override") && body4.includes("Business-critical deadline"));
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/am-detail-after-override.png`, fullPage: true });
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    const fin = page.getByRole("dialog", { name: "Approve Project Request" });
    await fin.waitFor();
    check("B4d. the existing Final Approval dialog (Department approval + assessment)", (await fin.innerText()).includes("Department approval") && (await fin.locator("#pr-decision-assessment").count()) === 1);
    await Promise.all([page.waitForURL((u) => u.pathname === "/projects/new" && u.searchParams.get("projectRequestId") === rInter.id, { timeout: 60000 }), fin.getByRole("button", { name: "Approve request" }).click()]);
    const approved = await prisma.projectRequest.findUniqueOrThrow({ where: { id: rInter.id } });
    check("B4e. final approval recorded for the admin; handed over to Project setup", approved.status === "APPROVED" && approved.approverId === adminU.id);

    console.log("\n=== B5. Edit + change department ===\n");
    await openDetail(page, rEdit.id);
    const ed = await runAdminAction(page, "Edit request", "Save changes", "Belongs to department B.", async (dialog) => {
      await dialog.locator("#pr-admin-title").fill(`BVAM EditMe ${RUN} edited`);
      await dialog.locator("#pr-admin-department-select").click();
      await page.getByRole("option", { name: deptB.name, exact: true }).click();
    });
    check("B5a. edit 200", ed.status === 200, ed);
    await page.getByRole("heading", { name: `BVAM EditMe ${RUN} edited` }).waitFor({ timeout: 30000 });
    const body5 = await page.locator("main").innerText();
    check("B5b. new title + department shown; audit shows Department A → B", body5.includes(deptB.name) && body5.includes(`Department: ${deptA.name} → ${deptB.name}`));

    console.log("\n=== B6. Terminal request ===\n");
    await openDetail(page, rRejected.id);
    check("B6. rejected request: panel says no administrative actions", await page.getByTestId("pr-admin-no-actions").isVisible());
    await a.close();

    console.log("\n=== B7. Mobile (390px) ===\n");
    const mob = await session(browser, adminU.email, { width: 390, height: 844 });
    await mob.page.goto(`${BASE}/project-requests?tab=history`);
    await mob.page.getByTestId("project-request-filters").waitFor({ timeout: 120000 });
    check("B7a. History + filters: no page-level horizontal overflow", (await mob.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    if (SHOTS) await mob.page.screenshot({ path: `${SHOTS}/am-mobile-history.png`, fullPage: true });
    await openDetail(mob.page, rFinalB.id);
    check("B7b. detail + admin panel: no horizontal overflow", (await mob.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 0);
    await adminPanel(mob.page).getByRole("button", { name: "Skip Final Approval" }).click();
    const dlg = mob.page.getByRole("dialog");
    await dlg.waitFor();
    const box = await dlg.boundingBox();
    check("B7c. admin dialog fits the viewport", !!box && box.x >= 0 && box.x + box.width <= 390, box);
    if (SHOTS) await mob.page.screenshot({ path: `${SHOTS}/am-mobile-dialog.png` });
    await dlg.getByRole("button", { name: "Cancel" }).click();
    await mob.close();

    console.log("\n=== B8. Final decision on administrative authority only ===\n");
    const ng = await session(browser, adminNoGrant.email);
    await openDetail(ng.page, rOverrideFinal.id);
    await adminPanel(ng.page).waitFor({ timeout: 60000 });
    check("B8a. no ordinary Approve/Reject offered; the panel offers the audited override instead",
      (await ng.page.getByRole("button", { name: "Approve", exact: true }).count()) === 0 && (await adminPanel(ng.page).getByRole("button", { name: "Override: final approve" }).isVisible()));
    await adminPanel(ng.page).getByRole("button", { name: "Override: final approve" }).click();
    const fd = ng.page.getByRole("dialog");
    await fd.waitFor();
    const confirmF = fd.getByRole("button", { name: "Override and approve", exact: true });
    const disabledF = await confirmF.isDisabled();
    await fd.locator("#pr-admin-reason").fill("Department head unavailable; contractual deadline.");
    await Promise.all([ng.page.waitForURL((u) => u.pathname === "/projects/new" && u.searchParams.get("projectRequestId") === rOverrideFinal.id, { timeout: 60000 }), confirmF.click()]);
    const of = await prisma.projectRequest.findUniqueOrThrow({ where: { id: rOverrideFinal.id } });
    const ofEv = await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: rOverrideFinal.id } });
    check("B8b. reason mandatory; APPROVED by that admin; FINAL_OVERRIDE_APPROVED audit with the reason; handed over to Project setup",
      disabledF && of.status === "APPROVED" && of.approverId === adminNoGrant.id && ofEv?.action === "FINAL_OVERRIDE_APPROVED" && ofEv.actorId === adminNoGrant.id && ofEv.reason.startsWith("Department head unavailable"));
    await openDetail(ng.page, rOverrideFinal.id);
    check("B8c. Administrative history shows the final override", (await ng.page.getByTestId("pr-audit-history").innerText()).includes("Final Approval approved by Administrative Override"));
    await ng.close();
  } finally {
    await browser.close();
    await prisma.projectRequestAuditEvent.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.project.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.projectRequestSetupReminder.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { roleKey: role.key } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.customRole.deleteMany({ where: { id: { in: [role.id, noApproveRole.id] } } }).catch(() => {});
    for (const d of [deptA.id, deptB.id]) {
      for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: d } }).catch(() => {});
      await prisma.department.delete({ where: { id: d } }).catch((e) => console.warn("cleanup department", e.message));
    }
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
