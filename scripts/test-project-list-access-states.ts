/**
 * All Projects list — the three states, and every legitimate read path.
 *
 *  - No legitimate Project read authorization        -> Access denied
 *    (buildProjectListQuery { denied, reason: "no_project_access" };
 *    the Excel export, which shares the builder, -> 403).
 *  - Authorized, but nothing accessible              -> empty list (not denied).
 *  - Authorized, records exist, filters exclude them -> normal no-results.
 *
 * Legitimate paths that must never be blocked: Department project.view,
 * Implemented by Workspace, read-only visibility grant, Request-origin owner,
 * Responsible People, audience, ADMIN / DIRECTOR, global PM scope. An explicit
 * unauthorized ?departmentId= stays denied (URL cannot widen access).
 *
 * Fixture-only; never touches owner roles/permissions/memberships/grants.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-list-access-states.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { mock } from "node:test";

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
const T = `PLAS ${RUN_ID}`;

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { buildProjectListQuery } = await import("@/lib/services/project-query-service");
  const exportRoute = await import("@/app/api/projects/export/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[], requests: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const mkUser = async (tag: string, customRoleId: string | null = null, role: any = Role.USER): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `plas-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PLAS_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const list = async (u: U, params: Record<string, string> = {}, departmentId?: string) => {
    const q = await buildProjectListQuery(u.id, u.role, departmentId, params as any);
    if (q.denied) return { denied: true as const, reason: q.reason, fixtureCount: -1 };
    const fixtureCount = await prisma.project.count({ where: { AND: [q.where as any, { id: { in: ids.projects } }] } });
    return { denied: false as const, reason: undefined, fixtureCount };
  };
  const exportStatus = async (u: U) => {
    currentSession = { user: u };
    const r = await exportRoute.GET(new NextRequest("http://localhost/api/projects/export"));
    currentSession = null;
    return r.status;
  };

  try {
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const mkDept = async (tag: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `plas-${tag.toLowerCase()}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN");
    const IMPL = await mkDept("IMPL");
    const EMPTY = await mkDept("EMPTY");
    const OTHER = await mkDept("OTHER");

    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const gGrantPerm = await mkRole("G_GRANT", "GLOBAL", ["project.view.belongsTo"]);
    const gPm = await mkRole("G_PM", "GLOBAL", ["project.view", "project.scope.all"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dNoProject = await mkRole("D_NOPROJECT", "DEPARTMENT", ["ticket.view"]);

    const noAuth = await mkUser("noAuth", gNone.id); await member(noAuth.id, OTHER.id, dNoProject.id);
    const deptViewer = await mkUser("deptViewer", gNone.id); await member(deptViewer.id, OWN.id, dViewer.id);
    const emptyViewer = await mkUser("emptyViewer", gNone.id); await member(emptyViewer.id, EMPTY.id, dViewer.id);
    const implViewer = await mkUser("implViewer", gNone.id); await member(implViewer.id, IMPL.id, dViewer.id);
    const grantOnly = await mkUser("grantOnly", gGrantPerm.id); await member(grantOnly.id, OTHER.id, dNoProject.id);
    await prisma.projectManagementDepartmentGrant.create({ data: { userId: grantOnly.id, departmentId: OWN.id, viewProjectsBelongsTo: true } });
    const ownerOnly = await mkUser("ownerOnly", gNone.id); await member(ownerOnly.id, OTHER.id, dNoProject.id);
    const responsibleOnly = await mkUser("responsibleOnly", gNone.id); await member(responsibleOnly.id, OTHER.id, dNoProject.id);
    const audienceOnly = await mkUser("audienceOnly", gNone.id); await member(audienceOnly.id, OTHER.id, dNoProject.id);
    const admin = await mkUser("admin", null, Role.ADMIN);
    const director = await mkUser("director", null, Role.DIRECTOR);
    const globalPm = await mkUser("globalPm", gPm.id);
    const creator = await mkUser("creator", gNone.id);

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: creator.id, approverId: creator.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const P = await fixtureCreateProject(prisma, { data: { title: `${T} P`, departmentId: OWN.id, ownerId: creator.id, owners: { connect: [{ id: creator.id }] }, status: ProjectStatus.IN_PROGRESS, responsiblePeople: { connect: [{ id: responsibleOnly.id }] }, audience: { connect: [{ id: audienceOnly.id }] } } as any }, { workspaces: [IMPL.id] });
    ids.projects.push(P.id);
    const PR = await fixtureCreateProject(prisma, { data: { title: `${T} PR`, departmentId: OTHER.id, ownerId: ownerOnly.id, owners: { connect: [{ id: ownerOnly.id }] }, projectRequestId: request.id, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [OTHER.id] });
    ids.projects.push(PR.id);
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    console.log("\nD — no legitimate Project read authorization -> Access denied...\n");
    const d1 = await list(noAuth);
    check("D1 member without project.view anywhere, no grant, no record relationship -> denied (reason no_project_access)", d1.denied && d1.reason === "no_project_access", JSON.stringify(d1));
    check("D2 …the Excel export (same builder) -> 403", (await exportStatus(noAuth)) === 403);
    const d3 = await list(deptViewer, {}, OTHER.id);
    check("D3 explicit unauthorized ?departmentId= stays denied (URL cannot widen access; not the no-access reason)", d3.denied && d3.reason === undefined, JSON.stringify(d3));

    console.log("\nE — authorized, nothing accessible -> empty list (NOT denied)...\n");
    const e1 = await list(emptyViewer);
    check("E1 project.view in a Department with no Projects -> empty list, not denied", !e1.denied && e1.fixtureCount === 0, JSON.stringify(e1));
    check("E2 …export allowed (200)", (await exportStatus(emptyViewer)) === 200);

    console.log("\nF — authorized, filters match nothing -> normal no-results...\n");
    const f0 = await list(deptViewer);
    const f1 = await list(deptViewer, { search: `no-such-project-${RUN_ID}` });
    check("F1 Department viewer sees P unfiltered, and a non-matching filter gives no results (not denied)", !f0.denied && f0.fixtureCount === 1 && !f1.denied && f1.fixtureCount === 0, JSON.stringify({ f0, f1 }));

    console.log("\nL — every legitimate read path keeps working...\n");
    const sees = async (label: string, u: U, expected: number) => { const r = await list(u); check(`L ${label} -> not denied, sees ${expected} fixture Project(s)`, !r.denied && r.fixtureCount === expected, JSON.stringify(r)); };
    await sees("Implemented by Workspace viewer", implViewer, 1);
    await sees("read-only visibility grant only (project.view.belongsTo + grant on OWN)", grantOnly, 1);
    await sees("Request-origin Project owner only", ownerOnly, 1);
    await sees("Responsible Person only", responsibleOnly, 1);
    await sees("audience member only", audienceOnly, 1);
    await sees("ADMIN", admin, 2);
    await sees("DIRECTOR", director, 2);
    await sees("global PM (project.view + project.scope.all)", globalPm, 2);

    console.log("\nX — no exposure...\n");
    const x = await list(responsibleOnly);
    const xPR = await prisma.project.count({ where: { AND: [(await buildProjectListQuery(responsibleOnly.id, responsibleOnly.role, undefined, {} as any) as any).where, { id: PR.id }] } });
    check("X1 a record-level user sees only their own Project, never another (PR hidden)", !x.denied && xPR === 0);
    check("X2 no membership created", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    currentSession = null;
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
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.error(`Cleanup step "${label}" failed:`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } }));
    check("Cleanup: no fixture Department / user / Project left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
