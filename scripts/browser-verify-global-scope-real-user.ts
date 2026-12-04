/**
 * Browser regression — Global Project Management for a REAL non-admin user
 * with limited Department Memberships, configured through the actual
 * role-management flow (synthetic data only, removed afterwards).
 *
 *  1. An Administrator signs in and, through the real admin API the Roles /
 *     Users admin pages call, creates a custom GLOBAL role, grants it
 *     project.scope.all / project.view / gantt.view (+ Activity and Project
 *     Request scope), and assigns it as a regular user's Global Role.
 *  2. The user is a member of Department A only (Company X). Projects exist
 *     in A, in B (Company X, no membership) and in C (Company Y).
 *  3. The user — one session opened BEFORE the assignment and one opened
 *     after it — selects All Departments and sees every Project; selects a
 *     non-member Department; opens a non-member Project.
 *  4. The Administrator removes project.scope.all: organization-wide access
 *     disappears for both sessions, membership access to A stays.
 *
 * No mocked permissions or synthetic session objects: real sign-in, real
 * cookies, real admin routes, real database rows.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-global-scope-real-user.ts
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role, RoleScope } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const PASSWORD = "BvgsrPass123!";
const RUN_ID = Date.now();
const T = `BVGSR ${RUN_ID}`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function login(browser: Browser, email: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  return page;
}
async function visit(page: Page, path: string): Promise<string> {
  await page.goto(`${BASE_URL}${path}`, { waitUntil: "load" });
  await page.waitForLoadState("networkidle").catch(() => {});
  return page.locator("body").innerText();
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roleIds: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    // ── Organization: Company X (A, B), Company Y (C) ─────────────────────
    const coX = await prisma.company.create({ data: { name: `${T} Company X`, normalizedName: normalizeCompanyName(`${T} Company X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Company Y`, normalizedName: normalizeCompanyName(`${T} Company Y`) } });
    ids.companies.push(coX.id, coY.id);
    const A = await createDepartment({ name: `${T} Dept A`, slug: `bvgsr-a-${RUN_ID}`, companyId: coX.id });
    const B = await createDepartment({ name: `${T} Dept B`, slug: `bvgsr-b-${RUN_ID}`, companyId: coX.id });
    const C = await createDepartment({ name: `${T} Dept C`, slug: `bvgsr-c-${RUN_ID}`, companyId: coY.id });
    ids.depts.push(A.id, B.id, C.id);

    const hash = await bcrypt.hash(PASSWORD, 10);
    const admin = await prisma.user.create({ data: { email: `bvgsr-admin-${RUN_ID}@kinsen.gr`, name: `${T} Admin`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    const owner = await prisma.user.create({ data: { email: `bvgsr-owner-${RUN_ID}@kinsen.gr`, name: `${T} Owner`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    // Two REGULAR users, each a member of Department A only (Department role
    // grants project.view + activity.view there).
    const early = await prisma.user.create({ data: { email: `bvgsr-early-${RUN_ID}@kinsen.gr`, name: `${T} Early`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    const late = await prisma.user.create({ data: { email: `bvgsr-late-${RUN_ID}@kinsen.gr`, name: `${T} Late`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
    ids.users.push(admin.id, owner.id, early.id, late.id);
    const deptRole = await prisma.customRole.create({ data: { key: `BVGSR_DEPT_${RUN_ID}`, name: `${T} Dept member`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roleIds.push(deptRole.id); ids.roleKeys.push(deptRole.key);
    for (const key of ["project.view", "activity.view", "gantt.view"]) {
      await prisma.rolePermission.create({ data: { roleKey: deptRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key } })).id } });
    }
    for (const u of [early, late]) {
      await membershipFixture.create({ data: { userId: u.id, departmentId: A.id, role: DepartmentRole.REQUESTER, customRoleId: deptRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
    }

    const mkProject = async (deptId: string, tag: string) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} Project ${tag}`, departmentId: deptId, ownerId: owner.id, status: ProjectStatus.IN_PROGRESS, startDate: new Date(), endDate: new Date(Date.now() + 20 * 864e5) } });
      ids.projects.push(p.id);
      return p;
    };
    const pA = await mkProject(A.id, "A");
    const pB = await mkProject(B.id, "B");
    const pC = await mkProject(C.id, "C");
    await fixtureCreateActivity(prisma, { data: { title: `${T} Activity C`, departmentId: C.id, projectId: pC.id, startDate: new Date(), dueDate: new Date(Date.now() + 5 * 864e5) } });

    // The "early" user is already signed in before anything is assigned.
    const earlyPage = await login(browser, early.email);
    let text = await visit(earlyPage, "/projects");
    check("0. before assignment: a Department A member sees only Department A's Project", text.includes(`${T} Project A`) && !text.includes(`${T} Project B`) && !text.includes(`${T} Project C`));

    // ── 1. Administrator: create + configure + assign through the admin API ──
    console.log("\n1. Administrator creates the Global role and assigns it (real admin routes)");
    const adminPage = await login(browser, admin.email);
    const created = await adminPage.request.post(`${BASE_URL}/api/admin/roles`, { data: { name: `BVGSR GPM ${RUN_ID}`, scope: "GLOBAL" } });
    check("1a. POST /api/admin/roles (GLOBAL) -> 201", created.status() === 201, `got ${created.status()}`);
    const role = await created.json();
    ids.roleIds.push(role.id); ids.roleKeys.push(role.key);
    const KEYS = ["project.scope.all", "project.view", "project.edit", "gantt.view", "activity.scope.all", "activity.view", "resourcePlanning.view", "projectRequest.scope.all"];
    const grants: number[] = [];
    for (const key of KEYS) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      grants.push((await adminPage.request.post(`${BASE_URL}/api/admin/roles/${role.id}/permissions/${perm.id}`)).status());
    }
    check("1b. every permission granted through POST /api/admin/roles/[id]/permissions/[permId]", grants.every((s) => s >= 200 && s < 300), JSON.stringify(grants));
    const assigned = await Promise.all([early, late].map((u) => adminPage.request.patch(`${BASE_URL}/api/admin/users/${u.id}`, { data: { role: "USER", customRoleId: role.id } })));
    check("1c. PATCH /api/admin/users/[id] assigns it as both users' Global Role -> 200", assigned.every((r) => r.status() === 200), assigned.map((r) => r.status()).join(","));
    const persisted = await prisma.user.findMany({ where: { id: { in: [early.id, late.id] } }, select: { customRoleId: true, role: true, departmentMemberships: { select: { departmentId: true } } } });
    check("1d. persisted: custom Global role set, role USER, memberships unchanged (A only)", persisted.every((u) => u.customRoleId === role.id && u.role === Role.USER && u.departmentMemberships.length === 1 && u.departmentMemberships[0].departmentId === A.id));

    // ── 2. Organization-wide access for both sessions ──────────────────────
    const latePage = await login(browser, late.email);
    for (const [label, page] of [["already signed in before the assignment", earlyPage], ["signed in after the assignment", latePage]] as const) {
      console.log(`\n2. User ${label}`);
      // Through the real header switcher on the Projects page.
      await visit(page, "/projects");
      const switcher = page.getByRole("button", { name: new RegExp(`${T} Dept A|All Departments|${T} Dept C`) }).first();
      await switcher.click();
      const allItem = page.getByRole("menuitem", { name: "All Departments" });
      const allOffered = await allItem.isVisible().catch(() => false);
      const [selAll] = allOffered ? await Promise.all([page.waitForResponse((r) => r.url().includes("/api/workspace/active")), allItem.click()]) : [null];
      check(`2a. the Projects header offers "All Departments" and selecting it succeeds (200)`, allOffered && selAll?.status() === 200, `offered ${allOffered} status ${selAll?.status()}`);
      text = await visit(page, "/projects");
      check(`2a-2. the header now shows All Departments`, text.includes("All Departments"));
      check(`2b. /projects lists Projects of A, B (no membership) and C (other Company)`, text.includes(`${T} Project A`) && text.includes(`${T} Project B`) && text.includes(`${T} Project C`), text.slice(0, 300));
      text = await visit(page, `/projects?departmentId=${C.id}`);
      check(`2c. filtering to non-member Department C shows C's Project only`, text.includes(`${T} Project C`) && !text.includes(`${T} Project A`));
      await visit(page, "/projects/gantt");
      await page.getByRole("button", { name: /All Departments/ }).first().click();
      await page.getByPlaceholder("Search departments...").fill(`${T} Dept C`);
      const cItem = page.getByRole("menuitem", { name: `${T} Dept C` });
      await cItem.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      const [selC] = (await cItem.isVisible().catch(() => false)) ? await Promise.all([page.waitForResponse((r) => r.url().includes("/api/workspace/active")), cItem.click()]) : [null];
      text = await visit(page, "/projects/gantt");
      check(`2d. finds and selects non-member Department C (other Company) in the header switcher; the Projects header shows it`, selC?.status() === 200 && text.includes(`${T} Dept C`), `status ${selC?.status()}`);
      text = await visit(page, `/projects/${pC.id}`);
      const api = await page.request.get(`${BASE_URL}/api/projects/${pC.id}`);
      const patch = await page.request.patch(`${BASE_URL}/api/projects/${pB.id}`, { data: { title: `${T} Project B` } });
      check(`2e. opens and edits non-member Projects (page shows C; GET 200; PATCH B 200 via project.edit)`, text.includes(`${T} Project C`) && api.status() === 200 && patch.status() === 200, `get ${api.status()} patch ${patch.status()}`);
      const actApi = await page.request.get(`${BASE_URL}/api/activities?limit=200`);
      check(`2f. Activities in other Companies are listed (activity.scope.all)`, actApi.ok() && JSON.stringify(await actApi.json()).includes(`${T} Activity C`));
      text = await visit(page, `/projects/resource-planning?departmentId=${C.id}`);
      check(`2g. Resource Planning opens for non-member Department C`, !/no access|not authorized|Application error/i.test(text) && page.url().includes("/projects/resource-planning"), page.url());
      const exp = await page.request.get(`${BASE_URL}/api/projects/export?departmentId=${C.id}`);
      check(`2h. Excel export for non-member Department C -> 200`, exp.status() === 200, `got ${exp.status()}`);
      text = await visit(page, "/tickets");
      check(`2i. Tickets stay membership-scoped (no Ticket access from the Project scope)`, !text.includes(`${T} Dept C`));
    }

    // ── 3. Revocation through the admin API ────────────────────────────────
    console.log("\n3. Administrator removes project.scope.all");
    const scopePerm = await prisma.permission.findUniqueOrThrow({ where: { key: "project.scope.all" } });
    const del = await adminPage.request.delete(`${BASE_URL}/api/admin/roles/${role.id}/permissions/${scopePerm.id}`);
    check("3a. DELETE /api/admin/roles/[id]/permissions/[permId] -> 2xx", del.status() >= 200 && del.status() < 300, `got ${del.status()}`);
    for (const [label, page] of [["early session", earlyPage], ["late session", latePage]] as const) {
      text = await visit(page, "/projects");
      const apiB = await page.request.get(`${BASE_URL}/api/projects/${pB.id}`);
      const selAll = await page.request.post(`${BASE_URL}/api/workspace/active`, { data: { departmentId: "ALL", permissionKey: "project.view" } });
      check(`3b. ${label}: B/C no longer listed, A still listed (membership); GET B -> 403; All Departments -> 403`, text.includes(`${T} Project A`) && !text.includes(`${T} Project B`) && !text.includes(`${T} Project C`) && apiB.status() === 403 && selAll.status() === 403, `get ${apiB.status()} all ${selAll.status()}`);
    }
    await Promise.all([earlyPage, latePage, adminPage].map((p) => p.context().close()));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ title: { contains: T } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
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
