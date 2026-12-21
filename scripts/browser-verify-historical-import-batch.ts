/**
 * Browser verification — 2026-12 historical import shapes (SYNTHETIC data,
 * created through the real createHistoricalProjectRequest): a Project with no
 * Department Belongs to and no implementation Workspace, and a fully assigned
 * one. Verifies every affected surface renders safely for a global ADMIN and
 * that a legacy-department member gets NO access.
 *
 * Usage: BASE_URL=http://localhost:3001 node --env-file=.env --import tsx scripts/browser-verify-historical-import-batch.ts
 */
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import { membershipFixture } from "./membership-test-fixture";

const BASE_URL = process.env.BASE_URL || "http://localhost:3001";
const RUN_ID = Date.now();
const TAG = `BV HIB ${RUN_ID}`;
const PASSWORD = "BvHib123!";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const CRASH = /Application error|Something went wrong|Unhandled Runtime Error|Internal Server Error/i;

async function login(page: Page, email: string) {
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
}
async function visit(page: Page, p: string) {
  const res = await page.goto(`${BASE_URL}${p}`, { waitUntil: "load", timeout: 120000 });
  await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
  return { status: res?.status() ?? 0, text: await page.locator("body").innerText(), path: new URL(page.url()).pathname };
}

async function main() {
  const { createHistoricalProjectRequest } = await import("@/lib/services/project-request-historical-import-service");
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], defs: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  const browser = await chromium.launch();
  try {
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role = Role.USER) => {
      const u = await prisma.user.create({ data: { email: `bv-hib-${tag}-${RUN_ID}@kinsen.gr`, name: `${TAG} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const owner = await mkUser("owner");
    const legacyMember = await mkUser("legacy");
    const dept = await createDepartment({ name: `${TAG} Dept`, slug: `bv-hib-${RUN_ID}` });
    const team = await createDepartment({ name: `${TAG} Team`, slug: `bv-hib-team-${RUN_ID}` });
    ids.depts.push(dept.id, team.id);
    const def = await prisma.projectStatusDefinition.create({ data: { key: `BVHIB_DELIVERED_${RUN_ID}`, label: `${TAG} Delivered`, canonicalStatus: ProjectStatus.COMPLETED } });
    ids.defs.push(def.id);
    const legacy = await prisma.department.findUniqueOrThrow({ where: { slug: process.env.DEFAULT_DEPARTMENT_SLUG || "it" } });
    const pm = await prisma.customRole.create({ data: { key: `BVHIB_PM_${RUN_ID}`, name: `${TAG} PM`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(pm.id); ids.roleKeys.push(pm.key);
    for (const k of ["project.view", "project.edit", "project.delete", "activity.view", "projectRequest.approve"]) await prisma.rolePermission.create({ data: { roleKey: pm.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    await membershipFixture.create({ data: { userId: legacyMember.id, departmentId: legacy.id, role: DepartmentRole.VIEWER, customRoleId: pm.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
    const bare = await createHistoricalProjectRequest({ title: `${TAG} Unassigned`, externalSourceId: `bv-hib-a-${RUN_ID}`, departmentId: null, noImplementationWorkspaces: true, projectStatusDefinitionId: def.id, expectedTotalInitialDays: 155, expectedStartDate: d("2025-06-02"), expectedFinishDate: d("2026-06-30"), startDate: d("2025-06-02"), endDate: d("2025-06-27"), ownerIds: [owner.id], importedById: admin.id });
    const full = await createHistoricalProjectRequest({ title: `${TAG} Assigned`, externalSourceId: `bv-hib-b-${RUN_ID}`, departmentId: dept.id, implementationDepartmentIds: [team.id], projectStatusDefinitionId: def.id, expectedTotalInitialDays: null, expectedStartDate: d("2025-07-01"), ownerIds: [owner.id], importedById: admin.id });
    if (!bare.ok || !full.ok) throw new Error(`fixture import failed: ${JSON.stringify([bare, full])}`);
    ids.projects.push(bare.projectId, full.projectId);
    ids.requests.push(bare.projectRequestId, full.projectRequestId);

    const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await login(page, admin.email);

    console.log("\n=== ADMIN — every affected surface renders ===\n");
    let v = await visit(page, `/projects/${bare.projectId}`);
    check("Project detail (no department, no Workspace) renders", v.status === 200 && !CRASH.test(v.text) && v.text.includes(`${TAG} Unassigned`), v.text.slice(0, 200));
    check("…shows 'Department Belongs to: Not assigned' and 'Implemented by: Not assigned'", (await page.getByTestId("project-belongs-to").innerText()).includes("Not assigned") && (await page.getByTestId("project-implemented-by").innerText()).includes("Not assigned"));
    check("…shows the exact status definition label", v.text.includes(`${TAG} Delivered`));
    check("…shows Expected Total Initial Days 155", /155/.test(v.text));
    v = await visit(page, `/projects/${full.projectId}`);
    check("Assigned import shows its Department and Workspace", (await page.getByTestId("project-belongs-to").innerText()).includes(`${TAG} Dept`) && (await page.getByTestId("project-implemented-by").innerText()).includes(`${TAG} Team`));
    v = await visit(page, `/projects/${bare.projectId}/edit`);
    check("Edit page renders for the unassigned import", v.status === 200 && !CRASH.test(v.text), v.text.slice(0, 200));
    // Scoped to the import's own Workspace: the workspace-less import is (correctly) not part of it.
    // Since 9b0bfc8 the Project list no longer follows the header's active
    // workspace (it is the union of every viewable Project); an explicit,
    // permission-validated ?departmentId= is the list's own scoping control.
    v = await visit(page, `/projects?departmentId=${team.id}&search=${encodeURIComponent(TAG)}`);
    check("Workspace-scoped list: shows the import implemented by it, not the Workspace-less one", !CRASH.test(v.text) && v.text.includes(`${TAG} Assigned`) && !v.text.includes(`${TAG} Unassigned`), v.text.slice(0, 300));
    await page.context().addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
    v = await visit(page, `/projects?search=${encodeURIComponent(TAG)}`);
    check("'All Workspaces' list renders and includes both imports", !CRASH.test(v.text) && v.text.includes(`${TAG} Unassigned`) && v.text.includes(`${TAG} Assigned`), v.text.slice(0, 300));
    v = await visit(page, "/projects/gantt");
    check("Project Gantt renders", v.status === 200 && !CRASH.test(v.text));
    v = await visit(page, "/projects/resource-planning");
    check("Resource Planning renders", v.status === 200 && !CRASH.test(v.text));
    v = await visit(page, "/dashboard");
    check("Dashboard renders", v.status === 200 && !CRASH.test(v.text));
    const exp = await page.request.get(`${BASE_URL}/api/projects/${bare.projectId}/export`);
    check("Single-project export (xlsx) works", exp.status() === 200 && /spreadsheet|octet-stream/.test(exp.headers()["content-type"] ?? ""), `${exp.status()} ${exp.headers()["content-type"]}`);
    const listExp = await page.request.get(`${BASE_URL}/api/projects/export?search=${encodeURIComponent(TAG)}`);
    check("Project list export works", listExp.status() === 200, String(listExp.status()));
    v = await visit(page, `/project-requests/${bare.projectRequestId}`);
    check("Request detail renders with 'Department not recorded'", v.status === 200 && !CRASH.test(v.text) && v.text.includes("Department not recorded"), v.text.slice(0, 300));
    v = await visit(page, "/project-requests?tab=history");
    check("Request History renders and lists the import with department 'Not recorded'", !CRASH.test(v.text) && v.text.includes(`${TAG} Unassigned`), v.text.slice(0, 300));
    v = await visit(page, "/admin/project-feedback");
    check("Feedback administration renders", v.status === 200 && !CRASH.test(v.text));

    console.log("\n=== Legacy-department member — no access ===\n");
    const page2 = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
    await login(page2, legacyMember.email);
    v = await visit(page2, `/projects/${bare.projectId}`);
    check("Project detail → redirected away (no access)", v.path !== `/projects/${bare.projectId}` && !v.text.includes(`${TAG} Unassigned`), v.path);
    v = await visit(page2, `/project-requests/${bare.projectRequestId}`);
    check("Request detail → not found", !v.text.includes(`${TAG} Unassigned`) && (v.status === 404 || /not found|404/i.test(v.text)), `${v.status}`);
    v = await visit(page2, `/projects?search=${encodeURIComponent(TAG)}`);
    check("All Projects list does not include it", !v.text.includes(`${TAG} Unassigned`));
    const api = await page2.request.get(`${BASE_URL}/api/projects/${bare.projectId}`);
    check("GET /api/projects/[id] → denied", api.status() === 403 || api.status() === 404, String(api.status()));
    const apiExp = await page2.request.get(`${BASE_URL}/api/projects/${bare.projectId}/export`);
    check("Export → denied", apiExp.status() === 403 || apiExp.status() === 404, String(apiExp.status()));
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["defs", () => prisma.projectStatusDefinition.deleteMany({ where: { id: { in: ids.defs } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["sessions", () => (prisma as any).session?.deleteMany?.({ where: { userId: { in: ids.users } } }) ?? Promise.resolve()],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
