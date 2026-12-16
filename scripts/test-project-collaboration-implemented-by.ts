/**
 * Project COLLABORATION through "Implemented by" Departments — Notes,
 * Attachments, Related Links and Mention Reminders follow canEditProject
 * (project.edit in the Department the Project belongs to OR in one of its
 * persisted Implemented by Departments, + record access). Parent linking,
 * Department structure and deletion keep their existing owning rules.
 *
 * Sections:
 *   P  positive: owning editor; implementing editor (same Company / other
 *      Company / one of several) — notes, attachments, related links;
 *      ADMIN / DIRECTOR / global PM identical to the previous rule;
 *   N  negative: implementing member without project.edit, read-only
 *      access, unrelated-Department editor, unauthenticated / unauthorized
 *      direct API calls;
 *   O  operation-specific restrictions preserved: note author always the
 *      session user, attachment / related-link ids scoped to their own
 *      Project (cross-Project ids -> 404 even for an authorized editor),
 *      attachment policy validation unchanged;
 *   M  Mention Reminders: an implementing editor is now reminder-eligible;
 *      view-only / unrelated users still are not (recipient eligibility
 *      unchanged); send-time re-check cancels when the path is lost;
 *   R  removing the implementing Department revokes collaboration rights
 *      unless another path remains;
 *   S  scope: Parent linking, Belongs to / Implemented by changes, deletion
 *      stay refused; Activity notes / Activity editing not expanded.
 *
 * Fixture-only (uploads go to a temporary UPLOAD_DIR; reminders are processed
 * one-by-one for this test's own rows — never processDueMentionReminders,
 * which would touch genuine reminders). Never touches owner roles,
 * permissions, memberships or grants.
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-project-collaboration-implemented-by.ts
 */
import { membershipFixture } from "./membership-test-fixture";
import { fixtureCreateProject, fixtureCreateActivity } from "./workspace-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { mock } from "node:test";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";

const TMP_UPLOADS = fsSync.mkdtempSync(path.join(os.tmpdir(), "pcol-uploads-"));
process.env.UPLOAD_DIR = TMP_UPLOADS;

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

let currentSession: { user: { id: string; role: any; customRoleId: string | null; name?: string } } | null = null;
mock.module("server-only", { namedExports: {} });
mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() } });
mock.module("@/lib/realtime/project-list-invalidation", { namedExports: { PROJECT_LIST_CHANGED_CHANNEL: "kinsen_project_list_changed", publishProjectListInvalidation: () => {} } });
mock.module("@/lib/realtime/activity-list-invalidation", { namedExports: { ACTIVITY_LIST_CHANGED_CHANNEL: "kinsen_activity_list_changed", publishActivityListInvalidation: () => {} } });
mock.module("@/lib/web-push", { namedExports: { sendPushNotificationsToUser: async () => ({ subscriptionCount: 0, sentCount: 0 }) } });

const RUN_ID = Date.now();
const T = `PCOL ${RUN_ID}`;

async function main() {
  const realNextServer = await import("next/server");
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  const { NextRequest } = realNextServer;
  const { prisma } = await import("@/lib/prisma");
  const { Role, DepartmentRole, MembershipSource, AuthProvider, ProjectStatus, ActivityStatus, ActivityPriority } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
  const { projectPermAt, canEditActivity } = await import("@/lib/services/workspace-authorization-service");
  const { canEditProject } = await import("@/lib/services/project-edit-authorization-service");
  const reminders = await import("@/lib/services/mention-reminder-service");
  const { getRelatedLinksAccess } = await import("@/lib/services/related-links-service");
  const notesRoute = await import("@/app/api/projects/[id]/notes/route");
  const attachRoute = await import("@/app/api/projects/[id]/attachments/route");
  const attachItemRoute = await import("@/app/api/projects/[id]/attachments/[attachmentId]/route");
  const linksRoute = await import("@/app/api/projects/[id]/related-links/route");
  const linkItemRoute = await import("@/app/api/projects/[id]/related-links/[linkId]/route");
  const parentRoute = await import("@/app/api/projects/[id]/parent/route");
  const projectRoute = await import("@/app/api/projects/[id]/route");
  const activityNotesRoute = await import("@/app/api/activities/[id]/notes/route");

  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], projects: [] as string[], activities: [] as string[], roles: [] as string[], roleKeys: [] as string[], parents: [] as string[] };
  type U = { id: string; role: any; customRoleId: string | null };
  const as = (u: U | null) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId, name: "x" } } : null; };
  const actor = (u: U) => ({ userId: u.id, role: u.role, customRoleId: u.customRoleId });
  const json = (url: string, method: string, body?: unknown) => new NextRequest(url, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const P1 = (id: string) => ({ params: Promise.resolve({ id }) });
  const note = async (u: U | null, projectId: string, body: Record<string, unknown>) => { as(u); const r = await notesRoute.POST(json(`http://localhost/api/projects/${projectId}/notes`, "POST", body), P1(projectId)); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const upload = async (u: U | null, projectId: string, name = "doc.pdf", mime = "application/pdf", bytes = [37, 80, 68, 70, 45, 49]) => {
    as(u);
    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array(bytes)], { type: mime }), name);
    const r = await attachRoute.POST(new NextRequest(`http://localhost/api/projects/${projectId}/attachments`, { method: "POST", body: fd as any }), P1(projectId));
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const delAttachment = async (u: U | null, projectId: string, attachmentId: string) => { as(u); return (await attachItemRoute.DELETE(new NextRequest(`http://localhost/x`, { method: "DELETE" }), { params: Promise.resolve({ id: projectId, attachmentId }) })).status; };
  const addLink = async (u: U | null, projectId: string, title: string) => { as(u); const r = await linksRoute.POST(json(`http://localhost/api/projects/${projectId}/related-links`, "POST", { url: `https://example.invalid/${RUN_ID}/${encodeURIComponent(title)}`, title }), P1(projectId)); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const editLink = async (u: U | null, projectId: string, linkId: string, title: string) => { as(u); return (await linkItemRoute.PATCH(json(`http://localhost/x`, "PATCH", { url: `https://example.invalid/${RUN_ID}/edited`, title }), { params: Promise.resolve({ id: projectId, linkId }) })).status; };
  const delLink = async (u: U | null, projectId: string, linkId: string) => { as(u); return (await linkItemRoute.DELETE(new NextRequest(`http://localhost/x`, { method: "DELETE" }), { params: Promise.resolve({ id: projectId, linkId }) })).status; };
  const ok2xx = (s: number) => s >= 200 && s < 300;

  const mkUser = async (tag: string, customRoleId: string | null = null, role: any = Role.USER): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `pcol-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive: true, mentionRemindersEnabled: true } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `PCOL_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const member = (userId: string, departmentId: string, customRoleId: string) =>
    membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });

  try {
    // ═══ Fixtures ═══
    const coX = await prisma.company.create({ data: { name: `${T} Co X`, normalizedName: normalizeCompanyName(`${T} Co X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Co Y`, normalizedName: normalizeCompanyName(`${T} Co Y`) } });
    ids.companies.push(coX.id, coY.id);
    const mkDept = async (tag: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `pcol-${tag.toLowerCase()}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN", coX.id);
    const IMPL1 = await mkDept("IMPL1", coX.id);
    const IMPL2 = await mkDept("IMPL2", coY.id);
    const UNREL = await mkDept("UNREL", coX.id);

    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", ["project.view", "project.edit"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dEditNoView = await mkRole("D_EDIT_NOVIEW", "DEPARTMENT", ["project.edit"]);
    const dFull = await mkRole("D_FULL", "DEPARTMENT", ["project.view", "project.edit", "project.delete", "project.create"]);
    const gPm = await mkRole("G_PM", "GLOBAL", ["project.view", "project.edit", "project.scope.all"]);

    const ownerEditor = await mkUser("ownerEditor", gNone.id); await member(ownerEditor.id, OWN.id, dEditor.id);
    const ownerAdmin = await mkUser("ownerAdmin", gNone.id); await member(ownerAdmin.id, OWN.id, dFull.id);
    const implEditor = await mkUser("implEditor", gNone.id); await member(implEditor.id, IMPL1.id, dEditor.id);
    const implEditor2 = await mkUser("implEditor2", gNone.id); await member(implEditor2.id, IMPL1.id, dEditor.id);
    const implEditorCo = await mkUser("implEditorCo", gNone.id); await member(implEditorCo.id, IMPL2.id, dEditor.id);
    const multi = await mkUser("multi", gNone.id); await member(multi.id, IMPL1.id, dViewer.id); await member(multi.id, IMPL2.id, dEditor.id);
    const implBoth = await mkUser("implBoth", gNone.id); await member(implBoth.id, IMPL1.id, dEditor.id); await member(implBoth.id, IMPL2.id, dEditor.id);
    const ownViewImplEdit = await mkUser("ownViewImplEdit", gNone.id); await member(ownViewImplEdit.id, OWN.id, dViewer.id); await member(ownViewImplEdit.id, IMPL1.id, dEditor.id);
    const implViewer = await mkUser("implViewer", gNone.id); await member(implViewer.id, IMPL1.id, dViewer.id);
    const editNoView = await mkUser("editNoView", gNone.id); await member(editNoView.id, IMPL1.id, dEditNoView.id);
    const unrelEditor = await mkUser("unrelEditor", gNone.id); await member(unrelEditor.id, UNREL.id, dEditor.id);
    const admin = await mkUser("admin", null, Role.ADMIN);
    const director = await mkUser("director", null, Role.DIRECTOR);
    const globalPm = await mkUser("globalPm", gPm.id);

    const mkProject = async (title: string, departmentId: string, workspaces: string[]) => {
      const p = await fixtureCreateProject(prisma, { data: { title: `${T} ${title}`, departmentId, ownerId: ownerAdmin.id, owners: { connect: [{ id: ownerAdmin.id }] }, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces });
      ids.projects.push(p.id);
      return p;
    };
    const P = await mkProject("P", OWN.id, [IMPL1.id, IMPL2.id]);
    const Q = await mkProject("Q", OWN.id, [OWN.id]); // unrelated Project, same owning Department
    const refP = { id: P.id, departmentId: OWN.id, projectRequestId: null, workspaceIds: [IMPL1.id, IMPL2.id] };
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    console.log("\nP — positive collaboration...\n");
    for (const [label, u] of [["owning editor", ownerEditor], ["implementing editor (IMPL1, Co X)", implEditor], ["cross-Company implementing editor (IMPL2, Co Y)", implEditorCo], ["project.edit in ONE of several Implemented by (IMPL2; view only in IMPL1)", multi]] as const) {
      const n = await note(u, P.id, { body: `note by ${label}` });
      const up = await upload(u, P.id, `${u.id}.pdf`);
      const l = await addLink(u, P.id, `link ${u.id}`);
      const e = l.body.id ? await editLink(u, P.id, l.body.id, `edited ${u.id}`) : 0;
      const d = l.body.id ? await delLink(u, P.id, l.body.id) : 0;
      const da = up.body.id ? await delAttachment(u, P.id, up.body.id) : 0;
      check(`P ${label}: note 201, upload 201, related link add 201 / edit 2xx / delete 2xx, attachment delete 204`, n.status === 201 && up.status === 201 && l.status === 201 && ok2xx(e) && ok2xx(d) && da === 204, `${n.status}/${up.status}/${l.status}/${e}/${d}/${da}`);
    }
    as(implEditor);
    check("P5 related-links capability for the page reflects the rule (implementing editor: canManage true)", (await getRelatedLinksAccess({ id: implEditor.id, role: implEditor.role, customRoleId: implEditor.customRoleId }, "project", P.id))?.canManage === true);

    console.log("\nG — ADMIN / DIRECTOR / global PM unchanged...\n");
    for (const [label, u] of [["ADMIN", admin], ["DIRECTOR", director], ["global PM (project.edit + project.scope.all)", globalPm]] as const) {
      const before = await projectPermAt(actor(u), OWN.id, "project.edit");
      const n = await note(u, P.id, { body: `note by ${label}` });
      const l = await addLink(u, P.id, `link ${label}`);
      check(`G ${label}: collaboration authority identical to the previous owning-Department rule (${before}) -> note ${before ? 201 : 403}, link ${before ? 201 : 403}`, (await canEditProject(actor(u), refP)) === before && n.status === (before ? 201 : 403) && l.status === (before ? 201 : 403), `${n.status}/${l.status}`);
    }

    console.log("\nN — negative and security cases...\n");
    const counts = async () => ({ n: await prisma.projectNote.count({ where: { projectId: P.id } }), a: await prisma.projectAttachment.count({ where: { projectId: P.id } }), l: await prisma.relatedLink.count({ where: { projectId: P.id } }) });
    const seedLink = await addLink(ownerEditor, P.id, "seed link");
    const seedUp = await upload(ownerEditor, P.id, "seed.pdf");
    const c0 = await counts();
    for (const [label, u] of [["implementing member WITHOUT project.edit", implViewer], ["project.edit in an Implemented by Department but NO record access", editNoView], ["unrelated-Department editor", unrelEditor]] as const) {
      const n = await note(u, P.id, { body: "x" });
      const up = await upload(u, P.id, "x.pdf");
      const l = await addLink(u, P.id, "x");
      const e = await editLink(u, P.id, seedLink.body.id, "hijack");
      const d = await delLink(u, P.id, seedLink.body.id);
      const da = await delAttachment(u, P.id, seedUp.body.id);
      check(`N ${label}: every collaboration write refused (403 ×6), nothing changed`, [n.status, up.status, l.status, e, d, da].every((s) => s === 403) && JSON.stringify(await counts()) === JSON.stringify(c0), [n.status, up.status, l.status, e, d, da].join(" "));
    }
    const anonNote = await note(null, P.id, { body: "x" });
    const anonUp = await upload(null, P.id, "x.pdf");
check("N4 unauthenticated direct API requests -> 401 (notes: code \"unauthorized\"; attachments), nothing changed", anonNote.status === 401 && anonNote.body?.code === "unauthorized" && anonUp.status === 401 && JSON.stringify(await counts()) === JSON.stringify(c0), `${anonNote.status}/${anonUp.status}`);
    const qNote = await note(implEditor, Q.id, { body: "x" });
    const qLink = await addLink(implEditor, Q.id, "x");
    check("N5 implementing editor gains nothing on an unrelated Project of the same owning Department (note / link 403)", qNote.status === 403 && qLink.status === 403);

    console.log("\nO — operation-specific restrictions preserved...\n");
    const forgedAuthor = await note(implEditor, P.id, { body: "authored by me", authorId: ownerAdmin.id });
    check("O1 note author is always the session user (a forged authorId is ignored)", forgedAuthor.status === 201 && (await prisma.projectNote.findUniqueOrThrow({ where: { id: forgedAuthor.body.id } })).authorId === implEditor.id);
    const qLinkOwner = await addLink(ownerEditor, Q.id, "q link");
    const qUp = await upload(ownerEditor, Q.id, "q.pdf");
    const crossEdit = await editLink(implEditor, P.id, qLinkOwner.body.id, "cross");
    const crossDel = await delLink(implEditor, P.id, qLinkOwner.body.id);
    const crossAtt = await delAttachment(implEditor, P.id, qUp.body.id);
    check("O2 an authorized editor of P cannot touch Q's related link / attachment through P's routes (404 ×3), Q's rows intact", crossEdit === 404 && crossDel === 404 && crossAtt === 404 && !!(await prisma.relatedLink.findUnique({ where: { id: qLinkOwner.body.id } })) && !!(await prisma.projectAttachment.findUnique({ where: { id: qUp.body.id } })), `${crossEdit}/${crossDel}/${crossAtt}`);
    const badType = await upload(implEditor, P.id, "evil.exe", "application/x-msdownload", [77, 90]);
    const badLink = await (async () => { as(implEditor); return (await linksRoute.POST(json(`http://localhost/x`, "POST", { url: "javascript:alert(1)", title: "x" }), P1(P.id))).status; })();
    check("O3 attachment policy and related-link validation still apply to implementing editors (disallowed type 4xx, invalid URL 422)", badType.status >= 400 && badType.status < 500 && badType.status !== 403 && badLink === 422, `${badType.status}/${badLink}`);

    console.log("\nM — Mention Reminders...\n");
    const eligible = await reminders.filterReminderEligibleUserIds({ entityType: "project", entityDepartmentId: OWN.id, entityId: P.id, authorId: ownerEditor.id, mentionedUserIds: [implEditor2.id, implViewer.id, unrelEditor.id, editNoView.id] });
    check("M1 reminder eligibility: the implementing editor IS eligible; view-only implementing member, unrelated editor and edit-without-view are NOT (recipient rule unchanged)", eligible.includes(implEditor2.id) && !eligible.includes(implViewer.id) && !eligible.includes(unrelEditor.id) && !eligible.includes(editNoView.id), JSON.stringify(eligible));
    const mentioned = await note(implEditor, P.id, { body: "please check", mentionUserIds: [implEditor2.id, implViewer.id, unrelEditor.id, ownViewImplEdit.id] });
    const remRows = await prisma.mentionReminder.findMany({ where: { projectNoteMention: { noteId: mentioned.body.id } }, include: { projectNoteMention: { select: { userId: true } } } });
    const remUsers = remRows.map((r) => r.projectNoteMention!.userId).sort();
    const mentionUsers = (await prisma.projectNoteMention.findMany({ where: { noteId: mentioned.body.id }, select: { userId: true } })).map((m) => m.userId);
    check("M2 an implementing editor can post a note with @mentions; reminders are scheduled for eligible implementing editors only", mentioned.status === 201 && JSON.stringify(remUsers) === JSON.stringify([implEditor2.id, ownViewImplEdit.id].sort()), JSON.stringify({ remUsers, mentionUsers }));
    check("M3 mention eligibility itself is unchanged (view-based): the unrelated editor is never mentioned; the view-only member is mentioned but not reminded", !mentionUsers.includes(unrelEditor.id) && mentionUsers.includes(implViewer.id) && !remUsers.includes(implViewer.id));

    console.log("\nR — removing the implementing Department revokes the path...\n");
    as(ownerAdmin);
    const rm = await projectRoute.PATCH(json(`http://localhost/api/projects/${P.id}`, "PATCH", { implementationWorkspaces: [{ departmentId: IMPL2.id, subDepartmentId: null }] }), P1(P.id));
    check("R1 owning-Department editor removes IMPL1 from Implemented by -> 200", rm.status === 200, String(rm.status));
    const lostNote = await note(implEditor, P.id, { body: "after removal" });
    const lostLink = await addLink(implEditor, P.id, "after removal");
    const lostUp = await upload(implEditor, P.id, "after.pdf");
    check("R2 the IMPL1-only editor loses notes / related links / attachments (403 ×3)", lostNote.status === 403 && lostLink.status === 403 && lostUp.status === 403, `${lostNote.status}/${lostLink.status}/${lostUp.status}`);
    const keepNote = await note(implBoth, P.id, { body: "still via IMPL2" });
    check("R3 an editor with another valid path (IMPL2) keeps collaborating (201)", keepNote.status === 201);
    // Send-time re-check for this test's own reminders only (claimed + processed one by one).
    const outcomes: Record<string, string> = {};
    for (const r of remRows) {
      const token = `pcol-${RUN_ID}-${r.id}`;
      await prisma.mentionReminder.update({ where: { id: r.id }, data: { status: "PROCESSING", claimToken: token, claimedAt: new Date() } });
      await reminders.processClaimedMentionReminder(r.id, token, new Date(r.dueAt.getTime() + 1000));
      const after = await prisma.mentionReminder.findUniqueOrThrow({ where: { id: r.id } });
      outcomes[r.projectNoteMention!.userId] = `${after.status}:${after.cancellationReason ?? ""}`;
    }
    check("R4 send-time re-check: the IMPL1-only editor's reminder is cancelled (lost view access); the OWN-viewer's is cancelled for lost note permission — no notification sent", outcomes[implEditor2.id] === "CANCELLED:lost_view_access" && outcomes[ownViewImplEdit.id] === "CANCELLED:lost_note_permission" && (await prisma.notification.count({ where: { userId: { in: [implEditor2.id, ownViewImplEdit.id] }, title: reminders.REMINDER_TITLE } })) === 0, JSON.stringify(outcomes));

    console.log("\nS — scope limits...\n");
    as(implBoth);
    const parent = await parentRoute.PUT(json(`http://localhost/x`, "PUT", { parentId: null, expectedCurrentParentId: null }), P1(P.id));
    check("S1 Parent linking keeps its existing rule (implementing editor -> 403)", parent.status === 403, String(parent.status));
    const move = await projectRoute.PATCH(json(`http://localhost/x`, "PATCH", { departmentId: IMPL2.id }), P1(P.id));
    const impl = await projectRoute.PATCH(json(`http://localhost/x`, "PATCH", { implementationWorkspaces: [{ departmentId: IMPL2.id, subDepartmentId: null }, { departmentId: IMPL1.id, subDepartmentId: null }] }), P1(P.id));
    const del = await projectRoute.DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), P1(P.id));
    check("S2 Belongs to change, Implemented by change and deletion stay refused (403 ×3)", move.status === 403 && impl.status === 403 && del.status === 403, `${move.status}/${impl.status}/${del.status}`);
    const act = await fixtureCreateActivity(prisma, { data: { title: `${T} Activity`, projectId: P.id, departmentId: OWN.id, status: ActivityStatus.IN_PROGRESS, priority: ActivityPriority.MEDIUM } as any }, { workspaces: [OWN.id] });
    ids.activities.push(act.id);
    as(implBoth);
    const actNote = await activityNotesRoute.POST(json(`http://localhost/x`, "POST", { body: "activity note" }), P1(act.id));
    check("S3 Project collaboration does not expand Activity rights (Activity note -> 403; canEditActivity false)", actNote.status === 403 && !(await canEditActivity(actor(implBoth), { id: act.id, departmentId: OWN.id, workspaceIds: [OWN.id] })), String(actNote.status));
    check("S4 no membership was created", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    currentSession = null;
    const steps: [string, () => Promise<unknown>][] = [
      ["reminders", () => prisma.mentionReminder.deleteMany({ where: { projectNoteMention: { note: { projectId: { in: ids.projects } } } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["mentions", () => prisma.projectNoteMention.deleteMany({ where: { note: { projectId: { in: ids.projects } } } })],
      ["notes", () => prisma.projectNote.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["activity notes", () => prisma.activityNote.deleteMany({ where: { activityId: { in: ids.activities } } })],
      ["links", () => prisma.relatedLink.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["attachments", () => prisma.projectAttachment.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: [...ids.projects, ...ids.activities] } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["activities", () => prisma.projectActivity.deleteMany({ where: { id: { in: ids.activities } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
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
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } }));
    check("Cleanup: no fixture Department / user / Project / upload left behind", left === 0 && !fsSync.existsSync(TMP_UPLOADS), String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
