/**
 * Browser verification — Project detail mutation controls (owner decision
 * 2026-12-16): the Edit Project button, notes composer and attachment upload
 * appear only for users authorized to edit THIS Project (canEditProject —
 * owning or implementing Department editors); read-only users (Responsible
 * Person, Audience, request-origin Owner, Visibility Grant, Department viewer)
 * see none of them, with or without a Department membership; a read-only user
 * opening /projects/[id]/edit directly is sent back to the Project; and the
 * server still rejects their direct requests.
 *
 * Screenshots: scripts/browser-artifacts.ts (default reports/browser/screenshots/project-detail-edit-controls/).
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --import tsx scripts/browser-verify-project-detail-edit-controls.ts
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
const T = `BVPDEC ${RUN_ID}`;
const PASSWORD = `Bvpdec-${RUN_ID}-Pw!`;
const SHOTS = browserScreenshotDir("project-detail-edit-controls");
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
    const mkDept = async (tag: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvpdec-${tag.toLowerCase()}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN");
    const IMPL = await mkDept("IMPL");
    const OTHER = await mkDept("OTHER");
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPDEC_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", ["project.view", "project.edit"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dNoProject = await mkRole("D_NOPROJECT", "DEPARTMENT", ["ticket.view"]);
    const gGrant = await mkRole("G_GRANT", "GLOBAL", ["project.view.belongsTo"]);
    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, customRoleId: string | null = null) => {
      const u = await prisma.user.create({ data: { email: `bvpdec-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const owningEditor = await mkUser("owningEditor"); await member(owningEditor.id, OWN.id, dEditor.id);
    const implEditor = await mkUser("implEditor"); await member(implEditor.id, IMPL.id, dEditor.id);
    const responsible = await mkUser("responsible");
    const audienceOnly = await mkUser("audienceOnly");
    const reqOwner = await mkUser("reqOwner");
    const grantOnly = await mkUser("grantOnly", gGrant.id); await member(grantOnly.id, OTHER.id, dNoProject.id);
    await prisma.projectManagementDepartmentGrant.create({ data: { userId: grantOnly.id, departmentId: OWN.id, viewProjectsBelongsTo: true } });
    const deptViewer = await mkUser("deptViewer"); await member(deptViewer.id, OWN.id, dViewer.id);
    const creator = await mkUser("creator");

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: creator.id, approverId: creator.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const P = await fixtureCreateProject(prisma, { data: { title: `${T} P`, departmentId: OWN.id, ownerId: creator.id, owners: { connect: [{ id: creator.id }] }, status: ProjectStatus.IN_PROGRESS, responsiblePeople: { connect: [{ id: responsible.id }, { id: deptViewer.id }] }, audience: { connect: [{ id: audienceOnly.id }] } } as any }, { workspaces: [OWN.id, IMPL.id] });
    ids.projects.push(P.id);
    const PR = await fixtureCreateProject(prisma, { data: { title: `${T} PR`, departmentId: OWN.id, ownerId: reqOwner.id, owners: { connect: [{ id: reqOwner.id }] }, projectRequestId: request.id, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [OWN.id] });
    ids.projects.push(PR.id);

    const session = async (email: string) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(`${BASE_URL}/login`);
      await page.fill("#credentials-email", email);
      await page.fill("#credentials-password", PASSWORD);
      await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
      return { ctx, page };
    };
    const openProject = async (page: Page, id: string) => {
      await page.goto(`${BASE_URL}/projects/${id}`, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      return {
        path: new URL(page.url()).pathname,
        edit: await page.locator(`a[href="/projects/${id}/edit"]`).count(),
        composer: await page.locator('textarea[placeholder="Write a note…"]').count(),
        upload: await page.locator('[data-testid="attachment-file-input"]').count(),
      };
    };

    const editors: [string, typeof owningEditor][] = [["owning-Department editor", owningEditor], ["implementing-Department editor", implEditor]];
    for (const [label, u] of editors) {
      console.log(`\n=== ${label} ===\n`);
      const { ctx, page } = await session(u.email);
      const v = await openProject(page, P.id);
      check(`${label}: Edit Project, notes composer and upload shown`, v.path === `/projects/${P.id}` && v.edit > 0 && v.composer > 0 && v.upload > 0, JSON.stringify(v));
      await page.goto(`${BASE_URL}/projects/${P.id}/edit`, { waitUntil: "domcontentloaded" });
      await page.waitForLoadState("networkidle").catch(() => undefined);
      check(`${label}: the edit page stays open with the form`, new URL(page.url()).pathname === `/projects/${P.id}/edit` && (await page.locator("#title, input[name=title]").count()) > 0, new URL(page.url()).pathname);
      await ctx.close();
    }

    const readOnly: [string, typeof responsible, string][] = [
      ["Responsible Person, no membership", responsible, P.id],
      ["Audience-only, no membership", audienceOnly, P.id],
      ["request-origin Owner, no membership", reqOwner, PR.id],
      ["Visibility Grant-only", grantOnly, P.id],
      ["Department viewer + Responsible Person, with membership", deptViewer, P.id],
    ];
    for (const [label, u, pid] of readOnly) {
      console.log(`\n=== ${label} ===\n`);
      const { ctx, page } = await session(u.email);
      const v = await openProject(page, pid);
      if (label.startsWith("Responsible Person, no")) await page.screenshot({ path: path.join(SHOTS, "responsible-read-only.png"), fullPage: true }).catch(() => undefined);
      check(`${label}: Project opens`, v.path === `/projects/${pid}`, v.path);
      check(`${label}: NO Edit Project button, notes composer or upload`, v.edit === 0 && v.composer === 0 && v.upload === 0, JSON.stringify(v));
      await page.goto(`${BASE_URL}/projects/${pid}/edit`, { waitUntil: "domcontentloaded" });
      await page.waitForURL((url) => url.pathname === `/projects/${pid}`, { timeout: 20000 }).catch(() => undefined);
      check(`${label}: direct /edit URL sends them back to the Project`, new URL(page.url()).pathname === `/projects/${pid}`, new URL(page.url()).pathname);
      const before = await prisma.project.findUnique({ where: { id: pid }, select: { title: true } });
      const patch = await page.request.patch(`${BASE_URL}/api/projects/${pid}`, { data: { title: `${T} hijacked` } });
      const note = await page.request.post(`${BASE_URL}/api/projects/${pid}/notes`, { data: { content: "x" } });
      const del = await page.request.delete(`${BASE_URL}/api/projects/${pid}`);
      const after = await prisma.project.findUnique({ where: { id: pid }, select: { title: true } });
      check(`${label}: direct PATCH / note / DELETE all 403, Project unchanged`, patch.status() === 403 && note.status() === 403 && del.status() === 403 && after?.title === before?.title, `${patch.status()} ${note.status()} ${del.status()}`);
      await ctx.close();
    }
    check("No note was created on either Project", (await prisma.projectNote.count({ where: { projectId: { in: [P.id, PR.id] } } })) === 0);
  } finally {
    await browser.close();
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["pm grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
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
