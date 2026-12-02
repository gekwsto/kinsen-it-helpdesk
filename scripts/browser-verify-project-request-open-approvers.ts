/**
 * Project Request form in a real browser:
 *  - Description is labelled optional and may be left empty;
 *  - the Intermediate Approver picker lists ANY active user (other Company /
 *    Department), never the requester or an inactive user; search,
 *    multi-select, remove;
 *  - submission without a description stores the selected approvers;
 *  - an assigned approver from another Company can open the request and sees
 *    the intermediate decision; an unassigned user cannot open it.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-request-open-approvers.ts
 */
import { chromium, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN = Date.now();
const PASSWORD = `Proa-${RUN}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const ids = { users: [] as string[], depts: [] as string[], companies: [] as string[], requests: [] as string[] };
  const mk = async (tag: string, extra: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({ data: { email: `bvproa-${tag}-${RUN}@kinsen.gr`, name: `BVPROA ${tag} ${RUN}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash, ...extra } });
    ids.users.push(u.id);
    return u;
  };
  const coB = await prisma.company.create({ data: { name: `BVPROA Co B ${RUN}`, normalizedName: normalizeCompanyName(`BVPROA Co B ${RUN}`) } });
  ids.companies.push(coB.id);
  const dept = await createDepartment({ name: `BVPROA Dept ${RUN}`, slug: `bvproa-dept-${RUN}` });
  const other = await createDepartment({ name: `BVPROA Other ${RUN}`, slug: `bvproa-other-${RUN}` });
  ids.depts.push(dept.id, other.id);
  const requester = await mk("requester");
  await membershipFixture.create({ data: { userId: requester.id, departmentId: dept.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const extA = await mk("ext-a", { companyId: coB.id, departmentId: other.id });
  const extB = await mk("ext-b", { companyId: coB.id });
  const outsider = await mk("outsider");
  const inactive = await mk("inactive", { isActive: false });

  const browser = await chromium.launch();
  const login = async (email: string): Promise<Page> => {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await page.goto(`${BASE_URL}/login`);
    await page.locator('form[data-hydrated="true"]').waitFor({ timeout: 120000 });
    await page.fill("#credentials-email", email);
    await page.fill("#credentials-password", PASSWORD);
    await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    return page;
  };
  try {
    console.log("\n=== Request form ===\n");
    const rp = await login(requester.email);
    await rp.goto(`${BASE_URL}/project-requests/new`);
    await rp.getByTestId("intermediate-approver-picker").waitFor({ timeout: 120000 });
    const descLabel = (await rp.locator('label[for="description"]').innerText()).replace(/\s+/g, " ").trim();
    check("Description is labelled 'Description (optional)' without a required asterisk", descLabel === "Description (optional)", descLabel);
    const search = rp.getByLabel("Search intermediate approvers");
    await search.fill(`BVPROA ext`);
    await rp.waitForFunction((run) => document.querySelectorAll('[data-testid="intermediate-approver-option"]').length === 2 && document.body.innerText.includes(`BVPROA ext-a ${run}`), RUN, { timeout: 15000 }).catch(() => {});
    const optTexts = await rp.getByTestId("intermediate-approver-option").allInnerTexts();
    check("Search finds users from ANOTHER Company / Department (shown with their Company)", optTexts.length === 2 && optTexts.every((t) => t.includes(`BVPROA Co B ${RUN}`)), optTexts);
    await search.fill(`BVPROA requester ${RUN}`);
    await rp.waitForTimeout(200);
    check("The requester is NOT offered (no self-approval)", (await rp.getByTestId("intermediate-approver-option").count()) === 0);
    await search.fill(`BVPROA inactive ${RUN}`);
    await rp.waitForTimeout(200);
    check("Inactive users are NOT offered", (await rp.getByTestId("intermediate-approver-option").count()) === 0);
    await search.fill(`BVPROA ext`);
    await rp.getByTestId("intermediate-approver-option").filter({ hasText: `BVPROA ext-a ${RUN}` }).locator("input[type=checkbox]").check();
    await rp.getByTestId("intermediate-approver-option").filter({ hasText: `BVPROA ext-b ${RUN}` }).locator("input[type=checkbox]").check();
    check("Two approvers selected → two chips", (await rp.getByTestId("intermediate-approver-chip").count()) === 2);
    await rp.getByRole("button", { name: `Remove BVPROA ext-b ${RUN}` }).click();
    check("Removing a chip removes that approver", (await rp.getByTestId("intermediate-approver-chip").count()) === 1);
    await rp.getByTestId("intermediate-approver-option").filter({ hasText: `BVPROA ext-b ${RUN}` }).locator("input[type=checkbox]").check();
    await rp.fill("#title", `BVPROA Request ${RUN}`);
    await rp.locator("#departmentId").click();
    await rp.getByRole("option", { name: dept.name }).click();
    const [res] = await Promise.all([
      rp.waitForResponse((r) => r.url().endsWith("/api/project-requests") && r.request().method() === "POST", { timeout: 30000 }),
      rp.getByRole("button", { name: "Submit Request" }).click(),
    ]);
    const body = await res.json();
    if (body.id) ids.requests.push(body.id);
    check("Submitted WITHOUT a description → 201", res.status() === 201, body);
    const row = body.id ? await prisma.projectRequest.findUnique({ where: { id: body.id }, include: { intermediateApprovers: true } }) : null;
    check("...description stored as null, both external approvers assigned", !!row && row.description === null && row.intermediateApprovers.length === 2 && row.intermediateApprovers.every((a) => [extA.id, extB.id].includes(a.approverId)));

    console.log("\n=== Assigned external approver / unassigned user ===\n");
    const ap = await login(extA.email);
    await ap.goto(`${BASE_URL}/project-requests/${body.id}`);
    await ap.getByText(`BVPROA Request ${RUN}`).first().waitFor({ timeout: 60000 }).catch(() => {});
    const apText = await ap.locator("main").innerText();
    check("Assigned approver from another Company opens the request", apText.includes(`BVPROA Request ${RUN}`));
    check("...and is offered the intermediate decision", /approve/i.test(apText) && /reject/i.test(apText));
    const op = await login(outsider.email);
    await op.goto(`${BASE_URL}/project-requests/${body.id}`);
    await op.waitForLoadState("domcontentloaded");
    check("An unassigned user cannot open it", !(await op.locator("main").innerText().catch(() => "")).includes(`BVPROA Request ${RUN}`));
    void inactive;
  } finally {
    await browser.close();
    await prisma.notification.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: ids.requests } } }).catch(() => {});
    await (prisma as any).projectRequestSetupReminder?.deleteMany({ where: { projectRequestId: { in: ids.requests } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: ids.users } } }).catch((e) => console.warn("cleanup users", e.message));
    for (const t of ["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: ids.depts } } }).catch((e) => console.warn("cleanup departments", e.message));
    await prisma.company.deleteMany({ where: { id: { in: ids.companies } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
