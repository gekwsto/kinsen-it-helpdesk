/**
 * All Projects list — decoupled from the header department; authorized
 * Department filter. Renders the real /projects Server Component and calls
 * the real Excel export route (synthetic data only).
 *
 *  D. Two-department user (PROJECT_MANAGER in A and B; INACTIVE membership in
 *     E; a membership in N whose custom role lacks project.view):
 *     - header A and header B show the SAME union (A, B, a C-owned Project
 *       implemented by A) — never C/E/N/Dup-only Projects;
 *     - counts, both pages of pagination, Grid and List and the Excel export
 *       agree with each other under either header;
 *     - Department filter options = exactly A and B (Company names attached);
 *     - Department (Belongs to) A/B and Implemented by A/B narrow; no filter
 *       ("Any department") restores the union;
 *     - unauthorized ids (C, inactive E, no-permission N, same-named Dup) in
 *       either filter → denied on the page AND 403 on the export.
 *  M. My Projects keeps its participation rule across departments and the
 *     header (member of a C Project → listed; not a participant → not).
 *  S. Single-department user: only A's Projects; options = A only; B denied.
 *  X. Director and Administrator: every department's Projects; options
 *     include every fixture department (same-named ones carry their Company);
 *     filters narrow.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-list-department-scope.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import ExcelJS from "exceljs";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
let activeCookieValue: string | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === "active_department_id" && activeCookieValue !== null ? { value: activeCookieValue } : undefined) }),
    headers: async () => new Headers(),
  },
});
// redirect() throws in Next; surface it as a value so a test can see it.
class RedirectSignal extends Error { constructor(public url: string) { super(`redirect:${url}`); } }
mock.module("next/navigation", { namedExports: { redirect: (url: string) => { throw new RedirectSignal(url); }, notFound: () => { throw new Error("notFound"); } } });

function findElementsByType(node: any, type: any, results: any[] = []): any[] {
  if (node == null || typeof node !== "object") return results;
  if (node.type === type) results.push(node);
  const children = node.props?.children;
  if (Array.isArray(children)) for (const c of children) findElementsByType(c, type, results);
  else if (children) findElementsByType(children, type, results);
  return results;
}

/** Every `href` prop in a rendered element tree (cycle-safe). */
function collectHrefs(node: any, out: string[] = [], seen = new WeakSet<object>()): string[] {
  if (node == null || typeof node !== "object" || seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) { for (const c of node) collectHrefs(c, out, seen); return out; }
  if (typeof node.props?.href === "string") out.push(node.props.href);
  collectHrefs(node.props?.children, out, seen);
  return out;
}

async function readSheetTitles(buffer: Buffer): Promise<string[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as any);
  const sheet = workbook.getWorksheet("Projects");
  const titles: string[] = [];
  sheet?.eachRow((row, n) => { if (n > 1 && typeof row.getCell(1).value === "string") titles.push(row.getCell(1).value as string); });
  return titles;
}

const RUN_ID = Date.now();
const T = `PLDS ${RUN_ID}`;

async function main() {
  const { default: ProjectsPage } = await import("@/app/(main)/projects/page");
  const { default: MyProjectsPage } = await import("@/app/(main)/my-projects/page");
  const { GET: exportGET } = await import("@/app/api/projects/export/route");
  const { ProjectList } = await import("@/components/projects/project-list");
  const { ProjectFilters } = await import("@/components/projects/project-filters");
  const { ProjectPaginationBar } = await import("@/components/projects/project-pagination-bar");

  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], companies: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  try {
    // ── Fixtures ──
    const companyA = await prisma.company.create({ data: { name: `${T} Company A`, domain: `plds-a-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company A`) } });
    const companyB = await prisma.company.create({ data: { name: `${T} Company B`, domain: `plds-b-${RUN_ID}.example.com`, normalizedName: normalizeCompanyName(`${T} Company B`) } });
    ids.companies.push(companyA.id, companyB.id);
    const mk = async (label: string, companyId?: string) => { const d = await createDepartment({ name: `${T} ${label}`, slug: `plds-${label.toLowerCase().replace(/\W/g, "")}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const A = await mk("Alpha", companyA.id);
    const B = await mk("Beta", companyA.id);
    const C = await mk("Gamma");
    const E = await mk("Epsilon");
    const N = await mk("Nu");
    const Dup = await createDepartment({ name: `${T} Alpha`, slug: `plds-alpha-dup-${RUN_ID}`, companyId: companyB.id });
    ids.depts.push(Dup.id);
    const noViewRole = await prisma.customRole.create({ data: { key: `PLDS_NOVIEW_${RUN_ID}`, name: `${T} no project view`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(noViewRole.id); ids.roleKeys.push(noViewRole.key);
    await prisma.rolePermission.create({ data: { roleKey: noViewRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "ticket.view" } })).id } });

    const user = async (tag: string, role: Role = Role.USER) => { const u = await prisma.user.create({ data: { email: `plds-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
    const grant = (userId: string, departmentId: string, opts: { isActive?: boolean; isPrimary?: boolean; customRoleId?: string } = {}) =>
      membershipFixture.create({ data: { userId, departmentId, role: opts.customRoleId ? DepartmentRole.VIEWER : DepartmentRole.PROJECT_MANAGER, customRoleId: opts.customRoleId ?? null, source: MembershipSource.MANUAL, isPrimary: opts.isPrimary ?? false, isActive: opts.isActive ?? true } });
    const dual = await user("dual");
    await grant(dual.id, A.id, { isPrimary: true });
    await grant(dual.id, B.id);
    await grant(dual.id, E.id, { isActive: false });
    await grant(dual.id, N.id, { customRoleId: noViewRole.id });
    const single = await user("single");
    await grant(single.id, A.id, { isPrimary: true });
    const director = await user("director", Role.DIRECTOR);
    const admin = await user("admin", Role.ADMIN);
    const owner = await user("owner");

    const proj = async (title: string, departmentId: string, workspaces: string[], extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId, ownerId: owner.id, ...extra } as any }, { workspaces });
      ids.projects.push(p.id); return p;
    };
    const PA = await proj("PA", A.id, [A.id]);
    const PB = await proj("PB", B.id, [B.id]);
    const PXa = await proj("PXa (belongs Gamma, implemented by Alpha)", C.id, [A.id]);
    const PC = await proj("PC", C.id, [C.id]);
    const PE = await proj("PE", E.id, [E.id]);
    const PN = await proj("PN", N.id, [N.id]);
    const PDup = await proj("PDup", Dup.id, [Dup.id]);
    const PM = await proj("PM (Gamma, dual is a member)", C.id, [C.id], { members: { connect: [{ id: dual.id }] } });
    // 22 more Projects in A, so the dual user's result set spans two pages of 20.
    const bulk: string[] = [];
    for (let i = 0; i < 22; i++) bulk.push((await proj(`Bulk ${String(i).padStart(2, "0")}`, A.id, [A.id])).id);
    const dualVisible = new Set([PA.id, PB.id, PXa.id, ...bulk]);

    // ── helpers ──
    const as = (u: { id: string }, role: Role = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
    const render = async (params: Record<string, string>) => {
      const el: any = await ProjectsPage({ searchParams: Promise.resolve({ search: T, ...params }) } as any);
      const list = findElementsByType(el, ProjectList)[0];
      if (!list) return { denied: JSON.stringify(el).toLowerCase().includes("access denied"), ids: [] as string[], total: 0, options: [] as any[] };
      const filters = findElementsByType(el, ProjectFilters)[0];
      const pager = findElementsByType(el, ProjectPaginationBar)[0];
      return { denied: false, ids: list.props.projects.map((p: any) => p.id) as string[], total: pager?.props.pagination.totalCount as number, options: filters.props.options.departments as { id: string; name: string; companyName?: string | null }[] };
    };
    // Renders a filter combination that matches nothing, just to read the filter options.
    const optionsFor = async () => {
      const el: any = await ProjectsPage({ searchParams: Promise.resolve({ search: `${T} no-such-project` }) } as any);
      return (findElementsByType(el, ProjectFilters)[0]?.props.options.departments ?? []) as { id: string; name: string; companyName?: string | null }[];
    };
    const allPages = async (params: Record<string, string> = {}) => {
      const p1 = await render({ ...params, page: "1", pageSize: "20" });
      // Out-of-range page 2 redirects to page 1 (existing behaviour) — treat as no second page.
      const p2 = p1.total > 20 ? await render({ ...params, page: "2", pageSize: "20" }) : { ...p1, ids: [] as string[] };
      return { p1, p2, union: [...p1.ids, ...p2.ids] };
    };
    const exportTitles = async (query: string) => {
      const res = await exportGET(new NextRequest(`http://localhost/api/projects/export?search=${encodeURIComponent(T)}${query}`));
      return { status: res.status, titles: res.status === 200 ? await readSheetTitles(Buffer.from(await res.arrayBuffer())) : [] };
    };
    const sameSet = (a: Iterable<string>, b: Iterable<string>) => { const x = new Set(a), y = new Set(b); return x.size === y.size && [...x].every((v) => y.has(v)); };
    const titleOf = new Map((await prisma.project.findMany({ where: { id: { in: ids.projects } }, select: { id: true, title: true } })).map((p) => [p.id, p.title]));
    const fixtureDeptIds = new Set(ids.depts);

    // ═══ D. Two-department user ═══
    console.log("\n=== D. Two-department user (PROJECT_MANAGER in A and B) ===\n");
    as(dual);
    for (const header of [A, B]) {
      activeCookieValue = header.id;
      const { p1, p2, union } = await allPages();
      check(`[header ${header === A ? "A" : "B"}] union of A + B (+ the C-owned Project implemented by A) across both pages`, sameSet(union, dualVisible), `${union.length} vs ${dualVisible.size}`);
      check(`[header ${header === A ? "A" : "B"}] never C / inactive-E / no-permission-N / same-named-Dup / member-only Projects`, ![PC.id, PE.id, PN.id, PDup.id, PM.id].some((id) => union.includes(id)));
      check(`[header ${header === A ? "A" : "B"}] count = ${dualVisible.size}, page 1 = 20 rows, page 2 = 5 rows, no duplicates`, p1.total === dualVisible.size && p2.total === dualVisible.size && p1.ids.length === 20 && p2.ids.length === dualVisible.size - 20 && new Set(union).size === union.length, `${p1.total}/${p1.ids.length}/${p2.ids.length}`);
      const grid = await allPages({ view: "grid" });
      check(`[header ${header === A ? "A" : "B"}] Grid view lists the identical rows in the identical order`, JSON.stringify(grid.union) === JSON.stringify(union));
      const ex = await exportTitles("");
      check(`[header ${header === A ? "A" : "B"}] Excel export = the same ${dualVisible.size} Projects`, ex.status === 200 && sameSet(ex.titles, [...dualVisible].map((id) => titleOf.get(id)!)), `${ex.status} ${ex.titles.length}`);
    }
    const opts = await optionsFor();
    const fixtureOpts = opts.filter((o) => fixtureDeptIds.has(o.id));
    check("Department filter options = exactly A and B among the fixture departments (no C, inactive E, no-permission N, same-named Dup)", sameSet(fixtureOpts.map((o) => o.id), [A.id, B.id]), JSON.stringify(fixtureOpts.map((o) => o.name)));
    check("…every option carries its Company name for disambiguation", fixtureOpts.every((o) => o.companyName === companyA.name), JSON.stringify(fixtureOpts));
    activeCookieValue = A.id;
    let r = await allPages({ belongsToDepartmentId: A.id });
    check("Department (Belongs to) = A → A's Projects only (PA + bulk)", sameSet(r.union, [PA.id, ...bulk]) && r.p1.total === 23);
    r = await allPages({ belongsToDepartmentId: B.id });
    check("Department (Belongs to) = B → PB only, even with header A", sameSet(r.union, [PB.id]) && r.p1.total === 1);
    r = await allPages({ departmentId: A.id });
    check("Implemented by = A → PA, bulk and the C-owned Project implemented by A", sameSet(r.union, [PA.id, PXa.id, ...bulk]));
    r = await allPages({ departmentId: B.id });
    check("Implemented by = B → PB only", sameSet(r.union, [PB.id]));
    r = await allPages({});
    check("Any department (no filter) restores the combined results", sameSet(r.union, dualVisible));
    let ex = await exportTitles(`&belongsToDepartmentId=${B.id}`);
    check("Export honours the Department filter (B → PB only)", ex.status === 200 && sameSet(ex.titles, [titleOf.get(PB.id)!]));
    for (const [label, d] of [["unrelated C", C], ["inactive-membership E", E], ["no-project.view N", N], ["same-named Dup", Dup]] as const) {
      const viaBelongs = await render({ belongsToDepartmentId: d.id });
      const viaImpl = await render({ departmentId: d.id });
      check(`Unauthorized ${label}: Department filter → Access denied, no rows`, viaBelongs.denied && viaBelongs.ids.length === 0);
      check(`Unauthorized ${label}: Implemented by filter → Access denied, no rows`, viaImpl.denied && viaImpl.ids.length === 0);
      const e1 = await exportTitles(`&belongsToDepartmentId=${d.id}`);
      const e2 = await exportTitles(`&departmentId=${d.id}`);
      check(`Unauthorized ${label}: export → 403 for both filters`, e1.status === 403 && e2.status === 403, `${e1.status}/${e2.status}`);
    }

    // ═══ M. My Projects ═══
    console.log("\n=== M. My Projects ===\n");
    for (const header of [A, B]) {
      activeCookieValue = header.id;
      const el = collectHrefs(await MyProjectsPage()).join(" ");
      check(`[header ${header === A ? "A" : "B"}] My Projects lists the Gamma Project the user is a member of`, el.includes(PM.id));
      check(`[header ${header === A ? "A" : "B"}] …and not visible-but-not-participating Projects (PA, PB)`, !el.includes(PA.id) && !el.includes(PB.id));
    }

    // ═══ S. Single-department user ═══
    console.log("\n=== S. Single-department user ===\n");
    as(single);
    activeCookieValue = A.id;
    r = await allPages();
    check("Single-department user: A's Projects (and the one implemented by A) only", sameSet(r.union, [PA.id, PXa.id, ...bulk]));
    const sOpts = (await optionsFor()).filter((o) => fixtureDeptIds.has(o.id));
    check("Single-department user: Department filter options = A only", sameSet(sOpts.map((o) => o.id), [A.id]), JSON.stringify(sOpts.map((o) => o.name)));
    check("Single-department user: Department = B → Access denied", (await render({ belongsToDepartmentId: B.id })).denied);
    ex = await exportTitles("");
    check("Single-department user: export matches the list", ex.status === 200 && sameSet(ex.titles, [PA.id, PXa.id, ...bulk].map((id) => titleOf.get(id)!)));

    // ═══ X. Director and Administrator ═══
    for (const [label, u, role] of [["Director", director, Role.DIRECTOR], ["Administrator", admin, Role.ADMIN]] as const) {
      console.log(`\n=== X. ${label} ===\n`);
      as(u, role);
      activeCookieValue = "ALL";
      const all = await allPages();
      const everything = [PA.id, PB.id, PXa.id, PC.id, PE.id, PN.id, PDup.id, PM.id, ...bulk];
      check(`${label}: every department's Projects`, sameSet(all.union, everything), `${all.union.length} vs ${everything.length}`);
      activeCookieValue = B.id;
      const underB = await allPages();
      check(`${label}: a specific header department does not restrict the list`, sameSet(underB.union, everything));
      const xOpts = (await optionsFor()).filter((o) => fixtureDeptIds.has(o.id));
      check(`${label}: options include every active fixture department`, sameSet(xOpts.map((o) => o.id), ids.depts), `${xOpts.length}/${ids.depts.length}`);
      const alphas = xOpts.filter((o) => o.name === `${T} Alpha`);
      check(`${label}: the two same-named "Alpha" departments carry different Company names`, alphas.length === 2 && new Set(alphas.map((o) => o.companyName)).size === 2, JSON.stringify(alphas));
      r = await allPages({ belongsToDepartmentId: C.id });
      check(`${label}: Department = C narrows to C-owned Projects`, sameSet(r.union, [PXa.id, PC.id, PM.id]));
    }
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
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
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
