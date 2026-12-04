/**
 * Project Request READ visibility is separate from approval authority.
 *
 * Global Department visibility (canViewAllDepartments: ADMIN/DIRECTOR) is
 * read scope: a Director reads EVERY Project Request (all departments, every
 * status, department-less historical imports) through the canonical
 * canReadAllProjectRequests rule — on the list (History), the detail page
 * and the Project page's "Request & Approvals" section — without holding
 * projectRequest.approve. Approving, rejecting, creating the Project, the
 * approval queues and approver eligibility (and therefore approval-required
 * notifications) still come ONLY from projectRequest.approve.
 *
 * Global Project Management, Option B: a global (non-ADMIN/DIRECTOR) approver
 * approves in every Department only with projectRequest.scope.all as well; a
 * plain global projectRequest.approve covers no Department by itself
 * (section 4 proves both).
 *
 * Real server pages (rendered as React element trees) and real API route
 * handlers; only @/lib/auth, next/headers, next/server's after() and
 * web-push are stubbed. No notification is ever sent to a real user: the
 * approval-notification audience is asserted through
 * getEligibleApproverUserIds, the exact list notifyEligibleApproversOfSubmission
 * sends to.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs \
 *   --experimental-test-module-mocks --import tsx scripts/test-project-request-read-visibility.ts
 */
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthProvider, Role, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";
import { fixtureCreateProject } from "./workspace-test-fixture";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
type Actor = { id: string; role: Role; customRoleId: string | null };
const as = (u: Actor) => {
  currentSession = { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } };
};

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const c of node) findAll(c, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children !== undefined) findAll(children, pred, out);
  return out;
}
function containsText(node: any, text: string): boolean {
  if (node == null) return false;
  if (typeof node === "string") return node.includes(text);
  if (Array.isArray(node)) return node.some((c) => containsText(c, text));
  if (typeof node === "object") return containsText(node.props?.children, text);
  return false;
}

const RUN = Date.now();

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

  const { default: ListPage } = await import("@/app/(main)/project-requests/page");
  const { default: DetailPage } = await import("@/app/(main)/project-requests/[id]/page");
  const { default: ProjectPage } = await import("@/app/(main)/projects/[id]/page");
  const { ProjectRequestTable } = await import("@/components/project-requests/project-request-table");
  const { ApprovalActions } = await import("@/components/project-requests/approval-actions");
  const { AdminManagementPanel } = await import("@/components/project-requests/admin-management-panel");
  const approval = await import("@/app/api/project-requests/[id]/approval/route");
  const createProject = await import("@/app/api/project-requests/[id]/project/route");
  const { getEligibleApproverUserIds, hasExplicitProjectRequestGrant } = await import("@/lib/services/project-request-approver-eligibility-service");
  const { hasPermission } = await import("@/lib/permissions");

  const req = (body: unknown) => new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const idp = (id: string) => ({ params: Promise.resolve({ id }) });

  async function listRows(tab: string) {
    const el = await ListPage({ searchParams: Promise.resolve({ tab, pageSize: "100" }) });
    const [table] = findAll(el, (n) => n.type === ProjectRequestTable);
    return (table?.props?.requests ?? []) as Array<{ id: string; canDecideNow: boolean; canCompleteSetup: boolean; canDecideIntermediateNow: boolean; canManage: boolean }>;
  }
  async function openDetail(id: string) {
    try {
      const el = await DetailPage({ params: Promise.resolve({ id }) });
      const [actions] = findAll(el, (n) => n.type === ApprovalActions);
      const admin = findAll(el, (n) => n.type === AdminManagementPanel).length > 0;
      return { open: true as const, actions: actions?.props, admin };
    } catch (err: any) {
      if (typeof err?.digest === "string" && (err.digest.includes("404") || err.digest.startsWith("NEXT_HTTP_ERROR_FALLBACK"))) return { open: false as const };
      throw err;
    }
  }
  async function projectShowsRequest(projectId: string) {
    const el = await ProjectPage({ params: Promise.resolve({ id: projectId }) });
    return containsText(el, "Request & Approvals");
  }

  const userIds: string[] = [];
  const deptIds: string[] = [];
  const roleIds: string[] = [];
  const roleKeys: string[] = [];
  const requestIds: string[] = [];
  const projectIds: string[] = [];

  async function makeRole(tag: string, keys: string[]) {
    const r = await prisma.customRole.create({ data: { key: `PRRV_${tag}_${RUN}`, name: `PRRV ${tag} ${RUN}`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    roleIds.push(r.id);
    roleKeys.push(r.key);
    for (const key of keys) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: perm.id } });
    }
    return r;
  }
  async function makeUser(tag: string, role: Role, customRoleId: string | null = null): Promise<Actor> {
    const u = await prisma.user.create({ data: { email: `prrv-${tag}-${RUN}@kinsen.gr`, name: `PRRV ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  }

  try {
    const deptA = await createDepartment({ name: `PRRV-A-${RUN}`, slug: `prrv-a-${RUN}` });
    const deptB = await createDepartment({ name: `PRRV-B-${RUN}`, slug: `prrv-b-${RUN}` });
    deptIds.push(deptA.id, deptB.id);

    const requester = await makeUser("requester", Role.USER);
    const intermediate = await makeUser("intermediate", Role.USER);
    const outsider = await makeUser("outsider", Role.USER);
    const director = await makeUser("director", Role.DIRECTOR);
    const admin = await makeUser("admin", Role.ADMIN);
    // Explicit approval grants: a global approver (regular user) and a
    // Director whose global CustomRole carries the DIRECTOR keys + approve.
    const directorKeys = (await prisma.rolePermission.findMany({ where: { roleKey: "DIRECTOR" }, select: { permission: { select: { key: true } } } })).map((r) => r.permission.key);
    const approverRole = await makeRole("APPROVER", ["projectRequest.approve", "projectRequest.scope.all", "project.view", "project.create"]);
    const plainApproverRole = await makeRole("PLAIN_APPROVER", ["projectRequest.approve", "project.view", "project.create"]);
    const directorApproverRole = await makeRole("DIRECTOR_APPROVER", [...new Set([...directorKeys, "projectRequest.approve"])]);
    const approver = await makeUser("approver", Role.USER, approverRole.id);
    const plainApprover = await makeUser("plain-approver", Role.USER, plainApproverRole.id);
    const directorApprover = await makeUser("director-approver", Role.DIRECTOR, directorApproverRole.id);

    const mkReq = async (tag: string, data: Record<string, unknown>) => {
      const r = await prisma.projectRequest.create({
        data: { title: `PRRV ${tag} ${RUN}`, description: "Read-visibility fixture.", importance: 2, teamConcerned: "Ops", expectedBenefits: "Benefits.", requesterId: requester.id, departmentId: deptA.id, ...data },
      });
      requestIds.push(r.id);
      return r;
    };
    const pendingA = await mkReq("PendingA", { status: "PENDING_APPROVAL" });
    const pendingB = await mkReq("PendingB", { status: "PENDING_APPROVAL", departmentId: deptB.id });
    const intermediateB = await mkReq("IntermediateB", { status: "PENDING_INTERMEDIATE_APPROVAL", departmentId: deptB.id, intermediateApprovers: { create: [{ approverId: intermediate.id }] } });
    const approvedB = await mkReq("ApprovedB", { status: "APPROVED", departmentId: deptB.id, approvedAt: new Date() });
    const convertedA = await mkReq("ConvertedA", { status: "APPROVED", approvedAt: new Date() });
    const project = await fixtureCreateProject(prisma, { data: { title: `PRRV Project ${RUN}`, departmentId: deptA.id, ownerId: requester.id, projectRequestId: convertedA.id } });
    projectIds.push(project.id);
    const importedNoDept = await mkReq("ImportedNoDept", { status: "IMPORTED", source: "HISTORICAL_IMPORT", requesterId: null, departmentId: null });
    const all = [pendingA, pendingB, intermediateB, approvedB, convertedA, importedNoDept];
    const snapshot = async () => JSON.stringify(await prisma.projectRequest.findMany({ where: { id: { in: requestIds } }, orderBy: { id: "asc" }, select: { id: true, status: true, approverId: true, updatedAt: true, project: { select: { id: true } } } }));

    // ── 0. Preconditions ──
    console.log("\n0. Configuration ===\n");
    check("0a. DIRECTOR's configured role does NOT hold projectRequest.approve", !(await hasPermission(Role.DIRECTOR, "projectRequest.approve", null)));

    // ── 1. Director without projectRequest.approve: READ everything ──
    console.log("\n1. DIRECTOR without projectRequest.approve can list and open every Project Request ===\n");
    as(director);
    const history = await listRows("history");
    const historyIds = new Set(history.map((r) => r.id));
    check("1a. History lists every request — pending, intermediate, approved, converted and the department-less historical import", all.every((r) => historyIds.has(r.id)), `${all.filter((r) => !historyIds.has(r.id)).map((r) => r.title).join(", ")}`);
    const mine = history.filter((r) => all.some((a) => a.id === r.id));
    check("1b. ...as read-only rows: no decide / setup / intermediate / manage action on any of them", mine.every((r) => !r.canDecideNow && !r.canCompleteSetup && !r.canDecideIntermediateNow && !r.canManage));
    const opened = await Promise.all(all.map((r) => openDetail(r.id)));
    check("1c. Every detail page opens (incl. the department-less import)", opened.every((o) => o.open), JSON.stringify(opened.map((o) => o.open)));
    check("1d. ...with no final-decision or setup action and no Administrator panel", opened.every((o) => o.open && !o.admin && (!o.actions || (o.actions.canDecideNow === false && o.actions.canCompleteSetup === false))));
    const approvedDetail = opened[3];
    check("1e. Approval history is visible on the detail page (decision state and approver fields passed to ApprovalActions)", approvedDetail.open && approvedDetail.actions?.status === "APPROVED" && approvedDetail.actions?.approvedAt != null);
    check("1f. Project page shows the originating request's Request & Approvals section", await projectShowsRequest(project.id));

    console.log("\n2. ...but has no approval authority ===\n");
    const before = await snapshot();
    const queue = await listRows("awaiting");
    check("2a. 'Awaiting My Approval' queue contains none of the requests", !queue.some((r) => all.some((a) => a.id === r.id)));
    const iqueue = await listRows("awaitingIntermediate");
    check("2b. 'Awaiting My Intermediate Approval' queue contains none of them (not a selected approver)", !iqueue.some((r) => all.some((a) => a.id === r.id)));
    const approve = await approval.POST(req({ decision: "approve", businessAssessment: "Director tries." }), idp(pendingA.id));
    const reject = await approval.POST(req({ decision: "reject", businessAssessment: "Director tries." }), idp(pendingB.id));
    check("2c. Final approve -> 403 and final reject -> 403", approve.status === 403 && reject.status === 403, `${approve.status}/${reject.status}`);
    // A schema-VALID setup payload (same shape as test-project-request-project-creation.ts),
    // so the request reaches the authorization decision instead of stopping at validation.
    const expenseType = await prisma.projectExpenseType.findFirst({ where: { isActive: true }, select: { id: true } });
    const setupBody = { title: `PRRV Setup ${RUN}`, description: "Setup attempt.", memberIds: [], isGoal: false, ownerIds: [requester.id], audienceIds: [], expectedStartDate: "2026-10-01", expectedFinishDate: "2026-10-05", ...(expenseType ? { expenseTypeId: expenseType.id } : {}), implementationWorkspaces: [{ departmentId: deptB.id }] };
    const create = await createProject.POST(req(setupBody), idp(approvedB.id));
    const createBody = JSON.stringify(await create.json());
    check("2d. Create the Project from an approved request (valid payload) -> 403 forbidden", create.status === 403, `status ${create.status} ${createBody.slice(0, 160)}`);
    check("2e. Database unchanged: statuses, approvers, no Project created", (await snapshot()) === before);
    const [eligA, eligB] = await Promise.all([getEligibleApproverUserIds(deptA.id), getEligibleApproverUserIds(deptB.id)]);
    check("2f. NOT an eligible final approver in any department — so never in the approval-required notification audience", !eligA.includes(director.id) && !eligB.includes(director.id));

    // ── 3. Other viewers keep exactly their existing visibility ──
    console.log("\n3. Existing requester / intermediate approver / outsider / Administrator visibility unchanged ===\n");
    as(requester);
    check("3a. Requester opens their own requests", (await openDetail(pendingA.id)).open && (await openDetail(approvedB.id)).open);
    as(intermediate);
    check("3b. Selected intermediate approver opens that request, and it is in their intermediate queue", (await openDetail(intermediateB.id)).open && (await listRows("awaitingIntermediate")).some((r) => r.id === intermediateB.id && r.canDecideIntermediateNow));
    check("3c. ...but not unrelated requests", !(await openDetail(pendingA.id)).open);
    as(outsider);
    check("3d. A user with no relation and no grant: detail 404s and History lists none of them", !(await openDetail(pendingA.id)).open && !(await openDetail(importedNoDept.id)).open && !(await listRows("history")).some((r) => all.some((a) => a.id === r.id)));
    as(admin);
    const adminDetail = await openDetail(pendingB.id);
    check("3e. ADMIN opens requests with the Administrator panel; admin History lists all of them", adminDetail.open && adminDetail.admin && (await listRows("history")).filter((r) => all.some((a) => a.id === r.id)).length === all.length);

    // ── 4. Explicit approval grants keep working ──
    console.log("\n4. Explicitly granted projectRequest.approve keeps working ===\n");
    check("4-neg-a. plain global projectRequest.approve WITHOUT projectRequest.scope.all: not an eligible final approver in any Department (Option B)", !eligA.includes(plainApprover.id) && !eligB.includes(plainApprover.id));
    as(plainApprover);
    check("4-neg-b. ...nothing in 'Awaiting My Approval'; final approve -> 403 and the request stays pending", !(await listRows("awaiting")).some((r) => r.id === pendingA.id) && (await approval.POST(req({ decision: "approve", businessAssessment: "Should be refused." }), idp(pendingA.id))).status === 403 && (await prisma.projectRequest.findUnique({ where: { id: pendingA.id }, select: { status: true } }))?.status === "PENDING_APPROVAL");
    check("4a. Global approver (approve + projectRequest.scope.all) and granted Director are eligible final approvers (notification audience)", eligA.includes(approver.id) && eligB.includes(directorApprover.id));
    as(approver);
    check("4b. Global approver: pending requests are in 'Awaiting My Approval' with canDecideNow", (await listRows("awaiting")).some((r) => r.id === pendingA.id && r.canDecideNow));
    const apOk = await approval.POST(req({ decision: "approve", businessAssessment: "Approved by the approver." }), idp(pendingA.id));
    const apRow = await prisma.projectRequest.findUnique({ where: { id: pendingA.id }, select: { status: true, approverId: true } });
    check("4c. Global approver: final approve -> 200, APPROVED, approverId recorded", apOk.status === 200 && apRow?.status === "APPROVED" && apRow.approverId === approver.id, `status ${apOk.status}`);
    as(directorApprover);
    const dOk = await approval.POST(req({ decision: "reject", businessAssessment: "Rejected by the granted Director." }), idp(pendingB.id));
    const dRow = await prisma.projectRequest.findUnique({ where: { id: pendingB.id }, select: { status: true, approverId: true } });
    check("4d. Director WITH projectRequest.approve: final reject -> 200, REJECTED, approverId recorded", dOk.status === 200 && dRow?.status === "REJECTED" && dRow.approverId === directorApprover.id, `status ${dOk.status}`);
    const dApprovedDetail = await openDetail(approvedB.id);
    check("4e. ...and the detail page offers that Director the Project-setup action on an approved request", dApprovedDetail.open && dApprovedDetail.actions?.canCompleteSetup === true);
    // The audited ADMIN override rule is unchanged (decideApproval's ADMIN branch; covered in depth by test-project-request-admin-management.ts).
    as(admin);
    const adminOrdinary = await hasExplicitProjectRequestGrant(admin.id, Role.ADMIN, null, deptA.id, "projectRequest.approve");
    const adminReq = await mkReq("AdminDecision", { status: "PENDING_APPROVAL" });
    const adminRes = await approval.POST(req({ decision: "approve", businessAssessment: "Admin." }), idp(adminReq.id));
    const adminRow = await prisma.projectRequest.findUnique({ where: { id: adminReq.id }, select: { status: true } });
    check(`4f. ADMIN decision follows the unchanged rule (${adminOrdinary ? "explicit grant -> ordinary approval" : "override required"})`, adminOrdinary ? adminRes.status === 200 && adminRow?.status === "APPROVED" : adminRes.status !== 200 && adminRow?.status === "PENDING_APPROVAL", `status ${adminRes.status}`);
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: userIds } } })],
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: projectIds } }, { projectRequestId: { in: requestIds } }] } })],
      ["setupReminders", () => prisma.projectRequestSetupReminder.deleteMany({ where: { projectRequestId: { in: requestIds } } })],
      ["auditEvents", () => prisma.projectRequestAuditEvent.deleteMany({ where: { projectRequestId: { in: requestIds } } })],
      ["intermediateApprovers", () => prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: requestIds } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: roleIds } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
    ];
    for (const [label, step] of steps) {
      try {
        await step();
      } catch (err) {
        console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err);
      }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("Crashed:", err);
  process.exit(1);
});
