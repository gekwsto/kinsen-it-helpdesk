/**
 * New Project creation — "Department Belongs to" offers and accepts every
 * ACTIVE Department of every Company for any user who is already authorized
 * to create Projects (effective project.create: global grant OR any
 * granting membership). No new permission; project.scope.all not required;
 * project.create in the destination itself not required.
 *
 * Covers:
 *   C  creation in the own Department / another Department (no membership) /
 *      another Company / with only a GLOBAL project.create and no membership
 *      — none of the creators holds project.scope.all;
 *   R  rejection of inactive / unknown / missing destinations;
 *   A  rejection of direct API creation without Project creation
 *      authorization (checked before the body is even validated);
 *   V  nothing else widens: no membership created, no project.create /
 *      project.edit / project.delete gained in the destination, Project
 *      list visibility and record access unchanged, PATCH/DELETE still
 *      refused, Department reassignment still refused;
 *   N  post-create navigation hint (viewerCanView / nextHref) uses the
 *      Project page's own read rule;
 *   O  Manual Ownership contract (owner-approved 2026-12-22): an omitted
 *      ownerIds makes the creator the Owner, and Owners get READ-ONLY
 *      record access — from actual ownership, never from having created the
 *      Project (a creator who assigns another Owner, or is later removed,
 *      has none); ownership grants no edit / delete / membership / scope;
 *   I  Implemented by unchanged (active Departments of any Company; an
 *      inactive one still rejected);
 *   P  the /projects/new page: Belongs to = every active Department
 *      ("Department · Company" data), same list as Implemented by; default
 *      selection unchanged; unauthorized users still redirected; the
 *      Project Request setup branch is not part of this change.
 *
 * Fixture-only; never touches owner roles/permissions/memberships.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-create-any-belongs-to.ts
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
let activeDepartmentCookie: string | undefined;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: (n: string) => (n === "active_department_id" && activeDepartmentCookie ? { name: n, value: activeDepartmentCookie } : undefined) }), headers: async () => new Headers() } });
mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { PROJECT_LIST_CHANGED_CHANNEL: "kinsen_project_list_changed", publishProjectListInvalidation: () => {} } });
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => {} } });

const RUN_ID = Date.now();

/** Depth-first search of a rendered server-component tree for the first element of `type`. */
function findElement(node: any, type: unknown): any {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) { for (const n of node) { const f = findElement(n, type); if (f) return f; } return null; }
  if (node.type === type) return node;
  return findElement(node.props?.children, type);
}

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment, listActiveDepartmentPickerOptions } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { resolveDepartmentForCreate, hasEffectiveEntityPermission, buildProjectListWhere } = await import("@/lib/services/department-scope-service");
  const { hasProjectReadAccess } = await import("@/lib/services/pm-visibility-service");
  const projectsRoute = await import("@/app/api/projects/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const { default: NewProjectPage } = await import("@/app/(main)/projects/new/page");
  const { ProjectForm } = await import("@/components/projects/project-form");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } } : null; };
  const req = (body: unknown, method = "POST") => new NextRequest("http://localhost/api/projects", { method, headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const mkUser = async (tag: string, customRoleId: string | null = null, role: any = Role.USER): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `pcab-${tag}-${RUN_ID}@kinsen.gr`, name: `PCAB ${tag} ${RUN_ID}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PCAB_${tag}_${RUN_ID}`, name: `PCAB ${tag} ${RUN_ID}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const create = async (u: U, title: string, departmentId: string | undefined, impl: string[], extra: Record<string, unknown> = {}) => {
    as(u);
    const r = await projectsRoute.POST(req({ title: `${title} ${RUN_ID}`, ...(departmentId !== undefined ? { departmentId } : {}), implementationWorkspaces: impl.map((d) => ({ departmentId: d })), ...extra }));
    const body = await r.json().catch(() => ({}));
    if (body?.id) ids.projects.push(body.id);
    return { status: r.status, body };
  };
  const roleKeysOf = async (u: U) => (u.customRoleId ? (await prisma.rolePermission.findMany({ where: { roleKey: (await prisma.customRole.findUniqueOrThrow({ where: { id: u.customRoleId } })).key }, select: { permission: { select: { key: true } } } })).map((r) => r.permission.key) : []);

  try {
    // ═══ Fixtures ═══
    const coX = await prisma.company.create({ data: { name: `PCAB Co X ${RUN_ID}`, normalizedName: normalizeCompanyName(`PCAB Co X ${RUN_ID}`) } });
    const coY = await prisma.company.create({ data: { name: `PCAB Co Y ${RUN_ID}`, normalizedName: normalizeCompanyName(`PCAB Co Y ${RUN_ID}`) } });
    ids.companies.push(coX.id, coY.id);
    const mkDept = async (slug: string, companyId: string) => { const d = await createDepartment({ name: `PCAB ${slug} ${RUN_ID}`, slug: `pcab-${slug}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const A = await mkDept("A", coX.id);
    const B = await mkDept("B", coX.id);
    const C = await mkDept("C", coY.id);
    const OFF = await mkDept("OFF", coX.id);
    await prisma.department.update({ where: { id: OFF.id }, data: { isActive: false } });

    const dCreator = await mkRole("D_CREATOR", "DEPARTMENT", ["project.create", "project.view", "project.edit", "project.delete"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const gCreateOnly = await mkRole("G_CREATE", "GLOBAL", ["project.create"]);
    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const creatorA = await mkUser("creatorA", gNone.id);
    await member(creatorA.id, A.id, dCreator.id);
    const globalCreator = await mkUser("globalcreator", gCreateOnly.id);
    const viewerA = await mkUser("viewerA", gNone.id);
    await member(viewerA.id, A.id, dViewer.id);
    const nobody = await mkUser("nobody", gNone.id);

    check("F1 no creator holds project.scope.all", !(await roleKeysOf(creatorA)).includes("project.scope.all") && !(await roleKeysOf(globalCreator)).includes("project.scope.all") && !(await prisma.rolePermission.findFirst({ where: { roleKey: dCreator.key, permission: { key: "project.scope.all" } } as any })));

    console.log("\nC — creation in any active Department...\n");
    const own = await create(creatorA, "own", A.id, [A.id]);
    check("C1 own Department (A) -> 201", own.status === 201, JSON.stringify(own.body).slice(0, 160));
    check("C1b …navigates to the Project (creator can read it)", own.body.viewerCanView === true && own.body.nextHref === `/projects/${own.body.id}`);
    const other = await create(creatorA, "other dept", B.id, [A.id]);
    check("C2 another Department, same Company, no membership (B) -> 201", other.status === 201, JSON.stringify(other.body).slice(0, 160));
    check("C2b …stored with Belongs to = B", (await prisma.project.findUnique({ where: { id: other.body.id }, select: { departmentId: true } }))?.departmentId === B.id);
    const otherCo = await create(creatorA, "other company", C.id, [C.id]);
    check("C3 Department of another Company (C) -> 201", otherCo.status === 201, JSON.stringify(otherCo.body).slice(0, 160));
    const glob = await create(globalCreator, "global creator", C.id, [B.id]);
    check("C4 global project.create only, no membership anywhere, no project.scope.all -> 201", glob.status === 201, JSON.stringify(glob.body).slice(0, 160));

    console.log("\nR — invalid destinations rejected...\n");
    const inactive = await create(creatorA, "inactive", OFF.id, [A.id]);
    check("R1 inactive Department -> 400 invalid_department, nothing created", inactive.status === 400 && inactive.body.code === "invalid_department" && !(await prisma.project.findFirst({ where: { title: `inactive ${RUN_ID}` } })));
    const unknown = await create(creatorA, "unknown", "does-not-exist-" + RUN_ID, [A.id]);
    check("R2 unknown Department id -> 400 invalid_department", unknown.status === 400 && unknown.body.code === "invalid_department");
    const missing = await create(creatorA, "missing", undefined, [A.id]);
    check("R3 no Department -> 400 department_required (still mandatory)", missing.status === 400 && missing.body.code === "department_required");

    console.log("\nA — direct API creation without Project creation authorization...\n");
    const viewerTry = await create(viewerA, "viewer", A.id, [A.id]);
    check("A1 project.view only (no project.create anywhere) -> 403 forbidden, nothing created", viewerTry.status === 403 && viewerTry.body.code === "forbidden" && !(await prisma.project.findFirst({ where: { title: `viewer ${RUN_ID}` } })));
    const nobodyTry = await create(nobody, "nobody", B.id, [B.id]);
    check("A2 no permissions, no membership -> 403 forbidden", nobodyTry.status === 403 && nobodyTry.body.code === "forbidden");
    as(nobody);
    const garbage = await projectsRoute.POST(req({ nonsense: true }));
    check("A3 refused before the body is validated (invalid body still 403, not 4xx validation)", garbage.status === 403);

    console.log("\nV — nothing else widens...\n");
    check("V1 no membership was created in B or C for the creator", (await prisma.departmentMembership.count({ where: { userId: creatorA.id, departmentId: { in: [B.id, C.id] } } })) === 0);
    check("V2 no membership was created anywhere for the global creator", (await prisma.departmentMembership.count({ where: { userId: globalCreator.id } })) === 0);
    check("V3 destination-scoped create rule unchanged: resolveDepartmentForCreate still denies B", "denied" in (await resolveDepartmentForCreate(creatorA.id, Role.USER, B.id, "project.create")));
    for (const key of ["project.edit", "project.delete", "project.view"]) {
      check(`V4 creator has no ${key} in B or C`, !(await hasEffectiveEntityPermission(creatorA.id, Role.USER, gNone.id, B.id, key)) && !(await hasEffectiveEntityPermission(creatorA.id, Role.USER, gNone.id, C.id, key)));
    }
    check("V5 Project list for B still denied to the creator", "denied" in ((await buildProjectListWhere(creatorA.id, Role.USER, B.id)) as any));
    const otherRef = { id: other.body.id, departmentId: B.id, projectRequestId: null };
    check("V6 Project in B implemented by A: readable through Implemented by (existing rule)", await hasProjectReadAccess(creatorA.id, Role.USER, gNone.id, otherRef));
    const cRef = { id: otherCo.body.id, departmentId: C.id, projectRequestId: null };
    // Manual Ownership: ownerIds omitted -> the creator is the (only) Owner, and Owners have read access.
    const cOwners = await prisma.project.findUniqueOrThrow({ where: { id: otherCo.body.id }, select: { ownerId: true, owners: { select: { id: true } } } });
    check("V7 Project in C implemented by C (ownerIds omitted): the creator is its only Owner", cOwners.ownerId === creatorA.id && cOwners.owners.map((o) => o.id).join() === creatorA.id);
    check("V7b …readable by the creator only through that ownership (no Department / Implemented by rule reaches C)", (await hasProjectReadAccess(creatorA.id, Role.USER, gNone.id, cRef)) && !(await hasEffectiveEntityPermission(creatorA.id, Role.USER, gNone.id, C.id, "project.view")));
    as(creatorA);
    const patchC = await projectRoute.PATCH(req({ title: `renamed ${RUN_ID}` }, "PATCH"), ctx(otherCo.body.id));
    check("V8 creator cannot edit the Project created in C (403)", patchC.status === 403, String(patchC.status));
    const delC = await projectRoute.DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), ctx(otherCo.body.id));
    check("V9 creator cannot delete the Project created in C", delC.status === 403 || delC.status === 404, String(delC.status));
    check("V9b …it still exists", !!(await prisma.project.findUnique({ where: { id: otherCo.body.id } })));
    const reassign = await projectRoute.PATCH(req({ departmentId: C.id }, "PATCH"), ctx(own.body.id));
    check("V10 Department reassignment unchanged: moving the own Project (A) into C without rights there -> 403", reassign.status === 403, String(reassign.status));
    check("V10b …still belongs to A", (await prisma.project.findUnique({ where: { id: own.body.id }, select: { departmentId: true } }))?.departmentId === A.id);

    console.log("\nN — post-create navigation...\n");
    check("N1 creator = default Owner of the Project in C -> viewerCanView true, navigates to it", otherCo.body.viewerCanView === true && otherCo.body.nextHref === `/projects/${otherCo.body.id}`, JSON.stringify({ v: otherCo.body.viewerCanView, n: otherCo.body.nextHref }));
    check("N2 global creator without project.view, default Owner -> navigates to the Project", glob.body.viewerCanView === true && glob.body.nextHref === `/projects/${glob.body.id}`, JSON.stringify({ v: glob.body.viewerCanView, n: glob.body.nextHref }));

    console.log("\nO — read access comes from actual ownership, and nothing more...\n");
    const handedOff = await create(creatorA, "handed off", C.id, [C.id], { ownerIds: [nobody.id] });
    const hoRef = { id: handedOff.body.id, departmentId: C.id, projectRequestId: null };
    check("O1 creator assigns another Owner -> 201, Owners = [that user] only", handedOff.status === 201 && (await prisma.project.findUniqueOrThrow({ where: { id: handedOff.body.id }, select: { owners: { select: { id: true } } } })).owners.map((o) => o.id).join() === nobody.id, JSON.stringify(handedOff.body).slice(0, 160));
    check("O2 …the creator (no independent access to C) can NOT read it: creating grants nothing", !(await hasProjectReadAccess(creatorA.id, Role.USER, gNone.id, hoRef)));
    check("O3 …so viewerCanView false, nextHref = /projects (the creator can open the Project list)", handedOff.body.viewerCanView === false && handedOff.body.nextHref === "/projects", JSON.stringify({ v: handedOff.body.viewerCanView, n: handedOff.body.nextHref }));
    // globalCreator already owns the N2 Project, and Owners may open the Project lists (Manual Ownership) -> /projects.
    const globHanded = await create(globalCreator, "global handed off", C.id, [B.id], { ownerIds: [nobody.id] });
    check("O4 global creator (owns another Project) assigning another Owner -> not readable, nextHref = /projects (Owners may open the lists)", globHanded.status === 201 && globHanded.body.viewerCanView === false && globHanded.body.nextHref === "/projects", JSON.stringify({ v: globHanded.body.viewerCanView, n: globHanded.body.nextHref }));
    const freshGlobal = await mkUser("globalcreator2", gCreateOnly.id);
    const freshHanded = await create(freshGlobal, "fresh global handed off", C.id, [B.id], { ownerIds: [nobody.id] });
    check("O4b global creator without project.view who owns nothing, assigning another Owner -> not readable, nextHref = /dashboard", freshHanded.status === 201 && freshHanded.body.viewerCanView === false && freshHanded.body.nextHref === "/dashboard", JSON.stringify({ v: freshHanded.body.viewerCanView, n: freshHanded.body.nextHref }));
    check("O5 the assigned Owner (no permissions, no membership at all) CAN read it through ownership", await hasProjectReadAccess(nobody.id, Role.USER, gNone.id, hoRef));
    as(nobody);
    const ownerPatch = await projectRoute.PATCH(req({ title: `owner rename ${RUN_ID}` }, "PATCH"), ctx(handedOff.body.id));
    const ownerOwners = await projectRoute.PATCH(req({ ownerIds: [nobody.id, creatorA.id] }, "PATCH"), ctx(handedOff.body.id));
    const ownerMove = await projectRoute.PATCH(req({ departmentId: A.id }, "PATCH"), ctx(handedOff.body.id));
    const ownerDel = await projectRoute.DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), ctx(handedOff.body.id));
    const hoAfter = await prisma.project.findUnique({ where: { id: handedOff.body.id }, select: { title: true, departmentId: true, owners: { select: { id: true } } } });
    check("O6 ownership grants no edit / Owner change / Department move / delete (all 403, Project unchanged)", [ownerPatch.status, ownerOwners.status, ownerMove.status].every((st) => st === 403) && (ownerDel.status === 403 || ownerDel.status === 404) && hoAfter?.title === `handed off ${RUN_ID}` && hoAfter?.departmentId === C.id && hoAfter?.owners.map((o) => o.id).join() === nobody.id, JSON.stringify([ownerPatch.status, ownerOwners.status, ownerMove.status, ownerDel.status]));
    check("O7 ownership creates no Department membership", (await prisma.departmentMembership.count({ where: { userId: nobody.id } })) === 0);
    let ownerPermLeak = false;
    for (const key of ["project.view", "project.create", "project.edit", "project.delete"]) if (await hasEffectiveEntityPermission(nobody.id, Role.USER, gNone.id, C.id, key)) ownerPermLeak = true;
    check("O8 ownership grants no Department permission in C (view / create / edit / delete) and no Department Project list", !ownerPermLeak && "denied" in ((await buildProjectListWhere(nobody.id, Role.USER, C.id)) as any));
    check("O9 ownership grants no extra Project scope: the Owner cannot read another C Project it does not own", !(await hasProjectReadAccess(nobody.id, Role.USER, gNone.id, cRef)));
    // Removing the creator from the Owners removes the access it gave (fixture-only Project).
    await prisma.project.update({ where: { id: otherCo.body.id }, data: { ownerId: nobody.id, owners: { set: [{ id: nobody.id }] } } });
    check("O10 creator removed as Owner of the C Project -> read access gone (it came from ownership, not creation)", !(await hasProjectReadAccess(creatorA.id, Role.USER, gNone.id, cRef)) && (await hasProjectReadAccess(nobody.id, Role.USER, gNone.id, cRef)));

    console.log("\nI — Implemented by unchanged...\n");
    const crossImpl = await create(creatorA, "cross impl", A.id, [B.id, C.id]);
    check("I1 implemented by Departments of two Companies (no rights there) -> 201 with exactly those", crossImpl.status === 201 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: crossImpl.body.id } })) === 2);
    const inactiveImpl = await create(creatorA, "inactive impl", A.id, [OFF.id]);
    check("I2 inactive Implemented by Department still rejected (400)", inactiveImpl.status === 400, String(inactiveImpl.status));
    const noImpl = await create(creatorA, "no impl", A.id, []);
    check("I3 Implemented by still required (empty list fails validation: 422, nothing created)", noImpl.status === 422 && !(await prisma.project.findFirst({ where: { title: `no impl ${RUN_ID}` } })), String(noImpl.status));

    console.log("\nP — /projects/new page...\n");
    const active = await listActiveDepartmentPickerOptions();
    const render = async (u: U, cookie?: string) => { as(u); activeDepartmentCookie = cookie; return NewProjectPage({ searchParams: Promise.resolve({}) } as any); };
    const tree = await render(creatorA, A.id);
    const form = findElement(tree, ProjectForm);
    check("P1 the form is rendered for an authorized creator", !!form);
    const belongs = (form?.props.businessDepartments ?? []) as { id: string; companyName?: string | null }[];
    check(`P2 Belongs to offers every active Department (${belongs.length} = ${active.length})`, belongs.length === active.length && active.every((d) => belongs.some((b) => b.id === d.id)));
    check("P3 …including other Departments and another Company's (B, C), never the inactive one", belongs.some((d) => d.id === B.id) && belongs.some((d) => d.id === C.id) && !belongs.some((d) => d.id === OFF.id));
    check("P4 …with Company names (Department · Company presentation)", belongs.find((d) => d.id === C.id)?.companyName === coY.name);
    check("P5 Belongs to and Implemented by use the same list", JSON.stringify(belongs.map((d) => d.id)) === JSON.stringify((form?.props.implementationOptions ?? []).map((d: { id: string }) => d.id)));
    check("P6 default selection unchanged: active header Department where the user may create (A)", form?.props.defaultDepartmentId === A.id);
    const treeOther = await render(creatorA, B.id);
    check("P7 default selection unchanged: header on a Department without own project.create -> the single creatable Department (A)", findElement(treeOther, ProjectForm)?.props.defaultDepartmentId === A.id);
    const treeGlobal = await render(globalCreator);
    const formGlobal = findElement(treeGlobal, ProjectForm);
    check("P8 global creator with no membership: form rendered with every active Department (no 'No department' dead end)", !!formGlobal && formGlobal.props.businessDepartments.length === active.length && formGlobal.props.defaultDepartmentId === undefined);
    const redirected = await render(viewerA).then(() => false).catch((e) => String((e as any)?.digest ?? (e as Error)?.message).includes("NEXT_REDIRECT"));
    check("P9 user without project.create is still redirected away from /projects/new", redirected);
    check("P10 attachments gating unchanged: project.edit Departments only (A editable; B/C not)", (form?.props.editableDepartmentIds ?? []).includes(A.id) && !(form?.props.editableDepartmentIds ?? []).includes(B.id) && !(form?.props.editableDepartmentIds ?? []).includes(C.id));
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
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

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
