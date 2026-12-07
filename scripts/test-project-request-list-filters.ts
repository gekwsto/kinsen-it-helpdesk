/**
 * Project Request list filters — every tab, every user (shared component).
 *
 * Renders the real /project-requests server page (mocked session only) for
 * an Administrator, a Director, two requesters, an intermediate approver and
 * a final approver, across all four tabs, and verifies:
 *  - every tab shows the SAME shared filter bar (Company, Department,
 *    Status, Requester, Approver); the Administrator indicator only on the
 *    Administrator's History;
 *  - each tab's record scope is unchanged (no filter widens it);
 *  - options come only from records inside the tab's scope (no other
 *    Departments / statuses / people);
 *  - combined filters narrow server-side, before pagination; pagination and
 *    tab links keep the filters; values outside the tab's options (forged or
 *    carried over from another tab) are dropped, never widening;
 *  - Company narrows Department; Departments carry their Company.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-list-filters.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/navigation", { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); }, notFound: () => { throw new Error("NOT_FOUND"); }, useRouter: () => ({}), usePathname: () => "/project-requests", useSearchParams: () => new URLSearchParams() } });
function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
  if (pred(node)) out.push(node);
  const ch = node.props?.children;
  if (ch !== undefined) findAll(ch, pred, out);
  return out;
}
const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { Role, AuthProvider, DepartmentRole, MembershipSource } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { default: ProjectRequestsPage } = await import("@/app/(main)/project-requests/page");
  const { ProjectRequestFilters } = await import("@/components/project-requests/project-request-filters");
  const { AdminHistoryIndicator } = await import("@/components/project-requests/admin-history-indicator");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roleIds: [] as string[], roleKeys: [] as string[], requests: [] as string[] };
  const user = async (tag: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `prlf-${tag}-${RUN_ID}@kinsen.gr`, name: `PRLF ${tag} ${RUN_ID}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const render = async (params: Record<string, string>) => {
    const el = await ProjectRequestsPage({ searchParams: Promise.resolve(params) } as any);
    const table = findAll(el, (n) => Array.isArray(n.props?.requests) && "emptyMessage" in (n.props ?? {}))[0]?.props;
    const filters = findAll(el, (n) => n.type === ProjectRequestFilters)[0]?.props;
    const indicator = findAll(el, (n) => n.type === AdminHistoryIndicator).length > 0;
    const hrefs = findAll(el, (n) => typeof n.props?.href === "string").map((n) => n.props.href as string);
    return { rows: (table?.requests ?? []) as { id: string }[], empty: table?.emptyMessage as string, filters, indicator, hrefs };
  };
  const rowIds = (r: { rows: { id: string }[] }) => r.rows.map((x) => x.id);
  const subset = (a: string[], b: string[]) => a.every((x) => b.includes(x));

  try {
    const coX = await prisma.company.create({ data: { name: `PRLF Co X ${RUN_ID}`, normalizedName: normalizeCompanyName(`PRLF Co X ${RUN_ID}`) } });
    const coY = await prisma.company.create({ data: { name: `PRLF Co Y ${RUN_ID}`, normalizedName: normalizeCompanyName(`PRLF Co Y ${RUN_ID}`) } });
    ids.companies.push(coX.id, coY.id);
    const A = await createDepartment({ name: `PRLF A ${RUN_ID}`, slug: `prlf-a-${RUN_ID}`, companyId: coX.id });
    const B = await createDepartment({ name: `PRLF B ${RUN_ID}`, slug: `prlf-b-${RUN_ID}`, companyId: coX.id });
    const C = await createDepartment({ name: `PRLF C ${RUN_ID}`, slug: `prlf-c-${RUN_ID}`, companyId: coY.id });
    ids.depts.push(A.id, B.id, C.id);
    const approveRole = await prisma.customRole.create({ data: { key: `PRLF_APPROVE_${RUN_ID}`, name: `PRLF approve ${RUN_ID}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roleIds.push(approveRole.id); ids.roleKeys.push(approveRole.key);
    await prisma.rolePermission.create({ data: { roleKey: approveRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.approve" } })).id } });

    const admin = await user("admin", Role.ADMIN);
    const director = await user("director", Role.DIRECTOR);
    const r1 = await user("requester1");
    const r2 = await user("requester2");
    const inter = await user("intermediate");
    const fin = await user("final");
    await membershipFixture.create({ data: { userId: fin.id, departmentId: A.id, role: DepartmentRole.VIEWER, customRoleId: approveRole.id, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });

    let n = 0;
    const mk = async (requesterId: string, departmentId: string, status: any, extra: Record<string, unknown> = {}) => {
      const r = await prisma.projectRequest.create({ data: { title: `PRLF ${RUN_ID} #${++n}`, importance: 2, requesterId, departmentId, status, source: "STANDARD", ...extra } });
      ids.requests.push(r.id);
      return r;
    };
    const q1 = await mk(r1.id, A.id, "PENDING_INTERMEDIATE_APPROVAL");
    await prisma.projectRequestIntermediateApprover.create({ data: { projectRequestId: q1.id, approverId: inter.id, status: "PENDING" } });
    const q2 = await mk(r1.id, B.id, "PENDING_APPROVAL");
    const q3 = await mk(r2.id, A.id, "PENDING_APPROVAL");
    const q4 = await mk(r2.id, A.id, "APPROVED", { approverId: fin.id, approvedAt: new Date() });
    const q5 = await mk(r2.id, C.id, "REJECTED", { approverId: admin.id, rejectedAt: new Date() });
    const bulk: string[] = [];
    for (let i = 0; i < 22; i++) bulk.push((await mk(r1.id, C.id, "REJECTED", { approverId: admin.id, rejectedAt: new Date() })).id);
    const fixtureIds = [q1.id, q2.id, q3.id, q4.id, q5.id, ...bulk];

    const TABS = ["mine", "awaitingIntermediate", "awaiting", "history"];
    const personas: [string, { id: string }, any][] = [["Administrator", admin, Role.ADMIN], ["Director", director, Role.DIRECTOR], ["requester", r1, Role.USER], ["intermediate approver", inter, Role.USER], ["final approver", fin, Role.USER]];

    console.log("\n1. Every tab, every persona: the same shared filter bar; indicator only for the Administrator's History");
    for (const [label, u, role] of personas) {
      as(u, role);
      const results = await Promise.all(TABS.map((tab) => render({ tab })));
      const allHaveFilters = results.every((r) => !!r.filters && ["companies", "departments", "statuses", "requesters", "approvers", "values"].every((k) => k in r.filters));
      const indicatorTabs = TABS.filter((_, i) => results[i].indicator);
      check(`1. ${label}: filters on all four tabs; Administrator indicator ${label === "Administrator" ? "only on History" : "nowhere"}`, allHaveFilters && JSON.stringify(indicatorTabs) === JSON.stringify(label === "Administrator" ? ["history"] : []), JSON.stringify(indicatorTabs));
    }

    console.log("\n2. Unchanged tab scopes; options only from records inside the scope");
    as(r1);
    let r = await render({ tab: "mine", pageSize: "100" });
    check("2a. requester / My Requests: exactly their own requests (q1, q2, 22 bulk)", rowIds(r).sort().join() === [q1.id, q2.id, ...bulk].sort().join());
    check("2b. ...options: only their Departments (A, B, C), only themselves as requester, only approvers on their requests (intermediate, admin)", JSON.stringify(r.filters.departments.map((d: any) => d.id).sort()) === JSON.stringify([A.id, B.id, C.id].sort()) && JSON.stringify(r.filters.requesters.map((u: any) => u.id)) === JSON.stringify([r1.id]) && JSON.stringify(r.filters.approvers.map((u: any) => u.id).sort()) === JSON.stringify([inter.id, admin.id].sort()));
    check("2c. ...Departments carry their Company (for 'Department · Company'); companies = X and Y", r.filters.departments.find((d: any) => d.id === C.id)?.companyName === `PRLF Co Y ${RUN_ID}` && JSON.stringify(r.filters.companies.map((c: any) => c.id).sort()) === JSON.stringify([coX.id, coY.id].sort()));
    as(inter);
    r = await render({ tab: "awaitingIntermediate" });
    check("2d. intermediate approver / Awaiting My Intermediate Approval: only q1; options: A, PENDING_INTERMEDIATE_APPROVAL, requester1 only", JSON.stringify(rowIds(r)) === JSON.stringify([q1.id]) && JSON.stringify(r.filters.departments.map((d: any) => d.id)) === JSON.stringify([A.id]) && JSON.stringify(r.filters.statuses) === JSON.stringify(["PENDING_INTERMEDIATE_APPROVAL"]) && JSON.stringify(r.filters.requesters.map((u: any) => u.id)) === JSON.stringify([r1.id]));
    r = await render({ tab: "mine" });
    check("2e. intermediate approver / My Requests: empty, and the options reveal nothing", r.rows.length === 0 && r.filters.departments.length === 0 && r.filters.requesters.length === 0 && r.filters.approvers.length === 0 && r.filters.companies.length === 0);
    as(fin);
    r = await render({ tab: "awaiting" });
    check("2f. final approver (approve in A) / Awaiting My Approval: only q3 (A, PENDING_APPROVAL), never q2 (B)", JSON.stringify(rowIds(r)) === JSON.stringify([q3.id]) && JSON.stringify(r.filters.departments.map((d: any) => d.id)) === JSON.stringify([A.id]));
    r = await render({ tab: "history", pageSize: "100" });
    check("2g. final approver / History: decided requests in A only (q4), no C / B requests", rowIds(r).includes(q4.id) && !rowIds(r).some((id) => [q5.id, ...bulk, q2.id].includes(id)));
    check("2h. ...options never list Department C or Company Y", !r.filters.departments.some((d: any) => d.id === C.id) && !r.filters.companies.some((c: any) => c.id === coY.id));
    as(director, Role.DIRECTOR);
    r = await render({ tab: "history", pageSize: "100", requesterId: r2.id });
    check("2i. Director / History (read-all, unchanged): sees every Department; requester2's q3, q4, q5", subset([q3.id, q4.id, q5.id], rowIds(r)) && !rowIds(r).includes(q1.id), JSON.stringify({ got: rowIds(r).filter((id) => fixtureIds.includes(id)).map((id) => fixtureIds.indexOf(id)), values: r.filters?.values, nReq: r.filters?.requesters?.length, hasR2: r.filters?.requesters?.some((u: any) => u.id === r2.id) }));
    as(admin, Role.ADMIN);
    r = await render({ tab: "history", pageSize: "100", requesterId: r1.id });
    check("2j. Administrator / History (every request, unchanged) with requester1: q1, q2 and the bulk", subset([q1.id, q2.id, ...bulk], rowIds(r)) && !rowIds(r).includes(q3.id));

    console.log("\n3. Combined filters, Company narrowing, pagination, forged values");
    r = await render({ tab: "history", pageSize: "100", companyId: coX.id, status: "PENDING_APPROVAL", requesterId: r2.id });
    check("3a. combined Company X + Pending Final Approval + requester2 -> exactly q3", JSON.stringify(rowIds(r)) === JSON.stringify([q3.id]), JSON.stringify(rowIds(r)));
    r = await render({ tab: "history", pageSize: "100", companyId: coY.id, departmentId: A.id, requesterId: r2.id });
    check("3b. a Department outside the selected Company is dropped (Company Y + Dept A -> Company Y only: q5)", JSON.stringify(rowIds(r)) === JSON.stringify([q5.id]) && r.filters.values.departmentId === undefined);
    r = await render({ tab: "history", pageSize: "100", approverId: inter.id });
    check("3c. Approver matches intermediate approvers too (intermediate -> q1)", JSON.stringify(rowIds(r).filter((id) => fixtureIds.includes(id))) === JSON.stringify([q1.id]));
    as(r1);
    r = await render({ tab: "mine", departmentId: C.id });
    check("3d. pagination is computed AFTER filtering: requester1 + Dept C -> 20 of 22 on page 1", r.rows.length === 20 && r.rows.every((x) => bulk.includes(x.id)));
    const next = r.hrefs.find((h) => h.includes("page=2"));
    check("3e. the Next link keeps the filter (departmentId) and the tab", !!next && next.includes(`departmentId=${C.id}`) && next.includes("tab=mine"), next);
    r = await render({ tab: "mine", departmentId: C.id, page: "2" });
    check("3f. page 2 -> the remaining 2", r.rows.length === 2);
    const tabLink = r.hrefs.find((h) => h.includes("tab=history"));
    check("3g. tab links carry the active filters (selection preserved when switching tabs)", !!tabLink && tabLink.includes(`departmentId=${C.id}`), tabLink);
    r = await render({ tab: "mine", requesterId: r2.id, pageSize: "100" });
    check("3h. forged requesterId of someone else -> dropped (not an option): still ONLY requester1's own requests", rowIds(r).length === 24 && !rowIds(r).some((id) => [q3.id, q4.id, q5.id].includes(id)) && r.filters.values.requesterId === undefined);
    const unrelated = await prisma.department.findFirst({ where: { id: { notIn: [A.id, B.id, C.id] } }, select: { id: true } });
    r = await render({ tab: "mine", departmentId: unrelated?.id ?? "x", pageSize: "100" });
    check("3i. a Department outside the tab's scope -> dropped, never echoed", rowIds(r).length === 24 && r.filters.values.departmentId === undefined);
    as(inter);
    r = await render({ tab: "awaitingIntermediate", status: "APPROVED" });
    check("3j. a status the tab doesn't contain (carried over) -> dropped: still q1", JSON.stringify(rowIds(r)) === JSON.stringify([q1.id]) && r.filters.values.status === undefined);
    as(r1);
    r = await render({ tab: "mine", status: "REJECTED", departmentId: B.id });
    check("3k. a combination with no matches -> empty with the 'match these filters' message", r.rows.length === 0 && /match these filters/.test(r.empty), r.empty);
    r = await render({ tab: "mine" });
    check("3l. no filters -> every filter 'All' (no value set)", Object.values(r.filters.values).every((v) => v === undefined));
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["approvers", () => prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: ids.requests } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roleIds } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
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
