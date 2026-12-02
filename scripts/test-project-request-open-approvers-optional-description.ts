/**
 * Project Request workflow changes:
 *  1. Description is OPTIONAL (omitted / null / empty / whitespace → null; a
 *     populated value keeps its minimum length) — through submission,
 *     intermediate + final approval, Project Setup and ADMIN edit.
 *  2. ANY active user may be an Intermediate Approver (any Company /
 *     Department / Workspace, no membership, no hierarchy), several at once;
 *     self-approval, inactive and unknown users rejected server-side. An
 *     assigned approver can VIEW and DECIDE only that request — gaining no
 *     Department, Project, Activity or Final Approval permission.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-open-approvers-optional-description.ts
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
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { canViewProjectRequest } = await import("@/lib/services/project-request-service");
  const { hasEffectiveEntityPermission } = await import("@/lib/services/department-scope-service");
  const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
  const intermediatePOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
  const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
  const setupPOST = (await import("@/app/api/project-requests/[id]/project/route")).POST;
  const adminPOST = (await import("@/app/api/project-requests/[id]/admin/route")).POST;

  const ids = { users: [] as string[], depts: [] as string[], companies: [] as string[], roles: [] as string[], roleKeys: [] as string[], requests: [] as string[], projects: [] as string[], expense: [] as string[] };
  const req = (b: unknown) => new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const user = async (tag: string, opts: { role?: any; isActive?: boolean; companyId?: string } = {}) => {
    const u = await prisma.user.create({ data: { email: `proa-${tag}-${RUN_ID}@kinsen.gr`, name: `PROA ${tag} ${RUN_ID}`, role: opts.role ?? Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: opts.isActive ?? true, companyId: opts.companyId ?? null } });
    ids.users.push(u.id);
    return u;
  };
  const role = async (tag: string, keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PROA_${tag}_${RUN_ID}`, name: `PROA ${tag} ${RUN_ID}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string | null, roleKey: any = DepartmentRole.VIEWER) =>
    membershipFixture.create({ data: { userId, departmentId, role: roleKey, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

  try {
    const coA = await prisma.company.create({ data: { name: `PROA Co A ${RUN_ID}`, normalizedName: normalizeCompanyName(`PROA Co A ${RUN_ID}`) } });
    const coB = await prisma.company.create({ data: { name: `PROA Co B ${RUN_ID}`, normalizedName: normalizeCompanyName(`PROA Co B ${RUN_ID}`) } });
    ids.companies.push(coA.id, coB.id);
    const dept = await createDepartment({ name: `PROA Dept ${RUN_ID}`, slug: `proa-dept-${RUN_ID}` });
    const otherDept = await createDepartment({ name: `PROA Other ${RUN_ID}`, slug: `proa-other-${RUN_ID}` });
    ids.depts.push(dept.id, otherDept.id);
    await prisma.department.update({ where: { id: otherDept.id }, data: { companyId: coB.id } });
    const finalRole = await role("FINAL", ["projectRequest.approve", "project.create", "project.view"]);
    const finalApprover = await user("final", { companyId: coA.id }); await member(finalApprover.id, dept.id, finalRole.id);
    const requester = await user("requester", { companyId: coA.id }); await member(requester.id, dept.id, null);
    // External approvers: another Company, a Department unrelated to the request, NO membership in its Department.
    const extA = await user("ext-a", { companyId: coB.id }); await member(extA.id, otherDept.id, null);
    const extB = await user("ext-b", { companyId: coB.id }); // no membership anywhere
    const outsider = await user("outsider", { companyId: coB.id });
    const inactive = await user("inactive", { isActive: false });
    const expense = await prisma.projectExpenseType.create({ data: { name: `PROA Expense ${RUN_ID}` } });
    ids.expense.push(expense.id);
    const base = { title: `PROA Req ${RUN_ID}`, importance: 2, departmentId: dept.id, replacesExisting: false };
    const submit = async (extra: Record<string, unknown>) => {
      as(requester);
      const res = await requestsPOST(req({ ...base, ...extra }));
      const body = await res.json().catch(() => ({}));
      if (body.id) ids.requests.push(body.id);
      return { status: res.status, body };
    };

    // ═══ 1. Optional description ═══
    console.log("\n=== 1. Optional Description ===\n");
    for (const [label, value] of [["omitted", undefined], ["null", null], ["empty", ""], ["whitespace-only", "    "]] as const) {
      const r = await submit({ title: `PROA NoDesc ${label} ${RUN_ID}`, ...(value === undefined ? {} : { description: value }), intermediateApproverIds: [extA.id] });
      const row = r.body.id ? await prisma.projectRequest.findUnique({ where: { id: r.body.id } }) : null;
      check(`Description ${label} → 201, stored as null`, r.status === 201 && row?.description === null, JSON.stringify(r.body).slice(0, 200));
    }
    const short = await submit({ title: `PROA ShortDesc ${RUN_ID}`, description: "too short", intermediateApproverIds: [extA.id] });
    check("A populated description still needs ≥ 10 characters → 400", short.status === 400 || short.status === 422, String(short.status));

    // ═══ 2. Approvers from another Company / Department, multiple ═══
    console.log("\n=== 2. External and multiple Intermediate Approvers ===\n");
    const multi = await submit({ title: `PROA Multi ${RUN_ID}`, intermediateApproverIds: [extA.id, extB.id] });
    check("Two approvers from ANOTHER Company/Department (one with no membership at all) → 201", multi.status === 201, JSON.stringify(multi.body).slice(0, 200));
    const reqId: string = multi.body.id;
    const rows = await prisma.projectRequestIntermediateApprover.findMany({ where: { projectRequestId: reqId } });
    check("...one PENDING row per selected approver", rows.length === 2 && rows.every((r) => r.status === "PENDING"));
    const reqRow = await prisma.projectRequest.findUniqueOrThrow({ where: { id: reqId } });
    check("Assigned external approver CAN view the request", await canViewProjectRequest(extB.id, Role.USER, null, reqRow));
    check("An unassigned user CANNOT view it", !(await canViewProjectRequest(outsider.id, Role.USER, null, reqRow)));
    as(outsider);
    check("An unassigned user CANNOT decide it → 403", (await intermediatePOST(req({ decision: "approve" }), ctx(reqId))).status === 403);
    as(extA);
    check("Assigned approver (other Company, no Department membership) approves → 200", (await intermediatePOST(req({ decision: "approve" }), ctx(reqId))).status === 200);
    check("...still PENDING_INTERMEDIATE_APPROVAL until EVERY selected approver decides", (await prisma.projectRequest.findUniqueOrThrow({ where: { id: reqId } })).status !== "PENDING_APPROVAL");
    as(extB);
    check("Second assigned approver (no membership anywhere) approves → 200", (await intermediatePOST(req({ decision: "approve" }), ctx(reqId))).status === 200);
    check("...request moves on to Final Approval", (await prisma.projectRequest.findUniqueOrThrow({ where: { id: reqId } })).status === "PENDING_APPROVAL");

    // ═══ 3. No other permission granted ═══
    console.log("\n=== 3. Assignment grants nothing else ===\n");
    as(extA);
    check("Intermediate approver CANNOT give the Final Approval → 403", (await approvalPOST(req({ decision: "approve" }), ctx(reqId))).status === 403);
    check("...and holds no project.view / projectRequest.approve in the request's Department", !(await hasEffectiveEntityPermission(extA.id, Role.USER, null, dept.id, "project.view")) && !(await hasEffectiveEntityPermission(extA.id, Role.USER, null, dept.id, "projectRequest.approve")));
    as(finalApprover);
    check("Final Approval unchanged: the Department's final approver approves → 200", (await approvalPOST(req({ decision: "approve" }), ctx(reqId))).status === 200);

    // ═══ 4. Setup / Project creation without a description ═══
    console.log("\n=== 4. Project creation from a request without Description ===\n");
    as(finalApprover);
    const setup = await setupPOST(req({ title: `PROA Project ${RUN_ID}`, ownerIds: [finalApprover.id], expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-15", expenseTypeId: expense.id, implementationWorkspaces: [{ departmentId: dept.id }] }), ctx(reqId));
    const setupBody = await setup.json();
    if (setupBody.id) ids.projects.push(setupBody.id);
    check("Project Setup from a request with no description → 201", setup.status === 201, JSON.stringify(setupBody).slice(0, 200));
    check("...the Project has no description either", setupBody.id ? (await prisma.project.findUniqueOrThrow({ where: { id: setupBody.id } })).description === null : false);

    // ═══ 5. Self / inactive / unknown rejected ═══
    console.log("\n=== 5. Self-approval, inactive and unknown users ===\n");
    const before = await prisma.projectRequest.count({ where: { requesterId: requester.id } });
    const self = await submit({ title: `PROA Self ${RUN_ID}`, intermediateApproverIds: [requester.id] });
    check("Selecting yourself → 400", self.status === 400 && /own request/.test(self.body.error ?? ""), JSON.stringify(self.body).slice(0, 160));
    const inact = await submit({ title: `PROA Inactive ${RUN_ID}`, intermediateApproverIds: [extA.id, inactive.id] });
    check("An inactive user among the selection → 400 (whole submission)", inact.status === 400);
    const unknown = await submit({ title: `PROA Unknown ${RUN_ID}`, intermediateApproverIds: ["no-such-user"] });
    check("An unknown id → 400", unknown.status === 400);
    const dup = await submit({ title: `PROA Dup ${RUN_ID}`, intermediateApproverIds: [extA.id, extA.id] });
    check("Duplicate selection → rejected", dup.status === 400 || dup.status === 422);
    check("...none of these created a request", (await prisma.projectRequest.count({ where: { requesterId: requester.id } })) === before);

    // ═══ 5b. Default selection = verified direct manager (form default; removable / replaceable) ═══
    console.log("\n=== 5b. Default Intermediate Approver selection ===\n");
    const { defaultIntermediateApproverIds } = await import("@/lib/project-request-approver-defaults");
    check("Verified manager chain → the DIRECT manager (level 1) is pre-selected; higher levels are not", JSON.stringify(defaultIntermediateApproverIds("has_candidates", [{ id: "m1", level: 1 }, { id: "m2", level: 2 }])) === JSON.stringify(["m1"]));
    check("No manager / unverifiable chain → nothing pre-selected", defaultIntermediateApproverIds("no_manager", []).length === 0 && defaultIntermediateApproverIds("unresolved", []).length === 0);
    // Removing / replacing the default is just a different submitted selection — the server
    // accepts ANY active non-self user set and never forces the manager back in (section 2).

    // ═══ 6. ADMIN edit with an empty description ═══
    console.log("\n=== 6. ADMIN management with an empty description ===\n");
    const admin = await user("admin", { role: Role.ADMIN });
    const pending = await submit({ title: `PROA AdminEdit ${RUN_ID}`, description: "A description long enough to be valid.", intermediateApproverIds: [extA.id] });
    as(admin, Role.ADMIN);
    const edit = await adminPOST(req({ action: "edit", reason: "Clearing the description", title: `PROA AdminEdit ${RUN_ID}`, description: "  ", importance: 2, replacesExisting: false, departmentId: dept.id }), ctx(pending.body.id));
    check("ADMIN edit clearing the description → 200 and stored null", edit.status === 200 && (await prisma.projectRequest.findUniqueOrThrow({ where: { id: pending.body.id } })).description === null, String(edit.status));
  } catch (err) {
    console.error(err);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: ids.projects } }, { projectRequestId: { in: ids.requests } }] } })],
      ["request children", async () => { await prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: ids.requests } } }); await (prisma as any).projectRequestAuditEvent?.deleteMany({ where: { projectRequestId: { in: ids.requests } } }); await (prisma as any).projectRequestSetupReminder?.deleteMany({ where: { projectRequestId: { in: ids.requests } } }); }],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["expense", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: ids.expense } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (e) { console.warn(`Cleanup step failed (non-fatal): ${label}`, e instanceof Error ? e.message.split("\n").slice(-1)[0] : e); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
