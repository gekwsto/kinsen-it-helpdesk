/**
 * Real-browser acceptance for the permission-based GLOBAL read-only
 * Project Feedback review (projectFeedback.view):
 *  - A non-admin, non-recipient reviewer (custom GLOBAL role holding only
 *    projectFeedback.view, member of an unrelated department) sees the
 *    "Project Feedback" sidebar entry, opens the filtered list, clicks the
 *    Project title / "View Feedback" -> dedicated review, opens each of
 *    several submissions by its own ID, returns with "Back to Project
 *    Feedback" with the filters preserved. "View Project" is hidden (no
 *    Project access) and no edit/delete control exists.
 *  - A user without the permission is redirected away from direct URLs.
 *
 * Usage: BASE_URL=http://localhost:3001 npx tsx scripts/browser-verify-project-feedback-global-review.ts
 */
import { browserTestEmail } from "./browser-test-credentials";
import { fixtureCreateProject, attachOwnDepartmentWorkspaces } from "./workspace-test-fixture";
import { chromium, type Browser, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const TAG = `BV FbReview ${RUN_ID}`;
const PASSWORD = "BvFbReview123!";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
async function login(browser: Browser, email: string): Promise<Page> {
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1000 } })).newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}

async function main() {
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, extra: Record<string, unknown> = {}) => {
      const u = await prisma.user.create({ data: { email: `bv-fbreview-${tag}-${RUN_ID}@kinsen.gr`, name: `${TAG} ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash, ...extra } });
      ids.users.push(u.id);
      return u;
    };
    const deptA = await createDepartment({ name: `${TAG} Dept A`, slug: `bv-fbreview-a-${RUN_ID}` });
    const deptB = await createDepartment({ name: `${TAG} Dept B`, slug: `bv-fbreview-b-${RUN_ID}` });
    ids.depts.push(deptA.id, deptB.id);
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: browserTestEmail() }, select: { id: true } });
    const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectFeedback.view" } });
    const role = await prisma.customRole.create({ data: { key: `BV_FBREVIEW_${RUN_ID}`, name: `BV FbReview ${RUN_ID}`, isBuiltIn: false, scope: "GLOBAL", isActive: true } });
    ids.roles.push(role.id);
    ids.roleKeys.push(role.key);
    await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: perm.id } });
    const owner = await mkUser("owner");
    const rp1 = await mkUser("rp1");
    const rp2 = await mkUser("rp2");
    const reviewer = await mkUser("reviewer", { customRoleId: role.id });
    const outsider = await mkUser("outsider");
    await membershipFixture.create({ data: { userId: owner.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    for (const u of [reviewer, outsider]) await membershipFixture.create({ data: { userId: u.id, departmentId: deptB.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const pr = await prisma.projectRequest.create({ data: { title: `${TAG} Request`, departmentId: deptA.id, requesterId: owner.id, approverId: admin.id, approvedAt: new Date(), status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(pr.id);
    const p = await fixtureCreateProject(prisma, { data: { title: `${TAG} Project`, departmentId: deptA.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, projectRequestId: pr.id, status: ProjectStatus.COMPLETED, feedbackRequestedAt: new Date() } });
    await attachOwnDepartmentWorkspaces({ projectIds: [p.id] });
    ids.projects.push(p.id);
    await prisma.projectFeedbackRequest.createMany({ data: [rp1, rp2].map((u) => ({ projectId: p.id, userId: u.id })) });
    const fb1 = await prisma.projectFeedback.create({ data: { projectId: p.id, projectRequestId: pr.id, submittedByUserId: rp1.id, deliverySpeedRating: 4, communicationRating: 5, functionalityRating: 3, easeOfUseRating: 2, overallRating: 1, requirementsDelivered: true, comments: `${TAG} rp1 line one\nrp1 line two` } });
    const fb2 = await prisma.projectFeedback.create({ data: { projectId: p.id, projectRequestId: pr.id, submittedByUserId: rp2.id, deliverySpeedRating: 2, communicationRating: 2, functionalityRating: 2, easeOfUseRating: 2, overallRating: 2, requirementsDelivered: false, comments: `${TAG} rp2 comment` } });
    const listUrl = `/admin/project-feedback?departmentId=${deptA.id}`;

    console.log("\n=== 1. Reviewer: sidebar -> list -> review -> evaluation -> back ===\n");
    const rv = await login(browser, reviewer.email);
    await rv.goto(`${BASE_URL}/dashboard`, { waitUntil: "load" });
    await rv.getByRole("button", { name: "Administration" }).first().click();
    await rv.getByRole("link", { name: "Project Feedback", exact: true }).first().waitFor({ timeout: 15000 }).catch(() => {});
    check('Sidebar shows "Project Feedback" to the non-admin reviewer', (await rv.getByRole("link", { name: "Project Feedback", exact: true }).count()) > 0);
    await rv.goto(`${BASE_URL}${listUrl}`, { waitUntil: "load" });
    const trackRow = rv.getByTestId("feedback-tracking-table").locator(`tr[data-project-id="${p.id}"]`);
    await trackRow.waitFor({ timeout: 60000 });
    check("Filtered list shows the out-of-workspace Project to the reviewer", (await trackRow.innerText()).includes(`${TAG} Project`));
    await Promise.all([rv.waitForURL((u) => u.pathname === `/admin/project-feedback/projects/${p.id}`, { timeout: 60000 }), trackRow.getByTestId("tracking-project-link").click()]);
    check("Clicking the Project title opens the dedicated review page (filters carried)", new URL(rv.url()).searchParams.get("departmentId") === deptA.id);
    await rv.getByTestId("feedback-review-title").waitFor({ timeout: 60000 });
    check("Review shows counts 2 / 2 and Complete", (await rv.getByTestId("tracking-counts").innerText()).trim() === "2 / 2" && (await rv.getByTestId("tracking-status").first().innerText()).includes("Complete"));
    check("Review lists both recipients and both submissions", (await rv.getByTestId("feedback-recipient-row").count()) === 2 && (await rv.getByTestId("feedback-submission-row").count()) === 2);
    check('"View Project" hidden (the permission grants no Project access)', (await rv.getByTestId("view-project").count()) === 0);
    check("No edit/delete controls on the review page", (await rv.getByRole("button", { name: /edit|delete|remove/i }).count()) === 0);
    for (const [fb, label, comment] of [[fb1, "rp1", "rp1 line two"], [fb2, "rp2", "rp2 comment"]] as const) {
      await Promise.all([
        rv.waitForURL((u) => u.pathname === `/admin/project-feedback/submissions/${fb.id}`, { timeout: 60000 }),
        rv.locator(`tr[data-feedback-id="${fb.id}"]`).getByTestId("view-submission").click(),
      ]);
      await rv.getByTestId("feedback-comments").waitFor({ timeout: 60000 });
      const comments = await rv.getByTestId("feedback-comments").innerText();
      check(`Submission ${label} opens by its own ID with its own full comments`, comments.includes(comment));
      check(`...shows submitter, five ratings and Requirements Delivered`, (await rv.getByTestId("feedback-submitter").innerText()).includes(label) && (await rv.locator('[data-testid^="rating-"]').count()) === 5 && (await rv.getByTestId("requirements-delivered").innerText()).includes(fb.requirementsDelivered ? "Yes" : "No"));
      await Promise.all([rv.waitForURL((u) => u.pathname === `/admin/project-feedback/projects/${p.id}`, { timeout: 60000 }), rv.getByTestId("project-feedback-review-link").click()]);
      await rv.getByTestId("feedback-review-title").waitFor({ timeout: 60000 });
    }
    await Promise.all([rv.waitForURL((u) => u.pathname === "/admin/project-feedback", { timeout: 60000 }), rv.getByTestId("back-to-project-feedback").click()]);
    check("Back to Project Feedback returns to the list with the department filter preserved", new URL(rv.url()).searchParams.get("departmentId") === deptA.id);
    await trackRow.waitFor({ timeout: 60000 });
    await Promise.all([rv.waitForURL((u) => u.pathname === `/admin/project-feedback/projects/${p.id}`, { timeout: 60000 }), trackRow.getByTestId("view-feedback").click()]);
    check('"View Feedback" also opens the review page', true);
    await rv.goto(`${BASE_URL}${listUrl}`, { waitUntil: "load" });
    const subRow = rv.locator(`[data-testid="submitted-feedback-row"][data-feedback-id="${fb2.id}"]`);
    await subRow.waitFor({ timeout: 60000 });
    await Promise.all([rv.waitForURL((u) => u.pathname === `/admin/project-feedback/submissions/${fb2.id}`, { timeout: 60000 }), subRow.getByTestId("view-submission").click()]);
    check("Submitted Feedback row opens that submission's evaluation", (await rv.getByTestId("feedback-comments").innerText()).includes("rp2 comment"));
    const apiStatus = await rv.evaluate(async (id) => (await fetch(`/api/admin/project-feedback/submissions/${id}`)).status, fb1.id);
    check("Reviewer's browser session gets 200 from the review API", apiStatus === 200, String(apiStatus));

    console.log("\n=== 2. Without the permission: direct URLs are refused ===\n");
    const op = await login(browser, outsider.email);
    for (const path of [listUrl, `/admin/project-feedback/projects/${p.id}`, `/admin/project-feedback/submissions/${fb1.id}`]) {
      await op.goto(`${BASE_URL}${path}`, { waitUntil: "load" });
      check(`${path.split("?")[0].replace(p.id, ":projectId").replace(fb1.id, ":feedbackId")} redirects away`, !new URL(op.url()).pathname.startsWith("/admin/project-feedback"), op.url());
    }
    const opApi = await op.evaluate(async (id) => (await fetch(`/api/admin/project-feedback/projects/${id}`)).status, p.id);
    check("Review API answers 403 to the outsider", opApi === 403, String(opApi));
    await op.goto(`${BASE_URL}/dashboard`, { waitUntil: "load" });
    check('Outsider has neither the Administration group nor a "Project Feedback" entry', (await op.getByRole("button", { name: "Administration" }).count()) === 0 && (await op.getByRole("link", { name: "Project Feedback", exact: true }).count()) === 0);
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["feedback", () => prisma.projectFeedback.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["obligations", () => prisma.projectFeedbackRequest.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["user roles", () => prisma.user.updateMany({ where: { id: { in: ids.users } }, data: { customRoleId: null } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["depts", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [l, fn] of steps) { try { await fn(); } catch (e: any) { console.warn(`cleanup ${l} failed: ${String(e.message).split("\n").filter(Boolean).slice(-1)[0]?.slice(0, 200)}`); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
