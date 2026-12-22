/**
 * My Projects / All Projects — users WITHOUT any Department membership whose
 * only Project access is personal record-level access (owner-approved
 * 2026-12-15, "Personal access only" + "align All Projects").
 *
 * Users here mirror the real population: built-in Role.USER, no custom role,
 * NO DepartmentMembership — so no module-level project.view anywhere.
 *
 *  - Responsible Person / request-origin Owner -> My Projects + All Projects
 *    reachable (no "no workspace" redirect), listing ONLY their own Projects.
 *  - Audience-only -> lists reachable; My Projects shows the empty state.
 *  - Manual-Project owner, Member, nobody -> still redirected (existing
 *    record-level rules give them no read access; no new path is added).
 *  - Users with project.view keep the unchanged owner/co-owner/member
 *    My Projects definition.
 *  - canViewProjects (and therefore Gantt), create, Activity flags, edit
 *    rights, memberships, roles and permissions are unchanged.
 *
 * Fixture-only; never touches owner roles/permissions/memberships/grants.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-my-projects-personal-access.ts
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
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined, getAll: () => [] }), headers: async () => new Headers() } });

const RUN_ID = Date.now();
const T = `MPPA ${RUN_ID}`;

/** Every string rendered anywhere in a (not yet rendered) React element tree. */
function textOf(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  if (typeof node === "object" && "props" in (node as any)) {
    // Component elements are marked by name (e.g. <NoWorkspaceState>), and
    // data props handed to client components (rows) are scanned too.
    const type = (node as any).type;
    const marker = typeof type === "function" && type.name ? `<${type.name}> ` : "";
    return marker + Object.values((node as any).props ?? {}).map(textOf).join(" ");
  }
  if (typeof node === "object") return Object.values(node as object).map(textOf).join(" ");
  return "";
}

async function main() {
  // tsx compiles the page components' JSX with the classic runtime.
  (globalThis as any).React = await import("react");
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { getNavVisibilityFlags, buildProjectListWhere } = await import("@/lib/services/department-scope-service");
  const { buildProjectAudienceWhere, buildRecordLevelProjectReadWhere, buildPersonalProjectAccessWhere } = await import("@/lib/services/project-audience-service");
  const { buildProjectListQuery } = await import("@/lib/services/project-query-service");
  const { hasProjectViewAccess } = await import("@/lib/services/project-access-service");
  const { hasProjectReadAccess } = await import("@/lib/services/pm-visibility-service");
  const { canEditProject } = await import("@/lib/services/project-edit-authorization-service");
  const myProjectsPage = (await import("@/app/(main)/my-projects/page")).default;
  const allProjectsPage = (await import("@/app/(main)/projects/page")).default;
  const exportRoute = await import("@/app/api/projects/export/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[], requests: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const mkUser = async (tag: string): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `mppa-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId: null, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  type PageOutcome = { redirect: string | null; text: string };
  const render = async (page: (a: any) => Promise<any>, u: U, props: any = {}): Promise<PageOutcome> => {
    currentSession = { user: u };
    try {
      const el = await page(props);
      return { redirect: null, text: textOf(el) };
    } catch (err: any) {
      const digest = String(err?.digest ?? "");
      if (digest.startsWith("NEXT_REDIRECT")) return { redirect: digest.split(";")[2] ?? digest, text: "" };
      throw err;
    } finally {
      currentSession = null;
    }
  };
  const myProjects = (u: U) => render(myProjectsPage, u);
  const allProjects = (u: U) => render(allProjectsPage, u, { searchParams: Promise.resolve({}) });
  const exportStatus = async (u: U) => {
    currentSession = { user: u };
    try { return (await exportRoute.GET(new NextRequest("http://localhost/api/projects/export"))).status; } finally { currentSession = null; }
  };
  const visibleFixtures = async (u: U) => {
    const q = await buildProjectListQuery(u.id, u.role, undefined, {} as any);
    if (q.denied) return null;
    return (await prisma.project.findMany({ where: { AND: [q.where as any, { id: { in: ids.projects } }] }, select: { title: true } })).map((p) => p.title).sort();
  };

  try {
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const OWN = await createDepartment({ name: `${T} OWN`, slug: `mppa-own-${RUN_ID}`, companyId: co.id });
    ids.depts.push(OWN.id);
    const dViewer = await prisma.customRole.create({ data: { key: `MPPA_D_VIEWER_${RUN_ID}`, name: `${T} D_VIEWER`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(dViewer.id); ids.roleKeys.push(dViewer.key);
    await prisma.rolePermission.create({ data: { roleKey: dViewer.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "project.view" } })).id } });

    // No memberships for any of these.
    const responsible = await mkUser("responsible");
    const reqOwner = await mkUser("reqOwner");
    const manualOwner = await mkUser("manualOwner");
    const memberOnly = await mkUser("memberOnly");
    const audienceOnly = await mkUser("audienceOnly");
    const nobody = await mkUser("nobody");
    // The control: a normal Department viewer.
    const deptMember = await mkUser("deptMember");
    await membershipFixture.create({ data: { userId: deptMember.id, departmentId: OWN.id, role: DepartmentRole.VIEWER, customRoleId: dViewer.id, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: manualOwner.id, approverId: manualOwner.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const mk = async (title: string, extra: Record<string, unknown>) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: OWN.id, ownerId: manualOwner.id, owners: { connect: [{ id: manualOwner.id }] }, status: ProjectStatus.IN_PROGRESS, ...extra } as any }, { workspaces: [OWN.id] });
      ids.projects.push(p.id);
      return p;
    };
    const P1 = await mk("P1", { responsiblePeople: { connect: [{ id: responsible.id }] }, members: { connect: [{ id: memberOnly.id }, { id: deptMember.id }] }, audience: { connect: [{ id: audienceOnly.id }] } });
    const P2 = await mk("P2", { responsiblePeople: { connect: [{ id: deptMember.id }] } });
    const PR = await fixtureCreateProject(prisma, { data: { title: `${T} PR`, departmentId: OWN.id, ownerId: reqOwner.id, owners: { connect: [{ id: reqOwner.id }] }, projectRequestId: request.id, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [OWN.id] });
    ids.projects.push(PR.id);
    const PU = await mk("PU", {});
    const t = (p: { title: string }) => p.title;

    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });
    const usersBefore = JSON.stringify(await prisma.user.findMany({ where: { id: { in: ids.users } }, select: { id: true, role: true, customRoleId: true }, orderBy: { id: "asc" } }));
    const rolePermsBefore = await prisma.rolePermission.count();
    const customRolesBefore = await prisma.customRole.count();

    console.log("\nN — navigation flags...\n");
    const f = async (u: U) => getNavVisibilityFlags(u.id, u.role, u.customRoleId);
    const fr = await f(responsible);
    check("N1 Responsible Person w/o membership: canViewProjectLists true, canViewProjects false (Gantt flag unchanged)", fr.canViewProjectLists && !fr.canViewProjects && !fr.canViewProjectGantt, JSON.stringify({ l: fr.canViewProjectLists, v: fr.canViewProjects, g: fr.canViewProjectGantt }));
    // (Activity flags come from the built-in USER role and are untouched by this change.)
    check("N2 …no Project create / Project Gantt / Resource Planning flag gained", !fr.canCreateProjects && !fr.canViewProjectGantt && !fr.canViewResourcePlanning, JSON.stringify({ cp: fr.canCreateProjects, pg: fr.canViewProjectGantt, rp: fr.canViewResourcePlanning }));
    check("N3 request-origin Owner w/o membership: canViewProjectLists true", (await f(reqOwner)).canViewProjectLists);
    check("N4 Audience-only w/o membership: canViewProjectLists true (existing read path)", (await f(audienceOnly)).canViewProjectLists);
    // Superseded 2026-12-22 (owner-approved "Editable Owners for Manual
    // Projects and Activities"): a stored Owner of a manual Project now has
    // read-only record-level access to it — previously no access at all.
    const fm = await f(manualOwner);
    check("N5 manual-Project owner w/o membership: canViewProjectLists true (read-only ownership, 2026-12-22), canViewProjects/Gantt/RP false", fm.canViewProjectLists && !fm.canViewProjects && !fm.canViewProjectGantt && !fm.canViewResourcePlanning && !fm.canCreateProjects);
    check("N6 Member-only w/o membership: still false", !(await f(memberOnly)).canViewProjectLists);
    check("N7 no relationship at all: still false", !(await f(nobody)).canViewProjectLists);
    const fd = await f(deptMember);
    check("N8 Department viewer: canViewProjects and canViewProjectLists both true (unchanged)", fd.canViewProjects && fd.canViewProjectLists);

    console.log("\nM — My Projects page (server-side guard + rows)...\n");
    const m1 = await myProjects(responsible);
    check("M1 Responsible Person w/o membership reaches My Projects (no redirect)", m1.redirect === null, String(m1.redirect));
    check("M2 …lists P1 only (no unrelated / request-origin / other Project)", m1.text.includes(t(P1)) && !m1.text.includes(t(PU)) && !m1.text.includes(t(PR)) && !m1.text.includes(t(P2)));
    check("M3 …personal-access subtitle shown", m1.text.includes("Projects you are responsible for or own"));
    const m2 = await myProjects(reqOwner);
    check("M4 request-origin Owner w/o membership reaches My Projects and sees PR only", m2.redirect === null && m2.text.includes(t(PR)) && !m2.text.includes(t(P1)) && !m2.text.includes(t(PU)), m2.redirect ?? "");
    const m3 = await myProjects(audienceOnly);
    check("M5 Audience-only: page reachable, empty state (Audience is not a personal My Projects relation)", m3.redirect === null && m3.text.includes("No projects found.") && !m3.text.includes(t(P1)));
    const m6 = await myProjects(manualOwner);
    check("M6 manual-Project owner w/o membership reaches My Projects (2026-12-22) and sees only their manual Projects (not the request-origin PR)", m6.redirect === null && [P1, P2, PU].every((p) => m6.text.includes(t(p))) && !m6.text.includes(t(PR)), m6.redirect ?? "");
    for (const [label, u] of [["Member-only", memberOnly], ["no relationship", nobody]] as const) {
      const r = await myProjects(u);
      check(`M6 ${label} w/o membership -> still redirected to /dashboard`, r.redirect === "/dashboard", String(r.redirect));
    }
    const m7 = await myProjects(deptMember);
    check("M7 Department viewer keeps the unchanged definition: P1 (member) listed, P2 (Responsible only) NOT", m7.redirect === null && m7.text.includes(t(P1)) && !m7.text.includes(t(P2)) && m7.text.includes("Projects you own or are a member of"));
    let allOpenable = true;
    for (const u of [responsible, reqOwner]) {
      for (const p of await prisma.project.findMany({ where: { AND: [buildPersonalProjectAccessWhere(u.id), { id: { in: ids.projects } }] }, select: { id: true, departmentId: true, projectRequestId: true } })) {
        if (!(await hasProjectViewAccess(u.id, u.role, u.customRoleId, p))) allOpenable = false;
      }
    }
    check("M8 every personal My Projects row is one the existing record-level rule lets the user open", allOpenable);

    console.log("\nA — All Projects page, list builder, export...\n");
    const { NoWorkspaceState } = await import("@/components/workspace/workspace-gate");
    check("A0 scanner sanity: a rendered <NoWorkspaceState> element is detected", textOf((globalThis as any).React.createElement(NoWorkspaceState)).includes("<NoWorkspaceState>"));
    const a1 = await allProjects(responsible);
    check("A1 Responsible Person w/o membership reaches All Projects (no redirect, no 'no workspace')", a1.redirect === null && !a1.text.includes("<NoWorkspaceState>") && a1.text.includes(t(P1)), a1.redirect ?? a1.text.slice(0, 200));
    check("A2 …only P1 among the fixtures (list builder)", JSON.stringify(await visibleFixtures(responsible)) === JSON.stringify([t(P1)]));
    check("A3 request-origin Owner -> only PR; Audience-only -> only P1", JSON.stringify(await visibleFixtures(reqOwner)) === JSON.stringify([t(PR)]) && JSON.stringify(await visibleFixtures(audienceOnly)) === JSON.stringify([t(P1)]));
    const a4 = await allProjects(manualOwner);
    check("A4 manual-Project owner w/o membership reaches All Projects (2026-12-22): owned manual Projects only, no 'no workspace'", a4.redirect === null && !a4.text.includes("<NoWorkspaceState>") && JSON.stringify(await visibleFixtures(manualOwner)) === JSON.stringify([t(P1), t(P2), t(PU)].sort()), a4.redirect ?? JSON.stringify(await visibleFixtures(manualOwner)));
    for (const [label, u] of [["no relationship", nobody]] as const) {
      const r = await allProjects(u);
      check(`A4 ${label} w/o membership -> All Projects still redirected to /dashboard`, r.redirect === "/dashboard", String(r.redirect));
    }
    const ex = [await exportStatus(responsible), await exportStatus(nobody)];
    check("A5 export: Responsible Person 200, no-relationship user 403", ex[0] === 200 && ex[1] === 403, JSON.stringify(ex));
    check("A6 builder: no-relationship user denied (no_project_access)", (await visibleFixtures(nobody)) === null);

    console.log("\nD — direct Project URL (record-level, unchanged)...\n");
    check("D1 Responsible Person opens P1, not PU", (await hasProjectViewAccess(responsible.id, responsible.role, null, P1)) && !(await hasProjectViewAccess(responsible.id, responsible.role, null, PU)));
    check("D2 manual-Project owner w/o membership: still no OPERATIONAL access (hasProjectViewAccess false — gates Activity creation)", !(await hasProjectViewAccess(manualOwner.id, manualOwner.role, null, P1)));
    check("D2b …but READ-ONLY access to their manual Project (hasProjectReadAccess, 2026-12-22), not to the request-origin PR", (await hasProjectReadAccess(manualOwner.id, manualOwner.role, null, P1)) && !(await hasProjectReadAccess(manualOwner.id, manualOwner.role, null, PR)));

    console.log("\nR — restrictions...\n");
    check("R1 Responsible Person gains no edit right", !(await canEditProject({ userId: responsible.id, role: responsible.role, customRoleId: null }, { id: P1.id, departmentId: P1.departmentId } as any)));
    const lw = (await buildProjectListWhere(deptMember.id, deptMember.role)) as any;
    check("R2 buildProjectListWhere refactor is identical: [Department scope, Audience, request-origin Owner]",
      Array.isArray(lw.OR) && lw.OR.length === 3 &&
      JSON.stringify(lw.OR[1]) === JSON.stringify(buildProjectAudienceWhere(deptMember.id)) &&
      JSON.stringify(lw.OR[2]) === JSON.stringify({ projectRequestId: { not: null }, owners: { some: { id: deptMember.id } } }) &&
      JSON.stringify(lw.OR.slice(1)) === JSON.stringify(buildRecordLevelProjectReadWhere(deptMember.id).OR));
    check("R3 no membership created", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
    check("R4 user roles / custom roles unchanged", JSON.stringify(await prisma.user.findMany({ where: { id: { in: ids.users } }, select: { id: true, role: true, customRoleId: true }, orderBy: { id: "asc" } })) === usersBefore);
    check("R5 no role or permission assignment added or removed", (await prisma.rolePermission.count()) === rolePermsBefore && (await prisma.customRole.count()) === customRolesBefore);
  } finally {
    currentSession = null;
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
