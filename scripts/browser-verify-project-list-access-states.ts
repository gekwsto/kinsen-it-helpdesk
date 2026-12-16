/**
 * Browser verification — All Projects list states.
 *
 *  1. A user who reaches /projects (module visible) but holds NO legitimate
 *     Project read authorization (no project.view Department scope, no
 *     visibility grant, no record relationship) sees "Access denied" with the
 *     no-permission explanation — never an empty list, never any Project.
 *  2. A Department viewer whose Department has no Projects sees the normal
 *     empty list (no "Access denied").
 *  3. A Responsible Person with no Department scope sees their Project.
 *  4. A Department viewer whose filter matches nothing sees "No projects
 *     match your filters" (no "Access denied").
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-list-access-states.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVPLAS ${RUN_ID}`;
const PASSWORD = `Bvplas-${RUN_ID}-Pw!`;
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[] };
  const browser = await chromium.launch();
  try {
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const mkDept = async (tag: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvplas-${tag.toLowerCase()}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN");
    const EMPTY = await mkDept("EMPTY");
    const OTHER = await mkDept("OTHER");
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPLAS_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const mkUser = async (tag: string, role: Role = Role.USER, customRoleId: string | null = gNone.id) => {
      const u = await prisma.user.create({ data: { email: `bvplas-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    // Module-visible (global role with project.view, as test-project-filters' RBAC fixture) but no Department scope.
    const noAccess = await mkUser("noAccess", Role.IT_AGENT, null);
    await membershipFixture.create({ data: { userId: noAccess.id, departmentId: OTHER.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true } });
    const emptyViewer = await mkUser("emptyViewer");
    await membershipFixture.create({ data: { userId: emptyViewer.id, departmentId: EMPTY.id, role: DepartmentRole.VIEWER, customRoleId: dViewer.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const ownViewer = await mkUser("ownViewer");
    await membershipFixture.create({ data: { userId: ownViewer.id, departmentId: OWN.id, role: DepartmentRole.VIEWER, customRoleId: dViewer.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const responsible = await mkUser("responsible", Role.IT_AGENT, null);
    await membershipFixture.create({ data: { userId: responsible.id, departmentId: OTHER.id, role: DepartmentRole.REQUESTER, source: MembershipSource.MANUAL, isActive: true } });
    const owner = await mkUser("owner");
    const P = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: OWN.id, ownerId: owner.id, owners: { connect: [{ id: owner.id }] }, status: ProjectStatus.IN_PROGRESS, responsiblePeople: { connect: [{ id: responsible.id }] } } as any }, { workspaces: [OWN.id] });
    ids.projects.push(P.id);

    const login = async (page: Page, email: string) => {
      await page.goto(`${BASE_URL}/login`);
      await page.fill("#credentials-email", email);
      await page.fill("#credentials-password", PASSWORD);
      await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    };
    const visit = async (email: string, query = "") => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      await login(page, email);
      await page.goto(`${BASE_URL}/projects${query}`, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      const text = await page.locator("main").innerText().catch(() => "");
      await ctx.close();
      return text;
    };

    console.log("\n=== 1. No legitimate Project read authorization ===\n");
    const t1 = await visit(noAccess.email);
    check("1a. 'Access denied' with the no-permission explanation", t1.includes("Access denied") && t1.includes("permission to view Projects"), t1.slice(0, 200));
    check("1b. no Project shown", !t1.includes(`${T} Project`));

    console.log("\n=== 2. Authorized, nothing accessible ===\n");
    const t2 = await visit(emptyViewer.email);
    check("2a. normal page, not 'Access denied'", !t2.includes("Access denied"), t2.slice(0, 200));
    check("2b. our Project not shown", !t2.includes(`${T} Project`));

    console.log("\n=== 3. Responsible Person (record-level access only) ===\n");
    const t3 = await visit(responsible.email);
    check("3a. sees their Project, not 'Access denied'", t3.includes(`${T} Project`) && !t3.includes("Access denied"), t3.slice(0, 200));

    console.log("\n=== 4. Filters match nothing ===\n");
    const t4 = await visit(ownViewer.email, `?search=${encodeURIComponent(`no-such-project-${RUN_ID}`)}`);
    check("4a. normal no-results state, not 'Access denied'", !t4.includes("Access denied") && /No projects match/i.test(t4), t4.slice(0, 200));
    const t4b = await visit(ownViewer.email);
    check("4b. unfiltered, the Department viewer sees the Project", t4b.includes(`${T} Project`));
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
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
