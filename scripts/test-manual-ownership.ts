/**
 * Editable Owners for MANUAL Projects and Activities (owner-approved
 * 2026-12-22) — creation/editing through the real APIs, eligibility,
 * retention of stored owners, and the READ-ONLY record-level access an Owner
 * of a manual record receives (never edit/create/parent-Project access).
 *
 * Usage (isolated DB via the gate):
 *   node --env-file=.env --import tsx scripts/integration-gate/run-gate.ts --only test-manual-ownership --out DIR
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import fs from "fs/promises";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
const RUN_ID = Date.now();

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { hasProjectViewAccess, canCreateActivityInProject } = await import("@/lib/services/project-access-service");
  const pmv = await import("@/lib/services/pm-visibility-service");
  const { canEditProject } = await import("@/lib/services/project-edit-authorization-service");
  const { getNavVisibilityFlags } = await import("@/lib/services/department-scope-service");
  const { buildPersonalProjectAccessWhere } = await import("@/lib/services/project-audience-service");
  const projectsRoute = await import("@/app/api/projects/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activitiesRoute = await import("@/app/api/activities/route");
  const activityRoute = await import("@/app/api/activities/[id]/route");

  const ids = { depts: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[], requests: [] as string[], activities: [] as string[], taskTypes: [] as string[] };
  const as = (u: { id: string; customRoleId?: string | null }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: u.customRoleId ?? null } }; };
  const user = async (tag: string, active = true, customRoleId: string | null = null) => {
    const u = await prisma.user.create({ data: { email: `manual-own-${tag}-${RUN_ID}@kinsen.gr`, name: `MO ${tag}`, role: Role.USER, authProvider: AuthProvider.CREDENTIALS, isActive: active, customRoleId } });
    ids.users.push(u.id);
    return u;
  };
  const call = async (fn: any, url: string, method: string, body?: unknown, params?: Record<string, string>) => {
    const res = await fn(new NextRequest(url, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), params ? { params: Promise.resolve(params) } : undefined);
    let json: any = null; try { json = await res.json(); } catch {}
    return { status: res.status as number, json };
  };
  const postProject = (body: Record<string, unknown>) => call(projectsRoute.POST, "http://localhost/api/projects", "POST", body);
  const patchProject = (id: string, body: Record<string, unknown>) => call(projectRoute.PATCH, `http://localhost/api/projects/${id}`, "PATCH", body, { id });
  const getProject = (id: string) => call(projectRoute.GET, `http://localhost/api/projects/${id}`, "GET", undefined, { id });
  const postActivity = (body: Record<string, unknown>) => call(activitiesRoute.POST, "http://localhost/api/activities", "POST", body);
  const patchActivity = (id: string, body: Record<string, unknown>) => call(activityRoute.PATCH, `http://localhost/api/activities/${id}`, "PATCH", body, { id });
  const getActivity = (id: string) => call(activityRoute.GET, `http://localhost/api/activities/${id}`, "GET", undefined, { id });
  const listProjectsApi = (qs = "") => call(projectsRoute.GET, `http://localhost/api/projects?limit=100${qs}`, "GET");
  const listActivitiesApi = (qs = "") => call(activitiesRoute.GET, `http://localhost/api/activities${qs ? `?${qs}` : ""}`, "GET");
  const projectIdsOf = (r: { json: any }) => new Set<string>((r.json?.projects ?? []).map((p: any) => p.id));
  const activityRowsOf = (r: { json: any }) => (Array.isArray(r.json) ? r.json : []) as any[];
  const ownersOf = async (projectId: string) => {
    const p = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: { owners: { select: { id: true } }, members: { select: { id: true } }, audience: { select: { id: true } }, responsiblePeople: { select: { id: true } } } });
    return { ownerId: p.ownerId, owners: p.owners.map((o) => o.id).sort(), members: p.members.length, audience: p.audience.length, responsible: p.responsiblePeople.length };
  };
  const role = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", perms: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `MO_${tag}_${RUN_ID}`, name: `MO ${tag} ${RUN_ID}`, isBuiltIn: false, scope, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of perms) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
  const inList = async (u: { id: string }, projectId: string, dept?: string) => {
    const s = await pmv.buildProjectReadListWhere(u.id, Role.USER, dept);
    if ("denied" in s) return false;
    return !!(await prisma.project.findFirst({ where: { AND: [s as any, { id: projectId }] }, select: { id: true } }));
  };
  const inActivityList = async (u: { id: string }, activityId: string, dept?: string) => {
    const s = await pmv.buildActivityReadListWhere(u.id, Role.USER, dept);
    if ("denied" in s) return false;
    return !!(await prisma.projectActivity.findFirst({ where: { AND: [s as any, { id: activityId }] }, select: { id: true } }));
  };

  try {
    const dept = await createDepartment({ name: `Manual Own ${RUN_ID}`, slug: `manual-own-${RUN_ID}` });
    const dept2 = await createDepartment({ name: `Manual Own B ${RUN_ID}`, slug: `manual-own-b-${RUN_ID}` });
    ids.depts.push(dept.id, dept2.id);
    const editorRole = await role("EDIT", "DEPARTMENT", ["project.view", "project.create", "project.edit", "activity.view", "activity.create", "activity.edit"]);
    const assignableRole = await role("ASSIGN", "DEPARTMENT", ["activity.assignable"]);
    const noop = await role("NOOP", "GLOBAL", []);
    const createOnly = await role("ACTCREATE", "GLOBAL", ["activity.create"]);
    const taskType = await prisma.taskType.create({ data: { name: `MO Task Type ${RUN_ID}` } });
    ids.taskTypes.push(taskType.id);

    const creator = await user("creator");
    await member(creator.id, dept.id, editorRole.id);
    const eligible = await user("eligible");
    await member(eligible.id, dept.id, assignableRole.id);
    const eligible2 = await user("eligible2");
    await member(eligible2.id, dept2.id, assignableRole.id);
    // Owner-only users: no Department membership, a GLOBAL role with no permissions.
    const o1 = await user("o1", true, noop.id);
    const o2 = await user("o2", true, noop.id);
    const ocreate = await user("ocreate", true, createOnly.id);
    const inactive = await user("inactive", false);
    const requester = await user("requester");

    // ═══════════════ Projects: creation ═══════════════
    console.log("\n=== Manual Project creation (POST /api/projects) ===\n");
    as(creator);
    const base = { departmentId: dept.id, implementationWorkspaces: [{ departmentId: dept.id }] };
    const p0 = await postProject({ ...base, title: `MO legacy ${RUN_ID}` });
    if (p0.json?.id) ids.projects.push(p0.json.id);
    check("ownerIds omitted -> 201, creator is sole + primary Owner (backward compatible)", p0.status === 201 && JSON.stringify((await ownersOf(p0.json.id)).owners) === JSON.stringify([creator.id]) && (await ownersOf(p0.json.id)).ownerId === creator.id, JSON.stringify(p0.json).slice(0, 200));
    const p1 = await postProject({ ...base, title: `MO multi ${RUN_ID}`, ownerIds: [o1.id, creator.id] });
    if (p1.json?.id) ids.projects.push(p1.json.id);
    const p1o = await ownersOf(p1.json?.id);
    check("ownerIds [o1, creator] -> 201, primary = first selected (o1), owners = both", p1.status === 201 && p1o.ownerId === o1.id && JSON.stringify(p1o.owners) === JSON.stringify([o1.id, creator.id].sort()));
    check("...Owners are NOT added to Members / Audience / Responsible People", p1o.members === 0 && p1o.audience === 0 && p1o.responsible === 0);
    const p2 = await postProject({ ...base, title: `MO only-o2 ${RUN_ID}`, ownerIds: [o2.id] });
    if (p2.json?.id) ids.projects.push(p2.json.id);
    check("Creator removed: ownerIds [o2] -> 201, owners = [o2] only", p2.status === 201 && JSON.stringify(await ownersOf(p2.json.id)).includes(`"owners":["${o2.id}"]`));
    const before = await prisma.project.count({ where: { title: { contains: `${RUN_ID}` } } });
    const pEmpty = await postProject({ ...base, title: `MO empty ${RUN_ID}`, ownerIds: [] });
    const pInactive = await postProject({ ...base, title: `MO inactive ${RUN_ID}`, ownerIds: [inactive.id] });
    const pMissing = await postProject({ ...base, title: `MO missing ${RUN_ID}`, ownerIds: ["does-not-exist"] });
    check("Explicit empty ownerIds -> rejected (4xx)", pEmpty.status >= 400 && pEmpty.status < 500);
    check("Inactive owner -> 400 invalid_project_owner", pInactive.status === 400 && pInactive.json?.code === "invalid_project_owner");
    check("Nonexistent owner -> 400 invalid_project_owner", pMissing.status === 400 && pMissing.json?.code === "invalid_project_owner");
    check("...no Project created by the rejected requests", (await prisma.project.count({ where: { title: { contains: `${RUN_ID}` } } })) === before);

    // ═══════════════ Projects: editing ═══════════════
    console.log("\n=== Manual Project editing (PATCH /api/projects/[id]) ===\n");
    const pid = p1.json.id as string;
    const add = await patchProject(pid, { ownerIds: [o1.id, creator.id, o2.id] });
    check("Add o2 -> 200, primary stays o1", add.status === 200 && (await ownersOf(pid)).ownerId === o1.id && (await ownersOf(pid)).owners.length === 3);
    const rem = await patchProject(pid, { ownerIds: [creator.id, o2.id] });
    check("Remove primary o1 -> 200, primary = first remaining (creator)", rem.status === 200 && (await ownersOf(pid)).ownerId === creator.id && JSON.stringify((await ownersOf(pid)).owners) === JSON.stringify([creator.id, o2.id].sort()));
    const rep = await patchProject(pid, { ownerIds: [o1.id] });
    check("Replace with [o1] -> 200, owners = [o1], primary = o1", rep.status === 200 && JSON.stringify(await ownersOf(pid)).includes(`"ownerId":"${o1.id}","owners":["${o1.id}"]`));
    check("PATCH empty ownerIds -> rejected (4xx), owners unchanged", ((await patchProject(pid, { ownerIds: [] })).status >= 400) && (await ownersOf(pid)).ownerId === o1.id);
    const newInactive = await patchProject(pid, { ownerIds: [o1.id, inactive.id] });
    check("Newly selected inactive owner -> 400 invalid_project_owner", newInactive.status === 400 && newInactive.json?.code === "invalid_project_owner");
    check("Newly selected nonexistent owner -> 400", (await patchProject(pid, { ownerIds: ["nope-" + RUN_ID] })).status === 400);
    const unrelated = await patchProject(pid, { title: `MO multi renamed ${RUN_ID}` });
    check("Unrelated edit (ownerIds omitted) -> 200, owners unchanged", unrelated.status === 200 && (await ownersOf(pid)).ownerId === o1.id && (await ownersOf(pid)).owners.length === 1);
    // Retention: a stored owner who has since been deactivated.
    const later = await user("later");
    await patchProject(pid, { ownerIds: [o1.id, later.id] });
    await prisma.user.update({ where: { id: later.id }, data: { isActive: false } });
    const keep = await patchProject(pid, { ownerIds: [o1.id, later.id], title: `MO multi keep ${RUN_ID}` });
    check("Stored owner since deactivated is kept when re-sent (unrelated edit not blocked)", keep.status === 200 && (await ownersOf(pid)).owners.includes(later.id));
    const drop = await patchProject(pid, { ownerIds: [o1.id] });
    check("...and can be removed", drop.status === 200 && !(await ownersOf(pid)).owners.includes(later.id));
    const reAdd = await patchProject(pid, { ownerIds: [o1.id, later.id] });
    check("...but re-adding it after removal is rejected (now a NEW inactive owner)", reAdd.status === 400);

    // ═══════════════ Legacy manual Projects: ownerId set, `owners` empty ═══════════════
    console.log("\n=== Legacy manual Project ownership (primary ownerId only, empty owners) ===\n");
    as(creator);
    const legacyOwner = await user("legacy-owner", true, noop.id);
    const legacy = await fixtureCreateProject(prisma, { data: { title: `MO legacy ${RUN_ID}`, departmentId: dept.id, ownerId: legacyOwner.id } });
    ids.projects.push(legacy.id);
    const lg = await getProject(legacy.id);
    check("GET returns the legacy primary owner and an empty owners set (what the Edit page preselects from)", lg.status === 200 && lg.json?.owner?.id === legacyOwner.id && Array.isArray(lg.json?.owners) && lg.json.owners.length === 0, JSON.stringify({ s: lg.status, owner: lg.json?.owner?.id, owners: lg.json?.owners?.length }));
    const lUnrelated = await patchProject(legacy.id, { title: `MO legacy renamed ${RUN_ID}` });
    check("Unrelated edit with ownerIds omitted -> 200, ownerId unchanged, owners still empty (no backfill)", lUnrelated.status === 200 && (await ownersOf(legacy.id)).ownerId === legacyOwner.id && (await ownersOf(legacy.id)).owners.length === 0);
    const lSave = await patchProject(legacy.id, { title: `MO legacy saved ${RUN_ID}`, ownerIds: [legacyOwner.id] });
    check("Edit-page save re-sending the preselected legacy owner -> 200, primary kept, owners persisted = [legacy owner]", lSave.status === 200 && JSON.stringify(await ownersOf(legacy.id)).includes(`"ownerId":"${legacyOwner.id}","owners":["${legacyOwner.id}"]`), JSON.stringify(lSave.json).slice(0, 200));
    const legacyInactiveOwner = await user("legacy-inactive-owner", false);
    const legacyInactive = await fixtureCreateProject(prisma, { data: { title: `MO legacy inactive ${RUN_ID}`, departmentId: dept.id, ownerId: legacyInactiveOwner.id } });
    ids.projects.push(legacyInactive.id);
    const liSave = await patchProject(legacyInactive.id, { title: `MO legacy inactive saved ${RUN_ID}`, ownerIds: [legacyInactiveOwner.id] });
    check("Legacy primary owner since deactivated is retained on an unrelated save (not treated as a new inactive owner)", liSave.status === 200 && JSON.stringify(await ownersOf(legacyInactive.id)).includes(`"ownerId":"${legacyInactiveOwner.id}","owners":["${legacyInactiveOwner.id}"]`), JSON.stringify(liSave.json).slice(0, 200));
    const liReplace = await patchProject(legacyInactive.id, { ownerIds: [o2.id] });
    check("...explicitly replacing it -> 200, primary = the newly selected owner", liReplace.status === 200 && JSON.stringify(await ownersOf(legacyInactive.id)).includes(`"ownerId":"${o2.id}","owners":["${o2.id}"]`));
    const liReAdd = await patchProject(legacyInactive.id, { ownerIds: [o2.id, legacyInactiveOwner.id] });
    check("...re-adding the removed inactive legacy owner is rejected (now a NEW inactive owner)", liReAdd.status === 400 && liReAdd.json?.code === "invalid_project_owner");
    const legacy2 = await fixtureCreateProject(prisma, { data: { title: `MO legacy two ${RUN_ID}`, departmentId: dept.id, ownerId: legacyOwner.id } });
    ids.projects.push(legacy2.id);
    const lAddOther = await patchProject(legacy2.id, { ownerIds: [legacyOwner.id, o1.id] });
    check("Legacy Project: adding a co-owner keeps the legacy primary owner", lAddOther.status === 200 && JSON.stringify(await ownersOf(legacy2.id)).includes(`"ownerId":"${legacyOwner.id}","owners":${JSON.stringify([legacyOwner.id, o1.id].sort())}`));
    as(legacyOwner);
    const lForged = await patchProject(legacy2.id, { ownerIds: [legacyOwner.id, o2.id] });
    check("Legacy owner without edit rights cannot change ownership (forged PATCH -> 403)", lForged.status === 403 && (await ownersOf(legacy2.id)).owners.length === 2);
    as(creator);

    // ═══════════════ Projects: read-only ownership ═══════════════
    console.log("\n=== Owner read access — manual Project ===\n");
    const pRef = await prisma.project.findUniqueOrThrow({ where: { id: pid }, select: { id: true, departmentId: true, projectRequestId: true } });
    const other = await fixtureCreateProject(prisma, { data: { title: `MO other ${RUN_ID}`, departmentId: dept.id, ownerId: creator.id, owners: { connect: [{ id: creator.id }] } } });
    ids.projects.push(other.id);
    check("o1 (owner, no permissions) can READ the manual Project (hasProjectReadAccess)", await pmv.hasProjectReadAccess(o1.id, Role.USER, noop.id, pRef));
    check("...but has NO operational access (hasProjectViewAccess = false)", !(await hasProjectViewAccess(o1.id, Role.USER, noop.id, pRef)));
    check("...cannot edit it (canEditProject = false)", !(await canEditProject({ userId: o1.id, role: Role.USER, customRoleId: noop.id }, { ...pRef, workspaceIds: [dept.id] } as any)));
    as(o1);
    const og = await getProject(pid);
    check("GET /api/projects/[id] as owner -> 200", og.status === 200);
    // Read API (list) — the unscoped GET /api/projects returns the owned Project only.
    const lp = await listProjectsApi();
    check("GET /api/projects (list API) as owner -> 200, includes the owned Project, not the unrelated one", lp.status === 200 && projectIdsOf(lp).has(pid) && !projectIdsOf(lp).has(other.id), `${lp.status}`);
    const lpd = await listProjectsApi(`&departmentId=${dept.id}`);
    check("...GET /api/projects?departmentId=<owning Dept> never widens (denied or owned Project absent)", lpd.status === 403 || !projectIdsOf(lpd).has(pid), `${lpd.status}`);
    // Protected financial data: an Activity of the owned Project that the owner
    // cannot read stays hidden, and the Project cost rollup is withheld.
    as(creator);
    const hiddenAct = await fixtureCreateActivity(prisma, { data: { title: `MO hidden in owned ${RUN_ID}`, departmentId: dept.id, projectId: pid } }, { workspaces: [dept.id] });
    ids.activities.push(hiddenAct.id);
    as(o1);
    const og2 = await getProject(pid);
    check("Owned Project GET: unreadable child Activities hidden, cost rollup withheld (financialsRestricted, costs null)", og2.status === 200 && !(og2.json?.activities ?? []).some((a: any) => a.id === hiddenAct.id) && og2.json?.financialsRestricted === true && og2.json?.estimatedCost === null && og2.json?.actualCost === null, JSON.stringify({ s: og2.status, fr: og2.json?.financialsRestricted, ec: og2.json?.estimatedCost }));
    check("...that hidden Activity is not readable either (GET -> 403/404)", [403, 404].includes((await getActivity(hiddenAct.id)).status));
    // Mutations through ownership alone.
    const delP = await call(projectRoute.DELETE, `http://localhost/api/projects/${pid}`, "DELETE", undefined, { id: pid });
    check("DELETE /api/projects/[id] by the read-only owner -> 403, Project still exists", delP.status === 403 && !!(await prisma.project.findUnique({ where: { id: pid } })), `${delP.status}`);
    const statusBefore = (await prisma.project.findUniqueOrThrow({ where: { id: pid } })).status;
    const stP = await patchProject(pid, { status: statusBefore === "COMPLETED" ? "IN_PROGRESS" : "COMPLETED" });
    check("Status change PATCH by the read-only owner -> 403, status unchanged", stP.status === 403 && (await prisma.project.findUniqueOrThrow({ where: { id: pid } })).status === statusBefore, `${stP.status}`);
    const orderRoute = await import("@/app/api/projects/[id]/activities/order/route");
    const ord = await call(orderRoute.PATCH, `http://localhost/api/projects/${pid}/activities/order`, "PATCH", { activityIds: [hiddenAct.id] }, { id: pid });
    check("Reordering the owned Project's Activities by the read-only owner -> 4xx", ord.status >= 400 && ord.status < 500, `${ord.status}`);
    const actIntoOwned = await postActivity({ title: `MO into owned ${RUN_ID}`, departmentId: dept.id, implementationWorkspaces: [{ departmentId: dept.id }], taskTypeId: taskType.id, projectId: pid });
    if (actIntoOwned.json?.id) ids.activities.push(actIntoOwned.json.id);
    check("POST /api/activities into the owned Project by the read-only owner -> 4xx, nothing created", actIntoOwned.status >= 400 && actIntoOwned.status < 500 && !actIntoOwned.json?.id, `${actIntoOwned.status}`);
    // No Department / Gantt / Resource Planning access from ownership.
    const { listAccessibleWorkspaceChoices } = await import("@/lib/services/workspace-service");
    const choices = await listAccessibleWorkspaceChoices(o1.id, Role.USER, { orgWideScope: false });
    check("Workspace selector: ownership adds no Department (owning Department not offered)", !JSON.stringify(choices).includes(dept.id), JSON.stringify(choices).slice(0, 200));
    const { buildProjectListWhere } = await import("@/lib/services/department-scope-service");
    const opScope = await buildProjectListWhere(o1.id, Role.USER);
    const opHit = "denied" in (opScope as any) ? null : await prisma.project.findFirst({ where: { AND: [opScope as any, { id: pid }] } });
    check("Operational / Gantt Project scope (buildProjectListWhere) does not include the owned Project", !opHit);
    const forged = await patchProject(pid, { ownerIds: [o1.id, o2.id] });
    check("Forged PATCH ownerIds by the read-only owner -> 403, owners unchanged", forged.status === 403 && (await ownersOf(pid)).owners.length === 1);
    check("Forged PATCH title by the read-only owner -> 403", (await patchProject(pid, { title: "hijack" })).status === 403);
    check("Unrelated Project in the same Department stays invisible (GET -> 403)", (await getProject(other.id)).status === 403);
    check("All Projects read scope includes the owned Project", await inList(o1, pid));
    check("...but not the unrelated Project", !(await inList(o1, other.id)));
    check("Explicit Department filter never widens: o1 has no access to that Department -> not listed", !(await inList(o1, pid, dept.id)));
    check("My Projects (personal access) includes it", !!(await prisma.project.findFirst({ where: { AND: [buildPersonalProjectAccessWhere(o1.id), { id: pid }] } })));
    const nav1 = await getNavVisibilityFlags(o1.id, Role.USER, noop.id);
    check("Nav: canViewProjectLists = true, canViewProjects (module) = false, Gantt/Resource Planning flags all false", nav1.canViewProjectLists && !nav1.canViewProjects && !nav1.canViewProjectGantt && !nav1.canViewActivityGantt && !nav1.canViewResourcePlanning, JSON.stringify(nav1).slice(0, 300));
    // Activity creation must NOT ride on ownership-only read access.
    const pOc = await fixtureCreateProject(prisma, { data: { title: `MO ocreate ${RUN_ID}`, departmentId: dept.id, ownerId: ocreate.id, owners: { connect: [{ id: ocreate.id }] } } });
    ids.projects.push(pOc.id);
    const cac = await canCreateActivityInProject(ocreate.id, Role.USER, createOnly.id, { id: pOc.id, departmentId: dept.id, projectRequestId: null });
    check("Owner holding activity.create: canCreateActivityInProject denied (project_access)", !cac.ok && (cac as any).denied === "project_access");
    as(ocreate);
    const forgedAct = await postActivity({ title: `MO forged act ${RUN_ID}`, departmentId: dept.id, implementationWorkspaces: [{ departmentId: dept.id }], taskTypeId: taskType.id, projectId: pOc.id });
    if (forgedAct.json?.id) ids.activities.push(forgedAct.json.id);
    check("...POST /api/activities into that Project -> rejected (4xx), nothing created", forgedAct.status >= 400 && forgedAct.status < 500 && !forgedAct.json?.id, `${forgedAct.status}`);
    // Ownership removed -> access gone.
    as(creator);
    await patchProject(pid, { ownerIds: [creator.id] });
    check("Ownership removed -> o1 loses read access immediately", !(await pmv.hasProjectReadAccess(o1.id, Role.USER, noop.id, pRef)) && !(await inList(o1, pid)));
    as(o1);
    check("...GET -> 403", (await getProject(pid)).status === 403);
    check("...and the list API (backing the live-refreshed lists) no longer returns it", !projectIdsOf(await listProjectsApi()).has(pid));
    // Request-origin Projects: ownership rules unchanged (not the manual path).
    const req = await prisma.projectRequest.create({ data: { title: `MO req ${RUN_ID}`, departmentId: dept.id, requesterId: requester.id, status: "APPROVED", source: "STANDARD" } });
    ids.requests.push(req.id);
    const ro = await fixtureCreateProject(prisma, { data: { title: `MO ro ${RUN_ID}`, departmentId: dept.id, ownerId: o2.id, owners: { connect: [{ id: o2.id }] }, projectRequestId: req.id } });
    ids.projects.push(ro.id);
    check("Request-origin Project: not part of the manual-ownership path (projectVisibleByManualOwnership = false)", !(await pmv.projectVisibleByManualOwnership(o2.id, ro.id)));
    check("...its existing request-origin owner access is unchanged (hasProjectViewAccess = true)", await hasProjectViewAccess(o2.id, Role.USER, noop.id, { id: ro.id, departmentId: dept.id, projectRequestId: req.id }));

    // ═══════════════ Activities: creation ═══════════════
    console.log("\n=== Manual Activity creation (POST /api/activities) ===\n");
    as(creator);
    const aBase = { departmentId: dept.id, implementationWorkspaces: [{ departmentId: dept.id }], taskTypeId: taskType.id };
    const a0 = await postActivity({ ...aBase, title: `MO act none ${RUN_ID}` });
    if (a0.json?.id) ids.activities.push(a0.json.id);
    check("Standalone Activity without Owner -> 201, ownerId null (never auto-assigned)", a0.status === 201 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: a0.json.id } })).ownerId === null, JSON.stringify(a0.json).slice(0, 200));
    const a1 = await postActivity({ ...aBase, title: `MO act owner ${RUN_ID}`, ownerId: eligible.id });
    if (a1.json?.id) ids.activities.push(a1.json.id);
    check("Standalone Activity with an eligible Owner -> 201, stored", a1.status === 201 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: a1.json.id } })).ownerId === eligible.id);
    check("...no Task Sub Type / financial fields required", a1.status === 201);
    const aP = await postActivity({ ...aBase, title: `MO act in project ${RUN_ID}`, projectId: p0.json.id, ownerId: eligible.id });
    if (aP.json?.id) ids.activities.push(aP.json.id);
    check("Project-linked (manual Project) Activity with Owner -> 201, stored", aP.status === 201 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aP.json.id } })).ownerId === eligible.id, JSON.stringify(aP.json).slice(0, 200));
    const aNotElig = await postActivity({ ...aBase, title: `MO act bad ${RUN_ID}`, ownerId: eligible2.id });
    check("Owner not assignable in the selected Implemented by Departments -> 400 invalid_owner", aNotElig.status === 400 && aNotElig.json?.code === "invalid_owner");
    const aNotElig2 = await postActivity({ ...aBase, title: `MO act noperm ${RUN_ID}`, ownerId: o1.id });
    check("Owner without activity.assignable -> 400 invalid_owner", aNotElig2.status === 400);
    const aInactive = await postActivity({ ...aBase, title: `MO act inactive ${RUN_ID}`, ownerId: inactive.id });
    check("Inactive Owner -> 400", aInactive.status === 400);
    const aMissing = await postActivity({ ...aBase, title: `MO act missing ${RUN_ID}`, ownerId: "does-not-exist" });
    check("Nonexistent Owner -> 400", aMissing.status === 400);
    const aOther = await postActivity({ ...aBase, title: `MO act dept2 ${RUN_ID}`, implementationWorkspaces: [{ departmentId: dept.id }, { departmentId: dept2.id }], ownerId: eligible2.id });
    if (aOther.json?.id) ids.activities.push(aOther.json.id);
    check("Eligible in ANOTHER selected Implemented by Department -> 201", aOther.status === 201, JSON.stringify(aOther.json).slice(0, 200));

    // ═══════════════ Activities: editing ═══════════════
    console.log("\n=== Manual Activity editing (PATCH /api/activities/[id]) ===\n");
    const aid = a0.json.id as string;
    const setO = await patchActivity(aid, { ownerId: eligible.id });
    check("Set Owner on an Owner-less Activity -> 200", setO.status === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid } })).ownerId === eligible.id, JSON.stringify(setO.json).slice(0, 200));
    const badO = await patchActivity(aid, { ownerId: eligible2.id });
    check("Change to an ineligible user -> 400, Owner unchanged", badO.status === 400 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid } })).ownerId === eligible.id);
    const clr = await patchActivity(aid, { ownerId: null });
    check("Clear (null) -> 200, ownerId null", clr.status === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid } })).ownerId === null);
    // Retention: stored Owner no longer eligible -> unrelated edit still works.
    await patchActivity(aid, { ownerId: eligible.id });
    await prisma.user.update({ where: { id: eligible.id }, data: { isActive: false } });
    const unrel = await patchActivity(aid, { title: `MO act renamed ${RUN_ID}` });
    check("Unrelated edit with a stored, now-inactive Owner (ownerId omitted) -> 200, Owner kept", unrel.status === 200 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: aid } })).ownerId === eligible.id);
    const resend = await patchActivity(aid, { title: `MO act renamed2 ${RUN_ID}`, ownerId: eligible.id });
    check("...re-sending the unchanged stored Owner also passes", resend.status === 200);
    await prisma.user.update({ where: { id: eligible.id }, data: { isActive: true } });

    // ═══════════════ Activities: read-only ownership ═══════════════
    console.log("\n=== Owner read access — manual Activity ===\n");
    // Owner-only user o1 as Activity owner: written directly (o1 is not
    // assignable, which is exactly the "no independent permission" case).
    const stand = await fixtureCreateActivity(prisma, { data: { title: `MO stand ${RUN_ID}`, departmentId: dept.id, ownerId: o1.id } }, { workspaces: [dept.id] });
    ids.activities.push(stand.id);
    const restrictedParent = await fixtureCreateProject(prisma, { data: { title: `MO secret parent ${RUN_ID}`, departmentId: dept.id, ownerId: creator.id, owners: { connect: [{ id: creator.id }] } } });
    ids.projects.push(restrictedParent.id);
    const child = await fixtureCreateActivity(prisma, { data: { title: `MO child ${RUN_ID}`, departmentId: dept.id, ownerId: o1.id, projectId: restrictedParent.id } }, { workspaces: [dept.id] });
    ids.activities.push(child.id);
    const sibling = await fixtureCreateActivity(prisma, { data: { title: `MO sibling ${RUN_ID}`, departmentId: dept.id, projectId: restrictedParent.id } }, { workspaces: [dept.id] });
    ids.activities.push(sibling.id);
    const roAct = await fixtureCreateActivity(prisma, { data: { title: `MO ro act ${RUN_ID}`, departmentId: dept.id, ownerId: o1.id, projectId: ro.id } }, { workspaces: [dept.id] });
    ids.activities.push(roAct.id);
    const actor1 = { userId: o1.id, role: Role.USER, customRoleId: noop.id };
    check("Standalone owned Activity: canReadActivity = true", await pmv.canReadActivity(actor1 as any, { id: stand.id, departmentId: dept.id }));
    check("Owned Activity in a manual Project: canReadActivity = true", await pmv.canReadActivity(actor1 as any, { id: child.id, departmentId: dept.id }));
    check("...its parent Project stays unreadable", !(await pmv.hasProjectReadAccess(o1.id, Role.USER, noop.id, { id: restrictedParent.id, departmentId: dept.id, projectRequestId: null })));
    check("...sibling Activity stays unreadable", !(await pmv.canReadActivity(actor1 as any, { id: sibling.id, departmentId: dept.id })));
    check("Owned Activity in a REQUEST-ORIGIN Project: not readable via ownership", !(await pmv.canReadActivity(actor1 as any, { id: roAct.id, departmentId: dept.id })));
    check("All Activities read scope: owned manual Activities listed", (await inActivityList(o1, stand.id)) && (await inActivityList(o1, child.id)));
    check("...sibling + request-origin Activity not listed", !(await inActivityList(o1, sibling.id)) && !(await inActivityList(o1, roAct.id)));
    const masked = await pmv.restrictedProjectActivityIds(o1.id, Role.USER, [{ id: child.id, projectId: restrictedParent.id }]);
    check("List masking: the parent Project title is restricted for the owned child", masked.has(child.id));
    as(o1);
    const ga = await getActivity(child.id);
    check("GET /api/activities/[id] as owner -> 200, readOnlyViaGrant, canEditActivity=false", ga.status === 200 && ga.json?.readOnlyViaGrant === true && ga.json?.canEditActivity === false && ga.json?.canDeleteActivity === false);
    check("...parent Project returned restricted (title hidden)", ga.status === 200 && ga.json?.project?.title !== restrictedParent.title, JSON.stringify(ga.json?.project));
    check("GET sibling -> 403/404", [403, 404].includes((await getActivity(sibling.id)).status));
    const la = await listActivitiesApi();
    const laRows = activityRowsOf(la);
    const laIds = new Set(laRows.map((a) => a.id));
    check("GET /api/activities (list API) as owner -> 200, owned standalone + child listed; sibling, request-origin child not listed", la.status === 200 && laIds.has(stand.id) && laIds.has(child.id) && !laIds.has(sibling.id) && !laIds.has(roAct.id), `${la.status}`);
    const childRow = laRows.find((a) => a.id === child.id);
    check("...the restricted parent Project title is masked in the list API", !!childRow && childRow.project?.title !== restrictedParent.title && childRow.project?.restricted === true, JSON.stringify(childRow?.project));
    const lad = await listActivitiesApi(`departmentId=${dept.id}`);
    check("...GET /api/activities?departmentId=<Dept> never widens (denied or owned Activities absent)", lad.status === 403 || !activityRowsOf(lad).some((a) => a.id === stand.id || a.id === child.id), `${lad.status}`);
    const delA = await call(activityRoute.DELETE, `http://localhost/api/activities/${child.id}`, "DELETE", undefined, { id: child.id });
    check("DELETE /api/activities/[id] by the read-only owner -> 403, Activity still exists", delA.status === 403 && !!(await prisma.projectActivity.findUnique({ where: { id: child.id } })), `${delA.status}`);
    const aStatusBefore = (await prisma.projectActivity.findUniqueOrThrow({ where: { id: child.id } })).status;
    const stA = await patchActivity(child.id, { status: aStatusBefore === "COMPLETED" ? "IN_PROGRESS" : "COMPLETED" });
    check("Status change PATCH by the read-only owner -> 403, status unchanged", stA.status === 403 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: child.id } })).status === aStatusBefore, `${stA.status}`);
    const extra = await pmv.activityExtraReadWhere(o1.id, Role.USER);
    const rpHit = extra ? await prisma.projectActivity.findFirst({ where: { AND: [extra, { id: { in: [stand.id, child.id] } }] } }) : null;
    check("Gantt / Resource Planning read scope (activityExtraReadWhere) does not include owned Activities", !rpHit);
    const fa = await patchActivity(child.id, { title: "hijack" });
    check("Forged PATCH by the read-only owner -> 403", fa.status === 403);
    const fo = await patchActivity(child.id, { ownerId: null });
    check("Forged PATCH ownerId by the read-only owner -> 403, Owner unchanged", fo.status === 403 && (await prisma.projectActivity.findUniqueOrThrow({ where: { id: child.id } })).ownerId === o1.id);
    const nav2 = await getNavVisibilityFlags(o1.id, Role.USER, noop.id);
    check("Nav: canViewActivityLists = true, canViewActivities (module) = false, canCreateActivities = false", nav2.canViewActivityLists && !nav2.canViewActivities && !nav2.canCreateActivities);
    const noopUser = await user("nobody", true, noop.id);
    const nav3 = await getNavVisibilityFlags(noopUser.id, Role.USER, noop.id);
    check("Control: same role without ownership -> no Project/Activity list access", !nav3.canViewActivityLists && !nav3.canViewProjectLists);
    // Ownership removed -> access gone.
    await prisma.projectActivity.update({ where: { id: stand.id }, data: { ownerId: null } });
    as(o1);
    check("Owner cleared -> the list API (backing the live-refreshed lists) no longer returns it", !activityRowsOf(await listActivitiesApi()).some((a) => a.id === stand.id));
    check("Owner cleared -> o1 loses read access to that Activity immediately", !(await pmv.canReadActivity(actor1 as any, { id: stand.id, departmentId: dept.id })) && !(await inActivityList(o1, stand.id)));

    // ═══════════════ Source checks (UI wiring) ═══════════════
    console.log("\n=== UI wiring (source) ===\n");
    const projSrc = await fs.readFile("app/api/projects/[id]/route.ts", "utf8");
    const actSrc = await fs.readFile("app/api/activities/[id]/route.ts", "utf8");
    check("Live refresh: Project PATCH (incl. Owner changes) publishes the Project list invalidation", /publishProjectListInvalidation\(/.test(projSrc.slice(projSrc.indexOf("export async function PATCH"), projSrc.indexOf("export async function DELETE"))));
    check("Live refresh: Activity PATCH (incl. Owner changes) publishes the Activity list invalidation", /publishActivityListInvalidation\(/.test(actSrc.slice(actSrc.indexOf("export async function PATCH"), actSrc.indexOf("export async function DELETE"))));
    const form = await fs.readFile("components/projects/project-form.tsx", "utf8");
    check("Project form: Owner(s) picker for manual modes, creator preselected via session", /\{!fromRequest && <ProjectOwnersPicker/.test(form) && /useSession\(\)/.test(form) && /ownerIds: Array\.from\(selectedOwnerIds\)/.test(form));
    const newAct = await fs.readFile("components/activities/activity-new-form.tsx", "utf8");
    check("New Activity form: Owner field outside the request-origin block, optional 'No owner', sent when chosen", /No owner/.test(newAct) && /\.\.\.\(ownerId \? \{ ownerId \} : \{\}\)/.test(newAct));
    const editAct = await fs.readFile("app/(main)/activities/[id]/edit/activity-edit-client.tsx", "utf8");
    check("Edit Activity: Owner omitted when unchanged on manual Activities", /ownerId !== \(storedOwner\?\.id \?\? ""\)/.test(editAct));
    const myAct = await fs.readFile("app/(main)/my-activities/page.tsx", "utf8");
    check("My Activities: assigned OR owned (within read scope), restricted parent masked", /ownerId: session\.user\.id/.test(myAct) && /restrictedProjectActivityIds/.test(myAct));
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["activities", () => prisma.projectActivity.deleteMany({ where: { OR: [{ id: { in: ids.activities } }, { title: { contains: `${RUN_ID}` }, departmentId: { in: ids.depts } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: ids.projects } }, { title: { contains: `${RUN_ID}` }, departmentId: { in: ids.depts } }] } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["task types", () => prisma.taskType.deleteMany({ where: { id: { in: ids.taskTypes } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role perms", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["ticket statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
    ];
    for (const [l, fn] of steps) { try { await fn(); } catch (e) { console.warn(`Cleanup ${l} failed:`, e instanceof Error ? e.message : e); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
