/**
 * Browser verification — Quick View / Quick Accept / Quick Reject on
 * "Awaiting My Intermediate Approval" (/project-requests?tab=awaitingIntermediate).
 *
 *  B1  rows show Quick View + Approve + Reject.
 *  B2  Quick View opens in place (no navigation) with the request details and
 *      its intermediate approvers; its footer offers Approve / Reject.
 *  B3  Approve from Quick View: the shared dialog in its intermediate form
 *      ("Intermediate approval", no assessment field); a double click on
 *      confirm sends exactly ONE POST to /intermediate-approval and none to
 *      the final /approval; the row leaves the list without navigation; DB.
 *  B4  Reject from the row: row leaves the list; request REJECTED; requester
 *      notified.
 *  B5  Errors: a 500 keeps the dialog open with the message inline (retry
 *      then succeeds); a 409 (decided elsewhere) closes it, toasts and
 *      refreshes the row away.
 *  B6  Mobile (390px): no page-level horizontal overflow; row actions
 *      reachable; dialogs fit the viewport.
 *  B7  Second approver completes unanimity → the final approver's "Awaiting
 *      My Approval" shows it with the UNCHANGED final dialog (assessment
 *      field, "Department approval").
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-request-intermediate-quick-actions.ts [screenshotDir]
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
const PASSWORD = `Iq-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const TAB = "/project-requests?tab=awaitingIntermediate";

async function session(browser: Browser, email: string, viewport = { width: 1400, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const posts = { intermediate: 0, final: 0, log: [] as string[] };
  page.on("response", (r) => {
    if (r.request().method() === "POST" && r.url().includes("/api/project-requests/")) posts.log.push(`${r.status()} ${r.url().split("/api/project-requests/")[1]} ${r.request().postData()}`);
  });
  page.on("request", (r) => {
    if (r.method() !== "POST") return;
    if (/\/api\/project-requests\/[^/]+\/intermediate-approval$/.test(r.url())) posts.intermediate++;
    else if (/\/api\/project-requests\/[^/]+\/approval$/.test(r.url())) posts.final++;
  });
  await page.goto(`${BASE}/login`);
  await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return { page, posts, close: () => ctx.close() };
}
// By text, NOT getByRole: an open modal aria-hides the page behind it, which
// would make a role-based row locator report "detached" while the row is
// still there.
const rowOf = (page: Page, title: string) => page.locator("tbody tr", { hasText: title });
const decisionResponse = (page: Page, id: string) =>
  page.waitForResponse((r) => r.url().endsWith(`/api/project-requests/${id}/intermediate-approval`) && r.request().method() === "POST", { timeout: 30000 });
async function openTab(page: Page, tab = TAB, waitTitle?: string) {
  await page.goto(`${BASE}${tab}`);
  if (waitTitle) await rowOf(page, waitTitle).waitFor({ timeout: 120000 });
  else await page.locator("table").waitFor({ timeout: 120000 });
  // Hydrated: the client table's buttons respond (Next marks the root once hydrated — wait for a click handler to work by probing the Preview dialog later).
  await page.waitForFunction(() => document.readyState === "complete");
}

async function main() {
  const dept = await createDepartment({ name: `BVIQ Dept ${RUN}`, slug: `bviq-dept-${RUN}` });
  const hash = await bcrypt.hash(PASSWORD, 10);
  const userIds: string[] = [];
  const requestIds: string[] = [];
  const mk = async (tag: string) => {
    const u = await prisma.user.create({ data: { email: `bviq-${tag.toLowerCase()}-${RUN}@kinsen.gr`, name: `BVIQ ${tag} ${RUN}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    userIds.push(u.id);
    return u;
  };
  const requester = await mk("requester");
  const mgrA = await mk("mgrA");
  const mgrB = await mk("mgrB");
  const finalApprover = await mk("final");
  const role = await prisma.customRole.create({ data: { key: `BVIQ_FINAL_${RUN}`, name: `BVIQ Final ${RUN}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
  const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.approve" } });
  await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: perm.id } });
  await membershipFixture.create({ data: { userId: finalApprover.id, departmentId: dept.id, role: DepartmentRole.VIEWER, customRoleId: role.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const mkRequest = async (tag: string, approvers: string[]) => {
    const r = await prisma.projectRequest.create({
      data: { title: `BVIQ ${tag} ${RUN}`, description: `Description of ${tag}.`, importance: 2, teamConcerned: "Ops", expectedBenefits: "Faster delivery.",
        departmentId: dept.id, requesterId: requester.id, status: "PENDING_INTERMEDIATE_APPROVAL", intermediateApprovers: { create: approvers.map((approverId) => ({ approverId })) } },
    });
    requestIds.push(r.id);
    return r;
  };
  const r1 = await mkRequest("Accept", [mgrA.id, mgrB.id]);
  const r2 = await mkRequest("Reject", [mgrA.id]);
  const r3 = await mkRequest("Conflict", [mgrA.id]);
  const r4 = await mkRequest("ServerError", [mgrA.id]);
  const T = (r: { title: string }) => r.title;

  const browser = await chromium.launch();
  try {
    const a = await session(browser, mgrA.email);
    const page = a.page;

    console.log("\n=== B1/B2. List + Quick View ===\n");
    await openTab(page, TAB, T(r1));
    const row1 = rowOf(page, T(r1));
    check("B1. row shows Quick View, Approve and Reject", (await row1.getByRole("button", { name: "Preview this request", exact: true }).count()) === 1 &&
      (await row1.getByRole("button", { name: "Approve", exact: true }).count()) === 1 && (await row1.getByRole("button", { name: "Reject", exact: true }).count()) === 1);
    const urlBefore = page.url();
    await row1.getByRole("button", { name: "Preview this request", exact: true }).click();
    const preview = page.getByRole("dialog");
    await preview.waitFor();
    const pText = await preview.innerText();
    check("B2a. Quick View opens in place (URL unchanged)", page.url() === urlBefore);
    check("B2b. shows title, description and both intermediate approvers (Pending)", pText.includes(T(r1)) && pText.includes("Description of Accept.") && pText.includes(mgrA.name!) && pText.includes(mgrB.name!) && (pText.match(/Pending/g) ?? []).length >= 2, pText.slice(0, 400));
    check("B2c. Quick View footer offers Approve and Reject", (await preview.getByRole("button", { name: "Approve", exact: true }).count()) === 1 && (await preview.getByRole("button", { name: "Reject", exact: true }).count()) === 1);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/iq-preview.png` });

    console.log("\n=== B3. Quick Accept (from Quick View) ===\n");
    await preview.getByRole("button", { name: "Approve", exact: true }).click();
    const decision = page.getByRole("dialog", { name: "Approve Project Request" });
    await decision.waitFor();
    check("B3a. shared dialog in intermediate form: 'Intermediate approval', no assessment field", (await decision.innerText()).includes("Intermediate approval") && (await decision.locator("#pr-decision-assessment").count()) === 0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/iq-decision.png` });
    const resp = page.waitForResponse((r) => r.url().endsWith(`/api/project-requests/${r1.id}/intermediate-approval`) && r.request().method() === "POST");
    await decision.getByRole("button", { name: "Approve request" }).dblclick();
    const res = await resp;
    await decision.waitFor({ state: "hidden" });
    await row1.waitFor({ state: "detached", timeout: 30000 });
    check("B3b. exactly ONE intermediate POST (200), ZERO final /approval POSTs, despite a double click", a.posts.intermediate === 1 && a.posts.final === 0 && res.status() === 200, a.posts);
    check("B3c. success toast", await page.getByText("Intermediate approval recorded").first().isVisible());
    check("B3d. row left the list without navigation", new URL(page.url()).pathname === "/project-requests" && new URL(page.url()).searchParams.get("tab") === "awaitingIntermediate");
    const aRow = await prisma.projectRequestIntermediateApprover.findUnique({ where: { projectRequestId_approverId: { projectRequestId: r1.id, approverId: mgrA.id } } });
    check("B3e. DB: A's decision APPROVED; request still intermediate (B pending)", aRow?.status === "APPROVED" && (await prisma.projectRequest.findUnique({ where: { id: r1.id } }))?.status === "PENDING_INTERMEDIATE_APPROVAL");

    console.log("\n=== B4. Quick Reject (from the row) ===\n");
    const row2 = rowOf(page, T(r2));
    await row2.getByRole("button", { name: "Reject", exact: true }).click();
    const rej = page.getByRole("dialog", { name: "Reject Project Request" });
    await rej.waitFor();
    const rejResp = decisionResponse(page, r2.id);
    await rej.getByRole("button", { name: "Reject request" }).click();
    await rejResp;
    await rej.waitFor({ state: "hidden" });
    await row2.waitFor({ state: "detached", timeout: 30000 });
    const r2After = await prisma.projectRequest.findUnique({ where: { id: r2.id } });
    const note = await prisma.notification.count({ where: { userId: requester.id, link: `/project-requests/${r2.id}` } });
    check("B4. row gone; request REJECTED; requester notified", r2After?.status === "REJECTED" && note === 1, { status: r2After?.status, note, r2: r2.id, log: a.posts.log });

    console.log("\n=== B5. Error handling ===\n");
    const row4 = rowOf(page, T(r4));
    await page.route(`**/api/project-requests/${r4.id}/intermediate-approval`, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "Simulated server failure" }) }));
    await row4.getByRole("button", { name: "Approve", exact: true }).click();
    const errDlg = page.getByRole("dialog", { name: "Approve Project Request" });
    await errDlg.waitFor();
    await errDlg.getByRole("button", { name: "Approve request" }).click();
    await errDlg.getByText("Simulated server failure").waitFor({ timeout: 15000 });
    check("B5a. 500 → dialog stays open with the error inline; row still listed", (await errDlg.isVisible()) && (await row4.count()) === 1);
    await page.unroute(`**/api/project-requests/${r4.id}/intermediate-approval`);
    const retryResp = decisionResponse(page, r4.id);
    await errDlg.getByRole("button", { name: "Approve request" }).click();
    await retryResp;
    await errDlg.waitFor({ state: "hidden" });
    await row4.waitFor({ state: "detached", timeout: 30000 });
    check("B5b. retry succeeds and the row leaves", (await prisma.projectRequestIntermediateApprover.findFirst({ where: { projectRequestId: r4.id } }))?.status === "APPROVED");
    const row3 = rowOf(page, T(r3));
    await row3.getByRole("button", { name: "Approve", exact: true }).click();
    const cDlg = page.getByRole("dialog", { name: "Approve Project Request" });
    await cDlg.waitFor();
    // Decided elsewhere meanwhile (e.g. from the detail page in another tab).
    await prisma.projectRequestIntermediateApprover.updateMany({ where: { projectRequestId: r3.id }, data: { status: "APPROVED", decidedAt: new Date() } });
    const cResp = decisionResponse(page, r3.id);
    await cDlg.getByRole("button", { name: "Approve request" }).click();
    check("B5c-pre. server answered 409", (await cResp).status() === 409);
    await cDlg.waitFor({ state: "hidden" });
    await row3.waitFor({ state: "detached", timeout: 30000 });
    check("B5c. 409 → dialog closed, error toast, list refreshed (row gone)", !(await cDlg.isVisible()) && (await page.getByText(/no longer awaiting your intermediate approval/i).first().isVisible()));

    console.log("\n=== B6. Mobile (390px) ===\n");
    await prisma.projectRequestIntermediateApprover.updateMany({ where: { projectRequestId: r3.id }, data: { status: "PENDING", decidedAt: null } });
    const m = await session(browser, mgrA.email, { width: 390, height: 844 });
    await openTab(m.page, TAB, T(r3));
    const overflow = await m.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check("B6a. no page-level horizontal overflow", overflow <= 0, overflow);
    const mRow = rowOf(m.page, T(r3));
    const mApprove = mRow.getByRole("button", { name: "Approve", exact: true });
    await mApprove.scrollIntoViewIfNeeded();
    const box = await mApprove.boundingBox();
    check("B6b. row Approve reachable inside the viewport", !!box && box.x >= 0 && box.x + box.width <= 390, box);
    if (SHOTS) await m.page.screenshot({ path: `${SHOTS}/iq-mobile-list.png` });
    await mRow.getByRole("button", { name: "Preview this request", exact: true }).click();
    const mPrev = m.page.getByRole("dialog");
    await mPrev.waitFor();
    const pBox = await mPrev.boundingBox();
    check("B6c. Quick View fits the viewport, actions visible", !!pBox && pBox.x >= 0 && pBox.x + pBox.width <= 390 && (await mPrev.getByRole("button", { name: "Approve", exact: true }).isVisible()), pBox);
    if (SHOTS) await m.page.screenshot({ path: `${SHOTS}/iq-mobile-preview.png` });
    await mPrev.getByRole("button", { name: "Reject", exact: true }).click();
    const mDec = m.page.getByRole("dialog", { name: "Reject Project Request" });
    await mDec.waitFor();
    const dBox = await mDec.boundingBox();
    check("B6d. decision dialog fits the viewport", !!dBox && dBox.x >= 0 && dBox.x + dBox.width <= 390, dBox);
    await mDec.getByRole("button", { name: "Cancel" }).click();
    await m.close();

    console.log("\n=== B7. Unanimity → Final Approval (unchanged) ===\n");
    await a.close();
    const b = await session(browser, mgrB.email);
    await openTab(b.page, TAB, T(r1));
    await rowOf(b.page, T(r1)).getByRole("button", { name: "Approve", exact: true }).click();
    const bDlg = b.page.getByRole("dialog", { name: "Approve Project Request" });
    await bDlg.waitFor();
    const bResp = decisionResponse(b.page, r1.id);
    await bDlg.getByRole("button", { name: "Approve request" }).click();
    await bResp;
    await bDlg.waitFor({ state: "hidden" });
    await rowOf(b.page, T(r1)).waitFor({ state: "detached", timeout: 30000 });
    check("B7a. second approver's quick approve → PENDING_APPROVAL", (await prisma.projectRequest.findUnique({ where: { id: r1.id } }))?.status === "PENDING_APPROVAL" && b.posts.final === 0);
    await b.close();
    const f = await session(browser, finalApprover.email);
    await openTab(f.page, "/project-requests?tab=awaiting", T(r1));
    check("B7b. final approver notified", (await prisma.notification.count({ where: { userId: finalApprover.id, link: { contains: r1.id } } })) >= 1);
    await rowOf(f.page, T(r1)).getByRole("button", { name: "Approve", exact: true }).click();
    const fDlg = f.page.getByRole("dialog", { name: "Approve Project Request" });
    await fDlg.waitFor();
    const fText = await fDlg.innerText();
    check("B7c. final dialog unchanged: 'Department approval' + Business Assessment field", fText.includes("Department approval") && (await fDlg.locator("#pr-decision-assessment").count()) === 1);
    await fDlg.getByRole("button", { name: "Cancel" }).click();
    check("B7d. cancel sends nothing", f.posts.final === 0 && f.posts.intermediate === 0);
    await f.close();
  } finally {
    await browser.close();
    await prisma.projectRequestSetupReminder.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { roleKey: role.key } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.customRole.deleteMany({ where: { id: role.id } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: dept.id } }).catch(() => {});
    await prisma.department.delete({ where: { id: dept.id } }).catch((e) => console.warn("cleanup department", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
