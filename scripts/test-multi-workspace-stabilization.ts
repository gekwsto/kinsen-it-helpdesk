/**
 * Multi-Workspace — final stabilization coverage (real routes/services,
 * local DB, self-cleaning fixtures).
 *
 *  D1. Ticket linking: Department Belongs to OR implementation Workspace may
 *      link; an unrelated Department may not; ticket.linkProjectActivity is
 *      still required; record visibility is never bypassed.
 *  D2. Project Setup: every "Implemented by" Workspace needs project.create
 *      there — the request's own Department is NOT exempt; ADMIN preserved.
 *  D3. Activity reorder: every Activity whose sequence changes must be
 *      editable (canEditActivity); unchanged rows are not written.
 *  IMP. Historical import creates Workspace associations (explicit /
 *       documented default / invalid).
 *  C1. Project Workspace removal vs Activity relinking: independent — both
 *      succeed and neither modifies the other.
 *  C2. Concurrent Workspace replacement / final Workspace.
 *  C3. Concurrent Activity Workspace reassignment (standalone: own row lock).
 *  C4. Authorization revoked between the initial read and the transactional
 *      write → refused, nothing changed. C4b: the same for a move into
 *      another Department's Project (destination activity.create, membership
 *      or role permission revoked) — 403, no partial update; controls pass.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-multi-workspace-stabilization.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
let afterActivityLock: (() => Promise<void>) | null = null;
let afterProjectLock: (() => Promise<void>) | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
const RUN_ID = Date.now();

async function main() {
  // C4 hook: runs right AFTER the Activity row lock is taken inside the
  // route's transaction — i.e. after every pre-transaction read.
  const realAssign = await import("@/lib/services/workspace-assignment-service");
  mock.module("@/lib/services/workspace-assignment-service", {
    namedExports: {
      ...realAssign,
      lockProject: async (...args: Parameters<typeof realAssign.lockProject>) => {
        await realAssign.lockProject(...args);
        if (afterProjectLock) { const f = afterProjectLock; afterProjectLock = null; await f(); }
      },
      lockActivity: async (...args: Parameters<typeof realAssign.lockActivity>) => {
        await realAssign.lockActivity(...args);
        if (afterActivityLock) { const f = afterActivityLock; afterActivityLock = null; await f(); }
      },
    },
  });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, TicketSource, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const ticketRoute = await import("@/app/api/tickets/[id]/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const setupPOST = (await import("@/app/api/project-requests/[id]/project/route")).POST;
  const reorderPATCH = (await import("@/app/api/projects/[id]/activities/order/route")).PATCH;
  const { createHistoricalProjectRequest } = await import("@/lib/services/project-request-historical-import-service");
  const activityNotes = await import("@/app/api/activities/[id]/notes/route");
  const projectNotes = await import("@/app/api/projects/[id]/notes/route");
  const departmentsGET = (await import("@/app/api/departments/route")).GET;
  const { setProjectWorkspaces, auditActorFor, WorkspaceRuleError } = realAssign;

  const ids = { depts: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[], activities: [] as string[], tickets: [] as string[], requests: [] as string[], memberships: [] as string[] };
  const req = (b?: unknown, method = "PATCH") => new NextRequest("http://localhost/x", { method, headers: b ? { "content-type": "application/json" } : undefined, body: b ? JSON.stringify(b) : undefined });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const user = async (tag: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `mwss-${tag}-${RUN_ID}@kinsen.gr`, name: `MWSS ${tag} ${RUN_ID}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
  const role = async (tag: string, keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `MWSS_${tag}_${RUN_ID}`, name: `MWSS ${tag} ${RUN_ID}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = async (userId: string, departmentId: string, opts: { customRoleId?: string; role?: any }) => {
    const m = await membershipFixture.create({ data: { userId, departmentId, role: opts.role ?? DepartmentRole.VIEWER, customRoleId: opts.customRoleId ?? null, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    ids.memberships.push(m.id);
    return m;
  };
  const project = async (title: string, departmentId: string, ws: string[], extra: Record<string, unknown> = {}) => {
    const p = await fixtureCreateProject(prisma, { data: { title: `MWSS ${title} ${RUN_ID}`, departmentId, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS, ...extra } }, { workspaces: ws });
    ids.projects.push(p.id);
    return p;
  };
  const activity = async (title: string, departmentId: string, projectId: string | null, ws: string[], extra: Record<string, unknown> = {}) => {
    const a = await fixtureCreateActivity(prisma, { data: { title: `MWSS ${title} ${RUN_ID}`, departmentId, projectId, createdById: admin.id, ...extra } }, { workspaces: ws });
    ids.activities.push(a.id);
    return a;
  };

  const expenseIds: string[] = [];
  const admin = await user("admin", Role.ADMIN);
  try {
    const B = await createDepartment({ name: `MWSS B ${RUN_ID}`, slug: `mwss-b-${RUN_ID}` });
    const X = await createDepartment({ name: `MWSS X ${RUN_ID}`, slug: `mwss-x-${RUN_ID}` });
    const Y = await createDepartment({ name: `MWSS Y ${RUN_ID}`, slug: `mwss-y-${RUN_ID}` });
    ids.depts.push(B.id, X.id, Y.id);

    // ═══ D1. Ticket linking ═══
    console.log("\n=== D1. Ticket linking ===\n");
    const linkView = await role("LINKVIEW", ["ticket.view", "ticket.view.all", "ticket.linkProjectActivity", "project.view", "activity.view"]);
    const linkOnly = await role("LINKONLY", ["ticket.view", "ticket.view.all", "ticket.linkProjectActivity"]);
    const viewOnly = await role("VIEWONLY", ["ticket.view", "ticket.view.all", "project.view", "activity.view"]);
    const lvX = await user("lv-x"); await member(lvX.id, X.id, { customRoleId: linkView.id });
    const lvB = await user("lv-b"); await member(lvB.id, B.id, { customRoleId: linkView.id });
    const lvY = await user("lv-y"); await member(lvY.id, Y.id, { customRoleId: linkView.id });
    const loX = await user("lo-x"); await member(loX.id, X.id, { customRoleId: linkOnly.id });
    const voX = await user("vo-x"); await member(voX.id, X.id, { customRoleId: viewOnly.id });
    const P = await project("Link", B.id, [X.id]);
    const A1 = await activity("Link A1", B.id, P.id, [X.id]);
    const ticket = async (dept: string, requesterId: string) => {
      const status = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: dept, systemKey: null } });
      const t = await prisma.ticket.create({ data: { title: `MWSS Ticket ${RUN_ID}`, description: "x", source: TicketSource.WEB, requesterId, departmentId: dept, statusId: status.id } });
      ids.tickets.push(t.id);
      return t;
    };
    const link = async (u: { id: string }, t: { id: string }, body: Record<string, unknown>) => { as(u); const r = await ticketRoute.PATCH(req(body), ctx(t.id)); return { status: r.status, body: await r.json().catch(() => ({})) }; };
    let r = await link(lvX, await ticket(X.id, lvX.id), { projectId: P.id, activityId: A1.id });
    check("Ticket in an implementation Workspace (X) links to the Project + Activity → 200", r.status === 200, JSON.stringify(r));
    r = await link(lvB, await ticket(B.id, lvB.id), { projectId: P.id });
    check("Ticket in the Department Belongs to (B) links to the Project → 200", r.status === 200, JSON.stringify(r));
    r = await link(lvY, await ticket(Y.id, lvY.id), { projectId: P.id });
    check("Ticket in an unrelated Department (Y) → 400 invalid_project_scope", r.status === 400 && r.body.code === "invalid_project_scope", JSON.stringify(r));
    r = await link(voX, await ticket(X.id, voX.id), { projectId: P.id });
    check("Department match without ticket.linkProjectActivity → 403 missing_permission", r.status === 403 && r.body.code === "missing_permission", JSON.stringify(r));
    r = await link(loX, await ticket(X.id, loX.id), { projectId: P.id });
    check("Link permission + department match but NO project visibility → 403 forbidden_link_target (match never bypasses visibility)", r.status === 403 && r.body.code === "forbidden_link_target", JSON.stringify(r));
    const tUnlinked = await prisma.ticket.findFirst({ where: { requesterId: loX.id } });
    check("...and the ticket stays unlinked", tUnlinked?.projectId === null);

    // ═══ D2. Project Setup implementation permission ═══
    console.log("\n=== D2. Project Setup ===\n");
    const approveRole = await role("APPROVE", ["projectRequest.approve", "project.view"]);
    const createRole = await role("CREATE", ["project.create", "project.view"]);
    const approverB = await user("approver-b"); await member(approverB.id, B.id, { customRoleId: approveRole.id });
    const approveCreateRole = await role("APPROVECREATE", ["projectRequest.approve", "project.view", "project.create"]);
    void createRole;
    const approverCreatorB = await user("approver-creator-b"); await member(approverCreatorB.id, B.id, { customRoleId: approveCreateRole.id });
    const expense = await prisma.projectExpenseType.create({ data: { name: `MWSS Expense ${RUN_ID}` } });
    expenseIds.push(expense.id);
    const mkRequest = async (tag: string) => {
      const pr = await prisma.projectRequest.create({ data: { title: `MWSS Req ${tag} ${RUN_ID}`, departmentId: B.id, requesterId: admin.id, approverId: admin.id, approvedAt: new Date("2026-11-01T10:00:00Z"), status: "APPROVED", source: "STANDARD" } });
      ids.requests.push(pr.id);
      return pr;
    };
    const setup = async (u: { id: string }, roleOf: any, pr: { id: string }, ws: string[], extra: Record<string, unknown> = {}) => {
      as(u, roleOf);
      const res = await setupPOST(req({ title: `MWSS Setup ${RUN_ID}`, ownerIds: [u.id], expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-15", expenseTypeId: expense.id, implementationWorkspaces: ws.map((d) => ({ departmentId: d })), ...extra }, "POST"), ctx(pr.id));
      const body = await res.json().catch(() => ({}));
      if (body.id) ids.projects.push(body.id);
      return { status: res.status, body };
    };
    // Creation rule: project.create in the DESTINATION (Department Belongs
    // to) — for request-origin setup the request's own Department is covered
    // by the approval authority; "Implemented by" needs no project.create.
    const pr1 = await mkRequest("d2a");
    let s = await setup(approverB, Role.USER, pr1, [X.id], { departmentId: X.id });
    check("Approver choosing ANOTHER destination (X) without project.create there → 403 (can't create a Project in the selected Department)", s.status === 403 && /can't create a Project in the selected Department/.test(s.body.error ?? ""), JSON.stringify(s));
    check("...nothing created", (await prisma.project.count({ where: { projectRequestId: pr1.id } })) === 0);
    s = await setup(approverB, Role.USER, pr1, [B.id, X.id]);
    check("Approver (no project.create anywhere) → request's own Department as destination, implemented by B and X → 201", s.status === 201, JSON.stringify(s));
    check("...implemented by exactly B and X", s.status === 201 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: s.body.id } })) === 2);
    const pr1b = await mkRequest("d2a2");
    s = await setup(approverCreatorB, Role.USER, pr1b, [Y.id]);
    check("Approver WITH project.create → 201 (implemented by Y, no rights there needed)", s.status === 201, JSON.stringify(s));
    const pr2 = await mkRequest("d2b");
    s = await setup(admin, Role.ADMIN, pr2, [X.id]);
    check("Global ADMIN semantics preserved → 201", s.status === 201, JSON.stringify(s));

    // ═══ D3. Activity reorder ═══
    console.log("\n=== D3. Activity reorder ===\n");
    const pr3 = await mkRequest("d3");
    const RO = await project("Reorder", B.id, [X.id, Y.id], { projectRequestId: pr3.id });
    const r1 = await activity("R1", B.id, RO.id, [X.id], { sequence: 1 });
    const r2 = await activity("R2", B.id, RO.id, [X.id], { sequence: 2 });
    const r3 = await activity("R3", B.id, RO.id, [Y.id], { sequence: 3 });
    const pmX = await user("pm-x"); await member(pmX.id, X.id, { role: DepartmentRole.PROJECT_MANAGER });
    const pmB = await user("pm-b"); await member(pmB.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
    const seq = async () => (await prisma.projectActivity.findMany({ where: { projectId: RO.id }, orderBy: { sequence: "asc" }, select: { id: true } })).map((a) => a.id).join(",");
    const reorder = async (u: { id: string }, order: string[]) => { as(u); return reorderPATCH(req({ activityIds: order }), ctx(RO.id)); };
    let res = await reorder(pmX, [r3.id, r1.id, r2.id]);
    check("Reorder that moves an Activity the caller can't edit (R3, Workspace Y) → 403", res.status === 403);
    check("...no sequence changed", (await seq()) === [r1.id, r2.id, r3.id].join(","));
    const r3Before = await prisma.projectActivity.findUniqueOrThrow({ where: { id: r3.id }, select: { updatedAt: true } });
    res = await reorder(pmX, [r2.id, r1.id, r3.id]);
    check("Reorder moving only Activities editable in X (R1, R2) → 200", res.status === 200);
    check("...new order applied", (await seq()) === [r2.id, r1.id, r3.id].join(","));
    check("...the unmoved R3 was not written", +(await prisma.projectActivity.findUniqueOrThrow({ where: { id: r3.id }, select: { updatedAt: true } })).updatedAt === +r3Before.updatedAt);
    res = await reorder(pmB, [r3.id, r1.id, r2.id]);
    check("activity.edit in Department Belongs to may move every inheriting Activity → 200", res.status === 200);

    // ═══ IMP. Historical import ═══
    console.log("\n=== IMP. Historical import ===\n");
    const imp = (ext: string, extra: Record<string, unknown> = {}) => createHistoricalProjectRequest({ title: `MWSS Hist ${ext} ${RUN_ID}`, externalSourceId: `mwss-${ext}-${RUN_ID}`, departmentId: B.id, projectStatus: ProjectStatus.COMPLETED, ownerIds: [admin.id], importedById: admin.id, ...extra } as any);
    const i1 = await imp("explicit", { implementationDepartmentIds: [X.id, Y.id] });
    if (i1.ok) { ids.projects.push(i1.projectId); ids.requests.push(i1.projectRequestId); }
    check("Explicit implementationDepartmentIds → exactly those Workspaces", i1.ok && (await prisma.projectImplementationWorkspace.count({ where: { projectId: i1.projectId, departmentId: { in: [X.id, Y.id] } } })) === 2 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: i1.projectId } })) === 2, JSON.stringify(i1));
    const i2 = await imp("default");
    if (i2.ok) { ids.projects.push(i2.projectId); ids.requests.push(i2.projectRequestId); }
    const ev = i2.ok ? await prisma.workspaceAssignmentAuditEvent.findFirst({ where: { entityId: i2.projectId, action: "WORKSPACES_INITIALIZED" } }) : null;
    check("Omitted → implemented by the recorded Department (historical rule), audited as defaulted", i2.ok && (await prisma.projectImplementationWorkspace.findMany({ where: { projectId: i2.projectId } })).map((w) => w.departmentId).join() === B.id && (ev?.metadata as any)?.defaultedFromRecordedDepartment === true);
    const i3 = await imp("invalid", { implementationDepartmentIds: ["no-such-department"] });
    check("Unknown implementing department → invalid_workspace, nothing created", !i3.ok && (i3 as any).error.code === "invalid_workspace" && (await prisma.projectRequest.count({ where: { externalSourceId: `mwss-invalid-${RUN_ID}` } })) === 0);

    // ═══ N. Notes (changed paths whose legacy suites already fail at HEAD) ═══
    console.log("\n=== N. Activity / Project notes under Multi-Workspace ===\n");
    const PN = await project("Notes", B.id, [X.id]);
    const AN = await activity("Notes A", B.id, PN.id, [X.id]);
    const wsEditor = await user("n-ws-editor"); await member(wsEditor.id, X.id, { role: DepartmentRole.AGENT_ASSIGNEE });
    const bEditor = await user("n-b-editor"); await member(bEditor.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
    const outsider = await user("n-outsider"); await member(outsider.id, Y.id, { role: DepartmentRole.VIEWER });
    as(wsEditor);
    check("Activity note by an activity.edit@Workspace user → 201", (await activityNotes.POST(req({ body: "ws note" }, "POST"), ctx(AN.id))).status === 201);
    as(outsider);
    check("Activity note by a user with no edit in B or the Activity's Workspaces → 403", (await activityNotes.POST(req({ body: "nope" }, "POST"), ctx(AN.id))).status === 403);
    as(wsEditor);
    check("Project note by a Workspace-only user (no project.edit@B; shared field) → 403", (await projectNotes.POST(req({ body: "nope" }, "POST"), ctx(PN.id))).status === 403);
    as(bEditor);
    check("Project note by project.edit@B (Decision 5) → 201", (await projectNotes.POST(req({ body: "b note" }, "POST"), ctx(PN.id))).status === 201);
    as(wsEditor);
    check("Workspace user can READ the Project notes (view through the Workspace)", (await projectNotes.GET(req(undefined, "GET"), ctx(PN.id))).status === 200);

    // ═══ I. Inline "New Project" options (changed path; its legacy suite crashes at HEAD) ═══
    console.log("\n=== I. Implementation options for inline Project creation ===\n");
    as(pmX);
    const opts = await (await departmentsGET(new NextRequest("http://localhost/api/departments?permission=project.create"))).json();
    check("?permission=project.create lists exactly the Departments with project.create (X only for a PM in X)", Array.isArray(opts) && opts.length === 1 && opts[0].id === X.id, JSON.stringify(opts));

    // ═══ C1. Removal vs relinking ═══
    console.log("\n=== C1. Project Workspace removal vs Activity relinking ===\n");
    as(admin, Role.ADMIN);
    for (let i = 0; i < 3; i++) {
      const P2 = await project(`C1-${i}`, X.id, [X.id, Y.id]);
      const S = await activity(`C1 standalone ${i}`, X.id, null, [Y.id]);
      const [rem, rel] = await Promise.all([
        projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id }] }), ctx(P2.id)),
        activityRoute.PATCH(req({ projectId: P2.id }), ctx(S.id)),
      ]);
      const sNow = await prisma.projectActivity.findUniqueOrThrow({ where: { id: S.id } });
      check(`Run ${i + 1}: both {remove Y, relink Y-implemented Activity} succeed (independent)`, rem.status === 200 && rel.status === 200, `remove=${rem.status} relink=${rel.status}`);
      const pWs = (await prisma.projectImplementationWorkspace.findMany({ where: { projectId: P2.id } })).map((w) => w.departmentId);
      const sWs = (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: S.id } })).map((w) => w.departmentId);
      check(`Run ${i + 1}: Project ends with exactly X, the relinked Activity keeps Y`, sNow.projectId === P2.id && pWs.join() === X.id && sWs.join() === Y.id, JSON.stringify({ pWs, sWs }));
    }

    // ═══ C2. Concurrent replacement / final Workspace ═══
    console.log("\n=== C2. Concurrent Workspace replacement / final Workspace ===\n");
    const P3 = await project("C2", X.id, [X.id, Y.id]);
    const [a, b] = await Promise.all([
      projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id }] }), ctx(P3.id)),
      projectRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: Y.id }] }), ctx(P3.id)),
    ]);
    const finalWs = (await prisma.projectImplementationWorkspace.findMany({ where: { projectId: P3.id } })).map((w) => w.departmentId);
    check("Two concurrent replacements both serialize (200/200) and the result is exactly one complete set", a.status === 200 && b.status === 200 && finalWs.length === 1 && [X.id, Y.id].includes(finalWs[0]), `${a.status}/${b.status} ${JSON.stringify(finalWs)}`);
    const actor = await auditActorFor(admin.id);
    const empties = await Promise.allSettled([0, 1].map(() => prisma.$transaction((tx) => setProjectWorkspaces(tx, { id: P3.id, title: P3.title }, [], actor))));
    check("Concurrent attempts to remove the FINAL Workspace are both refused (workspace_required)", empties.every((e) => e.status === "rejected" && e.reason instanceof WorkspaceRuleError && e.reason.code === "workspace_required"));
    check("...the Project still has its Workspace", (await prisma.projectImplementationWorkspace.count({ where: { projectId: P3.id } })) === 1);

    // ═══ C3. Concurrent Activity reassignment (standalone) ═══
    console.log("\n=== C3. Concurrent Activity Workspace reassignment (standalone) ===\n");
    const S3 = await activity("C3 standalone", X.id, null, [X.id]);
    const [c1, c2] = await Promise.all([
      activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: Y.id }] }), ctx(S3.id)),
      activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id }, { departmentId: Y.id }] }), ctx(S3.id)),
    ]);
    const s3Ws = (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: S3.id } })).map((w) => w.departmentId).sort().join(",");
    check("Both serialize on the Activity row lock (200/200); final set is one of the two requested, never a merge or empty", c1.status === 200 && c2.status === 200 && (s3Ws === Y.id || s3Ws === [X.id, Y.id].sort().join(",")), `${c1.status}/${c2.status} ${s3Ws}`);

    // ═══ C4. Authorization revoked between read and write ═══
    console.log("\n=== C4. Authorization revoked between the initial read and the transactional write ===\n");
    const P4 = await project("C4", B.id, [X.id, Y.id]);
    const A4 = await activity("C4 A", B.id, P4.id, [X.id]);
    const editor = await user("c4-editor");
    await member(editor.id, X.id, { role: DepartmentRole.PROJECT_MANAGER });
    // Implemented by is managed with activity.edit where the Activity belongs (B).
    const editorB = await member(editor.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
    afterActivityLock = async () => { await membershipFixture.update({ where: { id: editorB.id }, data: { isActive: false } }); };
    as(editor);
    const revoked = await activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id }, { departmentId: Y.id }] }), ctx(A4.id));
    check("Adding Y after activity.edit@B was revoked mid-request → 403 (re-authorized inside the transaction)", revoked.status === 403, String(revoked.status));
    check("...Activity Workspaces unchanged", (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: A4.id } })).map((w) => w.departmentId).join() === X.id);

    // ═══ C4b. Cross-Department move: destination activity.create revoked mid-request ═══
    console.log("\n=== C4b. Move into another Department's Project: destination authorization re-checked in the transaction ===\n");
    {
      const src = await project("C4b src", B.id, [X.id]);
      const dst = await project("C4b dst", Y.id, [Y.id]);
      const snapshot = async (aid: string) => {
        const a = await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid }, select: { projectId: true, departmentId: true, subDepartmentId: true, sequence: true, updatedAt: true } });
        const ws = (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: aid }, select: { departmentId: true, subDepartmentId: true }, orderBy: { departmentId: "asc" } }));
        const audits = await prisma.workspaceAssignmentAuditEvent.count({ where: { entityId: aid } });
        const projects = JSON.stringify(await prisma.projectImplementationWorkspace.findMany({ where: { projectId: { in: [src.id, dst.id] } }, select: { projectId: true, departmentId: true }, orderBy: [{ projectId: "asc" }, { departmentId: "asc" }] }));
        return JSON.stringify({ a, ws, audits, projects });
      };
      const moveTo = (aid: string) => activityRoute.PATCH(req({ projectId: dst.id }), ctx(aid));

      // (1) Destination MEMBERSHIP revoked between the initial check and the transactional re-check.
      const A = await activity("C4b A", B.id, src.id, [X.id]);
      const mover = await user("c4b-mover");
      await member(mover.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
      const moverY = await member(mover.id, Y.id, { role: DepartmentRole.PROJECT_MANAGER });
      const before = await snapshot(A.id);
      afterActivityLock = async () => { await membershipFixture.update({ where: { id: moverY.id }, data: { isActive: false } }); };
      as(mover);
      let res = await moveTo(A.id);
      let body = await res.json().catch(() => ({}));
      check("C4b-1. destination membership revoked mid-request → 403 forbidden_department (re-checked inside the transaction)", res.status === 403 && body.code === "forbidden_department", `${res.status} ${JSON.stringify(body)}`);
      check("C4b-1. ...no partial update: Activity row, Workspaces, audit trail and both Projects unchanged", (await snapshot(A.id)) === before);

      // (2) Destination ROLE PERMISSION (activity.create) removed mid-request — proves the re-check reads fresh permissions, not the request memo.
      const yCreate = await role("C4B_YCREATE", ["activity.view", "activity.create"]);
      const A2 = await activity("C4b A2", B.id, src.id, [X.id]);
      const mover2 = await user("c4b-mover2");
      await member(mover2.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
      await member(mover2.id, Y.id, { customRoleId: yCreate.id });
      const before2 = await snapshot(A2.id);
      const createPermId = (await prisma.permission.findUniqueOrThrow({ where: { key: "activity.create" } })).id;
      afterActivityLock = async () => { await prisma.rolePermission.deleteMany({ where: { roleKey: yCreate.key, permissionId: createPermId } }); };
      as(mover2);
      res = await moveTo(A2.id);
      body = await res.json().catch(() => ({}));
      check("C4b-2. destination role loses activity.create mid-request → 403 forbidden_department", res.status === 403 && body.code === "forbidden_department", `${res.status} ${JSON.stringify(body)}`);
      check("C4b-2. ...no partial update", (await snapshot(A2.id)) === before2);

      // (3) Controls: the same move with nothing revoked, by ADMIN, and by a global-scope role — all succeed (semantics preserved).
      const A3 = await activity("C4b A3", B.id, src.id, [X.id]);
      const mover3 = await user("c4b-mover3");
      await member(mover3.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
      await member(mover3.id, Y.id, { role: DepartmentRole.PROJECT_MANAGER });
      afterActivityLock = async () => {}; // hook runs, revokes nothing
      as(mover3);
      res = await moveTo(A3.id);
      const a3 = await prisma.projectActivity.findUniqueOrThrow({ where: { id: A3.id } });
      check("C4b-3. control (nothing revoked) → 200; moved, Belongs to Y, Workspaces kept", res.status === 200 && a3.projectId === dst.id && a3.departmentId === Y.id && (await prisma.activityImplementationWorkspace.findMany({ where: { activityId: A3.id } })).map((w) => w.departmentId).join() === X.id, String(res.status));
      const A4b = await activity("C4b A4", B.id, src.id, [X.id]);
      as(admin, Role.ADMIN);
      res = await moveTo(A4b.id);
      check("C4b-4. ADMIN (no memberships) → 200", res.status === 200, String(res.status));
      const globalRole = await prisma.customRole.create({ data: { key: `MWSS_C4BGLOBAL_${RUN_ID}`, name: `MWSS C4b global ${RUN_ID}`, isBuiltIn: false, scope: "GLOBAL" as any, isActive: true } });
      ids.roles.push(globalRole.id); ids.roleKeys.push(globalRole.key);
      for (const k of ["activity.view", "activity.edit", "activity.create", "activity.scope.all"]) await prisma.rolePermission.create({ data: { roleKey: globalRole.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      const globalUser = await user("c4b-global");
      await prisma.user.update({ where: { id: globalUser.id }, data: { customRoleId: globalRole.id } });
      const A5 = await activity("C4b A5", B.id, src.id, [X.id]);
      currentSession = { user: { id: globalUser.id, role: Role.USER, customRoleId: globalRole.id } };
      res = await moveTo(A5.id);
      check("C4b-5. global scope role (activity.scope.all + create + edit, no memberships) → 200 — re-check honours global scope", res.status === 200, `${res.status} ${res.status === 200 ? "" : await res.clone().text()}`);
      afterActivityLock = null;
    }

    // ═══ C5. Project side: permission revoked between read and write ═══
    console.log("\n=== C5. Project: authorization revoked between the initial read and the transactional write ===\n");
    const P5 = await project("C5", B.id, [X.id]);
    const pEditor = await user("c5-editor");
    const bMembership = await member(pEditor.id, B.id, { role: DepartmentRole.PROJECT_MANAGER });
    afterProjectLock = async () => { await membershipFixture.update({ where: { id: bMembership.id }, data: { isActive: false } }); };
    as(pEditor);
    const revokedP = await projectRoute.PATCH(req({ title: `MWSS C5 hijack ${RUN_ID}` }), ctx(P5.id));
    check("Shared-field edit after project.edit@B was revoked mid-request → 403 (re-authorized inside the transaction)", revokedP.status === 403, String(revokedP.status));
    check("...Project title unchanged", (await prisma.project.findUniqueOrThrow({ where: { id: P5.id } })).title === P5.title);
    const deleter = await user("c5-deleter");
    const dMembership = await member(deleter.id, B.id, { role: DepartmentRole.DEPARTMENT_ADMIN });
    afterProjectLock = async () => { await membershipFixture.update({ where: { id: dMembership.id }, data: { isActive: false } }); };
    as(deleter);
    const revokedD = await projectRoute.DELETE(req(undefined, "DELETE"), ctx(P5.id));
    check("Delete after project.delete@B was revoked mid-request → 403", revokedD.status === 403, String(revokedD.status));
    check("...Project still exists", (await prisma.project.count({ where: { id: P5.id } })) === 1);
    // Control: without revocation the same user can delete.
    await membershipFixture.update({ where: { id: dMembership.id }, data: { isActive: true } });
    check("Control: with the permission intact the delete succeeds", [200, 204].includes((await projectRoute.DELETE(req(undefined, "DELETE"), ctx(P5.id))).status));
  } catch (err) {
    console.error(err);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets } } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["expense types", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: expenseIds } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [label, fn] of steps) {
      try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); }
    }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
