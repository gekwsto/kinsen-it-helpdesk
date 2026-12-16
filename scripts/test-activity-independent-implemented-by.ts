/**
 * Independent Activity "Implemented by" — acceptance coverage through the
 * REAL API routes, services, server page and database triggers (local
 * database only; synthetic fixtures across two Companies, removed afterwards).
 *
 *  0. Options: every ACTIVE Department of every Company ("Department ·
 *     Company"), inactive excluded — the New Activity page passes exactly
 *     that list, independent of the creator's memberships.
 *  1. Create standalone: activity.create where it belongs (B) only; any
 *     active Department of any Company; nothing granted in them.
 *  2. Edit standalone: activity.edit@B changes Implemented by (no rights in
 *     the implementing Departments); a Workspace-only editor can't; existing
 *     inactive associations preserved, new inactive ones refused;
 *     sub-department ownership still validated.
 *  3. Create Project-linked: Departments absent from the parent Project are
 *     allowed; the parent Project is never modified;
 *     Project-linked rule (owner-approved): Project access + activity.create
 *     in any authorized scope; no Project access → refused.
 *  4. Edit Project-linked: add/remove Departments absent from the Project;
 *     Project unchanged; unauthorized refused; moving into a Project of
 *     another Department needs activity.create there.
 *  5. ADMIN / DIRECTOR global semantics preserved.
 *  6. Resource Planning follows the Activity's own Workspaces.
 *  7. Activity Gantt (real page) follows the Activity's own Workspaces:
 *     includes an Activity implemented by a Department absent from its
 *     Project; the Project's Workspace alone does not include it.
 *  8. Moving to another Department's Project needs BOTH activity.edit on the
 *     source Activity AND activity.create in the destination Department.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-activity-independent-implemented-by.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });

const RUN_ID = Date.now();
type El = { type?: unknown; props?: Record<string, any> } | null | undefined;
function findAll(node: unknown, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
  const n = node as El;
  if (pred(n)) out.push(n);
  if (n?.props?.children) findAll(n.props.children, pred, out);
  return out;
}

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment, listActiveDepartmentPickerOptions } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const projectsPOST = (await import("@/app/api/projects/route")).POST;
  const activitiesPOST = (await import("@/app/api/activities/route")).POST;
  const activityRoute = await import("@/app/api/activities/[id]/route");
  const { default: NewActivityPage } = await import("@/app/(main)/activities/new/page");
  const { default: ActivityGanttPage } = await import("@/app/(main)/activities/gantt/page");
  const { GanttChart } = await import("@/components/gantt/gantt-chart");
  const { ActivityNewForm } = await import("@/components/activities/activity-new-form");
  const { buildResourcePlanningActivityWhere } = await import("@/lib/services/resource-planning-service");
  const { resolveDepartmentForCreate } = await import("@/lib/services/department-scope-service");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], taskTypes: [] as string[], taskSubTypes: [] as string[] };
  const req = (body?: unknown, method = "POST") => new NextRequest("http://localhost/x", { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const ws = (...d: string[]) => d.map((departmentId) => ({ departmentId }));
  const mkUser = async (tag: string, role: any = Role.USER) => {
    const u = await prisma.user.create({ data: { email: `aib-${tag}-${RUN_ID}@kinsen.gr`, name: `AIB ${tag} ${RUN_ID}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return u;
  };
  const grant = (userId: string, departmentId: string, role: any) => membershipFixture.create({ data: { userId, departmentId, role, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const projectWs = async (projectId: string) => JSON.stringify((await prisma.projectImplementationWorkspace.findMany({ where: { projectId }, select: { departmentId: true, subDepartmentId: true }, orderBy: { departmentId: "asc" } })));
  const activityWs = async (activityId: string) => (await prisma.activityImplementationWorkspace.findMany({ where: { activityId }, select: { departmentId: true }, orderBy: { departmentId: "asc" } })).map((w) => w.departmentId);
  const sorted = (...d: string[]) => [...d].sort();
  const created = async (res: Response) => { const body = await res.json(); if (res.status === 201 && body.id) ids.activities.push(body.id); return { status: res.status, body }; };

  try {
    const coA = await prisma.company.create({ data: { name: `AIB Co A ${RUN_ID}`, normalizedName: normalizeCompanyName(`AIB Co A ${RUN_ID}`) } });
    const coB = await prisma.company.create({ data: { name: `AIB Co B ${RUN_ID}`, normalizedName: normalizeCompanyName(`AIB Co B ${RUN_ID}`) } });
    ids.companies.push(coA.id, coB.id);
    const B = await createDepartment({ name: `AIB Business ${RUN_ID}`, slug: `aib-b-${RUN_ID}`, companyId: coA.id });
    const X = await createDepartment({ name: `AIB Impl X ${RUN_ID}`, slug: `aib-x-${RUN_ID}`, companyId: coB.id });
    const Y = await createDepartment({ name: `AIB Impl Y ${RUN_ID}`, slug: `aib-y-${RUN_ID}`, companyId: coB.id });
    const Z = await createDepartment({ name: `AIB Inactive Z ${RUN_ID}`, slug: `aib-z-${RUN_ID}`, companyId: coA.id });
    const W = await createDepartment({ name: `AIB Other W ${RUN_ID}`, slug: `aib-w-${RUN_ID}`, companyId: coA.id });
    ids.depts.push(B.id, X.id, Y.id, Z.id, W.id);
    await prisma.department.update({ where: { id: Z.id }, data: { isActive: false } });
    const xSub = await prisma.subDepartment.create({ data: { name: `AIB X Sub ${RUN_ID}`, departmentId: X.id } });
    const taskType = await prisma.taskType.create({ data: { name: `AIB TaskType ${RUN_ID}` } });
    const taskSubType = await prisma.taskSubType.create({ data: { name: `AIB TaskSubType ${RUN_ID}`, cost: 100 } });
    ids.taskTypes.push(taskType.id); ids.taskSubTypes.push(taskSubType.id);
    const T = { taskTypeId: taskType.id, taskSubTypeId: taskSubType.id };

    const admin = await mkUser("admin", Role.ADMIN);
    const director = await mkUser("director", Role.DIRECTOR);
    const pmB = await mkUser("pm-b"); await grant(pmB.id, B.id, DepartmentRole.PROJECT_MANAGER);
    const pmX = await mkUser("pm-x"); await grant(pmX.id, X.id, DepartmentRole.PROJECT_MANAGER);
    const viewerB = await mkUser("viewer-b"); await grant(viewerB.id, B.id, DepartmentRole.VIEWER);

    // ═══ 0. Options ═══
    console.log("\n=== 0. Implemented by options ===\n");
    const opts = await listActiveDepartmentPickerOptions();
    const optOf = (id: string) => opts.find((o) => o.id === id);
    check("0a. every active Department of every Company is an option, labelled with its Company", optOf(B.id)?.companyName === coA.name && optOf(X.id)?.companyName === coB.name && optOf(Y.id)?.companyName === coB.name && !!optOf(W.id));
    check("0b. an inactive Department is not offered", !optOf(Z.id));
    as(pmB);
    const page = await NewActivityPage({ searchParams: Promise.resolve({}) } as any);
    const formProps = findAll(page, (n) => n?.type === ActivityNewForm)[0]?.props;
    const implIds = (formProps?.implementationOptions ?? []).map((o: { id: string }) => o.id);
    check("0c. New Activity page: Implemented by options = all active Departments (pmB is a member of B only)", JSON.stringify(sorted(...implIds)) === JSON.stringify(sorted(...opts.map((o) => o.id))), `${implIds.length} vs ${opts.length}`);
    const belongsIds = (formProps?.belongsToOptions ?? []).map((o: { id: string }) => o.id);
    check("0d. Belongs to options unchanged: every active Department (POST still authorizes the chosen one); inactive excluded", [B.id, X.id, Y.id, W.id].every((id) => belongsIds.includes(id)) && !belongsIds.includes(Z.id));

    // ═══ 1. Create standalone ═══
    console.log("\n=== 1. Create standalone ===\n");
    as(pmB);
    const s1 = await created(await activitiesPOST(req({ ...T, title: `AIB S1 ${RUN_ID}`, departmentId: B.id, implementationWorkspaces: ws(X.id, Y.id) })));
    check("1a. activity.create@B only, implemented by X + Y of another Company → 201", s1.status === 201, `${s1.status} ${JSON.stringify(s1.body)}`);
    const s1Id: string = s1.body.id;
    check("1b. exactly the selected Workspaces are stored", JSON.stringify(await activityWs(s1Id)) === JSON.stringify(sorted(X.id, Y.id)));
    check("1c. the assignment granted pmB nothing in X or Y (no activity.create there)", "denied" in (await resolveDepartmentForCreate(pmB.id, Role.USER, X.id, "activity.create")) && "denied" in (await resolveDepartmentForCreate(pmB.id, Role.USER, Y.id, "activity.create")));
    as(pmX);
    const s1x = await created(await activitiesPOST(req({ ...T, title: `AIB S1x ${RUN_ID}`, departmentId: B.id, implementationWorkspaces: ws(X.id) })));
    // Owner-approved (Department management round): activity.create held anywhere lets the creator choose any active Belongs to.
    check("1d. activity.create only in the implementing X, Belongs to B → 201 (any active Belongs to), persisted B", s1x.status === 201 && s1x.body?.departmentId === B.id, String(s1x.status));
    as(viewerB);
    const s1v = await created(await activitiesPOST(req({ ...T, title: `AIB S1v ${RUN_ID}`, departmentId: B.id, implementationWorkspaces: ws(X.id) })));
    check("1e. viewer in B (no activity.create) → refused (403)", s1v.status === 403, String(s1v.status));
    as(pmB);
    const s1z = await created(await activitiesPOST(req({ ...T, title: `AIB S1z ${RUN_ID}`, departmentId: B.id, implementationWorkspaces: ws(Z.id) })));
    check("1f. an inactive Department can't be selected on creation (400)", s1z.status === 400, String(s1z.status));

    // ═══ 2. Edit standalone ═══
    console.log("\n=== 2. Edit standalone ===\n");
    as(pmB);
    let r = await activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id, subDepartmentId: xSub.id }, { departmentId: W.id }] }, "PATCH"), ctx(s1Id));
    check("2a. activity.edit@B replaces Y with W and sets X's sub-department → 200", r.status === 200, String(r.status));
    check("2b. ...stored", JSON.stringify(await activityWs(s1Id)) === JSON.stringify(sorted(X.id, W.id)) && (await prisma.activityImplementationWorkspace.findUnique({ where: { activityId_departmentId: { activityId: s1Id, departmentId: X.id } } }))?.subDepartmentId === xSub.id);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: W.id, subDepartmentId: xSub.id }] }, "PATCH"), ctx(s1Id));
    check("2c. a sub-department of another Department is still refused (400)", r.status === 400, String(r.status));
    as(pmX);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id) }, "PATCH"), ctx(s1Id));
    check("2d. activity.edit only in the implementing X → changing Implemented by refused (403)", r.status === 403, String(r.status));
    check("2e. ...but the implementing editor's operational edit still works (200)", (await activityRoute.PATCH(req({ title: `AIB S1 renamed ${RUN_ID}` }, "PATCH"), ctx(s1Id))).status === 200);
    // The Belongs-to editor (pmB: activity.edit@B, no rights in X/W) of an
    // Activity implemented only by other Departments can still save the edit
    // form, which re-sends the UNCHANGED cost drivers; a real cost-driver
    // change still needs activity.edit in an implementing Department.
    as(pmB);
    r = await activityRoute.PATCH(req({ title: `AIB S1 r2 ${RUN_ID}`, taskTypeId: taskType.id, taskSubTypeId: taskSubType.id }, "PATCH"), ctx(s1Id));
    check("2e2. Belongs-to editor saves with UNCHANGED cost drivers re-sent (edit form) → 200", r.status === 200, `${r.status} ${r.status === 200 ? "" : await r.clone().text()}`);
    const taskType2 = await prisma.taskType.create({ data: { name: `AIB TaskType2 ${RUN_ID}` } });
    ids.taskTypes.push(taskType2.id);
    r = await activityRoute.PATCH(req({ taskTypeId: taskType2.id }, "PATCH"), ctx(s1Id));
    check("2e3. ...but a real cost-driver change (Task Type) without activity.edit in an implementing Department → 403", r.status === 403, String(r.status));
    // Existing inactive association preserved; no new inactive association.
    await prisma.department.update({ where: { id: W.id }, data: { isActive: false } });
    as(pmB);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: [{ departmentId: X.id, subDepartmentId: xSub.id }, { departmentId: W.id }, { departmentId: Y.id }] }, "PATCH"), ctx(s1Id));
    check("2f. keeping an existing (now inactive) Workspace while adding Y → 200", r.status === 200, String(r.status));
    check("2g. ...the inactive association is preserved", (await activityWs(s1Id)).includes(W.id));
    r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id, W.id, Y.id, Z.id) }, "PATCH"), ctx(s1Id));
    check("2h. newly adding an inactive Department → 400", r.status === 400, String(r.status));
    await prisma.department.update({ where: { id: W.id }, data: { isActive: true } });

    // ═══ 3. Create Project-linked ═══
    console.log("\n=== 3. Create Project-linked ===\n");
    as(admin, Role.ADMIN);
    const pRes = await projectsPOST(req({ title: `AIB Project ${RUN_ID}`, departmentId: B.id, ownerIds: [pmB.id], implementationWorkspaces: ws(B.id) }));
    const projectId: string = (await pRes.json()).id;
    ids.projects.push(projectId);
    check("3a. fixture Project (Belongs to B, implemented by B only) → 201", pRes.status === 201, String(pRes.status));
    const projBefore = await projectWs(projectId);
    as(pmB);
    const p1 = await created(await activitiesPOST(req({ ...T, title: `AIB P1 ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id) })));
    check("3b. Project-linked Activity implemented by X (another Company, absent from the Project) → 201", p1.status === 201, `${p1.status} ${JSON.stringify(p1.body)}`);
    const p1Id: string = p1.body.id;
    check("3c. ...inherits Belongs to B; Workspaces exactly X", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: p1Id } })).departmentId === B.id && JSON.stringify(await activityWs(p1Id)) === JSON.stringify([X.id]));
    check("3d. ...the parent Project is unchanged (not extended with X)", (await projectWs(projectId)) === projBefore, await projectWs(projectId));
    as(pmX);
    const p1x = await created(await activitiesPOST(req({ ...T, title: `AIB P1x ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id) })));
    // Owner-approved relaxation: activity.create@B is no longer required, but
    // Project access still is. pmX has no access to this Project (Belongs to B,
    // not implemented by X, no audience) → denied for lack of Project access.
    check("3e. activity.create only in X and NO access to the Project (B) → 403 forbidden_project", p1x.status === 403 && p1x.body.code === "forbidden_project", `${p1x.status} ${JSON.stringify(p1x.body)}`);
    as(viewerB);
    const p1v = await created(await activitiesPOST(req({ ...T, title: `AIB P1v ${RUN_ID}`, projectId, implementationWorkspaces: ws(B.id) })));
    check("3f. viewer in B → 403", p1v.status === 403, String(p1v.status));

    // ═══ 4. Edit Project-linked ═══
    console.log("\n=== 4. Edit Project-linked ===\n");
    as(pmB);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id, Y.id, W.id) }, "PATCH"), ctx(p1Id));
    check("4a. activity.edit@B adds Y and W (absent from the Project) → 200", r.status === 200, String(r.status));
    check("4b. ...stored; parent Project unchanged", JSON.stringify(await activityWs(p1Id)) === JSON.stringify(sorted(X.id, Y.id, W.id)) && (await projectWs(projectId)) === projBefore);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(Y.id) }, "PATCH"), ctx(p1Id));
    check("4c. removing X and W → 200; Project still unchanged", r.status === 200 && JSON.stringify(await activityWs(p1Id)) === JSON.stringify([Y.id]) && (await projectWs(projectId)) === projBefore, String(r.status));
    as(pmX);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id) }, "PATCH"), ctx(p1Id));
    check("4d. no activity.edit@B → changing Implemented by refused (403)", r.status === 403, String(r.status));
    as(viewerB);
    r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(X.id) }, "PATCH"), ctx(p1Id));
    check("4e. viewer in B → refused (403)", r.status === 403, String(r.status));
    check("4f. ...Activity Workspaces untouched by the refused edits", JSON.stringify(await activityWs(p1Id)) === JSON.stringify([Y.id]));
    // Linking a standalone Activity to a Project: Workspaces kept, Project untouched.
    as(pmB);
    r = await activityRoute.PATCH(req({ projectId }, "PATCH"), ctx(s1Id));
    check("4g. linking the standalone Activity (X, W, Y) to the Project (B only) → 200", r.status === 200, String(r.status));
    check("4h. ...its Workspaces are kept and the Project is unchanged", (await activityWs(s1Id)).length === 3 && (await projectWs(projectId)) === projBefore);
    // Moving into a Project of ANOTHER Department needs activity.create there.
    as(admin, Role.ADMIN);
    const p2Res = await projectsPOST(req({ title: `AIB Project Y ${RUN_ID}`, departmentId: Y.id, ownerIds: [admin.id], implementationWorkspaces: ws(Y.id) }));
    const projectY: string = (await p2Res.json()).id;
    ids.projects.push(projectY);
    as(pmB);
    r = await activityRoute.PATCH(req({ projectId: projectY }, "PATCH"), ctx(p1Id));
    check("4i. moving into a Project of Department Y without activity.create@Y → 403 forbidden_department", r.status === 403 && (await r.json()).code === "forbidden_department", String(r.status));
    check("4j. ...Activity still in the original Project", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: p1Id } })).projectId === projectId);

    // ═══ 5. ADMIN / DIRECTOR ═══
    console.log("\n=== 5. ADMIN / DIRECTOR ===\n");
    as(director, Role.DIRECTOR);
    const d1 = await created(await activitiesPOST(req({ ...T, title: `AIB D1 ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id, W.id) })));
    check("5a. DIRECTOR (no memberships) creates a Project-linked Activity implemented by Departments absent from the Project → 201", d1.status === 201, `${d1.status} ${JSON.stringify(d1.body)}`);
    if (d1.status === 201) {
      // DIRECTOR's built-in role holds activity.create but NOT activity.edit:
      // Implemented by changes follow activity.edit exactly like every other edit.
      r = await activityRoute.PATCH(req({ implementationWorkspaces: ws(Y.id) }, "PATCH"), ctx(d1.body.id));
      const rTitle = await activityRoute.PATCH(req({ title: `AIB D1 renamed ${RUN_ID}` }, "PATCH"), ctx(d1.body.id));
      check("5b. DIRECTOR (no activity.edit) can't change Implemented by — 403, same as any other edit", r.status === 403 && rTitle.status === 403, `${r.status}/${rTitle.status}`);
    }
    as(admin, Role.ADMIN);
    r = await activityRoute.PATCH(req({ projectId: projectY }, "PATCH"), ctx(p1Id));
    check("5c. ADMIN moves the Activity into the Y Project → 200; Workspaces kept; neither Project modified", r.status === 200 && JSON.stringify(await activityWs(p1Id)) === JSON.stringify([Y.id]) && (await projectWs(projectId)) === projBefore && JSON.parse(await projectWs(projectY)).length === 1, String(r.status));
    check("5d. the whole run never modified the parent Project's Workspaces", (await projectWs(projectId)) === projBefore);

    // ═══ 6. Resource Planning ═══
    console.log("\n=== 6. Resource Planning ===\n");
    const rp = async (departmentId: string) => (await prisma.projectActivity.findMany({ where: { AND: [await buildResourcePlanningActivityWhere({ departmentId }), { id: { in: [s1Id, p1Id] } }] }, select: { id: true } })).map((a) => a.id);
    check("6a. RP board X lists the Activity implemented by X (its Project is not implemented by X)", (await rp(X.id)).includes(s1Id));
    check("6b. RP board Y lists the moved Activity implemented by Y", (await rp(Y.id)).includes(p1Id));
    check("6c. RP board B (Belongs to / the Project's Workspace, not an implementer) lists neither", (await rp(B.id)).length === 0);

    // ═══ 7. Activity Gantt ═══
    console.log("\n=== 7. Activity Gantt ===\n");
    as(admin, Role.ADMIN);
    const g = await created(await activitiesPOST(req({ ...T, title: `AIB Gantt ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id), startDate: "2026-12-01", dueDate: "2026-12-20" })));
    check("7a. fixture: Activity of the B-only Project implemented by X → 201", g.status === 201, `${g.status} ${JSON.stringify(g.body)}`);
    const ganttHas = async (departmentId: string) => {
      const el = await ActivityGanttPage({ searchParams: Promise.resolve({ departmentId, projectId }) } as any);
      const chart = findAll(el, (n) => n?.type === GanttChart)[0];
      return { rendered: !!chart, has: !!chart && JSON.stringify(chart.props).includes(g.body.id) };
    };
    let gx = await ganttHas(X.id);
    check("7b. ADMIN, Activity Gantt for X → includes the Activity implemented by X (X absent from its Project)", gx.rendered && gx.has, JSON.stringify(gx));
    const gb = await ganttHas(B.id);
    check("7c. ...Activity Gantt for B (the Project's only Workspace, not an implementer) → excludes it", gb.rendered && !gb.has, JSON.stringify(gb));
    as(pmX);
    gx = await ganttHas(X.id);
    check("7d. a member of X only (no rights in B or the Project) sees it in the X Activity Gantt", gx.rendered && gx.has, JSON.stringify(gx));
    check("7e. the parent Project is unchanged", (await projectWs(projectId)) === projBefore);

    // ═══ 8. Move to another Department's Project ═══
    console.log("\n=== 8. Move into another Department's Project ===\n");
    as(admin, Role.ADMIN);
    const m = await created(await activitiesPOST(req({ ...T, title: `AIB Move ${RUN_ID}`, projectId, implementationWorkspaces: ws(X.id) })));
    const mId: string = m.body.id;
    const createOnlyY = await mkUser("pm-y"); await grant(createOnlyY.id, Y.id, DepartmentRole.PROJECT_MANAGER);
    const pmBY = await mkUser("pm-by"); await grant(pmBY.id, B.id, DepartmentRole.PROJECT_MANAGER); await grant(pmBY.id, Y.id, DepartmentRole.PROJECT_MANAGER);
    const projYBefore = await projectWs(projectY);
    as(createOnlyY);
    r = await activityRoute.PATCH(req({ projectId: projectY }, "PATCH"), ctx(mId));
    check("8a. activity.create@Y but NO edit authorization on the source Activity → 403", r.status === 403, String(r.status));
    as(pmB);
    r = await activityRoute.PATCH(req({ projectId: projectY }, "PATCH"), ctx(mId));
    check("8b. activity.edit on the source (B) but NO activity.create@Y → 403 forbidden_department", r.status === 403 && (await r.json()).code === "forbidden_department", String(r.status));
    check("8c. ...still in the original Project, Belongs to B", (await prisma.projectActivity.findUniqueOrThrow({ where: { id: mId } })).projectId === projectId);
    as(pmBY);
    r = await activityRoute.PATCH(req({ projectId: projectY }, "PATCH"), ctx(mId));
    const moved = await prisma.projectActivity.findUniqueOrThrow({ where: { id: mId } });
    check("8d. both (activity.edit@B and activity.create@Y) → 200; now in the Y Project, Belongs to Y", r.status === 200 && moved.projectId === projectY && moved.departmentId === Y.id, String(r.status));
    check("8e. ...its Workspaces kept (X); neither Project modified", JSON.stringify(await activityWs(mId)) === JSON.stringify([X.id]) && (await projectWs(projectId)) === projBefore && (await projectWs(projectY)) === projYBefore);
  } catch (err) {
    console.error(err);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { projectId: { in: ids.projects } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["task sub types", () => prisma.taskSubType.deleteMany({ where: { id: { in: ids.taskSubTypes } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["subdepartments", () => prisma.subDepartment.deleteMany({ where: { departmentId: { in: ids.depts } } })],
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
