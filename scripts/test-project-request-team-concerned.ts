/**
 * Project Request "Team Concerned" as Departments, its mapping to the
 * Project's "Implemented by", Project Edit implementation options and the
 * empty Intermediate Approver default.
 *
 *  1. POST /api/project-requests persists Team Concerned as Department
 *     relations — any ACTIVE Department in any Company, regardless of the
 *     requester's memberships; unknown / inactive / duplicate ids rejected;
 *     optional (empty by default); historical free text still displays.
 *  2. listActiveDepartmentPickerOptions: every active Department of every
 *     Company with its Company (direct or via Business Unit), no inactive.
 *  3. Project setup (/projects/new?projectRequestId=…): "Implemented by"
 *     starts from the Team Concerned Departments the user may implement in;
 *     the others are named, never silently dropped; empty Team Concerned
 *     keeps the previous (empty) behaviour. Creating the Project maps the
 *     selection to implementationWorkspaces; Department Belongs to stays the
 *     request's own; creation authorization is unchanged.
 *  4. GET /api/projects/[id]: editors get every active Department (with
 *     Company) as "Implemented by" options, viewers get none.
 *  5. The request form starts with no Intermediate Approver and no Team
 *     Concerned selected.
 *
 * Real route handlers, server pages and rows; only @/lib/auth, next/headers
 * and next/navigation are stubbed.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-request-team-concerned.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
import { readFileSync } from "node:fs";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
function findAll(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (node == null || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out; }
  if (pred(node)) out.push(node);
  const ch = node.props?.children;
  if (ch !== undefined) findAll(ch, pred, out);
  return out;
}
let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined, set: () => {} }), headers: async () => new Headers() } });
mock.module("next/navigation", { namedExports: { redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); }, notFound: () => { throw new Error("NOT_FOUND"); } } });
const RUN_ID = Date.now();

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource } = await import("@prisma/client");
  const { createDepartment, listActiveDepartmentPickerOptions } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { formatTeamConcerned, TEAM_CONCERNED_DEPARTMENTS_SELECT } = await import("@/lib/project-request-team-concerned");
  const requestsPOST = (await import("@/app/api/project-requests/route")).POST;
  const projectsPOST = (await import("@/app/api/projects/route")).POST;
  const adminPOST = (await import("@/app/api/project-requests/[id]/admin/route")).POST;
  const { resolveDepartmentForCreate } = await import("@/lib/services/department-scope-service");
  const setupPOST = (await import("@/app/api/project-requests/[id]/project/route")).POST;
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const { default: NewProjectPage } = await import("@/app/(main)/projects/new/page");
  const { ProjectForm } = await import("@/components/projects/project-form");

  const ids = { depts: [] as string[], companies: [] as string[], bus: [] as string[], users: [] as string[], roleIds: [] as string[], roleKeys: [] as string[], requests: [] as string[], projects: [] as string[], expense: [] as string[] };
  const jsonReq = (b: unknown, method = "POST") => new NextRequest("http://localhost/x", { method, headers: { "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(b) });
  const as = (u: { id: string }, role: any = Role.USER) => { currentSession = { user: { id: u.id, role, customRoleId: null } }; };
  const user = async (tag: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `ptc-${tag}-${RUN_ID}@kinsen.gr`, name: `PTC ${tag} ${RUN_ID}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
  const deptRole = async (tag: string, keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PTC_${tag}_${RUN_ID}`, name: `PTC ${tag} ${RUN_ID}`, isBuiltIn: false, scope: "DEPARTMENT" as any, isActive: true } });
    ids.roleIds.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) => membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const submit = async (extra: Record<string, unknown>) => {
    const res = await requestsPOST(jsonReq({ title: `PTC Request ${RUN_ID} ${ids.requests.length}`, importance: 2, departmentId: deptA.id, intermediateApproverIds: [], skipIntermediateApproval: true, ...extra }));
    const body = await res.json().catch(() => ({}));
    if (body?.id) ids.requests.push(body.id);
    return { status: res.status, body };
  };

  let deptA: { id: string };
  try {
    // Company X: A (requester's own), B (via Business Unit); Company Y: C; inactive D.
    const coX = await prisma.company.create({ data: { name: `PTC Co X ${RUN_ID}`, normalizedName: normalizeCompanyName(`PTC Co X ${RUN_ID}`) } });
    const coY = await prisma.company.create({ data: { name: `PTC Co Y ${RUN_ID}`, normalizedName: normalizeCompanyName(`PTC Co Y ${RUN_ID}`) } });
    ids.companies.push(coX.id, coY.id);
    const buX = await prisma.businessUnit.create({ data: { name: `PTC BU X ${RUN_ID}`, companyId: coX.id } as any });
    ids.bus.push(buX.id);
    deptA = await createDepartment({ name: `PTC A ${RUN_ID}`, slug: `ptc-a-${RUN_ID}`, companyId: coX.id });
    const deptB = await createDepartment({ name: `PTC B ${RUN_ID}`, slug: `ptc-b-${RUN_ID}`, businessUnitId: buX.id });
    const deptC = await createDepartment({ name: `PTC C ${RUN_ID}`, slug: `ptc-c-${RUN_ID}`, companyId: coY.id });
    const deptD = await createDepartment({ name: `PTC D ${RUN_ID}`, slug: `ptc-d-${RUN_ID}`, companyId: coY.id });
    await prisma.department.update({ where: { id: deptD.id }, data: { isActive: false } });
    ids.depts.push(deptA.id, deptB.id, deptC.id, deptD.id);

    const viewRole = await deptRole("VIEW", ["project.view"]);
    const approveRole = await deptRole("APPROVE", ["projectRequest.approve", "project.view"]);
    const createRole = await deptRole("CREATE", ["project.create", "project.view", "project.edit"]);
    const requester = await user("requester");
    await member(requester.id, deptA.id, viewRole.id); // member of A only
    const setupUser = await user("setup");
    await member(setupUser.id, deptA.id, approveRole.id);
    await member(setupUser.id, deptB.id, createRole.id); // may implement in B, not in C
    const viewer = await user("viewer");
    await member(viewer.id, deptA.id, viewRole.id);
    const expense = await prisma.projectExpenseType.create({ data: { name: `PTC Expense ${RUN_ID}` } });
    ids.expense.push(expense.id);

    // ── 1. Persistence ──────────────────────────────────────────────────────
    console.log("\n1. Team Concerned persisted as Department relations");
    as(requester);
    const r1 = await submit({ teamConcernedDepartmentIds: [deptC.id, deptB.id] });
    const row1 = r1.body.id ? await prisma.projectRequest.findUniqueOrThrow({ where: { id: r1.body.id }, select: { teamConcerned: true, teamConcernedDepartments: TEAM_CONCERNED_DEPARTMENTS_SELECT } }) : null;
    check("1a. Departments of two Companies, none of them the requester's membership (B via Business Unit, C) -> 201", r1.status === 201, JSON.stringify(r1));
    check("1b. ...stored as Department relations (ids), no comma-separated text", !!row1 && row1.teamConcerned === null && row1.teamConcernedDepartments.map((d) => d.id).sort().join() === [deptB.id, deptC.id].sort().join());
    check("1c. ...displayed as 'Department · Company' (Company via Business Unit too)", !!row1 && formatTeamConcerned(row1.teamConcernedDepartments, row1.teamConcerned) === `PTC B ${RUN_ID} · PTC Co X ${RUN_ID}, PTC C ${RUN_ID} · PTC Co Y ${RUN_ID}`, row1 ? formatTeamConcerned(row1.teamConcernedDepartments, row1.teamConcerned) : "");
    const before = await prisma.projectRequest.count({ where: { requesterId: requester.id } });
    const inactive = await submit({ teamConcernedDepartmentIds: [deptD.id] });
    const unknown = await submit({ teamConcernedDepartmentIds: ["no-such-department"] });
    const dup = await submit({ teamConcernedDepartmentIds: [deptB.id, deptB.id] });
    check("1d. inactive -> 400, unknown -> 400, duplicate -> rejected; nothing created", inactive.status === 400 && unknown.status === 400 && (dup.status === 400 || dup.status === 422) && (await prisma.projectRequest.count({ where: { requesterId: requester.id } })) === before, `${inactive.status} ${unknown.status} ${dup.status}`);
    const r2 = await submit({});
    const row2 = r2.body.id ? await prisma.projectRequest.findUniqueOrThrow({ where: { id: r2.body.id }, select: { teamConcerned: true, _count: { select: { teamConcernedDepartments: true } } } }) : null;
    check("1e. optional: omitted -> 201 with no Departments", r2.status === 201 && row2?._count.teamConcernedDepartments === 0);
    check("1f. historical free text still displays; nothing at all -> 'Not recorded'", formatTeamConcerned([], "Finance team") === "Finance team" && formatTeamConcerned([], null) === "Not recorded" && formatTeamConcerned(undefined, "  ") === "Not recorded");

    // ── 2. Option list ──────────────────────────────────────────────────────
    console.log("\n2. Every active Department of every Company, with its Company");
    const options = await listActiveDepartmentPickerOptions();
    const opt = (id: string) => options.find((o) => o.id === id);
    check("2a. A, B, C listed with their Companies (B through its Business Unit); inactive D excluded", opt(deptA.id)?.companyName === `PTC Co X ${RUN_ID}` && opt(deptB.id)?.companyName === `PTC Co X ${RUN_ID}` && opt(deptC.id)?.companyName === `PTC Co Y ${RUN_ID}` && !opt(deptD.id));

    // ── 3. Project setup ────────────────────────────────────────────────────
    console.log("\n3. Project setup: Team Concerned -> Implemented by (all active, regardless of permissions)");
    const approve = async (id: string) => prisma.projectRequest.update({ where: { id }, data: { status: "APPROVED", approverId: setupUser.id, approvedAt: new Date() } });
    // r3: Team Concerned B, C and E — E is deactivated after submission (historical selection).
    const deptE = await createDepartment({ name: `PTC E ${RUN_ID}`, slug: `ptc-e-${RUN_ID}`, companyId: coY.id });
    ids.depts.push(deptE.id);
    as(requester);
    const r3 = await submit({ teamConcernedDepartmentIds: [deptB.id, deptC.id, deptE.id] });
    await prisma.department.update({ where: { id: deptE.id }, data: { isActive: false } });
    await approve(r1.body.id);
    await approve(r3.body.id);
    as(setupUser);
    const el = await NewProjectPage({ searchParams: Promise.resolve({ projectRequestId: r1.body.id }) } as any);
    const form = findAll(el, (n) => n.type === ProjectForm)[0]?.props;
    check("3a. setup pre-selects ALL active Team Concerned Departments (B and C) — not filtered by the creator's memberships/permissions (no project.create in C)", JSON.stringify([...(form?.initialImplementedBy ?? [])].sort()) === JSON.stringify([deptB.id, deptC.id].sort()), JSON.stringify(form?.initialImplementedBy));
    check("3b. Implemented by options = every active Department of every Company (incl. C), with Company; inactive D excluded", (form?.implementationOptions ?? []).some((o: any) => o.id === deptC.id && o.companyName === `PTC Co Y ${RUN_ID}`) && !(form?.implementationOptions ?? []).some((o: any) => o.id === deptD.id));
    check("3c. Department Belongs to defaults to the request's own (A); its options = A + Departments where the user may create Projects (B), never C", form?.fixedDepartmentId === deptA.id && JSON.stringify((form?.businessDepartments ?? []).map((d: any) => d.id).sort()) === JSON.stringify([deptA.id, deptB.id].sort()));
    const el3 = await NewProjectPage({ searchParams: Promise.resolve({ projectRequestId: r3.body.id }) } as any);
    const form3 = findAll(el3, (n) => n.type === ProjectForm)[0]?.props;
    check("3d. an inactive historical Team Concerned Department (E) is not pre-selected but NAMED, never silently lost", JSON.stringify([...(form3?.initialImplementedBy ?? [])].sort()) === JSON.stringify([deptB.id, deptC.id].sort()) && JSON.stringify(form3?.teamConcernedNotSelectable) === JSON.stringify([`PTC E ${RUN_ID} · PTC Co Y ${RUN_ID}`]), JSON.stringify(form3?.teamConcernedNotSelectable));
    check("3e. ...and it stays on the request", (await prisma.projectRequest.findUniqueOrThrow({ where: { id: r3.body.id }, select: { teamConcernedDepartments: { select: { id: true } } } })).teamConcernedDepartments.some((d) => d.id === deptE.id));
    await approve(r2.body.id);
    const el2 = await NewProjectPage({ searchParams: Promise.resolve({ projectRequestId: r2.body.id }) } as any);
    const form2 = findAll(el2, (n) => n.type === ProjectForm)[0]?.props;
    check("3f. empty Team Concerned keeps the previous behaviour (nothing pre-selected, nothing listed)", (form2?.initialImplementedBy ?? []).length === 0 && (form2?.teamConcernedNotSelectable ?? []).length === 0);
    const formSrc = readFileSync("components/projects/project-form.tsx", "utf8");
    check("3g. the pre-selection is only the INITIAL value of the editable Implemented by state (fromRequest mode only)", /useState<string\[\]>\(\(\) => \(mode === "fromRequest" && initialImplementedBy \? initialImplementedBy : \[\]\)\)/.test(formSrc));
    const setupBody = (extra: Record<string, unknown>) => ({ title: `PTC Project ${RUN_ID}`, ownerIds: [setupUser.id], expectedStartDate: "2027-01-04", expectedFinishDate: "2027-01-15", expenseTypeId: expense.id, ...extra });
    const otherDest = await setupPOST(jsonReq(setupBody({ departmentId: deptC.id, implementationWorkspaces: [{ departmentId: deptB.id }] })), { params: Promise.resolve({ id: r1.body.id }) });
    check("3h. a destination (Belongs to C) without project.create there -> 403, nothing created", otherDest.status === 403 && (await prisma.project.count({ where: { projectRequestId: r1.body.id } })) === 0, String(otherDest.status));
    const inactiveImpl = await setupPOST(jsonReq(setupBody({ implementationWorkspaces: [{ departmentId: deptB.id }, { departmentId: deptE.id }] })), { params: Promise.resolve({ id: r1.body.id }) });
    check("3i. an inactive Department can't be newly implemented by (400), nothing created", inactiveImpl.status === 400 && (await prisma.project.count({ where: { projectRequestId: r1.body.id } })) === 0, String(inactiveImpl.status));
    const created = await setupPOST(jsonReq(setupBody({ implementationWorkspaces: form!.initialImplementedBy.map((d: string) => ({ departmentId: d })) })), { params: Promise.resolve({ id: r1.body.id }) });
    const createdBody = await created.json();
    if (createdBody.id) ids.projects.push(createdBody.id);
    const project = createdBody.id ? await prisma.project.findUniqueOrThrow({ where: { id: createdBody.id }, select: { departmentId: true, implementationWorkspaces: { select: { departmentId: true } } } }) : null;
    check("3j. creating with the pre-selection -> 201; implemented by B and C (two Companies, no project.create in C); Belongs to = A", created.status === 201 && !!project && project.departmentId === deptA.id && project.implementationWorkspaces.map((w) => w.departmentId).sort().join() === [deptB.id, deptC.id].sort().join(), JSON.stringify(createdBody).slice(0, 200));
    check("3k. ...and the creator gained nothing in C (still can't create Projects there)", "denied" in (await resolveDepartmentForCreate(setupUser.id, Role.USER, deptC.id, "project.create")));
    const reqAfter = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r1.body.id }, select: { teamConcernedDepartments: { select: { id: true } } } });
    check("3l. the request keeps its Team Concerned Departments (visible throughout the workflow)", reqAfter.teamConcernedDepartments.length === 2);

    // ── 3M. Manual creation: project.create in the destination only ─────────
    console.log("\n3M. Manual creation: project.create in the destination only, cross-company implementation");
    const creatorA = await user("creator-a");
    await member(creatorA.id, deptA.id, createRole.id); // project.create only in A
    as(creatorA);
    const manual = await projectsPOST(jsonReq({ title: `PTC Manual ${RUN_ID}`, departmentId: deptA.id, implementationWorkspaces: [{ departmentId: deptB.id }, { departmentId: deptC.id }] }));
    const manualBody = await manual.json();
    if (manualBody.id) ids.projects.push(manualBody.id);
    check("3M-a. creator with project.create ONLY in the destination (A) creates a Project implemented by B (Co X) and C (Co Y) -> 201", manual.status === 201 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: manualBody.id } })) === 2, `${manual.status} ${JSON.stringify(manualBody).slice(0, 160)}`);
    // Owner-approved rule: Belongs to may be ANY active Department for an
    // authorized Project creator (C is in another Company, no membership).
    const manualOther = await projectsPOST(jsonReq({ title: `PTC Manual other ${RUN_ID}`, departmentId: deptC.id, implementationWorkspaces: [{ departmentId: deptA.id }] }));
    const manualOtherBody = await manualOther.json();
    if (manualOtherBody.id) ids.projects.push(manualOtherBody.id);
    check("3M-b. ...and may create one belonging to C (other Company, no project.create there) -> 201, without gaining membership in C", manualOther.status === 201 && !(await prisma.departmentMembership.findFirst({ where: { userId: creatorA.id, departmentId: deptC.id } })), `${manualOther.status}`);
    as(viewer);
    const noCreate = await projectsPOST(jsonReq({ title: `PTC Manual viewer ${RUN_ID}`, departmentId: deptA.id, implementationWorkspaces: [{ departmentId: deptB.id }] }));
    check("3M-c. a user without project.create anywhere -> 403", noCreate.status === 403);
    as(creatorA);
    const manualInactive = await projectsPOST(jsonReq({ title: `PTC Manual inactive ${RUN_ID}`, departmentId: deptA.id, implementationWorkspaces: [{ departmentId: deptE.id }] }));
    check("3M-d. an inactive Department can't be implemented by (400)", manualInactive.status === 400, String(manualInactive.status));

    // ── 4. Project Edit options ─────────────────────────────────────────────
    console.log("\n4. Project Edit: Implemented by");
    const pmA = await user("pm-a");
    await member(pmA.id, deptA.id, createRole.id); // project.edit where the Project belongs (A)
    as(pmA);
    const getEditor = await projectRoute.GET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: createdBody.id }) });
    const editorBody = await getEditor.json();
    const editorOptions: { id: string; companyName: string | null }[] = editorBody.implementationOptions ?? [];
    check("4a. an editor (project.edit in A) gets every active Department of every Company, with Company", getEditor.status === 200 && editorOptions.some((o) => o.id === deptC.id && o.companyName === `PTC Co Y ${RUN_ID}`) && editorOptions.some((o) => o.id === deptA.id) && !editorOptions.some((o) => o.id === deptD.id));
    as(viewer);
    const getViewer = await projectRoute.GET(jsonReq(undefined, "GET"), { params: Promise.resolve({ id: createdBody.id }) });
    const viewerBody = getViewer.status === 200 ? await getViewer.json() : {};
    check("4b. a read-only viewer gets no implementation options", getViewer.status !== 200 || (viewerBody.implementationOptions ?? []).length === 0, String(getViewer.status));
    as(setupUser);
    const removeC = await projectRoute.PATCH(jsonReq({ implementationWorkspaces: [{ departmentId: deptB.id }] }, "PATCH"), { params: Promise.resolve({ id: createdBody.id }) });
    check("4c. without project.edit where the Project belongs (A), changing Implemented by -> 403, unchanged", removeC.status === 403 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: createdBody.id } })) === 2, String(removeC.status));
    const editTitle = await projectRoute.PATCH(jsonReq({ title: `PTC hijack ${RUN_ID}` }, "PATCH"), { params: Promise.resolve({ id: createdBody.id }) });
    // Project Edit through Implemented by: setupUser holds project.edit in B,
    // one of the Project's implementing Departments — normal editing is
    // allowed (Implemented by management above stays refused, 4c).
    check("4d. ...but, holding project.edit in an implementing Department (B), may edit normal fields -> 200", editTitle.status === 200 && (await prisma.project.findUniqueOrThrow({ where: { id: createdBody.id }, select: { title: true } })).title === `PTC hijack ${RUN_ID}`, String(editTitle.status));
    as(pmA);
    const removeC2 = await projectRoute.PATCH(jsonReq({ implementationWorkspaces: [{ departmentId: deptB.id }] }, "PATCH"), { params: Promise.resolve({ id: createdBody.id }) });
    const readdC = await projectRoute.PATCH(jsonReq({ implementationWorkspaces: [{ departmentId: deptB.id }, { departmentId: deptC.id }] }, "PATCH"), { params: Promise.resolve({ id: createdBody.id }) });
    check("4e. project.edit where the Project belongs (A) removes and re-adds C of another Company -> 200", removeC2.status === 200 && readdC.status === 200 && (await prisma.projectImplementationWorkspace.count({ where: { projectId: createdBody.id, departmentId: deptC.id } })) === 1, `${removeC2.status} ${readdC.status}`);

    // ── 4A. Admin Project Request edit ─────────────────────────────────────
    console.log("\n4A. Administrator edits Team Concerned (relational) -> Project setup");
    const admin = await user("admin", Role.ADMIN);
    as(admin, Role.ADMIN);
    const legacyRow = await prisma.projectRequest.update({ where: { id: r2.body.id }, data: { teamConcerned: "Legacy operations team" }, select: { title: true, importance: true, departmentId: true } });
    const adminEdit = (id: string, teamIds: string[], title: string) =>
      adminPOST(jsonReq({ action: "edit", reason: "Correcting Team Concerned.", title, importance: 2, departmentId: deptA.id, replacesExisting: false, teamConcernedDepartmentIds: teamIds }), { params: Promise.resolve({ id }) });
    const e1 = await adminEdit(r2.body.id, [deptC.id, deptB.id], legacyRow.title);
    const r2After = await prisma.projectRequest.findUniqueOrThrow({ where: { id: r2.body.id }, select: { teamConcerned: true, teamConcernedDepartments: { select: { id: true } } } });
    check("4A-a. admin edit sets Team Concerned Departments (B, C) -> 200; persisted as relations", e1.status === 200 && r2After.teamConcernedDepartments.map((d) => d.id).sort().join() === [deptB.id, deptC.id].sort().join(), String(e1.status));
    check("4A-b. the historical free text is preserved untouched (read-only)", r2After.teamConcerned === "Legacy operations team");
    as(setupUser);
    const elAdmin = await NewProjectPage({ searchParams: Promise.resolve({ projectRequestId: r2.body.id }) } as any);
    const formAdmin = findAll(elAdmin, (n) => n.type === ProjectForm)[0]?.props;
    check("4A-c. Project setup reflects the admin's change (pre-selects B and C)", JSON.stringify([...(formAdmin?.initialImplementedBy ?? [])].sort()) === JSON.stringify([deptB.id, deptC.id].sort()), JSON.stringify(formAdmin?.initialImplementedBy));
    as(admin, Role.ADMIN);
    const r3Title = (await prisma.projectRequest.findUniqueOrThrow({ where: { id: r3.body.id }, select: { title: true } })).title;
    const keepInactive = await adminEdit(r3.body.id, [deptB.id, deptE.id], r3Title);
    check("4A-d. keeping an already-selected, since-deactivated Department (E) is allowed (never silently lost) -> 200", keepInactive.status === 200 && (await prisma.projectRequest.findUniqueOrThrow({ where: { id: r3.body.id }, select: { teamConcernedDepartments: { select: { id: true } } } })).teamConcernedDepartments.some((d) => d.id === deptE.id), String(keepInactive.status));
    const addInactive = await adminEdit(r3.body.id, [deptB.id, deptE.id, deptD.id], r3Title);
    check("4A-e. newly adding an inactive Department (D) -> rejected (422 invalid input), nothing changed", addInactive.status === 422 && !(await prisma.projectRequest.findUniqueOrThrow({ where: { id: r3.body.id }, select: { teamConcernedDepartments: { select: { id: true } } } })).teamConcernedDepartments.some((d) => d.id === deptD.id), String(addInactive.status));
    const unknown2 = await adminEdit(r3.body.id, ["no-such-department"], r3Title);
    check("4A-f. unknown Department -> rejected (422 invalid input)", unknown2.status === 422, String(unknown2.status));
    const panelSrc = readFileSync("components/project-requests/admin-management-panel.tsx", "utf8");
    check("4A-g. the admin panel uses the same Department multi-select (Department · Company), sends ids, no free-text editor", /<WorkspaceMultiSelect[\s\S]*?id="pr-admin-team"[\s\S]*?alwaysShowCompany/.test(panelSrc) && /teamConcernedDepartmentIds: form\.teamConcernedDepartmentIds/.test(panelSrc) && !/teamConcerned: form\.teamConcerned/.test(panelSrc));

    // ── 5. Request form defaults ────────────────────────────────────────────
    console.log("\n5. Request form defaults");
    const reqFormSrc = readFileSync("components/project-requests/project-request-form.tsx", "utf8");
    check("5a. Intermediate Approver(s) and Team Concerned both start EMPTY; no automatic manager pre-selection", /intermediateApproverIds: \[\],/.test(reqFormSrc) && /teamConcernedDepartmentIds: \[\],/.test(reqFormSrc) && !/defaultIntermediateApproverIds/.test(reqFormSrc));
    check("5b. Team Concerned uses WorkspaceMultiSelect labelled Department · Company", /<WorkspaceMultiSelect[\s\S]*?id="teamConcernedDepartmentIds"[\s\S]*?alwaysShowCompany/.test(reqFormSrc));
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requestAudit", () => (prisma as any).projectRequestAuditEvent?.deleteMany?.({ where: { projectRequestId: { in: ids.requests } } })],
      ["requestApprovers", () => prisma.projectRequestIntermediateApprover.deleteMany({ where: { projectRequestId: { in: ids.requests } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["expense", () => prisma.projectExpenseType.deleteMany({ where: { id: { in: ids.expense } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roleIds } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: ids.depts } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["businessUnits", () => prisma.businessUnit.deleteMany({ where: { id: { in: ids.bus } } })],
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
