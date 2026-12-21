/**
 * Project Parent — API / service / DB integration test.
 *
 * Calls the REAL route handlers and the real ticket-free Project detail
 * page against the local database, with mocked @/lib/auth, next/headers
 * and the Project realtime publisher (captured).
 *
 *  A. Authorization of the Admin API (ADMIN only) and the picker.
 *  B. CRUD, trimmed / case-insensitive unique names (API + DB, concurrent).
 *  C. Linking Projects from different Workspaces, manual via Admin.
 *  D. Reassignment confirmation, stale-write protection, concurrency.
 *  E. Unlink + delete safeguards (Projects never deleted).
 *  F. Project Details API: project.edit (department-aware), request-origin only, only parentId changes.
 *  G. No cross-Project escalation; picker exposes no sibling Projects.
 *  H. Workspace transfer keeps the association.
 *  I. Overview + header props; realtime + structured logging.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-parents.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); failed++; }
}

const RUN_ID = Date.now();
const TAG = `PP-${RUN_ID}`;
let currentSession: any = null;
let invalidations = 0;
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
const textOf = (node: any): string => (node == null || typeof node === "boolean" ? "" : typeof node !== "object" ? String(node) : Array.isArray(node) ? node.map(textOf).join("") : textOf(node.props?.children));

async function main() {
  const realInvalidation = await import("@/lib/realtime/project-list-invalidation");
  mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { ...realInvalidation, publishProjectListInvalidation: () => { invalidations++; } } });
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, ProjectRequestStatus, RoleScope } = await import("@prisma/client");
  const { getNavVisibilityFlags } = await import("@/lib/services/department-scope-service");
  const { default: ProjectParentsAdminPage } = await import("@/app/(main)/projects/project-parents/page");
  const { default: LegacyAdminProjectParentsPage } = await import("@/app/(main)/admin/project-parents/page");
  const { createDepartment } = await import("@/lib/services/department-service");
  const adminList = await import("@/app/api/admin/project-parents/route");
  const adminOne = await import("@/app/api/admin/project-parents/[id]/route");
  const adminProjects = await import("@/app/api/admin/project-parents/[id]/projects/route");
  const adminLinkable = await import("@/app/api/admin/project-parents/linkable-projects/route");
  const picker = await import("@/app/api/project-parents/route");
  const projectParent = await import("@/app/api/projects/[id]/parent/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const projectsList = await import("@/app/api/projects/route");
  const { hasProjectViewAccess } = await import("@/lib/services/project-access-service");
  const { default: ProjectDetailPage } = await import("@/app/(main)/projects/[id]/page");
  const { ProjectDetailHeader } = await import("@/components/projects/project-detail-header");

  const origInfo = console.info;
  console.info = (...a: any[]) => { try { const j = JSON.parse(String(a[0])); if (j?.event === "project_parent_association_changed") { logs.push(j); return; } } catch {} origInfo(...a); };

  const url = (p: string) => `http://localhost${p}`;
  const jreq = (method: string, path: string, body?: unknown) => new NextRequest(url(path), body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const P = (id: string) => ({ params: Promise.resolve({ id }) });
  const as = (u: { id: string; role: any } | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: null } } : null; };
  const create = (name: string, description?: string) => adminList.POST(jreq("POST", "/api/admin/project-parents", { name, description }));
  const linkAdmin = (parentId: string, projectId: string, expectedCurrentParentId: string | null, confirmReassign?: boolean) =>
    adminProjects.POST(jreq("POST", `/api/admin/project-parents/${parentId}/projects`, { projectId, expectedCurrentParentId, confirmReassign }), P(parentId));
  const unlinkAdmin = (parentId: string, projectId: string, expectedCurrentParentId: string | null) =>
    adminProjects.DELETE(jreq("DELETE", `/api/admin/project-parents/${parentId}/projects`, { projectId, expectedCurrentParentId }), P(parentId));
  const putParent = (projectId: string, body: unknown) => projectParent.PUT(jreq("PUT", `/api/projects/${projectId}/parent`, body), P(projectId));
  const parentOf = async (projectId: string) => (await prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { parentId: true } })).parentId;

  const deptIds: string[] = [], userIds: string[] = [], projectIds: string[] = [], requestIds: string[] = [], customRoleKeys: string[] = [];
  const parentNamePrefix = `${TAG}`;
  try {
    const deptA = await createDepartment({ name: `${TAG} A`, slug: `pp-a-${RUN_ID}` });
    const deptB = await createDepartment({ name: `${TAG} B`, slug: `pp-b-${RUN_ID}` });
    deptIds.push(deptA.id, deptB.id);
    const mkUser = async (s: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `pp-${s}-${RUN_ID}@example.com`, name: `PP ${s}`, role, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x", isActive: true } }); userIds.push(u.id); return u; };
    const admin = await mkUser("admin", Role.ADMIN);
    const pmA = await mkUser("pm-a"); // PROJECT_MANAGER in A only (project.edit)
    await membershipFixture.create({ data: { userId: pmA.id, departmentId: deptA.id, role: DepartmentRole.PROJECT_MANAGER, source: MembershipSource.MANUAL, isActive: true } });
    const viewerA = await mkUser("viewer-a"); // VIEWER in A (no project.edit)
    await membershipFixture.create({ data: { userId: viewerA.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isActive: true } });

    const mkRequest = async (deptId: string, t: string) => { const r = await prisma.projectRequest.create({ data: { title: `${TAG} ${t}`, description: "x", importance: 2, teamConcerned: "IT", expectedBenefits: "x", requesterId: admin.id, departmentId: deptId, status: ProjectRequestStatus.APPROVED } }); requestIds.push(r.id); return r; };
    const mkProject = async (deptId: string, t: string, fromRequest: boolean) => {
      const pr = fromRequest ? await mkRequest(deptId, t) : null;
      const p = await fixtureCreateProject(prisma, { data: { title: `${TAG} ${t}`, ownerId: admin.id, departmentId: deptId, status: ProjectStatus.IN_PROGRESS, projectRequestId: pr?.id ?? null } });
      projectIds.push(p.id);
      return p;
    };
    const reqA = await mkProject(deptA.id, "Req A", true);
    const reqA2 = await mkProject(deptA.id, "Req A2", true);
    const manualA = await mkProject(deptA.id, "Manual A", false);
    const reqB = await mkProject(deptB.id, "Req B", true);
    const projectsBefore = await prisma.project.count();

    // ── A. Authorization ──
    console.log("\n=== A. Authorization ===\n");
    as(null);
    check("A1. unauthenticated admin GET -> 401", (await adminList.GET(jreq("GET", "/api/admin/project-parents"))).status === 401);
    as(pmA);
    const nonAdmin = await Promise.all([
      adminList.GET(jreq("GET", "/api/admin/project-parents")),
      create(`${parentNamePrefix} Sneaky`),
      adminOne.PATCH(jreq("PATCH", "/api/admin/project-parents/x", { name: "y" }), P("x")),
      adminOne.DELETE(jreq("DELETE", "/api/admin/project-parents/x"), P("x")),
      adminProjects.GET(jreq("GET", "/api/admin/project-parents/x/projects"), P("x")),
      linkAdmin("x", reqA.id, null),
      unlinkAdmin("x", reqA.id, "x"),
      adminLinkable.GET(jreq("GET", "/api/admin/project-parents/linkable-projects?search=PP")),
    ]);
    check("A2. every Admin endpoint -> 403 for a non-admin (even with project.edit)", nonAdmin.every((r) => r.status === 403), nonAdmin.map((r) => r.status));
    check("A2. ...and nothing was created", (await prisma.projectParent.count({ where: { name: { startsWith: parentNamePrefix } } })) === 0);

    // Dedicated permission projectParent.manage (GLOBAL-only).
    const perm = await prisma.permission.findUnique({ where: { key: "projectParent.manage" }, include: { roles: true } });
    // Default grant, verified from its SOURCES (the migration that introduced
    // the permission and the seed's default-grant table) — never from the live
    // database's full role list, which the owner may legitimately extend
    // (custom roles granted projectParent.manage through Administration ->
    // Roles). Behaviour is proven with this test's own fixture roles below (A4–A7).
    const { readFile } = await import("node:fs/promises");
    const migrationSql = await readFile("prisma/migrations/20261204090000_project_parent_manage_permission/migration.sql", "utf8");
    const grantedRoleKeys = Array.from(migrationSql.matchAll(/INSERT INTO "RolePermission"[\s\S]*?SELECT '([A-Z_]+)'/g)).map((m) => m[1]);
    const seedSrc = await readFile("prisma/seed.ts", "utf8");
    const grantsBlock = seedSrc.slice(seedSrc.indexOf("const NEW_PERMISSION_DEFAULT_GRANTS"), seedSrc.indexOf("};", seedSrc.indexOf("const NEW_PERMISSION_DEFAULT_GRANTS")));
    const rolesInSeed = Array.from(grantsBlock.matchAll(/\n    ([A-Z_]+): \[([\s\S]*?)\]/g)).filter((m) => m[2].includes('"projectParent.manage"')).map((m) => m[1]);
    check("A3. permission projectParent.manage exists (module admin), granted by default to ADMIN only (migration + seed default grants), and ADMIN holds it here", perm?.module === "admin" && JSON.stringify(grantedRoleKeys) === JSON.stringify(["ADMIN"]) && JSON.stringify(rolesInSeed) === JSON.stringify(["ADMIN"]) && !!perm?.roles.some((r) => r.roleKey === "ADMIN"), { module: perm?.module, migration: grantedRoleKeys, seed: rolesInSeed });
    const globalRole = await prisma.customRole.create({ data: { key: `${TAG}-pp-global`, name: `${TAG} PP Global`, isBuiltIn: false, scope: RoleScope.GLOBAL, isActive: true } });
    customRoleKeys.push(globalRole.key);
    await prisma.rolePermission.create({ data: { roleKey: globalRole.key, permissionId: perm!.id } });
    const ppManager = await mkUser("pp-manager");
    await prisma.user.update({ where: { id: ppManager.id }, data: { customRoleId: globalRole.id } });
    const deptRole = await prisma.customRole.create({ data: { key: `${TAG}-pp-dept`, name: `${TAG} PP Dept`, isBuiltIn: false, scope: RoleScope.DEPARTMENT, isActive: true } });
    customRoleKeys.push(deptRole.key);
    await prisma.rolePermission.create({ data: { roleKey: deptRole.key, permissionId: perm!.id } });
    const deptHolder = await mkUser("pp-dept");
    await membershipFixture.create({ data: { userId: deptHolder.id, departmentId: deptA.id, role: DepartmentRole.VIEWER, customRoleId: deptRole.id, source: MembershipSource.MANUAL, isActive: true } });
    currentSession = { user: { id: ppManager.id, role: Role.USER, customRoleId: globalRole.id } };
    let gRes = await create(`${TAG} Granted Parent`);
    const granted: any = await gRes.json();
    check("A4. non-ADMIN with a GLOBAL custom role granting projectParent.manage can create (201)", gRes.status === 201, granted);
    const gList = await adminList.GET(jreq("GET", `/api/admin/project-parents?search=${encodeURIComponent(`${TAG} Granted`)}`));
    const gDel = await adminOne.DELETE(jreq("DELETE", `/api/admin/project-parents/${granted.id}`), P(granted.id));
    check("A4. ...and list / delete through the Admin API", gList.status === 200 && gDel.status === 200);
    const flags = await getNavVisibilityFlags(ppManager.id, Role.USER, globalRole.id);
    check("A5. 'Project Parent' menu flag on for that user", flags.canManageProjectParents === true);
    // The Projects sidebar section shows whenever this flag is on (components/layout/sidebar.tsx);
    // this user holds NO project.view at all.
    check("A5. ...the user holds only projectParent.manage (no Project list access)", flags.canViewProjectLists === false && flags.canViewProjects === false, { lists: flags.canViewProjectLists, view: flags.canViewProjects });
    let pageRedirect: string | null = null;
    try { await ProjectParentsAdminPage(); } catch (e: any) { pageRedirect = e?.digest ?? "error"; }
    check("A6. Projects -> Project Parent page (/projects/project-parents) renders for that user (no redirect)", pageRedirect === null, pageRedirect);
    let legacyRedirect: string | null = null;
    try { LegacyAdminProjectParentsPage(); } catch (e: any) { legacyRedirect = e?.digest ?? "error"; }
    check("A6. legacy /admin/project-parents redirects to /projects/project-parents", typeof legacyRedirect === "string" && legacyRedirect.startsWith("NEXT_REDIRECT") && legacyRedirect.includes("/projects/project-parents"), legacyRedirect);
    currentSession = { user: { id: deptHolder.id, role: Role.USER, customRoleId: null } };
    gRes = await create(`${TAG} Dept Attempt`);
    check("A7. a DEPARTMENT-scoped role holding the key does NOT grant it (global-only) -> 403", gRes.status === 403);
    check("A7. ...menu flag off", (await getNavVisibilityFlags(deptHolder.id, Role.USER, null)).canManageProjectParents === false);
    pageRedirect = null;
    try { await ProjectParentsAdminPage(); } catch (e: any) { pageRedirect = e?.digest ?? "error"; }
    check("A7. ...page redirects away", typeof pageRedirect === "string" && pageRedirect.startsWith("NEXT_REDIRECT"), pageRedirect);
    as(pmA);
    check("A8. PROJECT_MANAGER (project.edit, no projectParent.manage): menu flag off", (await getNavVisibilityFlags(pmA.id, Role.USER, null)).canManageProjectParents === false);

    // ── B. CRUD + names ──
    console.log("\n=== B. CRUD and unique names ===\n");
    as(admin);
    let res: Response = await create(`   ${TAG} Digital Transformation  `, "  Company-wide initiative ");
    let body: any = await res.json();
    check("B1. create -> 201, name/description trimmed", res.status === 201 && body.name === `${TAG} Digital Transformation` && body.description === "Company-wide initiative", body);
    const parentX = body;
    res = await create(`${TAG} DIGITAL transformation`);
    body = await res.json();
    check("B2. case-insensitive duplicate -> 409 duplicate_name", res.status === 409 && body.code === "duplicate_name", body);
    res = await create("   ");
    check("B3. blank name -> 400", res.status === 400);
    const concurrentName = `${TAG} Race`;
    const race = await Promise.all([concurrentName, concurrentName.toUpperCase(), `  ${concurrentName.toLowerCase()} `, concurrentName, ` ${concurrentName}`].map((n) => create(n)));
    const raceCodes = race.map((r) => r.status).sort();
    check("B4. 5 concurrent creates of the same name (case/space variants): exactly one 201, the rest 409", JSON.stringify(raceCodes) === JSON.stringify([201, 409, 409, 409, 409]), raceCodes);
    check("B4. ...exactly one row exists", (await prisma.projectParent.count({ where: { normalizedName: concurrentName.toLowerCase() } })) === 1);
    const parentY = await (await create(`${TAG} Network Upgrade`)).json();
    res = await adminOne.PATCH(jreq("PATCH", `/api/admin/project-parents/${parentY.id}`, { name: `${TAG} network UPGRADE 2027`, description: "" }), P(parentY.id));
    body = await res.json();
    check("B5. edit name + clear description", res.status === 200 && body.name === `${TAG} network UPGRADE 2027` && body.description === null, body);
    res = await adminOne.PATCH(jreq("PATCH", `/api/admin/project-parents/${parentY.id}`, { name: ` ${TAG} digital transformation` }), P(parentY.id));
    check("B6. rename onto an existing name (case-insensitive) -> 409", res.status === 409 && (await res.json()).code === "duplicate_name");
    res = await adminList.GET(jreq("GET", `/api/admin/project-parents?search=${encodeURIComponent(`${TAG} network`)}`));
    body = await res.json();
    check("B7. search filters case-insensitively", res.status === 200 && body.length === 1 && body[0].id === parentY.id, body);
    let dbRejects = 0;
    for (const sql of [
      `INSERT INTO "ProjectParent"(id,name,"normalizedName","updatedAt") VALUES ('pp-raw-1-${RUN_ID}','${TAG} Raw','wrong',now())`,
      `INSERT INTO "ProjectParent"(id,name,"normalizedName","updatedAt") VALUES ('pp-raw-2-${RUN_ID}',' ${TAG} Pad ',' ${TAG.toLowerCase()} pad ',now())`,
      `INSERT INTO "ProjectParent"(id,name,"normalizedName","updatedAt") VALUES ('pp-raw-3-${RUN_ID}','${TAG} DIGITAL TRANSFORMATION','${TAG.toLowerCase()} digital transformation',now())`,
    ]) { try { await prisma.$executeRawUnsafe(sql); } catch { dbRejects++; } }
    check("B8. DB rejects raw writes with mismatched normalizedName, untrimmed names, or a case-variant duplicate", dbRejects === 3);
    const raceParent = await prisma.projectParent.findFirstOrThrow({ where: { normalizedName: concurrentName.toLowerCase() } });

    // ── C. Linking across Workspaces ──
    console.log("\n=== C. Linking (Admin) ===\n");
    invalidations = 0; logs.length = 0;
    const links = await Promise.all([linkAdmin(parentX.id, reqA.id, null), linkAdmin(parentX.id, reqB.id, null), linkAdmin(parentX.id, manualA.id, null)]);
    check("C1. link Projects from Workspace A and B, and a MANUAL Project -> 200", links.every((r) => r.status === 200), links.map((r) => r.status));
    res = await adminProjects.GET(jreq("GET", `/api/admin/project-parents/${parentX.id}/projects`), P(parentX.id));
    body = await res.json();
    check("C2. Parent lists 3 linked Projects across 2 Workspaces", body.length === 3 && new Set(body.map((p: any) => p.department.id)).size === 2, body);
    body = await (await adminList.GET(jreq("GET", `/api/admin/project-parents?search=${encodeURIComponent(parentX.name)}`))).json();
    check("C3. projectCount = 3", body[0]?.projectCount === 3, body);
    check("C4. realtime invalidation published once per change (3)", invalidations === 3, invalidations);
    check("C5. structured log per change: actor, project, previous, new, timestamp", logs.length === 3 && logs.every((l) => l.actorId === admin.id && l.previousParentId === null && l.newParentId === parentX.id && l.source === "admin" && !Number.isNaN(Date.parse(l.at)) && [reqA.id, reqB.id, manualA.id].includes(l.projectId)), logs);
    invalidations = 0;
    res = await linkAdmin(parentX.id, reqA.id, parentX.id);
    body = await res.json();
    check("C6. re-linking to the same Parent is a no-op (no event)", res.status === 200 && body.changed === false && invalidations === 0);
    res = await adminLinkable.GET(jreq("GET", `/api/admin/project-parents/linkable-projects?search=${encodeURIComponent(`${TAG} Req B`)}`));
    body = await res.json();
    check("C7. admin search shows the Project's current Parent", body[0]?.parent?.id === parentX.id && body[0]?.department?.id === deptB.id, body);

    // ── D. Reassignment / stale writes ──
    console.log("\n=== D. Reassignment confirmation and stale writes ===\n");
    invalidations = 0;
    res = await linkAdmin(parentY.id, reqA.id, parentX.id);
    body = await res.json();
    check("D1. reassign WITHOUT confirmation -> 409 reassign_requires_confirmation naming the current Parent", res.status === 409 && body.code === "reassign_requires_confirmation" && body.currentParent?.id === parentX.id, body);
    check("D1. ...association unchanged, no event", (await parentOf(reqA.id)) === parentX.id && invalidations === 0);
    res = await linkAdmin(parentY.id, reqA.id, null, true);
    body = await res.json();
    check("D2. stale expectedCurrentParentId -> 409 stale_parent_association (with current Parent)", res.status === 409 && body.code === "stale_parent_association" && body.currentParent?.id === parentX.id, body);
    res = await adminProjects.POST(jreq("POST", `/api/admin/project-parents/${parentY.id}/projects`, { projectId: reqA.id }), P(parentY.id));
    check("D3. missing expectedCurrentParentId -> 400", res.status === 400);
    res = await linkAdmin(parentY.id, reqA.id, parentX.id, true);
    check("D4. confirmed reassignment -> 200, moved", res.status === 200 && (await parentOf(reqA.id)) === parentY.id);
    // Concurrency: two confirmed reassignments from the same observed state — only one may win.
    const [c1, c2] = await Promise.all([linkAdmin(parentX.id, reqA.id, parentY.id, true), linkAdmin(raceParent.id, reqA.id, parentY.id, true)]);
    const cs = [c1.status, c2.status].sort();
    const finalParent = await parentOf(reqA.id);
    check("D5. two concurrent reassignments from the same state: one 200, one 409 stale", JSON.stringify(cs) === JSON.stringify([200, 409]), cs);
    check("D5. ...final state is the winner's", (c1.status === 200 && finalParent === parentX.id) || (c2.status === 200 && finalParent === raceParent.id));
    // Normalize: reqA back to parentX.
    if (finalParent !== parentX.id) await linkAdmin(parentX.id, reqA.id, finalParent, true);

    // ── E. Unlink / delete ──
    console.log("\n=== E. Unlink and delete safeguards ===\n");
    res = await unlinkAdmin(parentY.id, manualA.id, parentX.id);
    check("E1. unlink must name THIS Parent as expected -> 400", res.status === 400 && (await parentOf(manualA.id)) === parentX.id);
    res = await unlinkAdmin(parentX.id, manualA.id, parentX.id);
    check("E2. unlink -> 200, parentId NULL, Project still exists", res.status === 200 && (await parentOf(manualA.id)) === null);
    res = await adminOne.DELETE(jreq("DELETE", `/api/admin/project-parents/${parentX.id}`), P(parentX.id));
    body = await res.json();
    check("E3. delete a Parent with linked Projects -> 409 project_parent_in_use + count 2", res.status === 409 && body.code === "project_parent_in_use" && body.linkedProjectCount === 2 && /2 linked Projects/.test(body.error), body);
    let fkBlocked = false;
    try { await prisma.$executeRawUnsafe(`DELETE FROM "ProjectParent" WHERE id = '${parentX.id}'`); } catch { fkBlocked = true; }
    check("E4. DB FK (ON DELETE RESTRICT) blocks a raw delete of a used Parent", fkBlocked && !!(await prisma.projectParent.findUnique({ where: { id: parentX.id } })));
    res = await adminOne.DELETE(jreq("DELETE", `/api/admin/project-parents/${raceParent.id}`), P(raceParent.id));
    check("E5. delete an unused Parent -> 200", res.status === 200 && !(await prisma.projectParent.findUnique({ where: { id: raceParent.id } })));
    // Concurrent delete vs link: the outcome must always be consistent.
    let consistent = true;
    for (let i = 0; i < 5; i++) {
      const tmp = await (await create(`${TAG} Tmp ${i}`)).json();
      const before = await parentOf(manualA.id);
      const [lr, dr] = await Promise.all([linkAdmin(tmp.id, manualA.id, before, true), adminOne.DELETE(jreq("DELETE", `/api/admin/project-parents/${tmp.id}`), P(tmp.id))]);
      const exists = !!(await prisma.projectParent.findUnique({ where: { id: tmp.id } }));
      const linkedTo = await parentOf(manualA.id);
      const ok = (lr.status === 200 && dr.status === 409 && exists && linkedTo === tmp.id) || (dr.status === 200 && lr.status === 404 && !exists && linkedTo === before);
      if (!ok) { consistent = false; console.error("   inconsistent:", lr.status, dr.status, exists, linkedTo); }
      if (exists) { await unlinkAdmin(tmp.id, manualA.id, tmp.id); await adminOne.DELETE(jreq("DELETE", `/api/admin/project-parents/${tmp.id}`), P(tmp.id)); }
    }
    check("E6. 5x concurrent link vs delete: always (linked & delete refused) or (deleted & link 404) — never a dangling link", consistent);
    check("E7. no Project was ever deleted", (await prisma.project.count()) === projectsBefore);

    // ── F. Project Details API ──
    console.log("\n=== F. Project Details API (PUT /api/projects/[id]/parent) ===\n");
    as(pmA);
    const snapshot = async (id: string) => { const { parentId: _p, updatedAt: _u, ...rest } = await prisma.project.findUniqueOrThrow({ where: { id } }); return JSON.stringify(rest); };
    const beforeSnap = await snapshot(reqA2.id);
    invalidations = 0; logs.length = 0;
    res = await putParent(reqA2.id, { parentId: parentY.id, expectedCurrentParentId: null });
    body = await res.json();
    check("F1. Department A project.edit user links a request-origin Project -> 200", res.status === 200 && body.parent?.id === parentY.id && (await parentOf(reqA2.id)) === parentY.id, body);
    check("F1. ...only parentId (+updatedAt) changed", (await snapshot(reqA2.id)) === beforeSnap);
    check("F1. ...realtime + log (source project_details, actor = PM)", invalidations === 1 && logs[0]?.source === "project_details" && logs[0]?.actorId === pmA.id);
    res = await putParent(reqA2.id, { parentId: parentX.id, expectedCurrentParentId: parentY.id });
    check("F2. change Parent without confirmation -> 409 reassign_requires_confirmation", res.status === 409 && (await res.json()).code === "reassign_requires_confirmation");
    res = await putParent(reqA2.id, { parentId: parentX.id, expectedCurrentParentId: null, confirmReassign: true });
    check("F3. stale expectedCurrentParentId -> 409 stale_parent_association", res.status === 409 && (await res.json()).code === "stale_parent_association" && (await parentOf(reqA2.id)) === parentY.id);
    res = await putParent(reqA2.id, { parentId: parentX.id, expectedCurrentParentId: parentY.id, confirmReassign: true });
    check("F4. confirmed change -> 200", res.status === 200 && (await parentOf(reqA2.id)) === parentX.id);
    res = await putParent(reqA2.id, { parentId: null, expectedCurrentParentId: parentX.id });
    check("F5. remove -> 200, NULL", res.status === 200 && (await parentOf(reqA2.id)) === null);
    res = await putParent(manualA.id, { parentId: parentY.id, expectedCurrentParentId: null });
    check("F6. MANUAL Project -> 400 not_request_origin (Admin-only for manual Projects)", res.status === 400 && (await res.json()).code === "not_request_origin" && (await parentOf(manualA.id)) === null);
    res = await putParent(reqB.id, { parentId: null, expectedCurrentParentId: parentX.id });
    check("F7. Department B Project (no project.edit there) -> 403, unchanged", res.status === 403 && (await parentOf(reqB.id)) === parentX.id);
    as(viewerA);
    res = await putParent(reqA2.id, { parentId: parentY.id, expectedCurrentParentId: null });
    check("F8. VIEWER (no project.edit) -> 403", res.status === 403 && (await parentOf(reqA2.id)) === null);
    as(pmA);
    res = await putParent(reqA2.id, { parentId: "does-not-exist", expectedCurrentParentId: null });
    check("F9. unknown Parent -> 404", res.status === 404);
    res = await putParent(reqA2.id, { expectedCurrentParentId: null });
    check("F10. missing parentId -> 400", res.status === 400);
    as(null);
    check("F11. unauthenticated -> 401", (await putParent(reqA2.id, { parentId: null, expectedCurrentParentId: null })).status === 401);

    // ── G. No escalation / picker ──
    console.log("\n=== G. No cross-Project escalation ===\n");
    as(pmA);
    await putParent(reqA2.id, { parentId: parentX.id, expectedCurrentParentId: null }); // reqA2 now shares parentX with reqB (Dept B)
    res = await picker.GET(jreq("GET", `/api/project-parents?search=${encodeURIComponent(TAG)}`));
    body = await res.json();
    check("G1. picker returns Parent identity ONLY (id, name, description) — no Projects, counts or Workspaces", res.status === 200 && body.length >= 2 && body.every((p: any) => JSON.stringify(Object.keys(p).sort()) === JSON.stringify(["description", "id", "name"])), body);
    as(viewerA);
    check("G2. picker -> 403 for a user without project.edit anywhere", (await picker.GET(jreq("GET", "/api/project-parents"))).status === 403);
    const reqBRow = await prisma.project.findUniqueOrThrow({ where: { id: reqB.id }, include: { projectRequest: true } });
    check("G3. sharing a Parent does not grant view access to the sibling Department B Project", (await hasProjectViewAccess(pmA.id, Role.USER, null, reqBRow as any)) === false);
    as(pmA);
    body = await (await projectsList.GET(jreq("GET", `/api/projects?search=${encodeURIComponent(TAG)}&limit=50`))).json();
    const listed = (body.projects ?? body).map((p: any) => p.id);
    check("G4. sibling Project not in the PM's Project list", !listed.includes(reqB.id) && listed.includes(reqA2.id), listed);
    res = await projectRoute.PATCH(jreq("PATCH", `/api/projects/${reqB.id}`, { title: "hijack" }), P(reqB.id));
    check("G5. sibling Project not editable -> 403", res.status === 403);

    // ── H. Workspace transfer ──
    console.log("\n=== H. Workspace transfer ===\n");
    as(admin);
    res = await projectRoute.PATCH(jreq("PATCH", `/api/projects/${reqA2.id}`, { departmentId: deptB.id }), P(reqA2.id));
    const moved = await prisma.project.findUniqueOrThrow({ where: { id: reqA2.id }, select: { departmentId: true, parentId: true } });
    check("H1. moving the Project to Workspace B keeps its Parent", res.status === 200 && moved.departmentId === deptB.id && moved.parentId === parentX.id, { status: res.status, moved });
    check("H2. the Parent itself is untouched (still global, same name)", (await prisma.projectParent.findUniqueOrThrow({ where: { id: parentX.id } })).name === parentX.name);

    // ── I. Overview + header ──
    console.log("\n=== I. Project Overview + header ===\n");
    const render = async (id: string) => ProjectDetailPage({ params: Promise.resolve({ id }) } as any);
    const fieldText = (el: any) => textOf(findAll(el, (n) => n.props?.["data-testid"] === "project-parent-field")[0]);
    let el = await render(reqA.id);
    check("I1. linked Project: Overview shows 'Project Parent' + the Parent name", fieldText(el) === `Project Parent${parentX.name}`, fieldText(el));
    let header = findAll(el, (n) => n.type === ProjectDetailHeader)[0];
    check("I2. header: admin on a request-origin Project gets Link to Parent with the current Parent", header?.props.canLinkParent === true && header?.props.currentParent?.id === parentX.id);
    el = await render(manualA.id);
    check("I3. manual, unlinked Project: field shown as 'Not linked'", fieldText(el) === "Project ParentNot linked", fieldText(el));
    header = findAll(el, (n) => n.type === ProjectDetailHeader)[0];
    check("I4. manual Project: no Link to Parent button (even for an admin)", header?.props.canLinkParent === false);
    as(viewerA);
    el = await render(reqA.id);
    header = findAll(el, (n) => n.type === ProjectDetailHeader)[0];
    check("I5. viewer without project.edit: field visible, no button", fieldText(el).startsWith("Project Parent") && header?.props.canLinkParent === false);
  } finally {
    console.info = origInfo;
    await prisma.project.updateMany({ where: { id: { in: projectIds } }, data: { parentId: null } }).catch(() => {});
    await prisma.projectParent.deleteMany({ where: { name: { startsWith: parentNamePrefix } } }).catch((e) => console.warn("cleanup parents", e.message));
    await prisma.project.deleteMany({ where: { id: { in: projectIds } } }).catch((e) => console.warn("cleanup projects", e.message));
    await prisma.projectRequest.deleteMany({ where: { id: { in: requestIds } } }).catch((e) => console.warn("cleanup requests", e.message));
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.rolePermission.deleteMany({ where: { roleKey: { in: customRoleKeys } } }).catch(() => {});
    await prisma.customRole.deleteMany({ where: { key: { in: customRoleKeys } } }).catch((e) => console.warn("cleanup roles", e.message));
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"] as const) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
