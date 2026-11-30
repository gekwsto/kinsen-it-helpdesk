/**
 * Project Request DESTINATION Department — any signed-in active user may
 * submit to any ACTIVE Department (any Company), regardless of membership.
 *
 * Real create route, new-request page and services against the local DB
 * (mocked auth).
 *  A. Options: every active Department, alphabetical, duplicate names
 *     disambiguated by Company, inactive excluded.
 *  B. Single-, multi- and no-membership users submit cross-company -> 201.
 *  C. Rejections: missing (422), inactive / unknown / "All Workspaces" (400),
 *     unauthenticated (401) — nothing created.
 *  D. Routing follows the destination: approver notifications + approver
 *     visibility; requester keeps access to their own request; no
 *     membership / permission granted.
 *  E. Final Approval skip rules unchanged (per destination).
 *  F. Page: no-membership user gets the form with every active Department.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-destination-department.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); failed++; }
}
function findElementsByType(node: any, type: any, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) findElementsByType(c, type, out); return out; }
  if (node.type === type) out.push(node);
  const ch = node.props?.children;
  if (ch !== undefined) findElementsByType(ch, type, out);
  return out;
}
const RUN = Date.now();
let currentSession: any = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });
  const realSql = await import("@/lib/sqlgeneral-api-client");
  mock.module("@/lib/sqlgeneral-api-client", { namedExports: { ...realSql, findSqlGeneralUserByUsername: async () => ({ outcome: "not_found" as const }) } });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, RoleScope } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { listProjectRequestDestinationDepartments, canViewProjectRequest } = await import("@/lib/services/project-request-service");
  const { listSkipFinalApprovalDepartmentIds } = await import("@/lib/services/project-request-approver-eligibility-service");
  const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
  const { default: NewProjectRequestPage } = await import("@/app/(main)/project-requests/new/page");
  const { ProjectRequestForm } = await import("@/components/project-requests/project-request-form");

  const deptIds: string[] = [], userIds: string[] = [], requestIds: string[] = [], companyIds: string[] = [], roleKeys: string[] = [];
  const post = (body: unknown) => requestsPOST(new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const as = (u: any) => { currentSession = u ? { user: { id: u.id, role: u.role ?? Role.USER, customRoleId: u.customRoleId ?? null } } : null; };
  const mkUser = async (s: string, data: any = {}) => { const u = await prisma.user.create({ data: { email: `prd-${s}-${RUN}@kinsen.gr`, name: `PRD ${s}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true, ...data } }); userIds.push(u.id); return u; };
  const member = (userId: string, departmentId: string, customRoleId: string | null = null) => membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const mkRole = async (s: string, keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PRD_${s}_${RUN}`, name: `PRD ${s} ${RUN}`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    roleKeys.push(r.key);
    for (const k of keys) { const p = await prisma.permission.findUniqueOrThrow({ where: { key: k } }); await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: p.id } }); }
    return r;
  };
  const base = { description: "A description that is definitely long enough.", importance: 2, replacesExisting: false, intermediateApproverIds: [], skipIntermediateApproval: true };

  try {
    const coA = await prisma.company.create({ data: { name: `PRD Alpha ${RUN}`, normalizedName: `prd alpha ${RUN}` } });
    const coB = await prisma.company.create({ data: { name: `PRD Beta ${RUN}`, normalizedName: `prd beta ${RUN}` } });
    companyIds.push(coA.id, coB.id);
    const home = await createDepartment({ name: `PRD Home ${RUN}`, slug: `prd-home-${RUN}` });
    const second = await createDepartment({ name: `PRD Second ${RUN}`, slug: `prd-second-${RUN}` });
    const target = await createDepartment({ name: `PRD Target ${RUN}`, slug: `prd-target-${RUN}` });
    const opsA = await createDepartment({ name: `PRD Ops ${RUN}`, slug: `prd-ops-a-${RUN}` });
    const opsB = await createDepartment({ name: `PRD Ops ${RUN}`, slug: `prd-ops-b-${RUN}` });
    const inactive = await createDepartment({ name: `PRD Closed ${RUN}`, slug: `prd-closed-${RUN}` });
    deptIds.push(home.id, second.id, target.id, opsA.id, opsB.id, inactive.id);
    await prisma.department.update({ where: { id: home.id }, data: { companyId: coA.id } });
    await prisma.department.update({ where: { id: target.id }, data: { companyId: coB.id } });
    await prisma.department.update({ where: { id: opsA.id }, data: { companyId: coA.id } });
    await prisma.department.update({ where: { id: opsB.id }, data: { companyId: coB.id } });
    await prisma.department.update({ where: { id: inactive.id }, data: { isActive: false } });

    // ── A. options ──
    console.log("\n=== A. Destination options ===\n");
    const opts = await listProjectRequestDestinationDepartments();
    const ids = opts.map((o) => o.id);
    check("A1. every active Department offered", opts.length === (await prisma.department.count({ where: { isActive: true } })) && [home.id, second.id, target.id, opsA.id, opsB.id].every((id) => ids.includes(id)));
    check("A2. inactive excluded", !ids.includes(inactive.id));
    check("A3. duplicate names disambiguated with the Company", opts.find((o) => o.id === opsA.id)?.name === `PRD Ops ${RUN} · ${coA.name}` && opts.find((o) => o.id === opsB.id)?.name === `PRD Ops ${RUN} · ${coB.name}`);
    check("A4. unique names stay plain", opts.find((o) => o.id === target.id)?.name === `PRD Target ${RUN}`);
    const names = opts.map((o) => o.name);
    check("A5. alphabetical", JSON.stringify(names) === JSON.stringify([...names].sort((a, b) => a.localeCompare(b, "el", { sensitivity: "base" }))));

    // fixtures
    const approverRole = await mkRole("APPROVE", ["projectRequest.approve"]);
    const approverTarget = await mkUser("approver-target");
    await member(approverTarget.id, target.id, approverRole.id);
    const approverHome = await mkUser("approver-home");
    await member(approverHome.id, home.id, approverRole.id);
    const single = await mkUser("single");
    await member(single.id, home.id);
    const multi = await mkUser("multi");
    await member(multi.id, home.id);
    await membershipFixture.create({ data: { userId: multi.id, departmentId: second.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    const none = await mkUser("none");
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: [single.id, multi.id, none.id] } } });

    // ── B. submissions ──
    console.log("\n=== B. Submit to another Department (cross-company) ===\n");
    const submitted: Record<string, string> = {};
    for (const [label, u] of [["single-membership", single], ["multi-membership", multi], ["no-membership", none]] as const) {
      as(u);
      const res = await post({ ...base, title: `PRD ${label} ${RUN}`, departmentId: target.id });
      const body: any = await res.json().catch(() => ({}));
      if (body?.id) { requestIds.push(body.id); submitted[label] = body.id; }
      const row = body?.id ? await prisma.projectRequest.findUnique({ where: { id: body.id } }) : null;
      check(`B. ${label} user -> 201 to a Department of another Company; stored as destination`, res.status === 201 && row?.departmentId === target.id && row?.status === "PENDING_APPROVAL", { status: res.status, body });
    }
    as(none);
    const opsRes = await post({ ...base, title: `PRD dup ${RUN}`, departmentId: opsB.id });
    const opsBody: any = await opsRes.json();
    if (opsBody.id) requestIds.push(opsBody.id);
    check("B4. the exact Department chosen among duplicate names is stored", opsRes.status === 201 && (await prisma.projectRequest.findUnique({ where: { id: opsBody.id } }))?.departmentId === opsB.id);

    // ── C. rejections ──
    console.log("\n=== C. Rejections ===\n");
    const before = await prisma.projectRequest.count({ where: { title: { startsWith: `PRD bad` } } });
    let res = await post({ ...base, title: `PRD bad missing ${RUN}` });
    check("C1. missing destination -> 422 (required)", res.status === 422);
    res = await post({ ...base, title: `PRD bad inactive ${RUN}`, departmentId: inactive.id });
    check("C2. inactive Department -> 400 invalid_department", res.status === 400 && (await res.json()).code === "invalid_department");
    res = await post({ ...base, title: `PRD bad unknown ${RUN}`, departmentId: "does-not-exist" });
    check("C3. nonexistent Department -> 400", res.status === 400);
    res = await post({ ...base, title: `PRD bad all ${RUN}`, departmentId: "ALL" });
    check("C4. 'All Workspaces' -> 400", res.status === 400);
    as(null);
    res = await post({ ...base, title: `PRD bad anon ${RUN}`, departmentId: target.id });
    check("C5. unauthenticated -> 401", res.status === 401);
    check("C6. nothing created by any rejected attempt", (await prisma.projectRequest.count({ where: { title: { startsWith: `PRD bad` } } })) === before);

    // ── D. routing / access ──
    console.log("\n=== D. Routing follows the destination ===\n");
    const notif = async (userId: string, reqId: string) => prisma.notification.count({ where: { userId, link: `/project-requests/${reqId}` } });
    check("D1. destination approver is notified of each submission", (await notif(approverTarget.id, submitted["no-membership"])) === 1 && (await notif(approverTarget.id, submitted["single-membership"])) === 1);
    check("D2. the requester's own-department approver is NOT notified", (await notif(approverHome.id, submitted["single-membership"])) === 0);
    const reqRow = await prisma.projectRequest.findUniqueOrThrow({ where: { id: submitted["no-membership"] } });
    // customRoleId = the user's GLOBAL custom role (none here); the approve grant comes from the DEPARTMENT membership role.
    check("D3. destination approver can see it; home approver cannot", (await canViewProjectRequest(approverTarget.id, Role.USER, null, reqRow)) && !(await canViewProjectRequest(approverHome.id, Role.USER, null, reqRow)));
    check("D4. the requester (no membership) keeps access to their own request", await canViewProjectRequest(none.id, Role.USER, null, reqRow));
    check("D5. no Department Membership was granted by submitting", (await prisma.departmentMembership.count({ where: { userId: { in: [single.id, multi.id, none.id] } } })) === membershipsBefore && (await prisma.departmentMembership.count({ where: { userId: { in: [single.id, multi.id, none.id] }, departmentId: target.id } })) === 0);
    const other = await prisma.projectRequest.create({ data: { title: `PRD other ${RUN}`, description: "x", importance: 2, requesterId: approverTarget.id, departmentId: target.id } });
    requestIds.push(other.id);
    check("D6. submitting to a Department grants no access to OTHER requests there", !(await canViewProjectRequest(none.id, Role.USER, null, other)));

    // ── E. Final Approval skip ──
    console.log("\n=== E. Final Approval skip rules unchanged ===\n");
    const skipRole = await mkRole("SKIP", ["projectRequest.skipFinalApproval"]);
    const skipper = await mkUser("skipper");
    await member(skipper.id, home.id, skipRole.id);
    check("E1. batch eligibility = exactly the departments where the grant applies", JSON.stringify(await listSkipFinalApprovalDepartmentIds(skipper.id, Role.USER, null, ids)) === JSON.stringify([home.id]));
    as(skipper);
    res = await post({ ...base, title: `PRD skip other ${RUN}`, departmentId: target.id, skipFinalApproval: true });
    check("E2. skipping Final Approval for a destination WITHOUT the grant -> 403", res.status === 403);
    res = await post({ ...base, title: `PRD skip home ${RUN}`, departmentId: home.id, skipFinalApproval: true });
    const skipBody: any = await res.json();
    if (skipBody.id) requestIds.push(skipBody.id);
    check("E3. ...and allowed for the destination WITH the grant", res.status === 201);
    // Skip Final Approval is EXPLICIT-grant only (never implied by the ADMIN bypass): the batch helper must
    // match the original per-department canSkipFinalApproval exactly, for any user.
    const { canSkipFinalApproval } = await import("@/lib/services/project-request-approver-eligibility-service");
    const admin = await mkUser("admin", { role: Role.ADMIN });
    let consistent = true;
    for (const u of [{ id: admin.id, role: Role.ADMIN }, { id: skipper.id, role: Role.USER }, { id: none.id, role: Role.USER }]) {
      const batch = new Set(await listSkipFinalApprovalDepartmentIds(u.id, u.role, null, ids));
      for (const id of ids) if ((await canSkipFinalApproval(u.id, u.role, null, id)) !== batch.has(id)) consistent = false;
    }
    check("E4. batch eligibility identical to per-department canSkipFinalApproval (ADMIN, granted user, user without grants)", consistent);

    // ── F. page ──
    console.log("\n=== F. New Request page ===\n");
    as(none);
    const el = await NewProjectRequestPage();
    const [form] = findElementsByType(el, ProjectRequestForm);
    check("F1. a no-membership user gets the form with every active Department", !!form && form.props.departments.length === opts.length);
  } finally {
    await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.projectRequest.deleteMany({ where: { title: { contains: `${RUN}` }, requesterId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { key: { in: roleKeys } } }).catch(() => {});
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
