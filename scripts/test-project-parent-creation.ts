/**
 * Optional Project Parent association DURING Project creation — API /
 * service / page integration test (real route handlers, local DB, mocked
 * @/lib/auth, next/headers and the Project realtime publisher).
 *
 *  A. Field visibility (page props) + picker endpoint authorization.
 *  B. Manual creation (POST /api/projects): no Parent, valid Parent,
 *     projectParent.manage required (global-only), forged / invalid /
 *     deleted Parent, unauthenticated, PATCH never accepts parentId.
 *  C. Request-origin setup (POST /api/project-requests/[id]/project):
 *     project.edit in the FINAL Department, approver-only, destination
 *     change re-evaluation, global custom role (project.edit + scope).
 *  D. Atomicity: rollback on invalid / deleted Parent (lock path and FK
 *     path), the request stays eligible, retries never duplicate, no audit
 *     or realtime for rolled-back changes; concurrent Parent delete.
 *  E. No sibling-Project visibility; picker returns Parent identity only.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-parent-creation.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); failed++; }
}

const RUN_ID = Date.now();
const TAG = `PPC-${RUN_ID}`;
let currentSession: any = null;
let invalidations = 0;
let skipParentLock = false;
const logs: any[] = [];

mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
  if (pred(node)) out.push(node);
  const ch = node.props?.children;
  if (ch !== undefined) findAll(ch, pred, out);
  return out;
}

async function main() {
  const realInvalidation = await import("@/lib/realtime/project-list-invalidation");
  mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { ...realInvalidation, publishProjectListInvalidation: () => { invalidations++; } } });
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });
  // D3: lets one call skip the pre-insert lock so the Project.parentId FK
  // itself is what rejects a deleted Parent (the mid-flight race path).
  const realParentService = await import("@/lib/services/project-parent-service");
  mock.module("@/lib/services/project-parent-service", {
    namedExports: {
      ...realParentService,
      lockParentForCreationInTx: async (...args: Parameters<typeof realParentService.lockParentForCreationInTx>) =>
        skipParentLock ? { id: args[1], name: "(skipped)" } : realParentService.lockParentForCreationInTx(...args),
    },
  });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, RoleScope } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { deleteProjectParent } = realParentService;
  const projectsRoute = await import("@/app/api/projects/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const setupRoute = await import("@/app/api/project-requests/[id]/project/route");
  const picker = await import("@/app/api/project-parents/route");
  const { hasProjectReadAccess } = await import("@/lib/services/pm-visibility-service");
  const { default: NewProjectPage } = await import("@/app/(main)/projects/new/page");
  const { ProjectForm } = await import("@/components/projects/project-form");

  const origInfo = console.info;
  console.info = (...a: any[]) => { try { const j = JSON.parse(String(a[0])); if (j?.event === "project_parent_association_changed") { logs.push(j); return; } } catch {} origInfo(...a); };

  const jreq = (method: string, path: string, body?: unknown) => new NextRequest(`http://localhost${path}`, body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const P = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string; role?: any; customRoleId?: string | null } | null) => { currentSession = u ? { user: { id: u.id, role: u.role ?? Role.USER, customRoleId: u.customRoleId ?? null } } : null; };

  const ids = { depts: [] as string[], users: [] as string[], roleKeys: [] as string[], projects: [] as string[], requests: [] as string[], parents: [] as string[], expense: [] as string[] };
  const parentOf = async (projectId: string) => (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { parentId: true } })).parentId;
  const countTagged = () => prisma.project.count({ where: { title: { startsWith: TAG } } });

  try {
    const A = await createDepartment({ name: `${TAG} A`, slug: `ppc-a-${RUN_ID}` });
    const B = await createDepartment({ name: `${TAG} B`, slug: `ppc-b-${RUN_ID}` });
    ids.depts.push(A.id, B.id);
    const mkUser = async (s: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `ppc-${s}-${RUN_ID}@example.com`, name: `PPC ${s}`, role, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x", isActive: true } }); ids.users.push(u.id); return u; };
    const mkRole = async (tag: string, scope: any, keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `PPC_${tag}_${RUN_ID}`, name: `PPC ${tag} ${RUN_ID}`, isBuiltIn: false, scope, isActive: true } });
      ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const member = (userId: string, departmentId: string, customRoleId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
    const mkParent = async (name: string) => { const p = await prisma.projectParent.create({ data: { name: `${TAG} ${name}`, normalizedName: `${TAG} ${name}`.toLowerCase() } }); ids.parents.push(p.id); return p; };

    const admin = await mkUser("admin", Role.ADMIN);
    // Manual-flow users
    const gPP = await mkRole("GPP", RoleScope.GLOBAL, ["project.create", "projectParent.manage"]);
    const ppGlobal = { ...(await mkUser("pp-global")), customRoleId: gPP.id };
    await prisma.user.update({ where: { id: ppGlobal.id }, data: { customRoleId: gPP.id } });
    const dCreate = await mkRole("DCREATE", RoleScope.DEPARTMENT, ["project.create", "project.view", "project.edit"]);
    const creatorA = await mkUser("creator-a"); await member(creatorA.id, A.id, dCreate.id);
    const dPP = await mkRole("DPP", RoleScope.DEPARTMENT, ["project.create", "project.view", "projectParent.manage"]);
    const deptPP = await mkUser("dept-pp"); await member(deptPP.id, A.id, dPP.id);
    const nobody = await mkUser("nobody");
    // Request-flow users
    const dApprove = await mkRole("DAPPROVE", RoleScope.DEPARTMENT, ["projectRequest.approve", "project.view"]);
    const dApproveEdit = await mkRole("DAPPROVEEDIT", RoleScope.DEPARTMENT, ["projectRequest.approve", "project.view", "project.edit"]);
    const dCreateOnly = await mkRole("DCREATEONLY", RoleScope.DEPARTMENT, ["project.create", "project.view"]);
    const approverOnly = await mkUser("approver-only"); await member(approverOnly.id, A.id, dApprove.id);
    const approverEditor = await mkUser("approver-editor"); await member(approverEditor.id, A.id, dApproveEdit.id); await member(approverEditor.id, B.id, dCreateOnly.id);
    const gEdit = await mkRole("GEDIT", RoleScope.GLOBAL, ["project.edit", "project.scope.all"]);
    const globalEditor = { ...(await mkUser("global-editor")), customRoleId: gEdit.id };
    await prisma.user.update({ where: { id: globalEditor.id }, data: { customRoleId: gEdit.id } });
    await member(globalEditor.id, A.id, dApprove.id);
    const viewerA = await mkUser("viewer-a");
    const dView = await mkRole("DVIEW", RoleScope.DEPARTMENT, ["project.view"]);
    await member(viewerA.id, A.id, dView.id);

    const parentX = await mkParent("Parent X");
    const parentY = await mkParent("Parent Y");
    const expense = await prisma.projectExpenseType.create({ data: { name: `${TAG} Expense` } });
    ids.expense.push(expense.id);
    const mkRequest = async (tag: string) => {
      const pr = await prisma.projectRequest.create({ data: { title: `${TAG} Req ${tag}`, departmentId: A.id, requesterId: admin.id, approverId: admin.id, approvedAt: new Date("2026-11-01T10:00:00Z"), status: "APPROVED", source: "STANDARD" } });
      ids.requests.push(pr.id);
      return pr;
    };

    const manual = async (u: any, extra: Record<string, unknown> = {}, tag = "Manual") => {
      as(u);
      const res = await projectsRoute.POST(jreq("POST", "/api/projects", { title: `${TAG} ${tag}`, departmentId: A.id, implementationWorkspaces: [{ departmentId: A.id }], ...extra }));
      const body: any = await res.json().catch(() => ({}));
      if (body?.id) ids.projects.push(body.id);
      return { status: res.status, body };
    };
    const setup = async (u: any, pr: { id: string }, extra: Record<string, unknown> = {}) => {
      as(u);
      const res = await setupRoute.POST(jreq("POST", `/api/project-requests/${pr.id}/project`, { title: `${TAG} Setup`, ownerIds: [u.id], expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-15", expenseTypeId: expense.id, implementationWorkspaces: [{ departmentId: A.id }], ...extra }), P(pr.id));
      const body: any = await res.json().catch(() => ({}));
      if (body?.id) ids.projects.push(body.id);
      return { status: res.status, body };
    };
    const formProps = async (u: any, searchParams: Record<string, string>) => {
      as(u);
      let redirected: string | null = null;
      let tree: any = null;
      try { tree = await NewProjectPage({ searchParams: Promise.resolve(searchParams) }); } catch (e: any) { redirected = e?.digest ?? String(e); }
      const form = tree ? findAll(tree, (n) => n.type === ProjectForm)[0] : null;
      return { redirected, props: form?.props ?? null };
    };

    // ── A. Visibility + picker ──
    console.log("\n=== A. Field visibility and picker authorization ===\n");
    let f = await formProps(ppGlobal, {});
    check("A1. New Project: projectParent.manage holder (GLOBAL custom role) -> field enabled for any Department", f.props?.projectParentDepartmentIds === "any", f);
    f = await formProps(admin, {});
    check("A1. New Project: ADMIN -> field enabled", f.props?.projectParentDepartmentIds === "any");
    f = await formProps(creatorA, {});
    check("A2. New Project: creator without projectParent.manage -> field hidden (prop omitted)", !!f.props && f.props.projectParentDepartmentIds === undefined, f.redirected);
    f = await formProps(deptPP, {});
    check("A2. New Project: projectParent.manage via a DEPARTMENT role (global-only key) -> field hidden", !!f.props && f.props.projectParentDepartmentIds === undefined, f.redirected);
    const prPage = await mkRequest("page");
    f = await formProps(approverOnly, { projectRequestId: prPage.id });
    check("A3. Setup: approver without project.edit -> no Department allows the field", Array.isArray(f.props?.projectParentDepartmentIds) && f.props.projectParentDepartmentIds.length === 0, f);
    f = await formProps(approverEditor, { projectRequestId: prPage.id });
    check("A3. Setup: approver with project.edit in A (create-only in B) -> field for A only (B hides/clears it)", JSON.stringify(f.props?.projectParentDepartmentIds) === JSON.stringify([A.id]) && (f.props?.businessDepartments ?? []).some((d: any) => d.id === B.id), f.props?.projectParentDepartmentIds);
    f = await formProps(globalEditor, { projectRequestId: prPage.id });
    check("A3. Setup: GLOBAL custom role project.edit + project.scope.all -> field for A", (f.props?.projectParentDepartmentIds ?? []).includes(A.id), f.props?.projectParentDepartmentIds);

    as(ppGlobal);
    let r = await picker.GET(jreq("GET", `/api/project-parents?search=${encodeURIComponent(TAG)}`));
    const opts: any[] = r.status === 200 ? await r.json() : [];
    check("A4. picker: projectParent.manage holder WITHOUT project.edit -> 200 (narrow extension for New Project)", r.status === 200 && opts.length === 2, { status: r.status, n: opts.length });
    check("A4. picker returns Parent identity only (id, name, description)", opts.every((o) => JSON.stringify(Object.keys(o).sort()) === JSON.stringify(["description", "id", "name"])), opts[0]);
    as(nobody);
    r = await picker.GET(jreq("GET", "/api/project-parents"));
    check("A5. picker: neither project.edit nor projectParent.manage -> 403", r.status === 403);
    as(deptPP);
    r = await picker.GET(jreq("GET", "/api/project-parents"));
    check("A5. picker: projectParent.manage only via a DEPARTMENT role (no project.edit) -> 403", r.status === 403);
    as(null);
    r = await picker.GET(jreq("GET", "/api/project-parents"));
    check("A6. picker unauthenticated -> 401", r.status === 401);

    // ── B. Manual creation ──
    console.log("\n=== B. Manual creation (POST /api/projects) ===\n");
    invalidations = 0; logs.length = 0;
    let m = await manual(creatorA, {}, "Manual none");
    check("B1. no Parent -> 201, unassociated", m.status === 201 && (await parentOf(m.body.id)) === null, m);
    m = await manual(creatorA, { parentId: null }, "Manual null");
    check("B1. explicit parentId null (cleared selection) -> 201, unassociated", m.status === 201 && (await parentOf(m.body.id)) === null, m);
    m = await manual(ppGlobal, { parentId: parentX.id }, "Manual X");
    const manualX = m.body.id;
    check("B2. projectParent.manage (GLOBAL custom role) + valid Parent -> 201, parentId persisted", m.status === 201 && (await parentOf(manualX)) === parentX.id, m);
    check("B2. ...one association log (source project_creation, actor) after commit", logs.length === 1 && logs[0].source === "project_creation" && logs[0].projectId === manualX && logs[0].newParentId === parentX.id && logs[0].actorId === ppGlobal.id, logs);
    m = await manual(admin, { parentId: parentY.id }, "Manual Admin Y");
    check("B2. ADMIN + valid Parent -> 201", m.status === 201 && (await parentOf(m.body.id)) === parentY.id, m);
    let before = await countTagged(); invalidations = 0; logs.length = 0;
    m = await manual(creatorA, { parentId: parentX.id }, "Manual Forged");
    check("B3. forged parentId without projectParent.manage -> 403 forbidden_project_parent, nothing created, no realtime/log", m.status === 403 && m.body.code === "forbidden_project_parent" && (await countTagged()) === before && invalidations === 0 && logs.length === 0, m);
    m = await manual(deptPP, { parentId: parentX.id }, "Manual DeptPP");
    check("B3. projectParent.manage via a DEPARTMENT role -> 403 (global-only), nothing created", m.status === 403 && (await countTagged()) === before, m);
    m = await manual(ppGlobal, { parentId: "does-not-exist" }, "Manual Missing");
    check("B4. nonexistent Parent -> 400 invalid_project_parent (field parentId), nothing created", m.status === 400 && m.body.code === "invalid_project_parent" && m.body.field === "parentId" && (await countTagged()) === before, m);
    m = await manual(ppGlobal, { parentId: 42 }, "Manual Bad Type");
    check("B4. malformed parentId -> 400, nothing created", m.status === 400 && (await countTagged()) === before, m);
    const gone = await mkParent("Gone");
    await deleteProjectParent(gone.id);
    m = await manual(ppGlobal, { parentId: gone.id }, "Manual Deleted");
    check("B4. deleted Parent -> 400 invalid_project_parent, nothing created, no realtime/log", m.status === 400 && m.body.code === "invalid_project_parent" && (await countTagged()) === before && invalidations === 0 && logs.length === 0, m);
    as(null);
    const unauth = await projectsRoute.POST(jreq("POST", "/api/projects", { title: `${TAG} Unauth`, departmentId: A.id, implementationWorkspaces: [{ departmentId: A.id }], parentId: parentX.id }));
    check("B5. unauthenticated -> 401, nothing created", unauth.status === 401 && (await countTagged()) === before, unauth.status);
    as(admin);
    const patch = await projectRoute.PATCH(jreq("PATCH", `/api/projects/${manualX}`, { parentId: parentY.id, description: "edited" }), P(manualX));
    check("B6. PATCH /api/projects/[id] ignores parentId (association changes only via the Parent APIs)", patch.status === 200 && (await parentOf(manualX)) === parentX.id, patch.status);

    // ── C. Request-origin setup ──
    console.log("\n=== C. Request-origin setup ===\n");
    const pr1 = await mkRequest("approver-only");
    let s = await setup(approverOnly, pr1, { parentId: parentX.id });
    check("C1. approver WITHOUT project.edit + parentId -> 403 forbidden_project_parent; request still APPROVED + unlinked", s.status === 403 && s.body.code === "forbidden_project_parent" && !(await prisma.project.findFirst({ where: { projectRequestId: pr1.id } })) && (await prisma.projectRequest.findUniqueOrThrow({ where: { id: pr1.id } })).status === "APPROVED", s);
    s = await setup(approverOnly, pr1);
    check("C2. ...the same approver completes setup WITHOUT a Parent -> 201, unassociated", s.status === 201 && (await parentOf(s.body.id)) === null, s);
    const pr2 = await mkRequest("editor");
    logs.length = 0;
    s = await setup(approverEditor, pr2, { parentId: parentX.id });
    check("C3. approver with project.edit in the final Department + Parent -> 201, persisted, logged", s.status === 201 && (await parentOf(s.body.id)) === parentX.id && logs.length === 1 && logs[0].source === "project_creation", s);
    const pr3 = await mkRequest("dest-b");
    s = await setup(approverEditor, pr3, { departmentId: B.id, parentId: parentX.id });
    check("C4. destination changed to B (project.create, no project.edit) + Parent -> 403, nothing created", s.status === 403 && s.body.code === "forbidden_project_parent" && !(await prisma.project.findFirst({ where: { projectRequestId: pr3.id } })), s);
    s = await setup(approverEditor, pr3, { departmentId: B.id });
    check("C4. ...same destination WITHOUT a Parent -> 201 (Department B)", s.status === 201 && (await prisma.project.findUniqueOrThrow({ where: { id: s.body.id } })).departmentId === B.id && (await parentOf(s.body.id)) === null, s);
    const pr4 = await mkRequest("global");
    s = await setup(globalEditor, pr4, { parentId: parentY.id });
    check("C5. GLOBAL custom role (project.edit + project.scope.all) -> 201 with Parent", s.status === 201 && (await parentOf(s.body.id)) === parentY.id, s);
    const pr5 = await mkRequest("unauth");
    as(null);
    const su = await setupRoute.POST(jreq("POST", `/api/project-requests/${pr5.id}/project`, { title: `${TAG} U`, ownerIds: [admin.id], expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-15", expenseTypeId: expense.id, implementationWorkspaces: [{ departmentId: A.id }], parentId: parentX.id }), P(pr5.id));
    check("C6. unauthenticated setup -> 401, nothing created", su.status === 401 && !(await prisma.project.findFirst({ where: { projectRequestId: pr5.id } })), su.status);
    s = await setup(approverEditor, pr5, { parentId: 42 });
    check("C7. malformed parentId -> 400, nothing created", s.status === 400 && !(await prisma.project.findFirst({ where: { projectRequestId: pr5.id } })), s);

    // ── D. Atomicity ──
    console.log("\n=== D. Transactional integrity ===\n");
    const pr6 = await mkRequest("rollback");
    const gone2 = await mkParent("Gone 2");
    await deleteProjectParent(gone2.id);
    invalidations = 0; logs.length = 0;
    s = await setup(approverEditor, pr6, { parentId: gone2.id });
    const pr6After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: pr6.id }, select: { status: true, project: { select: { id: true } } } });
    check("D1. deleted Parent at setup -> 400 invalid_project_parent; no Project; request APPROVED + unlinked; no realtime/log", s.status === 400 && s.body.code === "invalid_project_parent" && pr6After.status === "APPROVED" && !pr6After.project && invalidations === 0 && logs.length === 0, { s, pr6After, invalidations, logs: logs.length });
    s = await setup(approverEditor, pr6, { parentId: parentX.id });
    const firstId = s.body.id;
    check("D2. retry with a valid Parent -> 201", s.status === 201 && (await parentOf(firstId)) === parentX.id, s);
    s = await setup(approverEditor, pr6, { parentId: parentY.id });
    check("D2. second retry -> 200 alreadyExisted (same Project, Parent unchanged), never a duplicate", s.status === 200 && s.body.alreadyExisted === true && s.body.id === firstId && (await parentOf(firstId)) === parentX.id && (await prisma.project.count({ where: { projectRequestId: pr6.id } })) === 1, s);

    // FK path: the pre-insert lock is skipped once, so the Parent FK itself rejects it.
    const gone3 = await mkParent("Gone 3");
    await deleteProjectParent(gone3.id);
    const pr7 = await mkRequest("fk");
    before = await countTagged(); invalidations = 0; logs.length = 0;
    skipParentLock = true;
    s = await setup(approverEditor, pr7, { parentId: gone3.id });
    m = await manual(ppGlobal, { parentId: gone3.id }, "Manual FK");
    skipParentLock = false;
    check("D3. FK violation (Parent gone mid-flight), setup -> 400 invalid_project_parent, rolled back", s.status === 400 && s.body.code === "invalid_project_parent" && !(await prisma.project.findFirst({ where: { projectRequestId: pr7.id } })), s);
    check("D3. FK violation, manual -> 400 invalid_project_parent, rolled back (no workspaces/audit left), no realtime/log", m.status === 400 && m.body.code === "invalid_project_parent" && (await countTagged()) === before && invalidations === 0 && logs.length === 0, m);

    // Concurrent create-with-Parent vs delete of that Parent: exactly one wins, never an orphan link.
    const race = await mkParent("Race");
    const [rc, rd] = await Promise.allSettled([manual(ppGlobal, { parentId: race.id }, "Manual Race"), deleteProjectParent(race.id)]);
    const created = rc.status === "fulfilled" && rc.value.status === 201;
    const deleted = rd.status === "fulfilled";
    const raceParentExists = !!(await prisma.projectParent.findUnique({ where: { id: race.id } }));
    check("D4. concurrent create-with-Parent vs Parent delete -> exactly one wins, consistent state", created !== deleted && raceParentExists === created && (!created || (await parentOf((rc as any).value.body.id)) === race.id), { created, deleted, raceParentExists, rc: rc.status === "fulfilled" ? rc.value : String((rc as any).reason) });

    // ── E. No sibling visibility ──
    console.log("\n=== E. No visibility through the Parent ===\n");
    const siblingB = await fixtureCreateProject(prisma, { data: { title: `${TAG} Sibling B`, ownerId: admin.id, departmentId: B.id, status: ProjectStatus.IN_PROGRESS, parentId: parentX.id } as any }, { workspaces: [B.id] });
    ids.projects.push(siblingB.id);
    check("E1. A-viewer can read the A Project linked to Parent X", await hasProjectReadAccess(viewerA.id, Role.USER, null, { id: manualX, departmentId: A.id, projectRequestId: null }));
    check("E1. ...but NOT the B sibling under the same Parent", !(await hasProjectReadAccess(viewerA.id, Role.USER, null, { id: siblingB.id, departmentId: B.id, projectRequestId: null })));
    as(viewerA);
    const list = await projectsRoute.GET(jreq("GET", `/api/projects?search=${encodeURIComponent(TAG)}&limit=100`));
    const listed: any = await list.json();
    const listedIds = new Set((listed.projects ?? listed.data ?? []).map((p: any) => p.id));
    check("E2. A-viewer's Project list includes the linked A Project, never the B sibling", list.status === 200 && listedIds.has(manualX) && !listedIds.has(siblingB.id), { status: list.status, n: listedIds.size });
    // Owner-only user (no permission, no membership): owns one Project under Parent X — never its siblings.
    const ownerOnly = await mkUser("owner-only");
    m = await manual(ppGlobal, { parentId: parentX.id, ownerIds: [ownerOnly.id] }, "Manual Owned X");
    const ownedX = m.body.id;
    const ownedRead = await hasProjectReadAccess(ownerOnly.id, Role.USER, null, { id: ownedX, departmentId: A.id, projectRequestId: null });
    const siblingReads = await Promise.all([manualX, siblingB.id].map(async (id) => hasProjectReadAccess(ownerOnly.id, Role.USER, null, { id, departmentId: id === siblingB.id ? B.id : A.id, projectRequestId: null })));
    check("E3. owner-only user reads the Project it owns under Parent X, but neither sibling under the same Parent", m.status === 201 && (await parentOf(ownedX)) === parentX.id && ownedRead && siblingReads.every((x) => !x), { status: m.status, ownedRead, siblingReads });
    as(ownerOnly);
    const ownerList = await projectsRoute.GET(jreq("GET", `/api/projects?search=${encodeURIComponent(TAG)}&limit=100`));
    const ownerListed: any = await ownerList.json();
    const ownerIdsListed = new Set((ownerListed.projects ?? ownerListed.data ?? []).map((p: any) => p.id));
    check("E4. owner-only user's Project list: only the owned Project, no sibling under the same Parent", ownerList.status === 200 && ownerIdsListed.has(ownedX) && !ownerIdsListed.has(manualX) && !ownerIdsListed.has(siblingB.id), { status: ownerList.status, n: ownerIdsListed.size });
  } finally {
    console.info = origInfo;
    const steps: [string, () => Promise<unknown>][] = [
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: ids.projects } }, { title: { startsWith: TAG } }] } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["parents", () => prisma.projectParent.deleteMany({ where: { id: { in: ids.parents } } })],
      ["expense", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: ids.expense } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { startsWith: TAG } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { key: { in: ids.roleKeys } } })],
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
