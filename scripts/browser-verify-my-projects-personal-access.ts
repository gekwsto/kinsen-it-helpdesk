/**
 * Browser verification — My Projects / All Projects for users WITHOUT any
 * Department membership whose only Project access is personal record-level
 * access (owner-approved 2026-12-15).
 *
 * Users mirror the real population: built-in Role.USER, no custom role, no
 * DepartmentMembership, no active Department in the header.
 *
 *  1. Responsible Person: sidebar shows All Projects + My Projects; My Projects
 *     lists only their Project (no "No department access yet"); the row opens
 *     the Project; editing still refused (PATCH 403); All Projects lists only that Project.
 *  2. Request-origin Owner: My Projects lists only their request-origin Project.
 *  3. Audience-only: My Projects reachable, empty state.
 *  4. No relationship / manual-Project owner: /my-projects and /projects
 *     redirect to /dashboard, no sidebar entry; a direct Project URL redirects.
 *  5. Department viewer (control): unchanged owner/co-owner/member definition.
 *
 * Screenshots: scripts/browser-artifacts.ts (default reports/browser/screenshots/my-projects-personal-access/).
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --import tsx scripts/browser-verify-my-projects-personal-access.ts
 */
import { browserScreenshotDir } from "./browser-artifacts";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { chromium, type Page } from "playwright";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVMPPA ${RUN_ID}`;
const PASSWORD = `Bvmppa-${RUN_ID}-Pw!`;
const SHOTS = browserScreenshotDir("my-projects-personal-access");
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[], requests: [] as string[] };
  const browser = await chromium.launch();
  try {
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const OWN = await createDepartment({ name: `${T} OWN`, slug: `bvmppa-own-${RUN_ID}`, companyId: co.id });
    ids.depts.push(OWN.id);
    const dViewer = await prisma.customRole.create({ data: { key: `BVMPPA_D_VIEWER_${RUN_ID}`, name: `${T} D_VIEWER`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(dViewer.id); ids.roleKeys.push(dViewer.key);
    await prisma.rolePermission.create({ data: { roleKey: dViewer.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "project.view" } })).id } });
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bvmppa-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId: null, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const responsible = await mkUser("responsible");
    const reqOwner = await mkUser("reqOwner");
    const audienceOnly = await mkUser("audienceOnly");
    const manualOwner = await mkUser("manualOwner");
    const nobody = await mkUser("nobody");
    const deptMember = await mkUser("deptMember");
    await membershipFixture.create({ data: { userId: deptMember.id, departmentId: OWN.id, role: DepartmentRole.VIEWER, customRoleId: dViewer.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: manualOwner.id, approverId: manualOwner.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const mk = async (title: string, extra: Record<string, unknown>, ownerId = manualOwner.id) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: OWN.id, ownerId, owners: { connect: [{ id: ownerId }] }, status: ProjectStatus.IN_PROGRESS, ...extra } as any }, { workspaces: [OWN.id] });
      ids.projects.push(p.id);
      return p;
    };
    const P1 = await mk("P1", { responsiblePeople: { connect: [{ id: responsible.id }] }, members: { connect: [{ id: deptMember.id }] }, audience: { connect: [{ id: audienceOnly.id }] } });
    const P2 = await mk("P2", { responsiblePeople: { connect: [{ id: deptMember.id }] } });
    const PR = await mk("PR", { projectRequestId: request.id }, reqOwner.id);
    const PU = await mk("PU", {});
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    const session = async (email: string) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(`${BASE_URL}/login`);
      await page.fill("#credentials-email", email);
      await page.fill("#credentials-password", PASSWORD);
      await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
      return { ctx, page };
    };
    const open = async (page: Page, route: string) => {
      await page.goto(`${BASE_URL}${route}`, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      return { path: new URL(page.url()).pathname, text: await page.locator("main").innerText().catch(() => "") };
    };
    const sidebarLinks = async (page: Page) => {
      const group = page.locator("nav button", { hasText: /^\s*Projects\s*$/ }).first();
      if ((await group.count()) === 0) return { all: false, mine: false };
      if ((await page.locator('nav a[href="/my-projects"]').count()) === 0) await group.click();
      return { all: await page.locator('nav a[href="/projects"]').first().isVisible().catch(() => false), mine: await page.locator('nav a[href="/my-projects"]').first().isVisible().catch(() => false) };
    };
    const NO_WS = "No department access yet";

    console.log("\n=== 1. Responsible Person, no Department membership ===\n");
    {
      const { ctx, page } = await session(responsible.email);
      const m = await open(page, "/my-projects");
      await page.screenshot({ path: path.join(SHOTS, "responsible-my-projects.png"), fullPage: true }).catch(() => undefined);
      check("1a. /my-projects opens (no redirect, no 'No department access yet')", m.path === "/my-projects" && !m.text.includes(NO_WS), `${m.path} ${m.text.slice(0, 120)}`);
      check("1b. lists P1 only (not PR / P2 / PU)", m.text.includes(`${T} P1`) && !m.text.includes(`${T} PR`) && !m.text.includes(`${T} P2`) && !m.text.includes(`${T} PU`));
      const links = await sidebarLinks(page);
      check("1c. sidebar shows All Projects and My Projects", links.all && links.mine, JSON.stringify(links));
      await Promise.all([page.waitForURL((u) => u.pathname === `/projects/${P1.id}`, { timeout: 30000 }).catch(() => undefined), page.locator(`main a[href="/projects/${P1.id}"]`).first().click()]);
      await page.waitForLoadState("networkidle").catch(() => undefined);
      const d = { path: new URL(page.url()).pathname, text: await page.locator("main").innerText().catch(() => "") };
      check("1d. clicking the row opens the Project detail", d.path === `/projects/${P1.id}` && d.text.includes(`${T} P1`), d.path);
      // Read-only access: no Edit Project button (owner decision 2026-12-16), and
      // server-side edit enforcement (canEditProject) from the user's own session.
      check("1e0. no Edit Project button for the read-only Responsible Person", (await page.locator(`a[href="/projects/${P1.id}/edit"]`).count()) === 0);
      const patch = await page.request.patch(`${BASE_URL}/api/projects/${P1.id}`, { data: { title: `${T} P1 hijacked` } });
      const after = await prisma.project.findUnique({ where: { id: P1.id }, select: { title: true } });
      check("1e. editing is still refused server-side (PATCH 403) and the Project is unchanged", patch.status() === 403 && after?.title === `${T} P1`, `${patch.status()} ${after?.title}`);
      const a = await open(page, "/projects");
      check("1f. All Projects opens and lists only P1", a.path === "/projects" && !a.text.includes(NO_WS) && a.text.includes(`${T} P1`) && !a.text.includes(`${T} PU`) && !a.text.includes(`${T} PR`), `${a.path} ${a.text.slice(0, 120)}`);
      const pu = await open(page, `/projects/${PU.id}`);
      check("1g. direct URL to an unrelated Project still redirects to /dashboard", pu.path === "/dashboard", pu.path);
      const g = await open(page, "/projects/gantt");
      check("1h. Project Gantt not opened up (redirected)", g.path !== "/projects/gantt", g.path);
      await ctx.close();
    }

    console.log("\n=== 2. Request-origin Owner, no Department membership ===\n");
    {
      const { ctx, page } = await session(reqOwner.email);
      const m = await open(page, "/my-projects");
      check("2a. My Projects lists only PR", m.path === "/my-projects" && m.text.includes(`${T} PR`) && !m.text.includes(`${T} P1`) && !m.text.includes(`${T} PU`), `${m.path} ${m.text.slice(0, 120)}`);
      await ctx.close();
    }

    console.log("\n=== 3. Audience-only, no Department membership ===\n");
    {
      const { ctx, page } = await session(audienceOnly.email);
      const m = await open(page, "/my-projects");
      check("3a. My Projects reachable with the empty state", m.path === "/my-projects" && m.text.includes("No projects found.") && !m.text.includes(`${T} P1`), `${m.path} ${m.text.slice(0, 120)}`);
      await ctx.close();
    }

    console.log("\n=== 4. No legitimate access ===\n");
    for (const [label, u] of [["no relationship", nobody], ["manual-Project owner without membership", manualOwner]] as const) {
      const { ctx, page } = await session(u.email);
      const m = await open(page, "/my-projects");
      const a = await open(page, "/projects");
      const links = await sidebarLinks(page);
      check(`4a. ${label}: /my-projects and /projects redirect to /dashboard`, m.path === "/dashboard" && a.path === "/dashboard", `${m.path} ${a.path}`);
      check(`4b. ${label}: no All Projects / My Projects sidebar entry`, !links.all && !links.mine, JSON.stringify(links));
      const d = await open(page, `/projects/${P1.id}`);
      check(`4c. ${label}: direct Project URL redirects to /dashboard`, d.path === "/dashboard", d.path);
      await ctx.close();
    }

    console.log("\n=== 5. Department viewer (unchanged definition) ===\n");
    {
      const { ctx, page } = await session(deptMember.email);
      const m = await open(page, "/my-projects");
      await page.screenshot({ path: path.join(SHOTS, "dept-member-my-projects.png"), fullPage: true }).catch(() => undefined);
      check("5a. P1 (member) listed, P2 (Responsible only) not — owner/co-owner/member definition kept", m.path === "/my-projects" && m.text.includes(`${T} P1`) && !m.text.includes(`${T} P2`) && m.text.includes("Projects you own or are a member of"), `${m.path} ${m.text.slice(0, 160)}`);
      await ctx.close();
    }

    check("No Department membership was created for any user", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) { try { await step(); } catch (e: any) { console.error(`cleanup ${label} failed: ${String(e.message).split("\n")[0]}`); } }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } }));
    check("Cleanup: no fixture Department / user / Project left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
