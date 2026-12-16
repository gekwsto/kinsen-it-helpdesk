/**
 * Quick Create Project dialog (Tickets / Activities) — attachment decision is
 * the SAME Project collaboration rule as the normal New Project form, and it
 * never promises an upload the server would refuse.
 *
 * For each creator profile a Project is created exactly as the dialog does
 * (POST /api/projects, Belongs to = the fixed Ticket / Activity Department,
 * chosen Implemented by), then:
 *   - the dialog's decision = canUploadToNewProject(fixed Belongs to,
 *     Implemented by, GET /api/projects/collaboration-departments sets);
 *   - the server's decision = POST /api/projects/[id]/attachments status.
 * The decision must equal the server's for every profile (no over-promise,
 * no needless refusal) and the standalone form uses the identical function.
 * Also: the sets endpoint is the caller's own (401 unauthenticated); inline
 * creation grants no Ticket / Activity permission and no membership.
 *
 * Fixture-only (uploads to a temporary UPLOAD_DIR). Never touches owner
 * roles / permissions / memberships / grants.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-quick-project-create-attachment-consistency.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { mock } from "node:test";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";
import * as React from "react";
(globalThis as any).React = React;

const TMP_UPLOADS = fsSync.mkdtempSync(path.join(os.tmpdir(), "qpca-uploads-"));
process.env.UPLOAD_DIR = TMP_UPLOADS;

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
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => {} } });

const RUN_ID = Date.now();
const T = `QPCA ${RUN_ID}`;

async function main() {
  const fs = await import("node:fs/promises");
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, DepartmentRole, MembershipSource, AuthProvider } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { canUploadToNewProject } = await import("@/lib/project-collaboration-shared");
  const { hasEffectiveEntityPermission } = await import("@/lib/services/department-scope-service");
  const projectsRoute = await import("@/app/api/projects/route");
  const attachRoute = await import("@/app/api/projects/[id]/attachments/route");
  const setsRoute = await import("@/app/api/projects/collaboration-departments/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], roles: [] as string[], roleKeys: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId } } : null; };
  const mkUser = async (tag: string, customRoleId: string | null = null, role: any = Role.USER): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `qpca-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `QPCA_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  const getSets = async (u: U | null) => { as(u); const r = await setsRoute.GET(); return { status: r.status, body: await r.json().catch(() => ({})) }; };

  try {
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const mkDept = async (tag: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `qpca-${tag.toLowerCase()}-${RUN_ID}`, companyId: co.id }); ids.depts.push(d.id); return d; };
    const B = await mkDept("B"); // the fixed Ticket / Activity Department
    const IMPL = await mkDept("IMPL");

    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const dCreate = await mkRole("D_CREATE", "DEPARTMENT", ["project.create"]);
    const dCreateView = await mkRole("D_CREATE_VIEW", "DEPARTMENT", ["project.create", "project.view"]);
    const dCreateEdit = await mkRole("D_CREATE_EDIT", "DEPARTMENT", ["project.create", "project.view", "project.edit"]);
    const dEditView = await mkRole("D_EDIT_VIEW", "DEPARTMENT", ["project.view", "project.edit"]);
    const dEditOnly = await mkRole("D_EDIT_ONLY", "DEPARTMENT", ["project.edit"]);
    const dView = await mkRole("D_VIEW", "DEPARTMENT", ["project.view"]);

    // [label, user, implementedBy]
    const profiles: [string, U, string[]][] = [];
    const add = async (label: string, tag: string, memberships: [string, string][], impl: string[]) => {
      const u = await mkUser(tag, gNone.id);
      for (const [d, r] of memberships) await member(u.id, d, r);
      profiles.push([label, u, impl]);
    };
    await add("project.edit in the fixed Belongs to", "bEditor", [[B.id, dCreateEdit.id]], [IMPL.id]);
    await add("create in Belongs to + project.edit & view in the chosen Implemented by", "implEditor", [[B.id, dCreate.id], [IMPL.id, dEditView.id]], [IMPL.id]);
    await add("create+view in Belongs to + project.edit (no view) in Implemented by", "implEditViewB", [[B.id, dCreateView.id], [IMPL.id, dEditOnly.id]], [IMPL.id]);
    await add("create only (no project.edit anywhere)", "createOnly", [[B.id, dCreate.id]], [IMPL.id]);
    await add("create in Belongs to + view-only in Implemented by", "implViewer", [[B.id, dCreate.id], [IMPL.id, dView.id]], [IMPL.id]);
    await add("create in Belongs to + project.edit & view in a Department NOT chosen as Implemented by", "editElsewhere", [[B.id, dCreate.id], [IMPL.id, dEditView.id]], [B.id]);

    console.log("\nS — the sets endpoint...\n");
    const anon = await getSets(null);
    check("S1 unauthenticated -> 401 (code unauthorized)", anon.status === 401 && anon.body?.code === "unauthorized", String(anon.status));
    const own = await getSets(profiles[1][1]);
    check("S2 returns only the caller's own sets (implEditor: edit + view in IMPL, not B)", own.status === 200 && own.body.editDepartmentIds.includes(IMPL.id) && !own.body.editDepartmentIds.includes(B.id) && own.body.viewDepartmentIds.includes(IMPL.id), JSON.stringify(own.body));

    console.log("\nC — dialog decision == server enforcement after inline creation...\n");
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });
    const outcomes: boolean[] = [];
    for (const [label, u, impl] of profiles) {
      as(u);
      const created = await projectsRoute.POST(new NextRequest("http://localhost/api/projects", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: `${T} ${label}`, departmentId: B.id, implementationWorkspaces: impl.map((d) => ({ departmentId: d })) }) }));
      const body = await created.json().catch(() => ({}));
      if (body?.id) ids.projects.push(body.id);
      const sets = (await getSets(u)).body;
      const ui = canUploadToNewProject(B.id, impl, sets.editDepartmentIds ?? [], sets.viewDepartmentIds ?? []) === true;
      as(u);
      const fd = new FormData();
      fd.append("file", new Blob([new Uint8Array([37, 80, 68, 70])], { type: "application/pdf" }), "inline.pdf");
      const up = body?.id ? await attachRoute.POST(new NextRequest(`http://localhost/api/projects/${body.id}/attachments`, { method: "POST", body: fd as any }), { params: Promise.resolve({ id: body.id }) }) : null;
      const server = up?.status === 201;
      outcomes.push(server);
      check(`C ${label}: created (201), dialog offers upload = ${ui}, server accepts = ${server} — identical`, created.status === 201 && ui === server && (up?.status === 201 || up?.status === 403), `create=${created.status} upload=${up?.status}`);
    }
    check("C7 both directions exercised (some profiles authorized, some refused)", outcomes.includes(true) && outcomes.includes(false), JSON.stringify(outcomes));
    check("C8 inline creation created no membership", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
    const createOnly = profiles[3][1];
    check("C9 no Ticket / Activity rights through Project authorization (create-only creator still has no ticket.edit / activity.edit in B)", !(await hasEffectiveEntityPermission(createOnly.id, createOnly.role, createOnly.customRoleId, B.id, "ticket.edit")) && !(await hasEffectiveEntityPermission(createOnly.id, createOnly.role, createOnly.customRoleId, B.id, "activity.edit")));

    console.log("\nF — one rule in both create forms...\n");
    const formSrc = await fs.readFile("components/projects/project-form.tsx", "utf8");
    check("F1 ProjectForm decides standalone AND inline uploads with canUploadToNewProject (inline over the fetched sets, plus the caller's fixed-Department boolean as the initial value)", /: canUploadToNewProject\(departmentId, implementedBy, editableDepartmentIds, viewableDepartmentIds\)/.test(formSrc) && /inlineCanUploadAttachments \|\| canUploadToNewProject\(fixedDepartmentId, implementedBy, inlineCollaboration\.editDepartmentIds, inlineCollaboration\.viewDepartmentIds\) === true/.test(formSrc) && /fetch\("\/api\/projects\/collaboration-departments"\)/.test(formSrc));
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["attachments", () => prisma.projectAttachment.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["projects", () => prisma.project.deleteMany({ where: { OR: [{ id: { in: ids.projects } }, { title: { startsWith: T } }] } })],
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
    fsSync.rmSync(TMP_UPLOADS, { recursive: true, force: true });
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { title: { startsWith: T } } }));
    check("Cleanup: no fixture Department / user / Project / upload left behind", left === 0 && !fsSync.existsSync(TMP_UPLOADS), String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
