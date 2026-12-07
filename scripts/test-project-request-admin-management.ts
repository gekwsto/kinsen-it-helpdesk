/**
 * Project Request administration (global ADMIN) — History visibility and
 * filters, POST /api/project-requests/[id]/admin (edit / department change /
 * reassignment / Administrative Override / stage skips), lifecycle
 * restrictions, audit trail, notifications, concurrency, and unchanged
 * non-ADMIN visibility (Department Manager, Director, requester).
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-admin-management.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });

function findElementsByProps(node: any, predicate: (props: any) => boolean, results: any[] = []): any[] {
  if (node == null || typeof node !== "object") return results;
  if (node.props && predicate(node.props)) results.push(node);
  const children = node.props?.children;
  if (Array.isArray(children)) for (const c of children) findElementsByProps(c, predicate, results);
  else if (children) findElementsByProps(children, predicate, results);
  return results;
}
const RUN = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const adminPOST = (await import("@/app/api/project-requests/[id]/admin/route")).POST;
  const intermediatePOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
  const { decideApproval, resolveApprovalScope, buildHistoryWhere, canViewProjectRequest, notifyEligibleApproversOfSubmission, notifyEligibleApproversReadyForProjectCreation } = await import("@/lib/services/project-request-service");
  const { hasEffectiveEntityPermission } = await import("@/lib/services/department-scope-service");
  const { setupReminderTitle } = await import("@/lib/services/project-request-setup-reminder-service");
  const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
  const { default: ProjectRequestsPage } = await import("@/app/(main)/project-requests/page");

  const userIds: string[] = [];
  const requestIds: string[] = [];
  const deptIds: string[] = [];
  const projectIds: string[] = [];
  const companyIds: string[] = [];
  const buIds: string[] = [];
  const roleIds: string[] = [];
  const roleKeys: string[] = [];
  const json = (body: unknown) => new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const as = (u: { id: string; role: any }) => { currentSession = { user: { id: u.id, role: u.role, customRoleId: null } }; };
  const admin = async (id: string, body: unknown) => {
    const res = await adminPOST(json(body), { params: Promise.resolve({ id }) });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const rows = async (params: Record<string, string>): Promise<any[]> => {
    const el = await ProjectRequestsPage({ searchParams: Promise.resolve({ pageSize: "100", ...params }) });
    return findElementsByProps(el, (p) => Array.isArray(p.requests) && "emptyMessage" in p)[0]?.props.requests ?? [];
  };
  const ids = (rs: any[]) => new Set(rs.map((r) => r.id));
  const auditCount = (id: string) => prisma.projectRequestAuditEvent.count({ where: { projectRequestId: id } });
  const notes = (userId: string, id: string) => prisma.notification.count({ where: { userId, link: `/project-requests/${id}` } });
  const row = (id: string, approverId: string) => prisma.projectRequestIntermediateApprover.findUnique({ where: { projectRequestId_approverId: { projectRequestId: id, approverId } } });
  const status = async (id: string) => (await prisma.projectRequest.findUniqueOrThrow({ where: { id } })).status;

  try {
    // ── Fixture ──
    const c1 = await prisma.company.create({ data: { name: `PRAM C1 ${RUN}`, normalizedName: `pram c1 ${RUN}` } });
    const c2 = await prisma.company.create({ data: { name: `PRAM C2 ${RUN}`, normalizedName: `pram c2 ${RUN}` } });
    companyIds.push(c1.id, c2.id);
    const bu2 = await prisma.businessUnit.create({ data: { name: `PRAM BU2 ${RUN}`, companyId: c2.id } });
    buIds.push(bu2.id);
    const deptA = await createDepartment({ name: `PRAM A ${RUN}`, slug: `pram-a-${RUN}` });
    const deptB = await createDepartment({ name: `PRAM B ${RUN}`, slug: `pram-b-${RUN}` });
    deptIds.push(deptA.id, deptB.id);
    await prisma.department.update({ where: { id: deptA.id }, data: { companyId: c1.id } });
    await prisma.department.update({ where: { id: deptB.id }, data: { businessUnitId: bu2.id } }); // company via Business Unit

    const mk = async (tag: string, role: any = Role.USER, isActive = true) => {
      const u = await prisma.user.create({ data: { email: `pram-${tag}-${RUN}@kinsen.gr`, name: `PRAM ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive } });
      userIds.push(u.id);
      return u;
    };
    const adminU = await mk("admin", Role.ADMIN);
    const inactiveAdmin = await mk("admin-inactive", Role.ADMIN, false);
    const director = await mk("director", Role.DIRECTOR);
    const manager = await mk("manager", Role.DEPARTMENT_MANAGER);
    const approverB = await mk("approverB");
    const requester = await mk("requester");
    const mgr1 = await mk("mgr1"), mgr2 = await mk("mgr2"), mgr3 = await mk("mgr3");
    const inactiveUser = await mk("inactive", Role.USER, false);
    const approveRole = await prisma.customRole.create({ data: { key: `PRAM_APPROVE_${RUN}`, name: `PRAM Approve ${RUN}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    roleIds.push(approveRole.id); roleKeys.push(approveRole.key);
    const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.approve" } });
    await prisma.rolePermission.create({ data: { roleKey: approveRole.key, permissionId: perm.id } });
    await membershipFixture.create({ data: { userId: manager.id, departmentId: deptA.id, role: DepartmentRole.DEPARTMENT_MANAGER, customRoleId: approveRole.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    await membershipFixture.create({ data: { userId: approverB.id, departmentId: deptB.id, role: DepartmentRole.VIEWER, customRoleId: approveRole.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const mkReq = async (tag: string, data: Record<string, unknown>, approvers: string[] = []) => {
      const r = await prisma.projectRequest.create({
        data: { title: `PRAM ${tag} ${RUN}`, description: "Admin management fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits text.", requesterId: requester.id, departmentId: deptA.id,
          intermediateApprovers: { create: approvers.map((approverId) => ({ approverId })) }, ...data },
      });
      requestIds.push(r.id);
      return r;
    };
    const r1 = await mkReq("Reassign", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id, mgr2.id]);
    const r2 = await mkReq("EditMe", { status: "PENDING_APPROVAL" });
    const r3 = await mkReq("ApprovedB", { status: "APPROVED", departmentId: deptB.id, approvedAt: new Date() });
    const r4 = await mkReq("RejectedB", { status: "REJECTED", departmentId: deptB.id, rejectedAt: new Date(), approverId: approverB.id });
    const r5 = await mkReq("Converted", { status: "APPROVED", approvedAt: new Date() });
    const proj = await fixtureCreateProject(prisma, { data: { title: `PRAM Project ${RUN}`, departmentId: deptA.id, ownerId: requester.id, projectRequestId: r5.id } });
    projectIds.push(proj.id);
    const r6 = await mkReq("Imported", { status: "IMPORTED", source: "HISTORICAL_IMPORT", requesterId: null });
    const r7 = await mkReq("OverrideReject", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id]);
    const r8 = await mkReq("SkipIntermediate", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id]);
    const r9 = await mkReq("SkipFinalEarly", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id]);
    const r10 = await mkReq("SkipFinalRace", { status: "PENDING_APPROVAL" });
    const r11 = await mkReq("AdminAssignee", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [adminU.id]);
    const all = [r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, r11].map((r) => r.id);

    // ══ H. History visibility ══
    console.log("\n=== H. History visibility & filters ===\n");
    as(adminU);
    const adminAll = await rows({ tab: "history" });
    check("H1. ADMIN History holds EVERY request (pending intermediate/final, approved, rejected, converted, imported)", all.every((id) => ids(adminAll).has(id)));
    check("H1b. ...each row offers Manage", adminAll.filter((r) => all.includes(r.id)).every((r) => r.canManage === true));
    const byStatus = await rows({ tab: "history", status: "PENDING_INTERMEDIATE_APPROVAL" });
    check("H2a. Status filter", byStatus.length > 0 && byStatus.every((r) => r.status === "PENDING_INTERMEDIATE_APPROVAL") && ids(byStatus).has(r1.id) && !ids(byStatus).has(r2.id));
    const byDept = await rows({ tab: "history", departmentId: deptB.id });
    check("H2b. Department filter", ids(byDept).has(r3.id) && ids(byDept).has(r4.id) && byDept.every((r) => r.department.id === deptB.id));
    const byC1 = await rows({ tab: "history", companyId: c1.id });
    const byC2 = await rows({ tab: "history", companyId: c2.id });
    check("H2c. Company filter (direct placement)", ids(byC1).has(r1.id) && !ids(byC1).has(r3.id));
    check("H2d. Company filter (department through a Business Unit)", ids(byC2).has(r3.id) && ids(byC2).has(r4.id) && !ids(byC2).has(r1.id));
    const byReq = await rows({ tab: "history", requesterId: requester.id });
    check("H2e. Requester filter", all.filter((id) => id !== r6.id).every((id) => ids(byReq).has(id)) && !ids(byReq).has(r6.id));
    const byAppr = await rows({ tab: "history", approverId: mgr2.id });
    const byFinalAppr = await rows({ tab: "history", approverId: approverB.id });
    check("H2f. Approver filter — intermediate assignment", ids(byAppr).has(r1.id) && !ids(byAppr).has(r7.id));
    check("H2g. Approver filter — final approver", ids(byFinalAppr).has(r4.id) && byFinalAppr.length >= 1);

    // Director: read-all History (canReadAllProjectRequests — global Department
    // visibility is read scope): EVERY request in every status, exactly like
    // the Administrator's set — no Manage, and no row action. The shared list
    // filters now apply to every user (they only narrow the tab's scope).
    {
      as(director);
      const got = await rows({ tab: "history" });
      const gotFixture = new Set(got.map((r) => r.id));
      check("H3. Director: History reads every request (incl. pending intermediate and the import) — no Manage, no decide/setup action",
        all.every((id) => gotFixture.has(id)) && got.every((r) => !r.canManage && !r.canDecideNow && !r.canCompleteSetup),
        { missing: all.filter((id) => !gotFixture.has(id)) });
      const filtered = await rows({ tab: "history", status: "PENDING_APPROVAL" });
      const pendingFixture = (await prisma.projectRequest.findMany({ where: { id: { in: all }, status: "PENDING_APPROVAL" }, select: { id: true } })).map((r) => r.id);
      check("H3-b. Director: the shared Status filter narrows the same read-all scope (every fixture pending final approval, nothing else)",
        filtered.every((r) => r.status === "PENDING_APPROVAL") && pendingFixture.every((id) => filtered.some((r) => r.id === id)));
    }
    for (const [label, u] of [["Department Manager", manager], ["requester", requester]] as const) {
      as(u);
      const scope = await resolveApprovalScope(u.id, u.role, null);
      const expected = await prisma.projectRequest.findMany({ where: buildHistoryWhere(u.id, scope), select: { id: true } });
      const got = await rows({ tab: "history" }); // unfiltered: exactly the existing scope
      const expectedFixture = expected.map((e) => e.id).filter((id) => all.includes(id)).sort();
      const gotFixture = got.map((r) => r.id).filter((id: string) => all.includes(id)).sort();
      check(`H3. ${label}: History unchanged (same rows as the existing involvement/scope query; no Manage)`,
        JSON.stringify(gotFixture) === JSON.stringify(expectedFixture) && got.every((r) => !r.canManage) && !gotFixture.includes(r1.id), { gotFixture, expectedFixture });
    }

    // ══ S. Server-side authorization ══
    console.log("\n=== S. Admin endpoint authorization ===\n");
    for (const [label, u] of [["Department Manager (holds projectRequest.approve)", manager], ["Director", director], ["requester", requester], ["inactive ADMIN", inactiveAdmin]] as const) {
      as(u);
      const res = await admin(r2.id, { action: "skip_final", reason: "Trying without admin rights." });
      check(`S1. ${label} → 403, nothing changed`, res.status === 403 && (await status(r2.id)) === "PENDING_APPROVAL" && (await auditCount(r2.id)) === 0, res);
    }
    as(adminU);
    check("S2. missing reason → 422 (mandatory)", (await admin(r2.id, { action: "skip_final", reason: "" })).status === 422);

    // ══ E. Edit / department ══
    console.log("\n=== E. Edit details / change department ===\n");
    const base = { title: `PRAM EditMe ${RUN} (edited)`, description: "Edited description text.", importance: 3, teamConcerned: "Platform", expectedBenefits: "Edited benefits text.", replacesExisting: false };
    const e1 = await admin(r2.id, { action: "edit", reason: "Moved to the owning department.", ...base, departmentId: deptB.id });
    const r2After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r2.id } });
    const ev = await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: r2.id, action: "DETAILS_EDITED" } });
    check("E1. 200; fields + destination department updated; status unchanged", e1.status === 200 && r2After.departmentId === deptB.id && r2After.title === base.title && r2After.importance === 3 && r2After.status === "PENDING_APPROVAL", e1);
    check("E2. audit: actor = admin, reason, previous → resulting (department, title)", !!ev && ev.actorId === adminU.id && ev.reason === "Moved to the owning department." &&
      (ev.previousState as any).departmentId === deptA.id && (ev.resultingState as any).departmentId === deptB.id && (ev.previousState as any).title === r2.title && (ev.resultingState as any).title === base.title);
    check("E3. requester notified; NEW department's final approver notified", (await notes(requester.id, r2.id)) === 1 && (await notes(approverB.id, r2.id)) === 1);
    check("E4. no changes → 422", (await admin(r2.id, { action: "edit", reason: "Nothing really.", ...base, departmentId: deptB.id })).status === 422);
    check("E5. replacesExisting without description → 422", (await admin(r2.id, { action: "edit", reason: "Bad input test.", ...base, replacesExisting: true, departmentId: deptB.id })).status === 422);
    check("E6. inactive/unknown department → 400", (await admin(r2.id, { action: "edit", reason: "Bad dept test.", ...base, departmentId: "nope" })).status === 400);
    for (const [label, r] of [["REJECTED", r4], ["converted (Project exists)", r5]] as const) {
      check(`E7. edit ${label} → 409`, (await admin(r.id, { action: "edit", reason: "Should be refused.", ...base, departmentId: deptA.id })).status === 409);
    }
    check("E8. HISTORICAL_IMPORT → 409, never managed", (await admin(r6.id, { action: "edit", reason: "Should be refused.", ...base, departmentId: deptA.id })).status === 409);
    const e9 = await admin(r3.id, { action: "edit", reason: "Approved, not yet converted.", ...base, title: `PRAM ApprovedB ${RUN} v2`, departmentId: deptB.id });
    check("E9. APPROVED without a Project is still editable", e9.status === 200);

    // ══ R. Reassignment ══
    console.log("\n=== R. Reassign intermediate approvers ===\n");
    check("R0. reassign on a Final-stage request → 409", (await admin(r2.id, { action: "reassign_intermediate", reason: "Wrong stage.", approverIds: [mgr3.id] })).status === 409);
    check("R0b. requester as approver → 422", (await admin(r1.id, { action: "reassign_intermediate", reason: "Bad.", approverIds: [requester.id] })).status === 422);
    check("R0c. inactive user → 422", (await admin(r1.id, { action: "reassign_intermediate", reason: "Bad.", approverIds: [inactiveUser.id] })).status === 422);
    const ra = await admin(r1.id, { action: "reassign_intermediate", reason: "mgr1 is on long leave.", approverIds: [mgr2.id, mgr3.id] });
    const [m1, m2, m3] = await Promise.all([row(r1.id, mgr1.id), row(r1.id, mgr2.id), row(r1.id, mgr3.id)]);
    check("R1. 200; mgr1's assignment PRESERVED as REMOVED; mgr2 still PENDING; mgr3 added PENDING", ra.status === 200 && m1?.status === "REMOVED" && m2?.status === "PENDING" && m3?.status === "PENDING", ra);
    check("R2. notifications: mgr3 asked to approve, mgr1 told no action needed", (await notes(mgr3.id, r1.id)) === 1 && (await notes(mgr1.id, r1.id)) === 1);
    const raEv = await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: r1.id, action: "INTERMEDIATE_APPROVERS_REASSIGNED" } });
    check("R3. audit records previous and resulting assignments", !!raEv && JSON.stringify((raEv.previousState as any).intermediateApprovers.map((a: any) => a.status)) === '["PENDING","PENDING"]' &&
      (raEv.resultingState as any).intermediateApprovers.some((a: any) => a.approverId === mgr1.id && a.status === "REMOVED"));
    as(mgr1);
    check("R4. removed approver can no longer decide (409)", (await intermediatePOST(json({ decision: "approve" }), { params: Promise.resolve({ id: r1.id }) })).status === 409);
    as(mgr2);
    check("R5. mgr2 approves normally (200); not yet unanimous (mgr3 pending)", (await intermediatePOST(json({ decision: "approve" }), { params: Promise.resolve({ id: r1.id }) })).status === 200 && (await status(r1.id)) === "PENDING_INTERMEDIATE_APPROVAL");
    as(adminU);
    check("R6. reassigning a DECIDED approver → 422 (decision preserved)", (await admin(r1.id, { action: "reassign_intermediate", reason: "Bad.", approverIds: [mgr2.id] })).status === 422);

    // ══ O. Administrative Override ══
    console.log("\n=== O. Administrative Override ===\n");
    const o1 = await admin(r1.id, { action: "override_intermediate", decision: "approve", reason: "Business-critical; mgr3 unreachable." });
    const [o1m2, o1m3, r1After] = await Promise.all([row(r1.id, mgr2.id), row(r1.id, mgr3.id), prisma.projectRequest.findUniqueOrThrow({ where: { id: r1.id } })]);
    check("O1. override approve → PENDING_APPROVAL; mgr2's APPROVED decision preserved; mgr3 OVERRIDDEN (never marked approved)", o1.status === 200 && r1After.status === "PENDING_APPROVAL" && o1m2?.status === "APPROVED" && o1m3?.status === "OVERRIDDEN" && o1m3.decidedAt === null);
    check("O2. no impersonation: no final approver fabricated, audit actor = admin", r1After.approverId === null &&
      (await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: r1.id, action: "INTERMEDIATE_OVERRIDE_APPROVED" } }))?.actorId === adminU.id);
    check("O3. next stage triggered: department's final approver notified; mgr3 told no action needed", (await notes(manager.id, r1.id)) >= 1 && (await notes(mgr3.id, r1.id)) === 2);
    as(mgr3);
    check("O4. superseded approver can no longer decide (409)", (await intermediatePOST(json({ decision: "reject" }), { params: Promise.resolve({ id: r1.id }) })).status === 409);
    as(adminU);
    check("O5. a second override on the same request → 409 (no longer intermediate)", (await admin(r1.id, { action: "override_intermediate", decision: "reject", reason: "Again." })).status === 409);
    const o6 = await admin(r7.id, { action: "override_intermediate", decision: "reject", reason: "Out of policy." });
    const r7After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r7.id } });
    check("O6. override reject → REJECTED (rejectedAt, no final approver), mgr1 OVERRIDDEN, requester notified, audited",
      o6.status === 200 && r7After.status === "REJECTED" && !!r7After.rejectedAt && r7After.approverId === null && (await row(r7.id, mgr1.id))?.status === "OVERRIDDEN" &&
      (await notes(requester.id, r7.id)) === 1 && (await auditCount(r7.id)) === 1);
    check("O7. admin who IS a pending assignee must decide as themselves (422)", (await admin(r11.id, { action: "override_intermediate", decision: "approve", reason: "Override myself." })).status === 422);

    // ══ K. Skips ══
    console.log("\n=== K. Skip stages ===\n");
    const k1 = await admin(r8.id, { action: "skip_intermediate", reason: "Manager position vacant." });
    const r8After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r8.id } });
    check("K1. skip intermediate → PENDING_APPROVAL, reason ADMIN_OVERRIDE, outstanding row OVERRIDDEN", k1.status === 200 && r8After.status === "PENDING_APPROVAL" && r8After.intermediateApprovalSkipReason === "ADMIN_OVERRIDE" && (await row(r8.id, mgr1.id))?.status === "OVERRIDDEN");
    const k2 = await admin(r9.id, { action: "skip_final", reason: "Pre-approved by the board." });
    const r9Mid = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r9.id } });
    check("K2. skip final during Intermediate → flags set, status unchanged", k2.status === 200 && r9Mid.finalApprovalSkipped && r9Mid.finalApprovalSkippedById === adminU.id && r9Mid.status === "PENDING_INTERMEDIATE_APPROVAL");
    as(mgr1);
    await intermediatePOST(json({ decision: "approve" }), { params: Promise.resolve({ id: r9.id }) });
    const r9After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r9.id }, include: { setupReminder: true } });
    check("K3. ...last intermediate approval then goes straight to APPROVED (setup reminder, no final approver)", r9After.status === "APPROVED" && !!r9After.setupReminder && r9After.approverId === null);
    as(adminU);
    check("K4. skip final again → 409 (already skipped / no longer pending)", (await admin(r9.id, { action: "skip_final", reason: "Again." })).status === 409);
    // Race: admin skip-final vs the department's final approval decision.
    const [skipRes, decideRes] = await Promise.all([
      admin(r10.id, { action: "skip_final", reason: "Racing the approver." }),
      decideApproval(r10.id, manager.id, Role.DEPARTMENT_MANAGER, null, "approve", "Approving."),
    ]);
    const r10After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r10.id }, include: { setupReminder: true } });
    const skipWon = skipRes.status === 200, decideWon = decideRes.ok;
    check("K5. concurrent skip-final vs final approval → exactly ONE wins; APPROVED once; one setup reminder",
      skipWon !== decideWon && r10After.status === "APPROVED" && !!r10After.setupReminder && (skipWon ? r10After.approverId === null && r10After.finalApprovalSkipped : r10After.approverId === manager.id && !r10After.finalApprovalSkipped), { skip: skipRes.status, decide: decideRes });
    check("K6. audit only for the winning administrative action", (await auditCount(r10.id)) === (skipWon ? 1 : 0));

    // ══ I. Invariants ══
    console.log("\n=== I. Lifecycle invariants ===\n");
    for (const [label, r] of [["REJECTED", r4], ["converted", r5], ["APPROVED", r3]] as const) {
      const bad = await Promise.all([
        admin(r.id, { action: "override_intermediate", decision: "approve", reason: "Invalid stage." }),
        admin(r.id, { action: "skip_intermediate", reason: "Invalid stage." }),
        admin(r.id, { action: "skip_final", reason: "Invalid stage." }),
        admin(r.id, { action: "reassign_intermediate", reason: "Invalid stage.", approverIds: [mgr3.id] }),
      ]);
      check(`I1. ${label}: every workflow action → 409`, bad.every((b) => b.status === 409), bad.map((b) => b.status));
    }
    let dup = false;
    try {
      await fixtureCreateProject(prisma, { data: { title: `PRAM Dup ${RUN}`, departmentId: deptA.id, ownerId: requester.id, projectRequestId: r5.id } });
    } catch {
      dup = true;
    }
    check("I2. a second Project for the same request is impossible (unique projectRequestId)", dup);
    let restricted = false;
    try {
      await prisma.projectRequest.delete({ where: { id: r7.id } });
    } catch {
      restricted = true;
    }
    check("I3. audit trail can't be orphaned: deleting an audited request is refused", restricted && (await auditCount(r7.id)) === 1);

    // ══ F. Final Approval: ordinary entitlement vs Administrative Override ══
    console.log("\n=== F. Final decision — ordinary ADMIN vs. Administrative Override ===\n");
    // An ADMIN whose active custom role lacks projectRequest.approve has NO
    // ordinary grant (bypass-free check) yet still passes the runtime ADMIN
    // bypass — exactly the "administrative authority only" case.
    const noApproveRole = await prisma.customRole.create({ data: { key: `PRAM_NOAPPROVE_${RUN}`, name: `PRAM NoApprove ${RUN}`, isBuiltIn: false, scope: "GLOBAL" as any, isActive: true } });
    roleIds.push(noApproveRole.id); roleKeys.push(noApproveRole.key);
    const adminNoGrant = await prisma.user.create({ data: { email: `pram-admin-nogrant-${RUN}@kinsen.gr`, name: "PRAM admin-nogrant", role: Role.ADMIN, customRoleId: noApproveRole.id, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(adminNoGrant.id);
    const fOrd = await mkReq("FinalOrdinary", { status: "PENDING_APPROVAL" });
    const fOv = await mkReq("FinalOverride", { status: "PENDING_APPROVAL" });
    const fRej = await mkReq("FinalOverrideReject", { status: "PENDING_APPROVAL" });
    const fRace = await mkReq("FinalOverrideRace", { status: "PENDING_APPROVAL" });

    const ord = await decideApproval(fOrd.id, adminU.id, Role.ADMIN, null, "approve", "Ordinary approval.");
    const fOrdAfter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: fOrd.id } });
    check("F1. ADMIN WITH the ordinary grant: normal approval, no reason, no audit event", ord.ok && fOrdAfter.status === "APPROVED" && fOrdAfter.approverId === adminU.id && (await auditCount(fOrd.id)) === 0, ord);
    currentSession = { user: { id: adminNoGrant.id, role: Role.ADMIN, customRoleId: noApproveRole.id } };
    const viaNormal = await approvalPOST(json({ decision: "approve", businessAssessment: "" }), { params: Promise.resolve({ id: fOv.id }) });
    check("F2. ADMIN on bypass only: the normal /approval endpoint refuses (403), nothing recorded", viaNormal.status === 403 && (await status(fOv.id)) === "PENDING_APPROVAL" && (await auditCount(fOv.id)) === 0, viaNormal.status);
    check("F3. override without a reason → 422", (await admin(fOv.id, { action: "override_final", decision: "approve", reason: "" })).status === 422);
    const ovRes = await admin(fOv.id, { action: "override_final", decision: "approve", reason: "Department head absent; contract deadline today.", businessAssessment: "Within budget." });
    const fOvAfter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: fOv.id }, include: { setupReminder: true } });
    const fEv = await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: fOv.id } });
    check("F4. override approve → APPROVED via the existing transactional write (approver = the real admin, assessment kept, setup reminder)",
      ovRes.status === 200 && fOvAfter.status === "APPROVED" && fOvAfter.approverId === adminNoGrant.id && fOvAfter.businessAssessment === "Within budget." && !!fOvAfter.setupReminder, ovRes);
    check("F5. audit FINAL_OVERRIDE_APPROVED: actor = that admin, reason, PENDING_APPROVAL → APPROVED",
      fEv?.action === "FINAL_OVERRIDE_APPROVED" && fEv.actorId === adminNoGrant.id && fEv.reason.startsWith("Department head absent") && (fEv.previousState as any).status === "PENDING_APPROVAL" && (fEv.resultingState as any).status === "APPROVED");
    check("F6. requester notified (normal decision notification)", (await notes(requester.id, fOv.id)) === 1);
    const rj = await admin(fRej.id, { action: "override_final", decision: "reject", reason: "Duplicate of an existing project." });
    const fRejAfter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: fRej.id } });
    check("F7. override reject → REJECTED + FINAL_OVERRIDE_REJECTED audit", rj.status === 200 && fRejAfter.status === "REJECTED" && fRejAfter.approverId === adminNoGrant.id &&
      (await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: fRej.id } }))?.action === "FINAL_OVERRIDE_REJECTED");
    as(adminU);
    check("F8. ADMIN WITH the ordinary grant can't label a decision as an override (422, nothing recorded)",
      (await admin(fRace.id, { action: "override_final", decision: "approve", reason: "Not needed." })).status === 422 && (await status(fRace.id)) === "PENDING_APPROVAL" && (await auditCount(fRace.id)) === 0);
    as(manager);
    check("F9. non-ADMIN override_final → 403", (await admin(fRace.id, { action: "override_final", decision: "approve", reason: "Not an admin." })).status === 403);
    currentSession = { user: { id: adminNoGrant.id, role: Role.ADMIN, customRoleId: noApproveRole.id } };
    const [raceOv, raceNormal] = await Promise.all([
      admin(fRace.id, { action: "override_final", decision: "approve", reason: "Racing the department approver." }),
      decideApproval(fRace.id, manager.id, Role.DEPARTMENT_MANAGER, null, "reject", "Racing."),
    ]);
    const fRaceAfter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: fRace.id } });
    const ovWon = raceOv.status === 200;
    check("F10. concurrent override vs ordinary decision → exactly one wins; audit only if the override won",
      ovWon !== raceNormal.ok && (await auditCount(fRace.id)) === (ovWon ? 1 : 0) && fRaceAfter.status === (ovWon ? "APPROVED" : "REJECTED"), { ov: raceOv.status, normal: raceNormal });

    // ══ D. Department move consistency ══
    console.log("\n=== D. Department move — workflow consistency ===\n");
    as(adminU);
    const editBody = (r: { title: string }, departmentId: string) => ({ action: "edit", reason: "Owned by the other department.", title: r.title, description: "Admin management fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits text.", replacesExisting: false, departmentId });
    // D1/D2 — pending Final Approval
    const dFinal = await mkReq("MoveFinal", { status: "PENDING_APPROVAL" });
    await notifyEligibleApproversOfSubmission(deptA.id, dFinal.id, dFinal.title);
    const awaitingTitle = "New Project Request awaiting your approval";
    const unread = (userId: string, id: string, title: string) => prisma.notification.count({ where: { userId, link: `/project-requests/${id}`, title, isRead: false } });
    check("D0. (setup) department A's approver holds an unread actionable notification", (await unread(manager.id, dFinal.id, awaitingTitle)) === 1);
    const mv = await admin(dFinal.id, editBody(dFinal, deptB.id));
    const mvEv = await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: dFinal.id } });
    check("D1. move 200; old department's actionable notification withdrawn (marked read, not deleted); they're told no action is needed",
      mv.status === 200 && (await unread(manager.id, dFinal.id, awaitingTitle)) === 0 && (await prisma.notification.count({ where: { userId: manager.id, link: `/project-requests/${dFinal.id}`, title: awaitingTitle } })) === 1 &&
      (await prisma.notification.count({ where: { userId: manager.id, title: "Project Request moved to another department", body: { contains: dFinal.title } } })) === 1, mv);
    check("D2. new department's approver gets the actionable notification; a user eligible in BOTH keeps theirs",
      (await unread(approverB.id, dFinal.id, awaitingTitle)) === 1 && (await unread(adminU.id, dFinal.id, awaitingTitle)) === 1);
    check("D3. audit lists whose actionable notifications were withdrawn", JSON.stringify((mvEv?.resultingState as any)?.actionableNotificationsWithdrawnFor ?? []).includes(manager.id));
    check("D4. visibility follows the department: old approver can't view, new approver can",
      !(await canViewProjectRequest(manager.id, Role.DEPARTMENT_MANAGER, null, { id: dFinal.id, requesterId: requester.id, departmentId: deptB.id })) &&
      (await canViewProjectRequest(approverB.id, Role.USER, null, { id: dFinal.id, requesterId: requester.id, departmentId: deptB.id })));
    as(manager);
    const mAwait = await rows({ tab: "awaiting" });
    as(approverB);
    const bAwait = await rows({ tab: "awaiting" });
    check("D5. 'Awaiting My Approval' follows the department (old approver: gone; new approver: listed and decidable)",
      !ids(mAwait).has(dFinal.id) && bAwait.find((r) => r.id === dFinal.id)?.canDecideNow === true);
    const oldTry = await decideApproval(dFinal.id, manager.id, Role.DEPARTMENT_MANAGER, null, "approve", "Old dept.");
    const newTry = await decideApproval(dFinal.id, approverB.id, Role.USER, null, "approve", "New dept.");
    check("D6. final eligibility evaluated against the NEW department (old approver forbidden, new approver decides)", !oldTry.ok && oldTry.error.code === "forbidden" && newTry.ok);

    // D7/D8 — pending Intermediate with a decision already recorded
    as(adminU);
    const dInter = await mkReq("MoveIntermediate", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id, mgr2.id]);
    as(mgr1);
    await intermediatePOST(json({ decision: "approve" }), { params: Promise.resolve({ id: dInter.id }) });
    as(adminU);
    const mvI = await admin(dInter.id, editBody(dInter, deptB.id));
    const [i1, i2] = await Promise.all([row(dInter.id, mgr1.id), row(dInter.id, mgr2.id)]);
    check("D7. intermediate decisions/assignments untouched by the move (mgr1 APPROVED with its timestamp, mgr2 still PENDING)", mvI.status === 200 && i1?.status === "APPROVED" && !!i1.decidedAt && i2?.status === "PENDING");
    as(mgr2);
    await intermediatePOST(json({ decision: "approve" }), { params: Promise.resolve({ id: dInter.id }) });
    check("D8. outstanding obligation stays valid; completion hands Final Approval to the NEW department only",
      (await status(dInter.id)) === "PENDING_APPROVAL" && (await notes(approverB.id, dInter.id)) === 1 && (await notes(manager.id, dInter.id)) === 0);

    // D9/D10 — a submission-time Final Approval skip doesn't travel
    as(adminU);
    const dSkip = await mkReq("MoveSkipped", { status: "PENDING_INTERMEDIATE_APPROVAL", finalApprovalSkipped: true, finalApprovalSkippedById: requester.id, finalApprovalSkippedAt: new Date() }, [mgr1.id]);
    const blocked = await admin(dSkip.id, editBody(dSkip, deptB.id));
    check("D9. pending request whose Final Approval skip was authorized for the OLD department only → move refused (422), nothing changed",
      blocked.status === 422 && blocked.body.field === "departmentId" && (await prisma.projectRequest.findUniqueOrThrow({ where: { id: dSkip.id } })).departmentId === deptA.id && (await auditCount(dSkip.id)) === 0, blocked);
    const dSkipAdmin = await mkReq("MoveAdminSkipped", { status: "PENDING_INTERMEDIATE_APPROVAL" }, [mgr1.id]);
    await admin(dSkipAdmin.id, { action: "skip_final", reason: "Board pre-approval." });
    check("D10. a skip made by Administrative Override is the admin's own decision → move allowed", (await admin(dSkipAdmin.id, editBody(dSkipAdmin, deptB.id))).status === 200);

    // D11–D13 — APPROVED, not yet converted
    const dAppr = await mkReq("MoveApproved", { status: "APPROVED", approverId: manager.id, approvedAt: new Date("2026-11-20T10:00:00Z"), businessAssessment: "Approved in A." });
    await prisma.projectRequestSetupReminder.create({ data: { projectRequestId: dAppr.id, dueAt: new Date("2027-05-20T10:00:00Z") } });
    await notifyEligibleApproversReadyForProjectCreation(deptA.id, dAppr.id, dAppr.title);
    await prisma.notification.create({ data: { userId: manager.id, title: setupReminderTitle(), body: "Reminder.", link: `/project-requests/${dAppr.id}` } });
    const mvA = await admin(dAppr.id, editBody(dAppr, deptB.id));
    const dApprAfter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: dAppr.id }, include: { setupReminder: true } });
    const aEv = await prisma.projectRequestAuditEvent.findFirst({ where: { projectRequestId: dAppr.id } });
    check("D11. APPROVED (not converted) moves; the historical final approval is preserved exactly (approver, time, assessment, status)",
      mvA.status === 200 && dApprAfter.status === "APPROVED" && dApprAfter.approverId === manager.id && dApprAfter.approvedAt?.toISOString() === "2026-11-20T10:00:00.000Z" && dApprAfter.businessAssessment === "Approved in A." && !!dApprAfter.setupReminder);
    check("D12. audit records the final decision unchanged on both sides, made under department A",
      (aEv?.previousState as any)?.finalDecision?.approverId === manager.id && JSON.stringify((aEv?.previousState as any)?.finalDecision) === JSON.stringify((aEv?.resultingState as any)?.finalDecision) && (aEv?.previousState as any)?.departmentId === deptA.id);
    check("D13. Project Creation responsibility moves: old approver's ready-for-creation + reminder notifications withdrawn; new department notified; setup permission follows",
      (await unread(manager.id, dAppr.id, "Project Request approved — ready for Project Creation")) === 0 && (await unread(manager.id, dAppr.id, setupReminderTitle())) === 0 &&
      (await unread(approverB.id, dAppr.id, "Project Request approved — ready for Project Creation")) === 1 &&
      !(await hasEffectiveEntityPermission(manager.id, Role.DEPARTMENT_MANAGER, null, deptB.id, "projectRequest.approve")) &&
      (await hasEffectiveEntityPermission(approverB.id, Role.USER, null, deptB.id, "projectRequest.approve")));
  } finally {
    await prisma.projectRequestAuditEvent.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch((e) => console.warn("cleanup audit", e.message));
    await prisma.project.deleteMany({ where: { OR: [{ id: { in: projectIds } }, { projectRequestId: { in: requestIds } }] } }).catch(() => {});
    await prisma.projectRequestSetupReminder.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.customRole.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
    for (const d of deptIds) {
      for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: d } }).catch(() => {});
      await prisma.department.delete({ where: { id: d } }).catch((e) => console.warn("cleanup department", e.message));
    }
    await prisma.businessUnit.deleteMany({ where: { id: { in: buIds } } }).catch(() => {});
    await prisma.company.deleteMany({ where: { id: { in: companyIds } } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
