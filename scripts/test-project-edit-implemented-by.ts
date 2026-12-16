/**
 * Project EDIT authorization through "Implemented by" Departments.
 *
 * Normal Project editing is allowed with project.edit in the Department the
 * Project belongs to (unchanged) OR in one of its PERSISTED Implemented by
 * Departments (+ existing record access). Protected operations — changing
 * Department Belongs to (and its business Sub-department), adding / removing /
 * re-sub-departmenting Implemented by, deleting — keep the owning-Department
 * rule. Forged mixed updates are rejected atomically.
 *
 * Sections:
 *   H  the shared helper (canEditProject / canManageProjectDepartments) and
 *      the untouched owning-only helper (canEditProjectFields);
 *   E  positive editing: owning editor, implementing editor (same Company /
 *      other Company / one of several), every approved field incl. Owners,
 *      Responsible People, Timeline, Financial (Expense Type / External),
 *      a full-snapshot payload re-sending unchanged protected values;
 *      GET capability flags;
 *   G  ADMIN / DIRECTOR / global Project Management behaviour unchanged;
 *   N  negative: membership without project.edit, project.edit elsewhere,
 *      project.edit without record access, Owner / Responsible People alone,
 *      unrelated Project of the same owning Department;
 *   X  protected operations + forged / mixed / own-Department payloads;
 *   R  removal of the implementing Department by an owning editor revokes
 *      the path, unless another one remains;
 *   D  historical Department-less Project (rule applies via Implemented by);
 *   S  scope: Project Notes follow canEditProject (collaboration through
 *      Implemented by — see test-project-collaboration-implemented-by), no
 *      membership created, reassignment (destination rule) unchanged.
 *
 * Fixture-only; never touches owner roles/permissions/memberships.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-edit-implemented-by.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { mock } from "node:test";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { PROJECT_LIST_CHANGED_CHANNEL: "kinsen_project_list_changed", publishProjectListInvalidation: () => {} } });
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => {} } });

const RUN_ID = Date.now();
const T = `PEIB ${RUN_ID}`;

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { hasProjectReadAccess } = await import("@/lib/services/pm-visibility-service");
  const { canEditProject, canManageProjectDepartments, getProjectEditCapabilities } = await import("@/lib/services/project-edit-authorization-service");
  const { canEditProjectFields, projectPermAt } = await import("@/lib/services/workspace-authorization-service");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const notesRoute = await import("@/app/api/projects/[id]/notes/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[], requests: [] as string[], expenseTypes: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } } : null; };
  const actor = (u: U) => ({ userId: u.id, role: u.role, customRoleId: u.customRoleId });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const patch = async (u: U, projectId: string, body: Record<string, unknown>) => {
    as(u);
    const r = await projectRoute.PATCH(new NextRequest(`http://localhost/api/projects/${projectId}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ctx(projectId));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const get = async (u: U, projectId: string) => {
    as(u);
    const r = await projectRoute.GET(new NextRequest(`http://localhost/api/projects/${projectId}`), ctx(projectId));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const del = async (u: U, projectId: string) => {
    as(u);
    const r = await projectRoute.DELETE(new NextRequest(`http://localhost/api/projects/${projectId}`, { method: "DELETE" }), ctx(projectId));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const mkUser = async (tag: string, customRoleId: string | null = null, role: any = Role.USER): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `peib-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PEIB_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const load = (id: string) => prisma.project.findUniqueOrThrow({ where: { id }, include: { owners: { select: { id: true } }, responsiblePeople: { select: { id: true } }, implementationWorkspaces: { select: { departmentId: true, subDepartmentId: true } } } });
  const wsIds = async (id: string) => (await load(id)).implementationWorkspaces.map((w) => w.departmentId).sort().join(",");

  try {
    // ═══ Fixtures ═══
    const coX = await prisma.company.create({ data: { name: `${T} Co X`, normalizedName: normalizeCompanyName(`${T} Co X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Co Y`, normalizedName: normalizeCompanyName(`${T} Co Y`) } });
    ids.companies.push(coX.id, coY.id);
    const mkDept = async (slug: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${slug}`, slug: `peib-${slug.toLowerCase()}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN", coX.id);
    const IMPL1 = await mkDept("IMPL1", coX.id);
    const IMPL2 = await mkDept("IMPL2", coY.id);
    const UNREL = await mkDept("UNREL", coX.id);
    const subO1 = await prisma.subDepartment.create({ data: { name: `${T} O1`, departmentId: OWN.id } });
    const subO2 = await prisma.subDepartment.create({ data: { name: `${T} O2`, departmentId: OWN.id } });
    const subI1 = await prisma.subDepartment.create({ data: { name: `${T} I1`, departmentId: IMPL1.id } });

    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", ["project.view", "project.edit"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dEditNoView = await mkRole("D_EDIT_NOVIEW", "DEPARTMENT", ["project.edit"]);
    const dFull = await mkRole("D_FULL", "DEPARTMENT", ["project.view", "project.edit", "project.delete", "project.create"]);
    const gPm = await mkRole("G_PM", "GLOBAL", ["project.view", "project.edit", "project.scope.all"]);
    const gEditNoScope = await mkRole("G_EDIT_NOSCOPE", "GLOBAL", ["project.view", "project.edit"]);

    const ownerEditor = await mkUser("ownerEditor", gNone.id); await member(ownerEditor.id, OWN.id, dEditor.id);
    const ownerAdmin = await mkUser("ownerAdmin", gNone.id); await member(ownerAdmin.id, OWN.id, dFull.id);
    const implEditor = await mkUser("implEditor", gNone.id); await member(implEditor.id, IMPL1.id, dEditor.id);
    const implEditorCo = await mkUser("implEditorCo", gNone.id); await member(implEditorCo.id, IMPL2.id, dEditor.id);
    const multi = await mkUser("multi", gNone.id); await member(multi.id, IMPL1.id, dViewer.id); await member(multi.id, IMPL2.id, dEditor.id);
    const implBoth = await mkUser("implBoth", gNone.id); await member(implBoth.id, IMPL1.id, dEditor.id); await member(implBoth.id, IMPL2.id, dEditor.id);
    const implViewer = await mkUser("implViewer", gNone.id); await member(implViewer.id, IMPL1.id, dViewer.id);
    const editNoView = await mkUser("editNoView", gNone.id); await member(editNoView.id, IMPL1.id, dEditNoView.id);
    const unrelEditor = await mkUser("unrelEditor", gNone.id); await member(unrelEditor.id, UNREL.id, dEditor.id);
    const implMover = await mkUser("implMover", gNone.id); await member(implMover.id, IMPL1.id, dFull.id); await member(implMover.id, UNREL.id, dFull.id);
    const ownerMover = await mkUser("ownerMover", gNone.id); await member(ownerMover.id, OWN.id, dFull.id); await member(ownerMover.id, UNREL.id, dFull.id);
    const ownerPerson = await mkUser("ownerPerson", gNone.id);
    const respPerson = await mkUser("respPerson", gNone.id);
    const owner2 = await mkUser("owner2", gNone.id);
    const resp2 = await mkUser("resp2", gNone.id);
    const admin = await mkUser("admin", null, Role.ADMIN);
    const director = await mkUser("director", null, Role.DIRECTOR);
    const globalPm = await mkUser("globalPm", gPm.id);
    const globalNoScope = await mkUser("globalNoScope", gEditNoScope.id);
    const expense = await prisma.projectExpenseType.create({ data: { name: `${T} Expense`, isActive: true } });
    ids.expenseTypes.push(expense.id);

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: ownerPerson.id, approverId: ownerAdmin.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const mkProject = async (title: string, departmentId: string | null, workspaces: (string | { departmentId: string; subDepartmentId: string | null })[], extra: Record<string, unknown> = {}) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId, ownerId: ownerPerson.id, owners: { connect: [{ id: ownerPerson.id }] }, status: ProjectStatus.PLANNING, ...extra } as any }, { workspaces });
      ids.projects.push(p.id);
      return p;
    };
    // P: belongs to OWN (Sub-department O1), implemented by IMPL1 (sub I1, Co X) + IMPL2 (Co Y); request-origin (Owners / Expense Type editable).
    const P = await mkProject("P", OWN.id, [{ departmentId: IMPL1.id, subDepartmentId: subI1.id }, { departmentId: IMPL2.id, subDepartmentId: null }], { subDepartmentId: subO1.id, projectRequestId: request.id, responsiblePeople: { connect: [{ id: respPerson.id }] } });
    // PO: an unrelated Project of the SAME owning Department.
    const PO = await mkProject("PO", OWN.id, [OWN.id]);
    // PDL: historical Department-less Project implemented by IMPL1.
    const PDL = await mkProject("PDL", null, [IMPL1.id]);
    const refP = { id: P.id, departmentId: OWN.id, projectRequestId: request.id, workspaceIds: [IMPL1.id, IMPL2.id] };
    const unchangedProtected = { departmentId: OWN.id, subDepartmentId: subO1.id, implementationWorkspaces: [{ departmentId: IMPL1.id, subDepartmentId: subI1.id }, { departmentId: IMPL2.id, subDepartmentId: null }] };
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    console.log("\nH — shared helper...\n");
    check("H1 implementing editor: canEditProject true", await canEditProject(actor(implEditor), refP));
    check("H2 …but canManageProjectDepartments false (protected operations stay owning-only)", !(await canManageProjectDepartments(actor(implEditor), refP)));
    check("H3 owning-only canEditProjectFields unchanged for the implementing editor (notes / attachments / related links / mentions keep their rule)", !(await canEditProjectFields(actor(implEditor), refP)));
    check("H4 owning editor: canEditProject AND canManageProjectDepartments", (await canEditProject(actor(ownerEditor), refP)) && (await canManageProjectDepartments(actor(ownerEditor), refP)));

    console.log("\nE — positive editing...\n");
    let r = await patch(ownerEditor, P.id, { title: `${T} P owner-renamed` });
    check("E1 owning Department editor keeps editing rights -> 200", r.status === 200 && (await load(P.id)).title === `${T} P owner-renamed`, JSON.stringify(r.body).slice(0, 200));
    r = await patch(implEditor, P.id, { title: `${T} P impl-renamed`, description: "edited through Implemented by" });
    check("E2 implementing Department editor (IMPL1, same Company, no membership in OWN) -> 200", r.status === 200 && (await load(P.id)).title === `${T} P impl-renamed`, JSON.stringify(r.body).slice(0, 200));
    r = await patch(implEditorCo, P.id, { title: `${T} P co-renamed` });
    check("E3 cross-Company implementing editor (IMPL2, Co Y) -> 200", r.status === 200 && (await load(P.id)).title === `${T} P co-renamed`, JSON.stringify(r.body).slice(0, 200));
    r = await patch(multi, P.id, { title: `${T} P multi-renamed` });
    check("E4 project.edit in ONE of several Implemented by Departments (IMPL2; only view in IMPL1) -> 200", r.status === 200 && (await load(P.id)).title === `${T} P multi-renamed`, JSON.stringify(r.body).slice(0, 200));

    r = await patch(implEditor, P.id, {
      ...unchangedProtected,
      title: `${T} P full`,
      description: "all approved fields",
      status: "IN_PROGRESS",
      priority: 3,
      startDate: "2027-02-01",
      endDate: "2027-02-26",
      actualTotalDaysOverride: 7,
      successTarget: "target edited",
      isGoal: true,
      ownerIds: [owner2.id],
      responsiblePeopleIds: [resp2.id],
      expectedStartDate: "2027-01-04",
      expectedFinishDate: "2027-03-31",
      expectedTotalInitialDaysOverride: 40,
      expenseTypeId: expense.id,
      external: true,
    });
    const full = await load(P.id);
    check("E5 every approved field (General, Status, Owners, Responsible People, Timeline, Financial) in one full-snapshot save that re-sends UNCHANGED protected values -> 200", r.status === 200, JSON.stringify(r.body).slice(0, 300));
    check("E5b …General Information + Status persisted", full.title === `${T} P full` && full.description === "all approved fields" && full.status === ProjectStatus.IN_PROGRESS && full.priority === 3 && full.successTarget === "target edited" && full.isGoal === true);
    check("E5c …Owners + Responsible People persisted", full.owners.map((o) => o.id).join() === owner2.id && full.ownerId === owner2.id && full.responsiblePeople.map((p) => p.id).join() === resp2.id);
    check("E5d …Timeline persisted (actual + expected, overrides)", full.startDate?.toISOString().slice(0, 10) === "2027-02-01" && full.endDate?.toISOString().slice(0, 10) === "2027-02-26" && full.actualTotalDays === 7 && full.actualTotalDaysOverridden && full.expectedStartDate?.toISOString().slice(0, 10) === "2027-01-04" && full.expectedTotalInitialDays === 40);
    check("E5e …Financial Information persisted (Expense Type, External)", full.expenseTypeId === expense.id && full.external === true);
    check("E5f …protected associations untouched (Belongs to OWN / O1, Implemented by IMPL1(I1) + IMPL2)", full.departmentId === OWN.id && full.subDepartmentId === subO1.id && (await wsIds(P.id)) === [IMPL1.id, IMPL2.id].sort().join(",") && full.implementationWorkspaces.find((w) => w.departmentId === IMPL1.id)?.subDepartmentId === subI1.id);
    r = await patch(implEditor, P.id, { title: `${T} P full`, status: "PLANNING" });
    check("E6 Project Status control (status-only PATCH, as the quick-status dropdown sends) -> 200", r.status === 200 && (await load(P.id)).status === ProjectStatus.PLANNING, JSON.stringify(r.body).slice(0, 200));
    r = await patch(implEditor, P.id, { title: "should not save", expectedStartDate: "2027-05-01", expectedFinishDate: "2027-04-01" });
    check("E7 existing field validation still applies to implementing editors (Expected Finish before Start -> 400 invalid_expected_dates, nothing saved)", r.status === 400 && r.body.code === "invalid_expected_dates" && (await load(P.id)).title === `${T} P full`, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);

    let g = await get(implEditor, P.id);
    check("E8 GET flags for the implementing editor: viewerCanEditProject true, viewerCanManageProjectDepartments false, no transfer / Implemented by picker data", g.status === 200 && g.body.viewerCanEditProject === true && g.body.viewerCanManageProjectDepartments === false && g.body.workspaceTransfer === null && Array.isArray(g.body.implementationOptions) && g.body.implementationOptions.length === 0);
    g = await get(ownerEditor, P.id);
    check("E9 GET flags for the owning editor: both true, picker data present", g.status === 200 && g.body.viewerCanEditProject === true && g.body.viewerCanManageProjectDepartments === true && g.body.workspaceTransfer !== null && g.body.implementationOptions.length > 0);

    console.log("\nG — ADMIN / DIRECTOR / global behaviour unchanged...\n");
    for (const [label, u] of [["ADMIN", admin], ["DIRECTOR", director], ["global PM (project.edit + project.scope.all)", globalPm], ["global project.edit WITHOUT scope, no membership", globalNoScope]] as const) {
      const before = await projectPermAt(actor(u), OWN.id, "project.edit");
      const nowEdit = await canEditProject(actor(u), refP);
      const nowManage = await canManageProjectDepartments(actor(u), refP);
      r = await patch(u, P.id, { successTarget: `by ${label}` });
      check(`G ${label}: edit (${before}) and protected-operation (${before}) authority identical to the previous owning-Department rule; PATCH -> ${before ? 200 : 403}`, nowEdit === before && nowManage === before && r.status === (before ? 200 : 403), `${nowEdit}/${nowManage}/${r.status}`);
    }

    console.log("\nN — negative cases...\n");
    const titleNow = (await load(P.id)).title;
    r = await patch(implViewer, P.id, { title: "hijack" });
    check("N1 Implemented by membership WITHOUT project.edit -> 403, unchanged", r.status === 403 && (await load(P.id)).title === titleNow);
    r = await patch(unrelEditor, P.id, { title: "hijack" });
    check("N2 project.edit in an unrelated Department -> 403, unchanged", r.status === 403 && (await load(P.id)).title === titleNow);
    r = await patch(editNoView, P.id, { title: "hijack" });
    check("N3 project.edit in an Implemented by Department but NO record access (no project.view anywhere relevant) -> 403", r.status === 403 && !(await canEditProject(actor(editNoView), refP)) && (await load(P.id)).title === titleNow);
    check("N4a the request-origin Owner (owner2, set in E5) can READ the Project…", await hasProjectReadAccess(owner2.id, owner2.role, owner2.customRoleId, { id: P.id, departmentId: OWN.id, projectRequestId: request.id }));
    r = await patch(owner2, P.id, { title: "hijack" });
    const rResp = await patch(resp2, P.id, { title: "hijack" });
    check("N4b …but Owner / Responsible People status alone grants no edit -> 403 for both", r.status === 403 && rResp.status === 403 && (await load(P.id)).title === titleNow);
    r = await patch(implEditor, PO.id, { title: "hijack" });
    g = await get(implEditor, PO.id);
    check("N5 implementing editor gains nothing on an unrelated Project of the same owning Department (PATCH 403, GET 403)", r.status === 403 && g.status === 403 && (await load(PO.id)).title === `${T} PO`);

    console.log("\nX — protected operations, forged and mixed payloads...\n");
    const snap = async () => { const p = await load(P.id); return JSON.stringify({ t: p.title, d: p.departmentId, s: p.subDepartmentId, ws: p.implementationWorkspaces.map((w) => `${w.departmentId}:${w.subDepartmentId}`).sort(), st: p.successTarget }); };
    const s0 = await snap();
    r = await patch(implMover, P.id, { departmentId: UNREL.id });
    check("X1 implementing editor (even with project.create in the destination) cannot change Department Belongs to -> 403", r.status === 403 && (await snap()) === s0, `${r.status} ${r.body.code}`);
    r = await patch(implEditor, P.id, { subDepartmentId: subO2.id });
    check("X2 implementing editor cannot change the Belongs to Sub-department -> 403 forbidden_protected_field", r.status === 403 && r.body.code === "forbidden_protected_field" && (await snap()) === s0);
    r = await patch(implEditor, P.id, { implementationWorkspaces: [...unchangedProtected.implementationWorkspaces, { departmentId: OWN.id, subDepartmentId: null }] });
    const rRemove = await patch(implEditor, P.id, { implementationWorkspaces: [{ departmentId: IMPL1.id, subDepartmentId: subI1.id }] });
    const rSub = await patch(implEditor, P.id, { implementationWorkspaces: [{ departmentId: IMPL1.id, subDepartmentId: null }, { departmentId: IMPL2.id, subDepartmentId: null }] });
    check("X3 implementing editor cannot add / remove / re-sub-department Implemented by -> 403 forbidden_protected_field ×3", [r, rRemove, rSub].every((x) => x.status === 403 && x.body.code === "forbidden_protected_field") && (await snap()) === s0, [r, rRemove, rSub].map((x) => `${x.status}/${x.body.code}`).join(" "));
    r = await del(implEditor, P.id);
    check("X4 implementing editor cannot delete the Project -> 403, still exists", r.status === 403 && !!(await prisma.project.findUnique({ where: { id: P.id } })));
    r = await patch(implEditor, P.id, { successTarget: "mixed-1", implementationWorkspaces: [...unchangedProtected.implementationWorkspaces, { departmentId: UNREL.id, subDepartmentId: null }] });
    const rMix2 = await patch(implEditor, P.id, { successTarget: "mixed-2", departmentId: IMPL1.id });
    const rMix3 = await patch(implEditor, P.id, { successTarget: "mixed-3", subDepartmentId: subO2.id });
    check("X5 mixed allowed + protected changes are rejected atomically (nothing applied, incl. the allowed field) ×3", r.status === 403 && rMix2.status === 403 && rMix3.status === 403 && (await snap()) === s0, [r, rMix2, rMix3].map((x) => x.status).join(" "));
    r = await patch(unrelEditor, P.id, { title: "own dept", implementationWorkspaces: [...unchangedProtected.implementationWorkspaces, { departmentId: UNREL.id, subDepartmentId: null }] });
    const rOwn2 = await patch(unrelEditor, P.id, { title: "own dept", departmentId: UNREL.id });
    const rOwn3 = await patch(unrelEditor, P.id, { implementationWorkspaces: [...unchangedProtected.implementationWorkspaces, { departmentId: UNREL.id, subDepartmentId: null }] });
    check("X6 an unauthorized user cannot gain access by putting their own Department in the payload (as Implemented by or Belongs to) -> 403 ×3", r.status === 403 && rOwn2.status === 403 && rOwn3.status === 403 && (await snap()) === s0, [r, rOwn2, rOwn3].map((x) => x.status).join(" "));
    check("X7 the decision used the PERSISTED associations: a payload naming IMPL1 / OWN never authorizes the unrelated editor", !(await canEditProject(actor(unrelEditor), refP)));

    console.log("\nR — removing the implementing Department revokes the path...\n");
    r = await patch(ownerAdmin, P.id, { implementationWorkspaces: [{ departmentId: IMPL2.id, subDepartmentId: null }] });
    check("R1 owning-Department editor removes IMPL1 from Implemented by -> 200", r.status === 200 && (await wsIds(P.id)) === IMPL2.id, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    r = await patch(implEditor, P.id, { successTarget: "after removal" });
    check("R2 the IMPL1-only editor loses editing rights -> 403", r.status === 403 && !(await canEditProject(actor(implEditor), { ...refP, workspaceIds: [IMPL2.id] })));
    r = await patch(implBoth, P.id, { successTarget: "still via IMPL2" });
    check("R3 an editor with another valid path (IMPL2) keeps editing -> 200", r.status === 200 && (await load(P.id)).successTarget === "still via IMPL2");

    console.log("\nD — historical Department-less Project...\n");
    const refDL = { id: PDL.id, departmentId: null, projectRequestId: null, workspaceIds: [IMPL1.id] };
    r = await patch(implEditor, PDL.id, { title: `${T} PDL edited` });
    check("D1 Department-less Project implemented by IMPL1: the IMPL1 editor can edit normal fields (the rule applies via Implemented by) -> 200", r.status === 200 && (await canEditProject(actor(implEditor), refDL)), `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    check("D2 …but has no protected-operation authority (no owning Department to hold it in)", !(await canManageProjectDepartments(actor(implEditor), refDL)) && !(await canEditProjectFields(actor(implEditor), refDL)));
    r = await patch(implEditor, PDL.id, { implementationWorkspaces: [{ departmentId: IMPL1.id, subDepartmentId: null }, { departmentId: UNREL.id, subDepartmentId: null }] });
    check("D3 …and cannot change its Implemented by -> 403", r.status === 403 && (await wsIds(PDL.id)) === IMPL1.id);

    console.log("\nS — scope limits...\n");
    as(implBoth);
    const note = await notesRoute.POST(new NextRequest(`http://localhost/api/projects/${P.id}/notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "note" }) }), ctx(P.id));
    // Collaboration round: Notes follow canEditProject, so an implementing editor may add one
    // (full collaboration coverage lives in test-project-collaboration-implemented-by).
    check("S1 notes follow canEditProject (implementing editor -> 201, authored by the session user)", note.status === 201 && (await prisma.projectNote.findFirst({ where: { projectId: P.id, body: "note" } }))?.authorId === implBoth.id);
    check("S2 no membership was created by any of the edits", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
    const caps = await getProjectEditCapabilities(actor(implBoth), P.id);
    check("S3 capability helper agrees with the route (edit true, manage false)", caps.canEdit && !caps.canManageDepartments);
    r = await patch(ownerMover, PO.id, { departmentId: UNREL.id });
    check("S4 reassignment unchanged: owning editor with project.create in the destination moves PO -> 200", r.status === 200 && (await load(PO.id)).departmentId === UNREL.id, `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    r = await patch(ownerEditor, P.id, { departmentId: UNREL.id });
    check("S5 reassignment destination rule unchanged: owning editor WITHOUT project.create in the destination -> 403 forbidden_destination", r.status === 403 && r.body.code === "forbidden_destination" && (await load(P.id)).departmentId === OWN.id, `${r.status} ${r.body.code}`);
    const PD = await mkProject("PD", OWN.id, [IMPL1.id]);
    r = await del(implMover, PD.id);
    const rDel = await del(ownerAdmin, PD.id);
    check("S6 delete unchanged: implementing editor with project.delete in IMPL1 refused (403); project.delete in the owning Department deletes (204)", r.status === 403 && rDel.status === 204 && !(await prisma.project.findUnique({ where: { id: PD.id } })), `${r.status}/${rDel.status}`);
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["project notes", () => prisma.projectNote.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["expense types", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: ids.expenseTypes } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.error(`Cleanup step "${label}" failed:`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    const left = await prisma.department.count({ where: { id: { in: ids.depts } } }) + await prisma.user.count({ where: { id: { in: ids.users } } }) + await prisma.project.count({ where: { id: { in: ids.projects } } });
    check("Cleanup: no fixture Department / user / Project left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
