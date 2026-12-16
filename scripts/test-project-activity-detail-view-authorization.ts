/**
 * Detail-VIEW authorization for Projects and Activities uses
 * hasEffectiveEntityPermission (organization-wide authority OR the entity's
 * own department grant) instead of a bare canActOnEntity.
 *
 * Global Project Management, Option B (approved): organization-wide
 * authority is ADMIN/DIRECTOR (unchanged) or a GLOBAL role holding the scope
 * key (project.scope.all / activity.scope.all) together with the view key.
 * A plain global project.view/activity.view — built-in (IT_AGENT, USER) or
 * custom — no longer opens records in Departments the user has no standing
 * in. Sections 1-3 prove both sides.
 *
 * Gates covered (all outer "may this user VIEW this entity" decisions):
 *   Project:  app/(main)/projects/[id]/page.tsx, GET /api/projects/[id],
 *             GET /api/projects/[id]/notes
 *   Activity: GET /api/activities/[id] (the detail page's data API),
 *             GET .../notes, GET .../attachments (+ item download),
 *             GET /api/dependencies?activityId=
 * NOT changed (and asserted unchanged below): edit/delete/note-create
 * permissions, list scoping, canActOnEntity itself.
 *
 * Real route handlers + the real Project page server component, real
 * role/permission rows and department scoping; only @/lib/auth and the
 * next/headers workspace cookie are mocked.
 *
 * Must run with --experimental-test-module-mocks (Node 24).
 * Usage: npx tsx --experimental-test-module-mocks scripts/test-project-activity-detail-view-authorization.ts
 */
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { mock } from "node:test";
import * as React from "react";
(globalThis as any).React = React;
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { AuthProvider, DepartmentRole, MembershipSource, Role, RoleScope } from "@prisma/client";
import { createDepartment } from "@/lib/services/department-service";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) {
    console.log(`  ✓ ${label}`);
    passed++;
  } else {
    console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}
function printSummaryAndExit() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

let currentSession: { user: { id: string; role: Role; customRoleId: string | null } } | null = null;
let currentCookieDepartmentId: string | null = null;
mock.module("@/lib/auth", {
  namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} },
});
mock.module("next/headers", {
  namedExports: {
    cookies: async () => ({ get: (name: string) => (name === "active_department_id" && currentCookieDepartmentId ? { value: currentCookieDepartmentId } : undefined) }),
    headers: async () => new Headers(),
  },
});
const asUser = (id: string, role: Role, customRoleId: string | null = null) => {
  currentSession = { user: { id, role, customRoleId } };
};

function findElementsByType(node: any, type: any, results: any[] = []): any[] {
  if (node == null || typeof node !== "object") return results;
  if (node.type === type) results.push(node);
  const children = node.props?.children;
  if (Array.isArray(children)) for (const c of children) findElementsByType(c, type, results);
  else if (children) findElementsByType(children, type, results);
  return results;
}

const RUN_ID = Date.now();

async function main() {
  try {
    await prisma.$connect();
  } catch (err) {
    console.log("No reachable DATABASE_URL — skipping.");
    console.log(String(err instanceof Error ? err.message : err));
    printSummaryAndExit();
    return;
  }

  // Notes routes transitively import lib/web-push.ts (`server-only`, which
  // always throws outside Next's bundler) — same short-circuit
  // scripts/test-note-mentions.ts documents. Nothing under test is mocked.
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

  // Dynamic imports only AFTER the mocks (see scripts/test-note-mentions.ts).
  const { default: ProjectDetailPage } = await import("@/app/(main)/projects/[id]/page");
  const { EntityRelatedLinks } = await import("@/components/related-links/entity-related-links");
  const { ProjectDetailHeader } = await import("@/components/projects/project-detail-header");
  const { hasPermission } = await import("@/lib/permissions");
  const projectGet = (await import("@/app/api/projects/[id]/route")).GET;
  const projectNotesGet = (await import("@/app/api/projects/[id]/notes/route")).GET;
  const projectNotesPost = (await import("@/app/api/projects/[id]/notes/route")).POST;
  const activityGet = (await import("@/app/api/activities/[id]/route")).GET;
  const activityNotesGet = (await import("@/app/api/activities/[id]/notes/route")).GET;
  const activityNotesPost = (await import("@/app/api/activities/[id]/notes/route")).POST;
  const activityAttachmentsGet = (await import("@/app/api/activities/[id]/attachments/route")).GET;
  const dependenciesGet = (await import("@/app/api/dependencies/route")).GET;
  const activityRelatedLinks = await import("@/app/api/activities/[id]/related-links/route");
  const projectRelatedLinks = await import("@/app/api/projects/[id]/related-links/route");

  const req = (url = "http://localhost/x", method = "GET", body?: unknown) =>
    new NextRequest(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const idp = (id: string) => ({ params: Promise.resolve({ id }) });

  /** Renders the real Project page; returns props of what it rendered, or "redirect". */
  async function renderProject(id: string) {
    try {
      const el = await ProjectDetailPage({ params: Promise.resolve({ id }) });
      const [links] = findElementsByType(el, EntityRelatedLinks);
      const [header] = findElementsByType(el, ProjectDetailHeader);
      return { rendered: true as const, links: links?.props, header: header?.props };
    } catch (err: any) {
      if (typeof err?.digest === "string" && err.digest.startsWith("NEXT_REDIRECT")) return { rendered: false as const };
      throw err;
    }
  }
  async function activityReads(id: string) {
    const [detail, notes, attachments, deps] = await Promise.all([
      activityGet(req(), idp(id)),
      activityNotesGet(req(), idp(id)),
      activityAttachmentsGet(req(), idp(id)),
      dependenciesGet(req(`http://localhost/api/dependencies?activityId=${id}`)),
    ]);
    return { detail, notes, attachments, deps };
  }

  const userIds: string[] = [];
  const deptIds: string[] = [];
  const roleIds: string[] = [];
  const roleKeys: string[] = [];
  const projectIds: string[] = [];
  const activityIds: string[] = [];

  async function makeRole(tag: string, scope: RoleScope, keys: string[]) {
    const r = await prisma.customRole.create({ data: { key: `DV_${tag}_${RUN_ID}`, name: `${tag} ${RUN_ID}`, isBuiltIn: false, scope, isActive: true } });
    roleIds.push(r.id);
    roleKeys.push(r.key);
    for (const key of keys) {
      const perm = await prisma.permission.findUniqueOrThrow({ where: { key } });
      await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: perm.id } });
    }
    return r;
  }
  async function makeUser(tag: string, role: Role, customRoleId: string | null) {
    const u = await prisma.user.create({ data: { email: `dv-${tag}-${RUN_ID}@kinsen.gr`, name: `DV ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(u.id);
    return u;
  }

  try {
    const deptA = await createDepartment({ name: `DV-A-${RUN_ID}`, slug: `dv-a-${RUN_ID}` });
    const deptB = await createDepartment({ name: `DV-B-${RUN_ID}`, slug: `dv-b-${RUN_ID}` });
    deptIds.push(deptA.id, deptB.id);

    // Role.USER carries a built-in GLOBAL activity.view (prisma/seed.ts) — every
    // "no grant" / department-only user therefore gets an empty global role to
    // neutralize it, so denial/scoping below is attributable to the fixture.
    const noopGlobal = await makeRole("NOOP", RoleScope.GLOBAL, []);
    const globalProjectView = await makeRole("GLOBAL_PROJECT_VIEW", RoleScope.GLOBAL, ["project.scope.all", "project.view"]);
    const globalActivityView = await makeRole("GLOBAL_ACTIVITY_VIEW", RoleScope.GLOBAL, ["activity.scope.all", "activity.view"]);
    const plainProjectView = await makeRole("PLAIN_PROJECT_VIEW", RoleScope.GLOBAL, ["project.view"]);
    const plainActivityView = await makeRole("PLAIN_ACTIVITY_VIEW", RoleScope.GLOBAL, ["activity.view"]);
    const deptAViewRole = await makeRole("DEPTA_VIEW", RoleScope.DEPARTMENT, ["project.view", "activity.view"]);

    const owner = await makeUser("owner", Role.USER, noopGlobal.id);
    const mkProject = async (departmentId: string, tag: string) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `DV Project ${tag} ${RUN_ID}`, departmentId, ownerId: owner.id } });
      projectIds.push(p.id);
      return p;
    };
    const mkActivity = async (departmentId: string, tag: string) => {
      const a = await fixtureCreateActivity(prisma, { data: { title: `DV Activity ${tag} ${RUN_ID}`, departmentId } });
      activityIds.push(a.id);
      return a;
    };
    const projectA = await mkProject(deptA.id, "A");
    const projectB = await mkProject(deptB.id, "B");
    const activityA = await mkActivity(deptA.id, "A");
    const activityB = await mkActivity(deptB.id, "B");
    await prisma.relatedLink.create({ data: { url: "https://docs.example.com/p", title: "project doc", projectId: projectA.id, createdById: owner.id } });
    await prisma.relatedLink.create({ data: { url: "https://docs.example.com/a", title: "activity doc", activityId: activityA.id, createdById: owner.id } });

    // ── 1. Global BUILT-IN role project.view, no DepartmentMembership ──
    console.log("\n1. Global built-in role project.view WITHOUT scope opens no Project outside its memberships (Option B) ===\n");
    const itAgent = await makeUser("it-agent", Role.IT_AGENT, null);
    check("1-pre. IT_AGENT genuinely holds project.view globally (seeded) and has no membership", (await hasPermission(Role.IT_AGENT, "project.view", null)) && (await prisma.departmentMembership.count({ where: { userId: itAgent.id } })) === 0);
    asUser(itAgent.id, Role.IT_AGENT);
    const p1 = await renderProject(projectA.id);
    check("1a. Project page does not render (redirect)", !p1.rendered);
    check("1b. GET /api/projects/[id] -> 403", (await projectGet(req(), idp(projectA.id))).status === 403);
    check("1c. GET /api/projects/[id]/notes -> 403", (await projectNotesGet(req(), idp(projectA.id))).status === 403);
    check("1d. ...nor a Department B project", !(await renderProject(projectB.id)).rendered);
    await membershipFixture.create({ data: { userId: itAgent.id, departmentId: deptA.id, role: DepartmentRole.REQUESTER, customRoleId: deptAViewRole.id, source: MembershipSource.MANUAL, isActive: true } });
    check("1e. with a Department A membership granting project.view: the A Project opens (page + GET 200), B still does not", (await renderProject(projectA.id)).rendered && (await projectGet(req(), idp(projectA.id))).status === 200 && !(await renderProject(projectB.id)).rendered);

    // ── 2. Global CustomRole project.view (view-only) ──
    console.log("\n2. Global CustomRole project.view + project.scope.all opens a Project without DepartmentMembership ===\n");
    const plainProjectViewer = await makeUser("plain-project-viewer", Role.USER, plainProjectView.id);
    asUser(plainProjectViewer.id, Role.USER, plainProjectView.id);
    check("2-neg. the same custom role WITHOUT the scope key: page does not render, GET -> 403 (no role-specific bypass)", !(await renderProject(projectA.id)).rendered && (await projectGet(req(), idp(projectA.id))).status === 403);
    const globalProjectViewer = await makeUser("global-project-viewer", Role.USER, globalProjectView.id);
    asUser(globalProjectViewer.id, Role.USER, globalProjectView.id);
    const p2 = await renderProject(projectA.id);
    check("2a. Project page renders", p2.rendered);
    check("2b. GET /api/projects/[id] -> 200", (await projectGet(req(), idp(projectA.id))).status === 200);
    check("2c. GET /api/projects/[id]/notes -> 200", (await projectNotesGet(req(), idp(projectA.id))).status === 200);
    // 8. Related Links visible whenever the entity is viewable
    check("8a. Project page renders the shared Related Links card with the saved link", !!p2.rendered && p2.links?.initialLinks?.some((l: any) => l.title === "project doc"));
    const pl = await projectRelatedLinks.GET(req(), idp(projectA.id));
    check("8b. GET /api/projects/[id]/related-links -> 200 with the link", pl.status === 200 && (await pl.json()).links.length === 1);
    // 9. View does not grant edit/delete/link management
    check("9a. view-only user is NOT offered project edit/delete on the page", !!p2.rendered && p2.header?.canEditProject === false && p2.header?.canDeleteProject === false);
    check("9b. ...nor Related Links management (canManage false)", !!p2.rendered && p2.links?.initialCanManage === false && (await (await projectRelatedLinks.GET(req(), idp(projectA.id))).json()).canManage === false);
    check("9c. ...POST note -> 403", (await projectNotesPost(req("http://localhost/x", "POST", { body: "hi" }), idp(projectA.id))).status === 403);
    check("9d. ...POST related link -> 403", (await projectRelatedLinks.POST(req("http://localhost/x", "POST", { url: "https://x.example.com", title: "t" }), idp(projectA.id))).status === 403);

    // ── 3. Activity: global built-in + global custom ──
    console.log("\n3. Activity detail: built-in USER without scope denied (Option B); assignment and scope grant read ===\n");
    const plainUser = await makeUser("plain-user", Role.USER, null); // Role.USER's own built-in global activity.view, no membership
    check("3-pre. Role.USER genuinely holds activity.view globally (seeded), no membership", (await hasPermission(Role.USER, "activity.view", null)) && (await prisma.departmentMembership.count({ where: { userId: plainUser.id } })) === 0);
    asUser(plainUser.id, Role.USER);
    let reads = await activityReads(activityA.id);
    check("3a. built-in USER, no membership/relationship: GET /api/activities/[id] -> 403", reads.detail.status === 403);
    check("3b. built-in USER: notes / attachments / dependencies reads -> 403", reads.notes.status === 403 && reads.attachments.status === 403 && reads.deps.status === 403);
    await prisma.projectActivity.update({ where: { id: activityA.id }, data: { assignedUsers: { connect: { id: plainUser.id } } } });
    reads = await activityReads(activityA.id);
    const detailBody = await activityGet(req(), idp(activityA.id)).then((r) => r.json());
    check("3c. ...once ASSIGNED to the Activity (My Activities relationship): detail + notes + attachments + dependencies -> 200, still no edit/delete", reads.detail.status === 200 && reads.notes.status === 200 && reads.attachments.status === 200 && reads.deps.status === 200 && detailBody.canEditActivity === false && detailBody.canDeleteActivity === false);
    check("3c-2. ...and the assignment opens nothing else (Activity B -> 403)", (await activityReads(activityB.id)).detail.status === 403);
    await prisma.projectActivity.update({ where: { id: activityA.id }, data: { assignedUsers: { disconnect: { id: plainUser.id } } } });
    const plainActivityViewer = await makeUser("plain-activity-viewer", Role.USER, plainActivityView.id);
    asUser(plainActivityViewer.id, Role.USER, plainActivityView.id);
    check("3c-3. custom role with plain activity.view (no scope): GET -> 403", (await activityReads(activityA.id)).detail.status === 403);
    const globalActivityViewer = await makeUser("global-activity-viewer", Role.USER, globalActivityView.id);
    asUser(globalActivityViewer.id, Role.USER, globalActivityView.id);
    reads = await activityReads(activityA.id);
    check("3d. global CustomRole with activity.scope.all: detail + notes + attachments + dependencies -> 200", reads.detail.status === 200 && reads.notes.status === 200 && reads.attachments.status === 200 && reads.deps.status === 200);
    const b = await activityReads(activityB.id);
    check("3e. ...and for a Department B activity (organization-wide scope applies everywhere)", b.detail.status === 200);
    const al = await activityRelatedLinks.GET(req(), idp(activityA.id));
    const alBody = await al.json();
    check("8c. Activity Related Links visible to the viewer (200, link present)", al.status === 200 && alBody.links.length === 1);
    check("9e. view-only activity user: canManage false; POST note / POST related link -> 403", alBody.canManage === false && (await activityNotesPost(req("http://localhost/x", "POST", { body: "hi" }), idp(activityA.id))).status === 403 && (await activityRelatedLinks.POST(req("http://localhost/x", "POST", { url: "https://x.example.com", title: "t" }), idp(activityA.id))).status === 403);

    // ── 4/5/6. Department A grant opens only Department A; workspace can't override ──
    console.log("\n4/5/6. Department A grant: only Department A; the active workspace never overrides the entity's department ===\n");
    const deptAUser = await makeUser("dept-a-user", Role.USER, noopGlobal.id);
    await membershipFixture.create({ data: { userId: deptAUser.id, departmentId: deptA.id, role: DepartmentRole.REQUESTER, customRoleId: deptAViewRole.id, source: MembershipSource.MANUAL, isActive: true } });
    asUser(deptAUser.id, Role.USER, noopGlobal.id);
    currentCookieDepartmentId = null;
    check("4a. Department A project page renders", (await renderProject(projectA.id)).rendered);
    check("4b. Department A project/activity APIs -> 200", (await projectGet(req(), idp(projectA.id))).status === 200 && (await activityReads(activityA.id)).detail.status === 200);
    check("5a. Department B project page redirects", !(await renderProject(projectB.id)).rendered);
    const bReads = await activityReads(activityB.id);
    check("5b. Department B project API and every Department B activity read -> 403", (await projectGet(req(), idp(projectB.id))).status === 403 && bReads.detail.status === 403 && bReads.notes.status === 403 && bReads.attachments.status === 403 && bReads.deps.status === 403);
    check("5c. Department B Related Links -> 403", (await projectRelatedLinks.GET(req(), idp(projectB.id))).status === 403);
    currentCookieDepartmentId = deptB.id; // workspace says B; entity A is still A
    check("6a. workspace = B does not stop the user opening their Department A entity", (await renderProject(projectA.id)).rendered && (await activityReads(activityA.id)).detail.status === 200);
    check("6b. workspace = B does not let them open a Department B entity", !(await renderProject(projectB.id)).rendered && (await activityReads(activityB.id)).detail.status === 403);
    currentCookieDepartmentId = deptA.id;
    check("6c. workspace = A does not let them open a Department B entity", !(await renderProject(projectB.id)).rendered);
    currentCookieDepartmentId = null;
    check("9f. a Department A view-only grant still confers no edit (page hints false)", await (async () => { const r = await renderProject(projectA.id); return r.rendered && r.header?.canEditProject === false && r.links?.initialCanManage === false; })());

    // ── 7. No grant anywhere: still denied ──
    console.log("\n7. No global or applicable department grant remains denied ===\n");
    const nobody = await makeUser("nobody", Role.USER, noopGlobal.id);
    asUser(nobody.id, Role.USER, noopGlobal.id);
    const nReads = await activityReads(activityA.id);
    check("7a. project page redirects, project API 403, project notes 403", !(await renderProject(projectA.id)).rendered && (await projectGet(req(), idp(projectA.id))).status === 403 && (await projectNotesGet(req(), idp(projectA.id))).status === 403);
    check("7b. every activity read -> 403", nReads.detail.status === 403 && nReads.notes.status === 403 && nReads.attachments.status === 403 && nReads.deps.status === 403);
    check("7c. Related Links -> 403 for both entity types", (await projectRelatedLinks.GET(req(), idp(projectA.id))).status === 403 && (await activityRelatedLinks.GET(req(), idp(activityA.id))).status === 403);
    currentSession = null;
    check("7d. unauthenticated -> 401 (project API)", (await projectGet(req(), idp(projectA.id))).status === 401);

    // ── 10. Existing behavior unchanged ──
    console.log("\n10. Existing behavior does not regress ===\n");
    const admin = await prisma.user.create({ data: { email: `dv-admin-${RUN_ID}@kinsen.gr`, name: "DV admin", role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, isActive: true } });
    userIds.push(admin.id);
    asUser(admin.id, Role.ADMIN);
    const adminP = await renderProject(projectB.id);
    check("10a. ADMIN still opens any project and sees edit/delete + management", adminP.rendered && adminP.header?.canEditProject === true && adminP.header?.canDeleteProject === true && adminP.links?.initialCanManage === true);
    check("10b. ADMIN still reads any activity", (await activityReads(activityB.id)).detail.status === 200);
    const fs = await import("fs/promises");
    const dsSource = await fs.readFile("lib/services/department-scope-service.ts", "utf8");
    // 10c — the security invariant, verified behaviorally: a REGULAR user's
    // GLOBAL grant never leaks into the department-scoped resolver
    // (canActOnEntity, which the Ticket mutation routes use on its own), so
    // a global grant only ever applies through the deliberate, explicit
    // union (hasEffectiveEntityPermission). Only a view-all role's own
    // configured grant is honored department-wide there.
    const { canActOnEntity, hasEffectiveEntityPermission } = await import("@/lib/services/department-scope-service");
    const { scopeAllKeyFor } = await import("@/lib/global-scope-permissions");
    const LEAK_KEYS = ["project.edit", "project.delete", "activity.edit", "ticket.changeStatus", "ticket.assign", "ticket.department.change"];
    const globalWriter = await makeRole("GLOBAL_WRITER", RoleScope.GLOBAL, ["project.view", "activity.view", ...LEAK_KEYS]);
    const regularGlobal = await makeUser("regular-global-writer", Role.USER, globalWriter.id);
    // ...also a member of Department A, but via a view-only department role.
    await membershipFixture.create({ data: { userId: regularGlobal.id, departmentId: deptA.id, role: DepartmentRole.REQUESTER, customRoleId: deptAViewRole.id, source: MembershipSource.MANUAL, isActive: true } });
    const leakResults: string[] = [];
    for (const key of LEAK_KEYS) {
      for (const dept of [deptA.id, deptB.id]) {
        if (!(await hasPermission(Role.USER, key, globalWriter.id))) leakResults.push(`fixture-missing ${key}`);
        if (await canActOnEntity(regularGlobal.id, Role.USER, dept, key)) leakResults.push(`leak ${key}@${dept === deptA.id ? "A(member)" : "B(no membership)"}`);
        // Option B: the plain global∪department union remains only for keys no
        // scope key covers (Tickets); Project/Activity keys need the scope key.
        const union = await hasEffectiveEntityPermission(regularGlobal.id, Role.USER, globalWriter.id, dept, key);
        if (scopeAllKeyFor(key) === null ? !union : union) leakResults.push(`union-${union ? "leak" : "broken"} ${key}@${dept === deptA.id ? "A" : "B"}`);
      }
    }
    check("10c. a regular user's plain GLOBAL grant never leaks into department-scoped canActOnEntity (with or without a membership in that department); the explicit global∪department union applies only to keys no scope key covers (Tickets) — Project/Activity keys need the scope key (Option B)", leakResults.length === 0, leakResults.join(", "));
    const directorGlobal = await makeUser("director-global-writer", Role.DIRECTOR, globalWriter.id);
    const directorPlain = await makeUser("director-plain", Role.DIRECTOR, null);
    check("10c-2. a view-all role (DIRECTOR) is honored department-wide only for keys its own role is configured with", (await canActOnEntity(directorGlobal.id, Role.DIRECTOR, deptB.id, "project.edit")) && !(await canActOnEntity(directorPlain.id, Role.DIRECTOR, deptB.id, "project.edit")) && (await canActOnEntity(directorPlain.id, Role.DIRECTOR, deptB.id, "project.view")));
    const gateFiles = ["app/(main)/projects/[id]/page.tsx", "app/api/projects/[id]/route.ts", "app/api/activities/[id]/route.ts", "app/api/projects/[id]/notes/route.ts", "app/api/activities/[id]/notes/route.ts", "app/api/activities/[id]/attachments/route.ts", "app/api/activities/[id]/attachments/[attachmentId]/route.ts", "app/api/dependencies/route.ts"];
    let allOk = true;
    for (const f of gateFiles) {
      const src = await fs.readFile(f, "utf8");
      const noComments = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      // Project view gates go through the canonical hasProjectViewAccess
      // (lib/services/project-access-service.ts) since the approved Audience /
      // request-origin-Owner visibility work — its departmental gate is
      // exactly hasEffectiveEntityPermission(…, "project.view"), verified below.
      // Multi-Workspace: Activity view gates go through the shared matrix
      // (canViewActivity / activityAccess(…, "activity.view")) — view in the
      // Department Belongs to OR any own Workspace, composed of
      // hasEffectiveEntityPermission (verified on the service below).
      // Phase D read paths: hasProjectReadAccess / canReadActivity
      // (pm-visibility-service) = the canonical hasProjectViewAccess /
      // canViewActivity, OR a read-only visibility grant (+ the Activity
      // Creator relationship) — their bodies are verified below.
      const usesEffectiveView = /hasEffectiveEntityPermission\([^)]*"(project|activity)\.view"\)/.test(noComments) || /canViewActivity\(|canReadActivity\(|activityAccess\([^;]*"activity\.view"/.test(noComments) || (f.includes("projects/[id]") && /hasProjectViewAccess\(|hasProjectReadAccess\(/.test(noComments));
      if (/canActOnEntity\([^)]*"(project|activity)\.view"\)/.test(noComments) || !usesEffectiveView || /hasEffectiveModulePermission|active_department|getActiveWorkspace/.test(noComments)) {
        allOk = false;
        console.error(`     gate check failed in ${f}`);
      }
    }
    const accessSrc = (await fs.readFile("lib/services/project-access-service.ts", "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const authzSrcFull = (await fs.readFile("lib/services/workspace-authorization-service.ts", "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    // The ONE permitted use of hasEffectiveModulePermission: the Activity
    // participant read path (owner / assigned user), which first requires the
    // participation row — checked separately below; excluded from the
    // "no module helper in view gates" scan.
    const participantFn = authzSrcFull.slice(authzSrcFull.indexOf("async function isViewingParticipant("), authzSrcFull.indexOf("export async function canViewActivity("));
    const participantOk = /activityLevelParticipantWhere\(a\.userId\)/.test(participantFn) && /if \(!participant\) return false;[\s\S]*hasEffectiveModulePermission\([^)]*"activity\.view"\)/.test(participantFn) && (authzSrcFull.match(/hasEffectiveModulePermission\(/g) ?? []).length === 1;
    const authzSrc = authzSrcFull.replace(participantFn, "").replace(/import \{[^}]*hasEffectiveModulePermission[^}]*\} from[^;]*;/, "");
    const sliceFn = (src: string, start: string) => { const i = src.indexOf(start); if (i < 0) return ""; const j = src.indexOf("\nexport ", i + 1); return src.slice(i, j < 0 ? undefined : j); };
    const viewByDeptBody = sliceFn(authzSrc, "export async function canViewProjectByDepartment(");
    const projectPermBody = sliceFn(dsSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""), "export async function hasEffectiveProjectPermission(");
    const pmVisSrc = (await fs.readFile("lib/services/pm-visibility-service.ts", "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const readProjectBody = sliceFn(pmVisSrc, "export async function hasProjectReadAccess(");
    const readActivityBody = sliceFn(pmVisSrc, "export async function canReadActivity(");
    const readWrappersOk =
      /if \(await hasProjectViewAccess\(userId, role, customRoleId, project\)\) return true;/.test(readProjectBody) && /return projectVisibleByGrant\(/.test(readProjectBody) &&
      /if \(await canViewActivity\(a, /.test(readActivityBody) && /return activityVisibleByReadRelationship\(/.test(readActivityBody) &&
      !/canActOnEntity\(|hasEffectiveModulePermission|getActiveWorkspace/.test(readProjectBody + readActivityBody);
    const helperOk =
      readWrappersOk &&
      // Bounded to hasProjectViewAccess itself — the same file also holds
      // canCreateActivityInProject (Activity creation, not a view gate), which
      // legitimately uses hasEffectiveModulePermission("activity.create").
      /const departmental = await canViewProjectByDepartment\(/.test(sliceFn(accessSrc, "export async function hasProjectViewAccess(")) &&
      !/canActOnEntity\(|hasEffectiveModulePermission|getActiveWorkspace/.test(sliceFn(accessSrc, "export async function hasProjectViewAccess(")) &&
      /export const permAt = [^;]*hasEffectiveEntityPermission\(/.test(authzSrc) &&
      // canViewProjectByDepartment (an async function since Multi-Workspace):
      // project.view in the Department Belongs to (projectPermAt) OR in any
      // implementation Workspace (permAtAny -> permAt).
      /projectPermAt\(a, p\.departmentId, "project\.view"\)/.test(viewByDeptBody) &&
      /permAtAny\(a, p\.workspaceIds, "project\.view"\)/.test(viewByDeptBody) &&
      /export const projectPermAt = [^;]*hasEffectiveProjectPermission\(/.test(authzSrc) &&
      // ...and hasEffectiveProjectPermission is exactly
      // hasEffectiveEntityPermission whenever the Project HAS a department.
      /if \(recordDepartmentId\) return hasEffectiveEntityPermission\(/.test(projectPermBody) &&
      !/canActOnEntity\(|hasEffectiveModulePermission|getActiveWorkspace/.test(authzSrc) &&
      participantOk;
    check("10d. every outer view gate uses hasEffectiveEntityPermission — directly, or via the read wrappers hasProjectReadAccess / canReadActivity (canonical gate OR a read-only visibility grant), or for Projects via hasProjectViewAccess -> canViewProjectByDepartment, whose gates are project.view via hasEffectiveProjectPermission (= hasEffectiveEntityPermission for a Project with a department) and hasEffectiveEntityPermission per Workspace (no bare canActOnEntity view, no module/workspace helper)", allOk && helperOk);
    const editSrc = (await fs.readFile("app/api/activities/[id]/route.ts", "utf8")) + (await fs.readFile("app/api/projects/[id]/route.ts", "utf8"));
    // Project edit resolves through the shared Project-edit helper: project.edit
    // in the owning Department (projectPermAt) or in a persisted Implemented by
    // Department (permAt) — both the same department-scoped resolution.
    const projectEditSrc = await fs.readFile("lib/services/project-edit-authorization-service.ts", "utf8");
    check("10e. edit/delete keys are still enforced on the outer gates — Projects via the shared Project-edit helper (projectPermAt / permAt) and hasEffectiveProjectPermission for delete, whose behavior (incl. no department) section 11 proves (the write union is covered by test-project-activity-write-permission-audit.ts)", /canEditActivity\(/.test(editSrc) && /hasEffectiveEntityPermission\([^)]*"activity\.delete"\)/.test(editSrc) && /\b(canEditProject|getProjectEditCapabilities)\(/.test(editSrc) && /projectPermAt\(a, p\.departmentId, "project\.edit"\)/.test(projectEditSrc) && /permAt\(a, d, "project\.edit", db\)/.test(projectEditSrc) && /hasEffective(Entity|Project)Permission\([^)]*"project\.delete"\)/.test(editSrc));

    // ── 11. A Project WITHOUT a department never grants implicit writes ──
    // Real route handlers, real roles. Global department visibility
    // (canViewAllDepartments: ADMIN/DIRECTOR) keeps READ access only; every
    // mutation key resolves through the role's actual RBAC grants.
    console.log("\n11. A Project without a department: visibility keeps read access only, never edit/delete/mutation ===\n");
    const projectRoute = await import("@/app/api/projects/[id]/route");
    const projectParentPut = (await import("@/app/api/projects/[id]/parent/route")).PUT;
    const { hasEffectiveProjectPermission } = await import("@/lib/services/department-scope-service");
    const audienceUser = await makeUser("audience", Role.USER, noopGlobal.id);
    const nullDept = await fixtureCreateProject(prisma, { data: { title: `DV Project NoDept ${RUN_ID}`, description: "untouched", departmentId: null, ownerId: owner.id, audience: { connect: { id: audienceUser.id } } } }, { workspaces: [deptB.id] });
    projectIds.push(nullDept.id);
    const snapshot = async () =>
      JSON.stringify({
        project: await prisma.project.findUnique({ where: { id: nullDept.id }, select: { title: true, description: true, departmentId: true, parentId: true, updatedAt: true } }),
        notes: await prisma.projectNote.count({ where: { projectId: nullDept.id } }),
        workspaces: await prisma.projectImplementationWorkspace.count({ where: { projectId: nullDept.id } }),
      });
    const before = await snapshot();
    const writeAttempts = async () => ({
      patch: (await projectRoute.PATCH(req("http://localhost/x", "PATCH", { title: `hijacked ${RUN_ID}` }), idp(nullDept.id))).status,
      del: (await projectRoute.DELETE(req("http://localhost/x", "DELETE"), idp(nullDept.id))).status,
      note: (await projectNotesPost(req("http://localhost/x", "POST", { body: "hi" }), idp(nullDept.id))).status,
      parent: (await projectParentPut(req("http://localhost/x", "PUT", { parentId: null, expectedCurrentParentId: null }), idp(nullDept.id))).status,
    });
    const MUTATION_KEYS = ["project.edit", "project.delete", "project.create", "activity.edit", "activity.delete", "ticket.linkProjectActivity", "projectRequest.approve"];

    // Director: global visibility, NO global project.edit/project.delete (seeded).
    const director = await makeUser("director", Role.DIRECTOR, null);
    check("11-pre. DIRECTOR's own role holds project.view but NOT project.edit/project.delete, and the fixture has no department", (await hasPermission(Role.DIRECTOR, "project.view", null)) && !(await hasPermission(Role.DIRECTOR, "project.edit", null)) && !(await hasPermission(Role.DIRECTOR, "project.delete", null)) && nullDept.departmentId === null);
    asUser(director.id, Role.DIRECTOR);
    const dirPage = await renderProject(nullDept.id);
    check("11a. DIRECTOR keeps global READ access: page renders, GET /api/projects/[id] -> 200, notes GET -> 200", dirPage.rendered && (await projectGet(req(), idp(nullDept.id))).status === 200 && (await projectNotesGet(req(), idp(nullDept.id))).status === 200);
    check("11b. DIRECTOR is NOT offered edit/delete/parent/link management on the page", dirPage.rendered && dirPage.header?.canEditProject === false && dirPage.header?.canDeleteProject === false && dirPage.header?.canLinkParent === false && dirPage.links?.initialCanManage === false);
    const dirWrites = await writeAttempts();
    check("11c. DIRECTOR direct PATCH / DELETE / note POST / parent PUT -> 403 each", dirWrites.patch === 403 && dirWrites.del === 403 && dirWrites.note === 403 && dirWrites.parent === 403, JSON.stringify(dirWrites));
    const dirKeys = await Promise.all(MUTATION_KEYS.map((k) => hasEffectiveProjectPermission(director.id, Role.DIRECTOR, null, null, k)));
    const dirOwn = await Promise.all(MUTATION_KEYS.map((k) => hasPermission(Role.DIRECTOR, k, null)));
    check("11d. DIRECTOR gains NO mutation key from a missing department — each of " + MUTATION_KEYS.join(", ") + " equals exactly the role's own RBAC grant (project.edit/project.delete false)", dirKeys.every((v, i) => v === dirOwn[i]) && dirKeys[0] === false && dirKeys[1] === false, JSON.stringify({ dirKeys, dirOwn }));
    check("11e. ...while every read key stays granted to the view-all role", (await hasEffectiveProjectPermission(director.id, Role.DIRECTOR, null, null, "project.view")) && (await hasEffectiveProjectPermission(director.id, Role.DIRECTOR, null, null, "activity.view")));

    // Regular users: an explicit audience member reads but cannot write;
    // a user with no grant at all can do neither.
    asUser(audienceUser.id, Role.USER, noopGlobal.id);
    const audWrites = await writeAttempts();
    check("11f. Audience member (no permission grant) still VIEWS the Project (page + GET 200) — explicit participation visibility preserved", (await renderProject(nullDept.id)).rendered && (await projectGet(req(), idp(nullDept.id))).status === 200);
    check("11g. ...but PATCH / DELETE / note POST / parent PUT -> 403", audWrites.patch === 403 && audWrites.del === 403 && audWrites.note === 403 && audWrites.parent === 403, JSON.stringify(audWrites));
    asUser(nobody.id, Role.USER, noopGlobal.id);
    const nobodyWrites = await writeAttempts();
    check("11h. User with no grant: GET 403 and every write 403", (await projectGet(req(), idp(nullDept.id))).status === 403 && nobodyWrites.patch === 403 && nobodyWrites.del === 403 && nobodyWrites.note === 403 && nobodyWrites.parent === 403, JSON.stringify(nobodyWrites));
    check("11i. Every denied request above left the database unchanged (fields, notes, workspaces, updatedAt)", (await snapshot()) === before);

    // A real GLOBAL grant still works on a departmentless Project — the
    // canonical RBAC path (no role-specific patch).
    const plainEditRole = await makeRole("PLAIN_PROJECT_EDIT", RoleScope.GLOBAL, ["project.view", "project.edit"]);
    const plainEditor = await makeUser("plain-editor", Role.USER, plainEditRole.id);
    asUser(plainEditor.id, Role.USER, plainEditRole.id);
    const plainWrites = await writeAttempts();
    check("11j-0. plain global project.view/edit WITHOUT scope: GET and every write -> 403 on a department-less Project (Option B)", (await projectGet(req(), idp(nullDept.id))).status === 403 && plainWrites.patch === 403 && plainWrites.del === 403 && plainWrites.note === 403 && plainWrites.parent === 403, JSON.stringify(plainWrites));
    const globalEditRole = await makeRole("GLOBAL_PROJECT_EDIT", RoleScope.GLOBAL, ["project.scope.all", "project.view", "project.edit"]);
    const globalEditor = await makeUser("global-editor", Role.USER, globalEditRole.id);
    asUser(globalEditor.id, Role.USER, globalEditRole.id);
    const geTitle = `DV Project NoDept edited ${RUN_ID}`;
    const gePatch = await projectRoute.PATCH(req("http://localhost/x", "PATCH", { title: geTitle }), idp(nullDept.id));
    check("11j. Global CustomRole project.edit + project.scope.all: PATCH -> 200 and persisted", gePatch.status === 200 && (await prisma.project.findUnique({ where: { id: nullDept.id }, select: { title: true } }))?.title === geTitle, `status ${gePatch.status}`);
    const geDelete = await projectRoute.DELETE(req("http://localhost/x", "DELETE"), idp(nullDept.id));
    check("11k. ...but no project.delete grant: DELETE -> 403 and the Project still exists", geDelete.status === 403 && (await prisma.project.count({ where: { id: nullDept.id } })) === 1);

    // Administrator: unchanged full authority.
    asUser(admin.id, Role.ADMIN);
    const adminKeys = await Promise.all(MUTATION_KEYS.map((k) => hasEffectiveProjectPermission(admin.id, Role.ADMIN, null, null, k)));
    const adminNull = await renderProject(nullDept.id);
    check("11l. ADMIN keeps every key and the page offers edit/delete", adminKeys.every(Boolean) && adminNull.rendered && adminNull.header?.canEditProject === true && adminNull.header?.canDeleteProject === true, JSON.stringify(adminKeys));
    const adTitle = `DV Project NoDept admin ${RUN_ID}`;
    const adPatch = await projectRoute.PATCH(req("http://localhost/x", "PATCH", { title: adTitle }), idp(nullDept.id));
    check("11m. ADMIN PATCH -> 200 and persisted", adPatch.status === 200 && (await prisma.project.findUnique({ where: { id: nullDept.id }, select: { title: true } }))?.title === adTitle, `status ${adPatch.status}`);
    const adDelete = await projectRoute.DELETE(req("http://localhost/x", "DELETE"), idp(nullDept.id));
    check("11n. ADMIN DELETE -> 2xx and the Project is gone", adDelete.ok && (await prisma.project.count({ where: { id: nullDept.id } })) === 0, `status ${adDelete.status}`);

    // A Project WITH a department: hasEffectiveProjectPermission is exactly
    // hasEffectiveEntityPermission (this correction does not touch it).
    const actors: Array<[string, Role, string | null]> = [[director.id, Role.DIRECTOR, null], [admin.id, Role.ADMIN, null], [deptAUser.id, Role.USER, noopGlobal.id], [globalEditor.id, Role.USER, globalEditRole.id], [nobody.id, Role.USER, noopGlobal.id]];
    let parity = true;
    for (const [uid, r, cr] of actors) for (const k of ["project.view", ...MUTATION_KEYS]) {
      if ((await hasEffectiveProjectPermission(uid, r, cr, deptA.id, k)) !== (await hasEffectiveEntityPermission(uid, r, cr, deptA.id, k))) parity = false;
    }
    check("11o. With a department, hasEffectiveProjectPermission === hasEffectiveEntityPermission for every actor and key", parity);
  } finally {
    console.log("\nCleaning up test data...\n");
    const steps: Array<[string, () => Promise<unknown>]> = [
      ["relatedLinks", () => prisma.relatedLink.deleteMany({ where: { OR: [{ projectId: { in: projectIds } }, { activityId: { in: activityIds } }] } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: activityIds } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: projectIds } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: userIds } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: userIds } } })],
      ["rolePermissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: roleKeys } } })],
      ["customRoles", () => prisma.customRole.deleteMany({ where: { id: { in: roleIds } } })],
      ["statuses", () => prisma.ticketStatus.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["priorities", () => prisma.ticketPriority.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["categories", () => prisma.ticketCategory.deleteMany({ where: { departmentId: { in: deptIds } } })],
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: deptIds } } })],
    ];
    for (const [label, step] of steps) {
      try {
        await step();
      } catch (err) {
        console.warn(`Cleanup step "${label}" failed (non-fatal):`, err instanceof Error ? err.message : err);
      }
    }
    await prisma.$disconnect();
  }
  printSummaryAndExit();
}

main();
