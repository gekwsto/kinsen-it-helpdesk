/**
 * "Awaiting My Intermediate Approval" quick actions — the list page's
 * per-row canDecideIntermediateNow flag (what enables Quick Accept / Quick
 * Reject in ProjectRequestTable) and the EXISTING intermediate endpoint the
 * table calls (POST /api/project-requests/[id]/intermediate-approval →
 * decideIntermediateApproval), driven with exactly the body the table sends.
 *
 *  Q1–Q4  flags: only the viewer's own still-PENDING intermediate row enables
 *         quick actions; never for the requester, an outsider, a co-approver
 *         who already decided, or a final approver; final-stage rows keep
 *         canDecideNow exactly as before.
 *  Q5–Q6  authorization: a non-selected user is 403; the FINAL endpoint can't
 *         decide an intermediate-stage request (409) — no cross-routing.
 *  Q7     partial approve: own row APPROVED (audit: decidedAt), request still
 *         intermediate, leaves THIS approver's list only.
 *  Q8     duplicate submissions: repeat → 409; two concurrent rejects → one
 *         200 + one 409, ONE requester notification.
 *  Q9     unanimous approve → PENDING_APPROVAL; final approver notified and
 *         now sees it with canDecideNow (Final Approval unaffected).
 *  Q10    final-skipped request → APPROVED (no fabricated final approver),
 *         setup reminder scheduled, requester notified.
 *  Q11    invalid body rejected by the route's existing validation.
 *  Q12    source: the table posts intermediate decisions to the intermediate
 *         endpoint without an assessment field, and refreshes the list.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-intermediate-quick-actions.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import fs from "fs/promises";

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
  const intermediatePOST = (await import("@/app/api/project-requests/[id]/intermediate-approval/route")).POST;
  const approvalPOST = (await import("@/app/api/project-requests/[id]/approval/route")).POST;
  const { default: ProjectRequestsPage } = await import("@/app/(main)/project-requests/page");

  const userIds: string[] = [];
  const requestIds: string[] = [];
  const customRoleIds: string[] = [];
  const customRoleKeys: string[] = [];
  let deptId: string | undefined;
  const jsonReq = (body: unknown) => new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const as = (userId: string) => { currentSession = { user: { id: userId, role: Role.USER, customRoleId: null } }; };
  const decideIntermediate = (id: string, body: unknown) => intermediatePOST(jsonReq(body), { params: Promise.resolve({ id }) });
  const rows = async (tab: string): Promise<any[]> => {
    const el = await ProjectRequestsPage({ searchParams: Promise.resolve({ tab }) });
    return findElementsByProps(el, (p) => Array.isArray(p.requests) && "emptyMessage" in p)[0]?.props.requests ?? [];
  };
  const row = (rs: any[], id: string) => rs.find((r) => r.id === id);

  try {
    const dept = await createDepartment({ name: `PRIQ Dept ${RUN}`, slug: `priq-dept-${RUN}` });
    deptId = dept.id;
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `priq-${tag}-${RUN}@kinsen.gr`, name: `PRIQ ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
      userIds.push(u.id);
      return u;
    };
    const requester = await mkUser("requester");
    const mgrA = await mkUser("mgrA");
    const mgrB = await mkUser("mgrB");
    const outsider = await mkUser("outsider");
    const finalApprover = await mkUser("final");
    const role = await prisma.customRole.create({ data: { key: `PRIQ_FINAL_${RUN}`, name: `PRIQ Final ${RUN}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    customRoleIds.push(role.id);
    customRoleKeys.push(role.key);
    const perm = await prisma.permission.findUniqueOrThrow({ where: { key: "projectRequest.approve" } });
    await prisma.rolePermission.create({ data: { roleKey: role.key, permissionId: perm.id } });
    await membershipFixture.create({ data: { userId: finalApprover.id, departmentId: dept.id, role: DepartmentRole.VIEWER, customRoleId: role.id, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

    const mkRequest = async (tag: string, approvers: string[], extra: Record<string, unknown> = {}) => {
      const r = await prisma.projectRequest.create({
        data: {
          title: `PRIQ ${tag} ${RUN}`, description: "Quick action fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.",
          departmentId: dept.id, requesterId: requester.id, status: "PENDING_INTERMEDIATE_APPROVAL",
          intermediateApprovers: { create: approvers.map((approverId) => ({ approverId })) }, ...extra,
        },
      });
      requestIds.push(r.id);
      return r;
    };
    const r1 = await mkRequest("TwoApprovers", [mgrA.id, mgrB.id]);
    const r2 = await mkRequest("RejectMe", [mgrA.id]);
    const r3 = await mkRequest("FinalSkipped", [mgrA.id], { finalApprovalSkipped: true, finalApprovalSkippedById: requester.id, finalApprovalSkippedAt: new Date() });
    const r4 = await mkRequest("FinalStage", [], { status: "PENDING_APPROVAL" });

    console.log("\n=== Q1–Q4. Quick-action flags ===\n");
    as(mgrA.id);
    let aRows = await rows("awaitingIntermediate");
    check("Q1a. approver A's intermediate list holds R1, R2, R3 — each with canDecideIntermediateNow", [r1, r2, r3].every((r) => row(aRows, r.id)?.canDecideIntermediateNow === true), aRows.map((r) => r.id));
    check("Q1b. ...and canDecideNow false (never the final workflow)", [r1, r2, r3].every((r) => row(aRows, r.id)?.canDecideNow === false));
    as(mgrB.id);
    const bRows = await rows("awaitingIntermediate");
    check("Q2. approver B sees only R1 (their own selection)", row(bRows, r1.id)?.canDecideIntermediateNow === true && !row(bRows, r2.id) && !row(bRows, r3.id));
    as(outsider.id);
    check("Q3a. outsider: empty intermediate list", (await rows("awaitingIntermediate")).length === 0);
    as(requester.id);
    const mine = await rows("mine");
    check("Q3b. requester's own requests never offer intermediate quick actions", mine.length === 4 && mine.every((r) => r.canDecideIntermediateNow === false));
    as(finalApprover.id);
    const fRows = await rows("awaiting");
    check("Q4. final approver: R4 canDecideNow (unchanged), no intermediate flag; R1 not awaiting final", row(fRows, r4.id)?.canDecideNow === true && row(fRows, r4.id)?.canDecideIntermediateNow === false && !row(fRows, r1.id));

    console.log("\n=== Q5–Q6. Authorization / no cross-routing ===\n");
    as(outsider.id);
    const res5 = await decideIntermediate(r1.id, { decision: "approve" });
    const r1After5 = await prisma.projectRequestIntermediateApprover.findMany({ where: { projectRequestId: r1.id } });
    check("Q5. non-selected user → 403, nothing recorded", res5.status === 403 && r1After5.every((x) => x.status === "PENDING"));
    as(finalApprover.id);
    const res6 = await approvalPOST(jsonReq({ decision: "approve", businessAssessment: "" }), { params: Promise.resolve({ id: r1.id }) });
    check("Q6. FINAL endpoint cannot decide an intermediate-stage request (409)", res6.status === 409, res6.status);

    console.log("\n=== Q7. Partial approve ===\n");
    as(mgrA.id);
    const res7 = await decideIntermediate(r1.id, { decision: "approve" }); // exactly the table's body (no assessment)
    const aRow1 = await prisma.projectRequestIntermediateApprover.findUnique({ where: { projectRequestId_approverId: { projectRequestId: r1.id, approverId: mgrA.id } } });
    check("Q7a. 200; A's row APPROVED with decidedAt (audit), no assessment", res7.status === 200 && aRow1?.status === "APPROVED" && !!aRow1.decidedAt && aRow1.businessAssessment === null);
    check("Q7b. request still awaiting intermediate approval (unanimity)", (await prisma.projectRequest.findUnique({ where: { id: r1.id } }))?.status === "PENDING_INTERMEDIATE_APPROVAL");
    aRows = await rows("awaitingIntermediate");
    check("Q7c. R1 left A's pending list", !row(aRows, r1.id));
    as(mgrB.id);
    check("Q7d. ...but is still in B's", !!row(await rows("awaitingIntermediate"), r1.id));

    console.log("\n=== Q8. Duplicate submissions ===\n");
    as(mgrA.id);
    const res8a = await decideIntermediate(r1.id, { decision: "approve" });
    check("Q8a. repeat decision → 409", res8a.status === 409);
    const [x, y] = await Promise.all([decideIntermediate(r2.id, { decision: "reject" }), decideIntermediate(r2.id, { decision: "reject" })]);
    const r2After = await prisma.projectRequest.findUnique({ where: { id: r2.id } });
    const rejectNotes = await prisma.notification.count({ where: { userId: requester.id, link: `/project-requests/${r2.id}`, title: "Project Request rejected" } });
    check("Q8b. concurrent double reject → one 200 + one 409", [x.status, y.status].sort().join(",") === "200,409", [x.status, y.status]);
    check("Q8c. request REJECTED (rejectedAt set, no final approver fabricated), exactly ONE requester notification", r2After?.status === "REJECTED" && !!r2After.rejectedAt && r2After.approverId === null && rejectNotes === 1, { status: r2After?.status, rejectNotes });
    check("Q8d. R2 left A's pending list", !row(await rows("awaitingIntermediate"), r2.id));

    console.log("\n=== Q9. Unanimous approve → Final Approval ===\n");
    as(mgrB.id);
    const res9 = await decideIntermediate(r1.id, { decision: "approve" });
    check("Q9a. 200; request advances to PENDING_APPROVAL", res9.status === 200 && (await prisma.projectRequest.findUnique({ where: { id: r1.id } }))?.status === "PENDING_APPROVAL");
    check("Q9b. R1 left B's pending list", !row(await rows("awaitingIntermediate"), r1.id));
    const finalNotes = await prisma.notification.count({ where: { userId: finalApprover.id, link: { contains: r1.id } } });
    check("Q9c. final approver notified (next stage triggered)", finalNotes >= 1, finalNotes);
    as(finalApprover.id);
    const fRows9 = await rows("awaiting");
    check("Q9d. final approver now sees R1 with canDecideNow (Final Approval workflow unaffected)", row(fRows9, r1.id)?.canDecideNow === true && row(fRows9, r1.id)?.canDecideIntermediateNow === false);

    console.log("\n=== Q10. Final Approval skipped → APPROVED ===\n");
    as(mgrA.id);
    const res10 = await decideIntermediate(r3.id, { decision: "approve" });
    const r3After = await prisma.projectRequest.findUnique({ where: { id: r3.id }, include: { setupReminder: true } });
    const approvedNotes = await prisma.notification.count({ where: { userId: requester.id, link: `/project-requests/${r3.id}`, title: "Project Request approved" } });
    check("Q10a. 200; APPROVED with no fabricated final approver", res10.status === 200 && r3After?.status === "APPROVED" && r3After.approverId === null && r3After.approvedAt === null);
    check("Q10b. setup reminder scheduled and requester notified once", !!r3After?.setupReminder && approvedNotes === 1, { reminder: !!r3After?.setupReminder, approvedNotes });

    console.log("\n=== Q11. Validation ===\n");
    const r5 = await mkRequest("Validation", [mgrA.id]);
    const res11 = await decideIntermediate(r5.id, { decision: "maybe" });
    check("Q11. invalid decision rejected by the route's existing validation (4xx), nothing recorded",
      res11.status >= 400 && res11.status < 500 && (await prisma.projectRequestIntermediateApprover.findFirst({ where: { projectRequestId: r5.id } }))?.status === "PENDING", res11.status);

    console.log("\n=== Q12. Table wiring (source) ===\n");
    const src = await fs.readFile("components/project-requests/project-request-table.tsx", "utf8");
    const fn = src.match(/const submitIntermediateDecision = async[\s\S]*?\n  \};/)?.[0] ?? "";
    check("Q12a. intermediate decisions POST to /intermediate-approval (never /approval)", /fetch\(`\/api\/project-requests\/\$\{row\.id\}\/intermediate-approval`/.test(fn) && !/\/approval`/.test(fn.replace("/intermediate-approval`", "")));
    check("Q12b. ...refresh the list on success and on 409, never navigate", (fn.match(/router\.refresh\(\)/g) ?? []).length === 2 && !/router\.push/.test(fn));
    check("Q12c. the shared dialog hides the assessment for the intermediate stage", /showAssessment=\{dialogStage === "final"\}/.test(src));
    check("Q12d. synchronous duplicate-submit guard", /if \(!decisionTarget \|\| inFlight\.current\) return;/.test(src) && /inFlight\.current = false;/.test(src));
  } finally {
    await prisma.projectRequestSetupReminder.deleteMany({ where: { projectRequestId: { in: requestIds } } }).catch(() => {});
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: customRoleKeys } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.customRole.deleteMany({ where: { id: { in: customRoleIds } } }).catch(() => {});
    if (deptId) {
      for (const t of ["ticketStatus", "ticketPriority", "ticketCategory", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig"]) await (prisma as any)[t]?.deleteMany({ where: { departmentId: deptId } }).catch(() => {});
      await prisma.department.delete({ where: { id: deptId } }).catch((e) => console.warn("cleanup department", e.message));
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
