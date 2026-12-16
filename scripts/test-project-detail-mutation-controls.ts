/**
 * Project detail page — mutation controls follow each operation's OWN server
 * rule (owner decision 2026-12-16: hide editing controls for read-only users).
 *
 * For every profile the real detail page (server component) is rendered and
 * each control's flag is compared with the decision of the endpoint that
 * control calls. Requests carry empty bodies: every endpoint authorizes
 * BEFORE parsing, so an authorized caller gets past the gate (400/404
 * validation) and an unauthorized one gets 403 — nothing is created/changed.
 *
 *   Edit Project button + Quick Status -> PATCH /api/projects/[id]            (canEditProject)
 *   Notes composer (and @mention reminders) -> POST .../notes                 (canEditProject)
 *   Attachment upload / delete      -> POST .../attachments                   (canEditProject)
 *   Related Links management        -> POST .../related-links                 (related-links rule)
 *   Delete Project                  -> DELETE /api/projects/[id]              (project.delete)
 *   Link to Parent                  -> PUT .../parent                         (project.edit, request-origin)
 *   Department assignment changes   -> edit page, viewerCanManageProjectDepartments (GET)
 *
 * Read-only (Owner of a manual Project is not a path; Responsible Person,
 * Audience, request-origin Owner, Visibility Grant, Department viewer) — with
 * and without Department membership — must see NO mutation control and get
 * 403 from every endpoint. Owning / implementing editors, Admin, Director and
 * global PM keep their controls.
 *
 * Fixture-only; never touches owner roles/permissions/memberships/grants.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-detail-mutation-controls.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject } from "./workspace-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { mock } from "node:test";
import fs from "node:fs";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined, getAll: () => [] }), headers: async () => new Headers() } });

const RUN_ID = Date.now();
const T = `PDMC ${RUN_ID}`;

/** Props of the first element whose component function is named `name`. */
function findProps(node: unknown, name: string, seen = new Set<unknown>()): Record<string, any> | null {
  if (node == null || typeof node !== "object" || seen.has(node)) return null;
  seen.add(node);
  if (Array.isArray(node)) { for (const n of node) { const r = findProps(n, name, seen); if (r) return r; } return null; }
  const el = node as any;
  if ("props" in el && typeof el.type === "function" && el.type.name === name) return el.props;
  if ("props" in el) return findProps(Object.values(el.props ?? {}), name, seen);
  return null;
}

async function main() {
  (globalThis as any).React = await import("react");
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const detailPage = (await import("@/app/(main)/projects/[id]/page")).default;
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const notesRoute = await import("@/app/api/projects/[id]/notes/route");
  const attachmentsRoute = await import("@/app/api/projects/[id]/attachments/route");
  const linksRoute = await import("@/app/api/projects/[id]/related-links/route");
  const parentRoute = await import("@/app/api/projects/[id]/parent/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[], requests: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const mkUser = async (tag: string, role: any = Role.USER, customRoleId: string | null = null): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `pdmc-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PDMC_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });

  const as = async <R>(u: U, fn: () => Promise<R>): Promise<R> => { currentSession = { user: u }; try { return await fn(); } finally { currentSession = null; } };
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const jsonReq = (url: string, method: string, body: unknown) => new NextRequest(url, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const status = async (fn: () => Promise<Response>) => { try { return (await fn()).status; } catch (e: any) { return `threw:${e?.message ?? e}`; } };

  type Controls = { edit: boolean; quickStatus: boolean; del: boolean; parent: boolean; notes: boolean; attachments: boolean; links: boolean; redirect: string | null };
  const controls = async (u: U, projectId: string): Promise<Controls> => as(u, async () => {
    try {
      const tree = await detailPage({ params: Promise.resolve({ id: projectId }) } as any);
      const h = findProps(tree, "ProjectDetailHeader");
      const n = findProps(tree, "EntityNotes");
      const a = findProps(tree, "EntityAttachments");
      const l = findProps(tree, "EntityRelatedLinks");
      if (!h || !n || !a || !l) throw new Error(`controls not found: ${[!h && "header", !n && "notes", !a && "attachments", !l && "links"].filter(Boolean).join(",")}`);
      // The header renders Edit and Quick Status from canEditProject (see the source check below).
      return { edit: !!h.canEditProject, quickStatus: !!h.canEditProject, del: !!h.canDeleteProject, parent: !!h.canLinkParent, notes: !!n.canAddNote, attachments: !!a.canManage, links: !!l.initialCanManage, redirect: null };
    } catch (err: any) {
      const digest = String(err?.digest ?? "");
      if (digest.startsWith("NEXT_REDIRECT")) return { edit: false, quickStatus: false, del: false, parent: false, notes: false, attachments: false, links: false, redirect: digest.split(";")[2] ?? digest };
      throw err;
    }
  });
  /** Server decision per operation: true = past the authorization gate (not 403). */
  const server = async (u: U, projectId: string) => as(u, async () => {
    const base = `http://localhost/api/projects/${projectId}`;
    const fd = new FormData();
    const s = {
      patch: await status(() => projectRoute.PATCH(jsonReq(base, "PATCH", {}), ctx(projectId))),
      notes: await status(() => notesRoute.POST(jsonReq(`${base}/notes`, "POST", {}), ctx(projectId))),
      attachments: await status(() => attachmentsRoute.POST(new NextRequest(`${base}/attachments`, { method: "POST", body: fd }), ctx(projectId))),
      links: await status(() => linksRoute.POST(jsonReq(`${base}/related-links`, "POST", {}), ctx(projectId))),
      parent: await status(() => parentRoute.PUT(jsonReq(`${base}/parent`, "PUT", {}), ctx(projectId))),
    };
    return s;
  });
  const before = async (projectId: string) => JSON.stringify(await prisma.project.findUnique({ where: { id: projectId }, select: { title: true, statusDefinitionId: true, parentId: true, departmentId: true, updatedAt: true, _count: { select: { notes: true, attachments: true, relatedLinks: true } } } as any }));

  try {
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const mkDept = async (tag: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `pdmc-${tag.toLowerCase()}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN");
    const IMPL = await mkDept("IMPL");
    const OTHER = await mkDept("OTHER");
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", ["project.view", "project.edit"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dNoProject = await mkRole("D_NOPROJECT", "DEPARTMENT", ["ticket.view"]);
    const gGrant = await mkRole("G_GRANT", "GLOBAL", ["project.view.belongsTo"]);
    const gPm = await mkRole("G_PM", "GLOBAL", ["project.view", "project.edit", "project.scope.all"]);

    const owningEditor = await mkUser("owningEditor"); await member(owningEditor.id, OWN.id, dEditor.id);
    const implEditor = await mkUser("implEditor"); await member(implEditor.id, IMPL.id, dEditor.id);
    const responsibleEditor = await mkUser("responsibleEditor"); await member(responsibleEditor.id, OWN.id, dEditor.id);
    const responsible = await mkUser("responsible");
    const audienceOnly = await mkUser("audienceOnly");
    const reqOwner = await mkUser("reqOwner");
    const grantOnly = await mkUser("grantOnly", Role.USER, gGrant.id); await member(grantOnly.id, OTHER.id, dNoProject.id);
    await prisma.projectManagementDepartmentGrant.create({ data: { userId: grantOnly.id, departmentId: OWN.id, viewProjectsBelongsTo: true } });
    const deptViewer = await mkUser("deptViewer"); await member(deptViewer.id, OWN.id, dViewer.id);
    const responsibleMember = await mkUser("responsibleMember"); await member(responsibleMember.id, OTHER.id, dNoProject.id);
    const admin = await mkUser("admin", Role.ADMIN);
    const director = await mkUser("director", Role.DIRECTOR);
    const globalPm = await mkUser("globalPm", Role.USER, gPm.id);
    const creator = await mkUser("creator");

    const request = await prisma.projectRequest.create({ data: { title: `${T} Request`, departmentId: OWN.id, requesterId: creator.id, approverId: creator.id, approvedAt: new Date("2026-11-01"), status: "APPROVED", source: "STANDARD" } as any });
    ids.requests.push(request.id);
    const P = await fixtureCreateProject(prisma, { data: { title: `${T} P`, departmentId: OWN.id, ownerId: creator.id, owners: { connect: [{ id: creator.id }] }, status: ProjectStatus.IN_PROGRESS,
      responsiblePeople: { connect: [{ id: responsible.id }, { id: responsibleEditor.id }, { id: responsibleMember.id }, { id: deptViewer.id }] }, audience: { connect: [{ id: audienceOnly.id }] } } as any }, { workspaces: [OWN.id, IMPL.id] });
    ids.projects.push(P.id);
    const PR = await fixtureCreateProject(prisma, { data: { title: `${T} PR`, departmentId: OWN.id, ownerId: reqOwner.id, owners: { connect: [{ id: reqOwner.id }] }, projectRequestId: request.id, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [OWN.id] });
    ids.projects.push(PR.id);
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    console.log("\nS — source: the header gates Edit on the authoritative flag...\n");
    const header = fs.readFileSync("components/projects/project-detail-header.tsx", "utf8");
    check("S1 Edit Project button is rendered only under `canEditProject &&` (not `!readOnlyViaGrant`)", /\{canEditProject && \(\s*<Button asChild variant="outline">\s*<Link href=\{`\/projects\/\$\{projectId\}\/edit`\}>/.test(header) && !/\{!readOnlyViaGrant && \(\s*<Button asChild variant="outline">/.test(header));
    check("S2 Quick Status receives canEdit={canEditProject}", header.includes("canEdit={canEditProject}"));
    const editPage = fs.readFileSync("app/(main)/projects/[id]/edit/page.tsx", "utf8");
    check("S3 the edit page sends a viewer without viewerCanEditProject back to the Project", editPage.includes("p.viewerCanEditProject !== true") && editPage.includes("router.replace(`/projects/${id}`)"));

    const { hasPermission } = await import("@/lib/permissions");
    const directorEdit = await hasPermission(Role.DIRECTOR, "project.edit", null);
    const directorDelete = await hasPermission(Role.DIRECTOR, "project.delete", null);
    type Expect = { edit: boolean; del: boolean };
    const profiles: [string, U, string, Expect][] = [
      ["owning-Department editor", owningEditor, P.id, { edit: true, del: false }],
      ["implementing-Department editor", implEditor, P.id, { edit: true, del: false }],
      ["Responsible Person who is ALSO an owning editor (independent edit path)", responsibleEditor, P.id, { edit: true, del: false }],
      ["Administrator", admin, P.id, { edit: true, del: true }],
      // Director: view-all role; edit/delete follow the CONFIGURED built-in role
      // permissions (project.edit / project.delete are not granted by default).
      ["Director (edit/delete per configured role permissions)", director, P.id, { edit: directorEdit, del: directorDelete }],
      ["global Project Management (project.edit + project.scope.all)", globalPm, P.id, { edit: true, del: false }],
      ["Responsible Person, no Department membership", responsible, P.id, { edit: false, del: false }],
      ["Responsible Person WITH an unrelated Department membership", responsibleMember, P.id, { edit: false, del: false }],
      ["Audience-only viewer", audienceOnly, P.id, { edit: false, del: false }],
      ["request-origin Owner (read-only)", reqOwner, PR.id, { edit: false, del: false }],
      ["Visibility Grant-only viewer", grantOnly, P.id, { edit: false, del: false }],
      ["Department viewer (project.view only, membership in the owning Department)", deptViewer, P.id, { edit: false, del: false }],
    ];

    for (const [label, u, pid, exp] of profiles) {
      console.log(`\n=== ${label} ===\n`);
      const c = await controls(u, pid);
      check(`${label}: detail page opens`, c.redirect === null, String(c.redirect));
      check(`${label}: Edit Project / Quick Status ${exp.edit ? "shown" : "hidden"}`, c.edit === exp.edit && c.quickStatus === exp.edit, JSON.stringify(c));
      check(`${label}: Delete ${exp.del ? "shown" : "hidden"}`, c.del === exp.del);
      const snap = await before(pid);
      const s = await server(u, pid);
      const allowed = (st: number | string) => st !== 403;
      check(`${label}: Edit/Quick Status control == PATCH decision (${s.patch})`, c.edit === allowed(s.patch), JSON.stringify(s));
      check(`${label}: Notes composer == POST notes decision (${s.notes})`, c.notes === allowed(s.notes), JSON.stringify(s));
      check(`${label}: Attachment upload == POST attachments decision (${s.attachments})`, c.attachments === allowed(s.attachments), JSON.stringify(s));
      check(`${label}: Related Links management == POST related-links decision (${s.links})`, c.links === allowed(s.links), JSON.stringify(s));
      check(`${label}: Link to Parent == PUT parent decision (${s.parent}) for a request-origin Project`, pid !== PR.id || c.parent === allowed(s.parent), JSON.stringify(s));
      if (!exp.edit) {
        check(`${label}: every mutation endpoint answers 403`, [s.patch, s.notes, s.attachments, s.links, s.parent].every((x) => x === 403), JSON.stringify(s));
        const del = await as(u, () => status(() => projectRoute.DELETE(new NextRequest(`http://localhost/api/projects/${pid}`, { method: "DELETE" }), ctx(pid))));
        check(`${label}: DELETE answers 403 and the Project still exists`, del === 403 && (await prisma.project.count({ where: { id: pid } })) === 1, String(del));
        const g = await as(u, async () => (await projectRoute.GET(new NextRequest(`http://localhost/api/projects/${pid}`), ctx(pid))).json());
        check(`${label}: edit page data says viewerCanEditProject false and viewerCanManageProjectDepartments false`, g.viewerCanEditProject === false && g.viewerCanManageProjectDepartments === false, JSON.stringify({ e: g.viewerCanEditProject, m: g.viewerCanManageProjectDepartments }));
      }
      check(`${label}: the Project is unchanged by these requests`, (await before(pid)) === snap);
    }

    console.log("\nR — restrictions...\n");
    check("R1 no membership created", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["requests", () => prisma.projectRequest.deleteMany({ where: { id: { in: ids.requests } } })],
      ["pm grants", () => prisma.projectManagementDepartmentGrant.deleteMany({ where: { userId: { in: ids.users } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) {
      try { await step(); } catch (err) { console.error(`Cleanup step "${label}" failed:`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
    }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } }));
    check("Cleanup: no fixture Department / user / Project left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
