/**
 * All Projects — Requester column, Requester filter and Excel export
 * (synthetic data only, removed afterwards). Renders the real /projects
 * Server Component and calls the real Excel export route.
 *
 *  C. Column data: the ORIGINAL requester of the originating Project Request
 *     (Project -> ProjectRequest -> requester), even when the owner is a
 *     different user; manual Projects and historical-import Requests without a
 *     recorded requester → no requester (never the owner as a substitute).
 *  V. A viewer holding only project.view (no Project Request permission) sees
 *     the requester, yet still cannot open the Project Request itself.
 *  O. Filter options = distinct requesters of Projects the viewer may see,
 *     alphabetical, inactive requesters included; requesters of inaccessible
 *     Projects never offered.
 *  F. ?requesterId= narrows server-side; combines with other filters
 *     (search, Member, Implemented by); paginates; an inaccessible
 *     requester's id / a random id reveals nothing.
 *  E. Excel export: "Requester" column between "Members" and "Activities",
 *     requester names, same filtered set as the list (no pagination cap).
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-list-requester.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import ExcelJS from "exceljs";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { Role, AuthProvider, DepartmentRole, MembershipSource, ProjectRequestStatus, ProjectRequestSource, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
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

const RUN_ID = Date.now();
const T = `PLRQ ${RUN_ID}`;

async function main() {
  const { default: ProjectsPage } = await import("@/app/(main)/projects/page");
  const { default: ProjectRequestPage } = await import("@/app/(main)/project-requests/[id]/page");
  const { GET: exportGET } = await import("@/app/api/projects/export/route");
  const { ProjectList } = await import("@/components/projects/project-list");
  const { ProjectFilters } = await import("@/components/projects/project-filters");
  const { ProjectPaginationBar } = await import("@/components/projects/project-pagination-bar");

  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], requests: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  try {
    // ── Fixtures ──
    const mkDept = async (label: string) => { const d = await createDepartment({ name: `${T} ${label}`, slug: `plrq-${label.toLowerCase()}-${RUN_ID}` }); ids.depts.push(d.id); return d; };
    const A = await mkDept("Alpha");
    const B = await mkDept("Beta");
    const user = async (tag: string, name: string, extra: Record<string, unknown> = {}) => {
      const u = await prisma.user.create({ data: { email: `plrq-${tag}-${RUN_ID}@kinsen.gr`, name, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, ...extra } });
      ids.users.push(u.id); return u;
    };
    // Viewer: a custom DEPARTMENT role in A holding ONLY project.view (no Project Request permission).
    const viewRole = await prisma.customRole.create({ data: { key: `PLRQ_VIEW_${RUN_ID}`, name: `${T} project view only`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    ids.roles.push(viewRole.id); ids.roleKeys.push(viewRole.key);
    await prisma.rolePermission.create({ data: { roleKey: viewRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "project.view" } })).id } });
    const viewer = await user("viewer", `${T} Viewer`);
    await membershipFixture.create({ data: { userId: viewer.id, departmentId: A.id, role: DepartmentRole.VIEWER, customRoleId: viewRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
    const owner = await user("owner", `${T} Owner`);
    const member = await user("member", `${T} Member`);
    // Names chosen so alphabetical order differs from creation order.
    const reqZed = await user("zed", `${T} Zed Requester`);
    const reqAnna = await user("anna", `${T} Anna Requester`);
    const reqGone = await user("gone", `${T} Mike Inactive Requester`, { isActive: false });
    const reqBeta = await user("beta", `${T} Bob Beta-only Requester`);

    const mkRequest = async (title: string, deptId: string, requesterId: string | null, source: ProjectRequestSource = ProjectRequestSource.STANDARD) => {
      const r = await prisma.projectRequest.create({ data: { title: `${T} ${title}`, departmentId: deptId, requesterId, status: ProjectRequestStatus.APPROVED, source } });
      ids.requests.push(r.id); return r;
    };
    const proj = async (title: string, deptId: string, requestId: string | null, extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId: deptId, ownerId: owner.id, projectRequestId: requestId, ...extra } as any }, { workspaces: [deptId] });
      ids.projects.push(p.id); return p;
    };
    const P_zed = await proj("P Zed", A.id, (await mkRequest("R Zed", A.id, reqZed.id)).id, { members: { connect: [{ id: member.id }] } });
    const P_anna = await proj("P Anna", A.id, (await mkRequest("R Anna", A.id, reqAnna.id)).id);
    const P_gone = await proj("P Gone", A.id, (await mkRequest("R Gone", A.id, reqGone.id)).id);
    const P_manual = await proj("P Manual", A.id, null);
    const P_hist = await proj("P Historical", A.id, (await mkRequest("R Historical", A.id, null, ProjectRequestSource.HISTORICAL_IMPORT)).id);
    const P_beta = await proj("P Beta", B.id, (await mkRequest("R Beta", B.id, reqBeta.id)).id);
    // 22 more Anna-requested Projects in A → the Anna filter spans two pages of 20.
    const annaBulk: string[] = [P_anna.id];
    for (let i = 0; i < 22; i++) annaBulk.push((await proj(`Bulk Anna ${String(i).padStart(2, "0")}`, A.id, (await mkRequest(`R Bulk ${i}`, A.id, reqAnna.id)).id)).id);

    const as = (u: { id: string }, role: Role = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
    const render = async (params: Record<string, string>) => {
      const el: any = await ProjectsPage({ searchParams: Promise.resolve({ search: T, ...params }) } as any);
      const list = findElementsByType(el, ProjectList)[0];
      const filters = findElementsByType(el, ProjectFilters)[0];
      const pager = findElementsByType(el, ProjectPaginationBar)[0];
      return {
        // The "Access denied" page renders no filter bar; an empty result still does.
        denied: !filters,
        rows: (list?.props.projects ?? []) as any[],
        total: (pager?.props.pagination.totalCount ?? 0) as number,
        requesters: (filters?.props.options.requesters ?? []) as { id: string; name: string | null }[],
      };
    };
    const ids_ = (rows: any[]) => rows.map((r) => r.id);
    const sameSet = (a: Iterable<string>, b: Iterable<string>) => { const x = new Set(a), y = new Set(b); return x.size === y.size && [...x].every((v) => y.has(v)); };
    const readExport = async (query: string) => {
      const res = await exportGET(new NextRequest(`http://localhost/api/projects/export?search=${encodeURIComponent(T)}${query}`));
      if (res.status !== 200) return { status: res.status, headers: [] as string[], rows: [] as Record<string, unknown>[] };
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as any);
      const sheet = wb.getWorksheet("Projects")!;
      const headers = (sheet.getRow(1).values as unknown[]).slice(1).map((v) => String(v));
      const rows: Record<string, unknown>[] = [];
      sheet.eachRow((row, n) => { if (n > 1) rows.push(Object.fromEntries(headers.map((h, i) => [h, row.getCell(i + 1).value]))); });
      return { status: res.status, headers, rows };
    };

    // ═══ C / V. Column data, as a project.view-only viewer ═══
    console.log("\n=== C/V. Requester column data (project.view-only viewer) ===\n");
    as(viewer);
    const all = await render({ pageSize: "100" });
    const byId = new Map(all.rows.map((r: any) => [r.id, r]));
    check("V1. viewer (project.view only) sees the A Projects, not B's", !all.denied && byId.has(P_zed.id) && byId.has(P_manual.id) && !byId.has(P_beta.id), { denied: all.denied, n: all.rows.length });
    const zedRow: any = byId.get(P_zed.id);
    check("C1. requester = the ORIGINAL requester of the originating Request (owner is a different user)", zedRow?.projectRequest?.requester?.id === reqZed.id && zedRow?.owner?.id === owner.id && reqZed.id !== owner.id, zedRow?.projectRequest);
    check("C2. only the requester's id/name/image are sent (no email or other fields)", !!zedRow && Object.keys(zedRow.projectRequest.requester).sort().join(",") === "id,image,name", Object.keys(zedRow?.projectRequest?.requester ?? {}));
    check("C3. manual Project → no requester (not the owner)", (byId.get(P_manual.id) as any)?.projectRequest === null);
    check("C4. historical-import Request without a recorded requester → no requester", (byId.get(P_hist.id) as any)?.projectRequest !== null && (byId.get(P_hist.id) as any)?.projectRequest?.requester === null);
    check("C5. inactive requester still shown on their Project", (byId.get(P_gone.id) as any)?.projectRequest?.requester?.id === reqGone.id);
    let requestDenied = false;
    try { await ProjectRequestPage({ params: Promise.resolve({ id: zedRow.projectRequestId }) } as any); } catch (e: any) { requestDenied = e?.message === "notFound" || e instanceof RedirectSignal; }
    check("V2. showing the requester grants no access to the Project Request itself (page → not found / redirect)", requestDenied);

    // ═══ O. Filter options ═══
    console.log("\n=== O. Requester filter options ===\n");
    const fixtureReq = new Set([reqZed.id, reqAnna.id, reqGone.id, reqBeta.id]);
    const opts = all.requesters.filter((o) => fixtureReq.has(o.id));
    check("O1. options = distinct requesters of visible Projects (Anna, Inactive, Zed) — never the B-only requester, the owner or a member",
      sameSet(opts.map((o) => o.id), [reqAnna.id, reqGone.id, reqZed.id]) && !all.requesters.some((o) => o.id === owner.id || o.id === member.id), opts);
    check("O2. alphabetical, each requester listed once (Anna had 23 Projects)", JSON.stringify(opts.map((o) => o.id)) === JSON.stringify([reqAnna.id, reqGone.id, reqZed.id]), opts.map((o) => o.name));
    as({ id: (await user("admin", `${T} Admin`, { role: Role.ADMIN })).id }, Role.ADMIN);
    const adminOpts = (await render({ pageSize: "5" })).requesters.filter((o) => fixtureReq.has(o.id));
    check("O3. Administrator (all Departments) is also offered the B requester", adminOpts.some((o) => o.id === reqBeta.id) && adminOpts.length === 4, adminOpts.map((o) => o.name));

    // ═══ F. Filter ═══
    console.log("\n=== F. Requester filter ===\n");
    as(viewer);
    const p1 = await render({ requesterId: reqAnna.id, page: "1", pageSize: "20" });
    const p2 = await render({ requesterId: reqAnna.id, page: "2", pageSize: "20" });
    check("F1. requesterId=Anna → exactly Anna's 23 Projects across two pages (20 + 3), no duplicates", p1.total === 23 && p1.rows.length === 20 && p2.rows.length === 3 && sameSet([...ids_(p1.rows), ...ids_(p2.rows)], annaBulk), { total: p1.total, a: p1.rows.length, b: p2.rows.length });
    check("F2. every filtered row's requester is Anna", [...p1.rows, ...p2.rows].every((r: any) => r.projectRequest?.requester?.id === reqAnna.id));
    let f = await render({ requesterId: reqZed.id, memberId: member.id });
    check("F3. combined with Member → P Zed only", sameSet(ids_(f.rows), [P_zed.id]));
    f = await render({ requesterId: reqAnna.id, memberId: member.id });
    check("F4. combined with a non-matching Member → none", f.rows.length === 0 && !f.denied);
    f = await render({ requesterId: reqZed.id, departmentId: A.id });
    check("F5. combined with Implemented by = A → P Zed", sameSet(ids_(f.rows), [P_zed.id]));
    f = await render({ requesterId: reqAnna.id, search: `${T} Bulk Anna 0` });
    check("F6. combined with search → only the matching Anna Projects", f.rows.length === 10 && f.rows.every((r: any) => r.title.startsWith(`${T} Bulk Anna 0`)), f.rows.length);
    f = await render({ requesterId: reqBeta.id });
    check("F7. requester of an inaccessible (B) Project → nothing revealed (no rows, B requester not offered)", f.rows.length === 0 && !f.requesters.some((o) => o.id === reqBeta.id) && !f.denied);
    f = await render({ requesterId: "nonexistent-id-xyz" });
    check("F8. unknown requester id → empty result, no error", f.rows.length === 0 && !f.denied);
    f = await render({ requesterId: owner.id });
    check("F9. the owner's id as requesterId matches nothing (owner never stands in for the requester)", f.rows.length === 0);

    // ═══ E. Excel export ═══
    console.log("\n=== E. Excel export ===\n");
    let ex = await readExport("");
    const mi = ex.headers.indexOf("Members");
    check("E1. 'Requester' column sits between 'Members' and 'Activities'", mi >= 0 && ex.headers[mi + 1] === "Requester" && ex.headers[mi + 2] === "Activities", ex.headers);
    const exBy = new Map(ex.rows.map((r) => [r.Title, r]));
    check("E2. requester names exported; manual and historical Projects → '—'",
      exBy.get(`${T} P Zed`)?.Requester === reqZed.name && exBy.get(`${T} P Gone`)?.Requester === reqGone.name && exBy.get(`${T} P Manual`)?.Requester === "—" && exBy.get(`${T} P Historical`)?.Requester === "—",
      { zed: exBy.get(`${T} P Zed`)?.Requester, manual: exBy.get(`${T} P Manual`)?.Requester, hist: exBy.get(`${T} P Historical`)?.Requester });
    check("E3. unfiltered export = the same authorized set as the list (no B Project)", ex.status === 200 && ex.rows.length === all.total && !exBy.has(`${T} P Beta`), { ex: ex.rows.length, list: all.total });
    ex = await readExport(`&requesterId=${reqAnna.id}`);
    check("E4. export honours the Requester filter: all 23 Anna Projects (no page limit), all Anna", ex.rows.length === 23 && ex.rows.every((r) => r.Requester === reqAnna.name), ex.rows.length);
    ex = await readExport(`&requesterId=${reqBeta.id}`);
    check("E5. export with an inaccessible requester id → no rows", ex.status === 200 && ex.rows.length === 0, ex.rows.length);
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: T } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { OR: [{ userId: { in: ids.users } }, { departmentId: { in: ids.depts } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1).join(" ") : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("crashed:", e); process.exit(1); });
