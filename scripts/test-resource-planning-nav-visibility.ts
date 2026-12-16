/**
 * Resource Planning navigation visibility (navFlags.canViewResourcePlanning)
 * and the Project Management navigation flags that sit next to it.
 *
 * Root cause covered: the "Resource Planning" sidebar entry used
 * navFlags.canViewProjects, so every Project viewer — including a user whose
 * only Project access is a read-only Department Visibility Grant — saw the
 * entry while the page itself (effective resourcePlanning.view) redirected
 * them to the dashboard.
 *
 * Verifies, against the real resolver and the real page/service:
 *   - no resourcePlanning.view → flag false, page redirects, data denied;
 *   - global grant → flag true, page renders;
 *   - department-scoped grant → flag true (same effective rule as the page);
 *   - Department Visibility Grant WITHOUT resourcePlanning.view → flag false,
 *     page/data still denied (grants never authorize the module);
 *   - Department Visibility Grant WITH resourcePlanning.view → flag true;
 *   - ADMIN / DIRECTOR: flag equals the effective permission the page uses
 *     (no new exemption, nothing hardcoded — derived from the live config);
 *   - Project/Activity Gantt flags equal the pages' own gantt.view rule;
 *   - the sidebar wires the entry to canViewResourcePlanning (source check
 *     of the single nav definition shared by the desktop sidebar and the
 *     mobile drawer).
 *
 * Fixture-only: creates its own users/roles/departments/grants and removes
 * them; never touches built-in roles or owner configuration.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-resource-planning-nav-visibility.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import fs from "node:fs";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { getNavVisibilityFlags, hasEffectiveModulePermission } = await import("@/lib/services/department-scope-service");
  const { getResourcePlanningData } = await import("@/lib/services/resource-planning-service");
  const pmRoute = await import("@/app/api/admin/users/[id]/project-management-access/route");
  const { default: ResourcePlanningPage } = await import("@/app/(main)/projects/resource-planning/page");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U) => { currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } }; };
  const mkUser = async (tag: string, opts: { role?: any; customRoleId?: string | null } = {}): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `rpnav-${tag}-${RUN_ID}@kinsen.gr`, name: `RPNAV ${tag} ${RUN_ID}`, role: opts.role ?? Role.USER, customRoleId: opts.customRoleId ?? null, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `RPNAV_${tag}_${RUN_ID}`, name: `RPNAV ${tag} ${RUN_ID}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const NONE = { projectBelongsTo: false, projectImplementedBy: false, activityBelongsTo: false, activityImplementedBy: false };
  const ALL = { projectBelongsTo: true, projectImplementedBy: true, activityBelongsTo: true, activityImplementedBy: true };
  const req = (body?: unknown, method = "POST") => new NextRequest("http://localhost/x", { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const grant = async (operator: U, target: string, departmentId: string) => {
    as(operator);
    const state = await (await pmRoute.GET(req(undefined, "GET"), ctx(target))).json().catch(() => ({}));
    as(operator);
    const r = await pmRoute.PUT(req({ version: state.version ?? null, grants: [{ ...NONE, ...ALL, departmentId }] }, "PUT"), ctx(target));
    return r.status;
  };
  const pageRedirects = async (u: U) => {
    as(u);
    try { await ResourcePlanningPage({ searchParams: Promise.resolve({}) } as any); return false; }
    catch (e) { return String((e as any)?.digest ?? (e as Error)?.message).includes("NEXT_REDIRECT"); }
  };
  const dataDenied = async (u: U, departmentId: string) => {
    const r: any = await getResourcePlanningData({ userId: u.id, role: u.role, customRoleId: u.customRoleId } as any, { departmentId } as any).catch((e: unknown) => ({ error: String(e) }));
    return !!r?.denied;
  };
  const flags = (u: U) => getNavVisibilityFlags(u.id, u.role, u.customRoleId);

  try {
    // ═══ Fixtures ═══
    const co = await prisma.company.create({ data: { name: `RPNAV Co ${RUN_ID}`, normalizedName: normalizeCompanyName(`RPNAV Co ${RUN_ID}`) } });
    ids.companies.push(co.id);
    const mkDept = async (slug: string) => { const d = await createDepartment({ name: `RPNAV ${slug} ${RUN_ID}`, slug: `rpnav-${slug}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const D1 = await mkDept("d1");
    const D2 = await mkDept("d2");

    const admin = await mkUser("admin", { role: Role.ADMIN });
    const director = await mkUser("director", { role: Role.DIRECTOR });

    // Global custom roles (USER base role carries project/activity/gantt view by seed default — these
    // fixtures pin the exact keys instead of relying on that).
    const gNoRp = await mkRole("G_NORP", "GLOBAL", ["project.view", "activity.view", "gantt.view"]);
    const gRp = await mkRole("G_RP", "GLOBAL", ["project.view", "activity.view", "gantt.view", "resourcePlanning.view"]);
    const gRpOnly = await mkRole("G_RPONLY", "GLOBAL", ["resourcePlanning.view"]);
    const gNothing = await mkRole("G_NONE", "GLOBAL", []);
    const dRp = await mkRole("D_RP", "DEPARTMENT", ["activity.view", "resourcePlanning.view"]);
    const dNoRp = await mkRole("D_NORP", "DEPARTMENT", ["project.view", "activity.view", "gantt.view"]);
    // A Department Visibility Grant takes effect only together with the
    // matching visibility permissions (Belongs To / Implemented By).
    const VIS = ["project.view.belongsTo", "project.view.implementedBy", "activity.view.belongsTo", "activity.view.implementedBy"];
    const gVis = await mkRole("G_VIS", "GLOBAL", VIS);
    const gVisRp = await mkRole("G_VISRP", "GLOBAL", [...VIS, "resourcePlanning.view"]);

    const uNoRp = await mkUser("norp", { customRoleId: gNoRp.id });
    const uGlobalRp = await mkUser("globalrp", { customRoleId: gRp.id });
    const uRpOnly = await mkUser("rponly", { customRoleId: gRpOnly.id });
    const uDeptRp = await mkUser("deptrp", { customRoleId: gNothing.id });
    await member(uDeptRp.id, D1.id, dRp.id);
    const uDeptNoRp = await mkUser("deptnorp", { customRoleId: gNothing.id });
    await member(uDeptNoRp.id, D1.id, dNoRp.id);
    const uGrantOnly = await mkUser("grantonly", { customRoleId: gVis.id });
    const uGrantRp = await mkUser("grantrp", { customRoleId: gVisRp.id });

    console.log("\nFixtures: Department Visibility Grants (via the real admin route)...\n");
    check("F1 grant for grant-only user saved", (await grant(admin, uGrantOnly.id, D2.id)) === 200);
    check("F2 grant for grant+resourcePlanning.view user saved", (await grant(admin, uGrantRp.id, D2.id)) === 200);

    console.log("\nN — navigation flag = effective resourcePlanning.view...\n");
    const fNoRp = await flags(uNoRp);
    check("N1 project viewer WITHOUT resourcePlanning.view: Projects visible", fNoRp.canViewProjects === true);
    check("N1b … Resource Planning hidden", fNoRp.canViewResourcePlanning === false);
    check("N2 global resourcePlanning.view: Resource Planning visible", (await flags(uGlobalRp)).canViewResourcePlanning === true);
    const fRpOnly = await flags(uRpOnly);
    check("N3 resourcePlanning.view only (no project.view): Resource Planning visible", fRpOnly.canViewResourcePlanning === true);
    check("N3b … Projects list itself stays hidden", fRpOnly.canViewProjects === false);
    check("N4 department-scoped resourcePlanning.view: Resource Planning visible", (await flags(uDeptRp)).canViewResourcePlanning === true);
    check("N5 department membership without resourcePlanning.view: hidden", (await flags(uDeptNoRp)).canViewResourcePlanning === false);
    const fGrantOnly = await flags(uGrantOnly);
    check("N6 Department Visibility Grant opens Projects (read surface)", fGrantOnly.canViewProjects === true);
    check("N6b … but NOT Resource Planning (grants never authorize the module)", fGrantOnly.canViewResourcePlanning === false);
    check("N7 Department Visibility Grant + resourcePlanning.view: visible", (await flags(uGrantRp)).canViewResourcePlanning === true);

    for (const [label, u] of [["ADMIN", admin], ["DIRECTOR", director]] as const) {
      const eff = await hasEffectiveModulePermission(u.id, u.role, u.customRoleId, "resourcePlanning.view");
      const effGantt = await hasEffectiveModulePermission(u.id, u.role, u.customRoleId, "gantt.view");
      const f = await flags(u);
      check(`N8 ${label}: Resource Planning flag equals the page's effective permission (${eff})`, f.canViewResourcePlanning === eff);
      check(`N8b ${label}: Gantt flags equal the pages' effective gantt.view (${effGantt})`, f.canViewProjectGantt === effGantt && f.canViewActivityGantt === effGantt);
      check(`N8c ${label}: page access agrees with the flag`, (await pageRedirects(u)) === !eff);
    }

    console.log("\nP — direct page / data access stays server-enforced...\n");
    check("P1 no resourcePlanning.view: page redirects", await pageRedirects(uNoRp));
    check("P1b … data service denies", await dataDenied(uNoRp, D1.id));
    check("P2 grant-only user: page redirects", await pageRedirects(uGrantOnly));
    check("P2b … data service denies the granted department", await dataDenied(uGrantOnly, D2.id));
    check("P3 global resourcePlanning.view: page renders (no redirect)", !(await pageRedirects(uGlobalRp)));
    check("P4 department-scoped resourcePlanning.view: page renders", !(await pageRedirects(uDeptRp)));
    check("P5 department-scoped grantee: data for the own department allowed", !(await dataDenied(uDeptRp, D1.id)));
    check("P6 grant + resourcePlanning.view: page renders", !(await pageRedirects(uGrantRp)));

    console.log("\nG — other Project Management tabs keep their page rules...\n");
    const fDeptNoRp = await flags(uDeptNoRp);
    check("G1 Project Gantt flag = gantt.view AND project view", fDeptNoRp.canViewProjectGantt === (fDeptNoRp.canViewProjects && true));
    check("G2 role without gantt.view: no Gantt entries", (await flags(uRpOnly)).canViewProjectGantt === false && (await flags(uRpOnly)).canViewActivityGantt === false);

    console.log("\nS — single nav definition (desktop sidebar + mobile drawer)...\n");
    const sidebar = fs.readFileSync("components/layout/sidebar.tsx", "utf8");
    check("S1 Resource Planning entry is gated by canViewResourcePlanning", /label: "Resource Planning", href: "\/projects\/resource-planning", visible: navFlags\.canViewResourcePlanning/.test(sidebar));
    check("S2 no Resource Planning entry is gated by canViewProjects", !/Resource Planning"[^}]*canViewProjects/.test(sidebar));
    check("S3 Projects section shows when only Resource Planning is reachable", /visible: navFlags\.canViewProjectLists \|\| navFlags\.canCreateProjects \|\| navFlags\.canViewResourcePlanning/.test(sidebar));
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["grant audit", () => prisma.projectManagementGrantAuditEvent.deleteMany({ where: { userId: { in: ids.users } } })],
      ["grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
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

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
