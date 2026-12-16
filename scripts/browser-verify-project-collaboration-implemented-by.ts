/**
 * Browser verification — Project collaboration through "Implemented by"
 * Departments (Notes, Attachments, Related Links).
 *
 *  1. Implementing-Department editor (project.edit in IMPL only, Project
 *     belongs to OWN in another Company): the Project detail page shows the
 *     Notes composer, the Attachments dropzone + delete controls and the
 *     Related Links form + edit/delete controls; adding a note, uploading and
 *     deleting an attachment, adding / editing / deleting a related link all
 *     work through the real UI and persist.
 *  2. Same session, forged requests against protected operations (Parent
 *     linking, Implemented by change, DELETE) -> 403.
 *  3. Read-only implementing member (project.view only): none of those
 *     controls render; direct API calls (note / upload / link) -> 403.
 *  4. Unrelated-Department editor: direct API calls -> 403 / no access.
 *
 * Usage: BASE_URL=http://localhost:3000 npx tsx scripts/browser-verify-project-collaboration-implemented-by.ts
 */
import { fixtureCreateProject } from "./workspace-test-fixture";
import { membershipFixture } from "./membership-test-fixture";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { chromium, type Page } from "playwright";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, ProjectStatus, Role } from "@prisma/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const RUN_ID = Date.now();
const T = `BVPCOL ${RUN_ID}`;
const PASSWORD = `Bvpcol-${RUN_ID}-Pw!`;
const SHOTS = process.env.SCREENSHOT_DIR || "";
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }).catch(() => undefined);
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], roles: [] as string[], roleKeys: [] as string[], projects: [] as string[] };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bvpcol-"));
  const pdfName = `bvpcol-${RUN_ID}.pdf`;
  const pdfPath = path.join(tmpDir, pdfName);
  fs.writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"));
  const browser = await chromium.launch();
  try {
    const coX = await prisma.company.create({ data: { name: `${T} Co X`, normalizedName: normalizeCompanyName(`${T} Co X`) } });
    const coY = await prisma.company.create({ data: { name: `${T} Co Y`, normalizedName: normalizeCompanyName(`${T} Co Y`) } });
    ids.companies.push(coX.id, coY.id);
    const mkDept = async (tag: string, companyId: string) => { const d = await createDepartment({ name: `${T} ${tag}`, slug: `bvpcol-${tag.toLowerCase()}-${RUN_ID}`, companyId }); ids.depts.push(d.id); return d; };
    const OWN = await mkDept("OWN", coX.id);
    const IMPL = await mkDept("IMPL", coY.id);
    const UNREL = await mkDept("UNREL", coX.id);

    const bcrypt = await import("bcryptjs");
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkRole = async (tag: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
      const r = await prisma.customRole.create({ data: { key: `BVPCOL_${tag}_${RUN_ID}`, name: `${T} ${tag}`, isBuiltIn: false, scope: scope as any, isActive: true } });
      ids.roles.push(r.id); ids.roleKeys.push(r.key);
      for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
      return r;
    };
    const gNone = await mkRole("G_NONE", "GLOBAL", []);
    const dEditor = await mkRole("D_EDITOR", "DEPARTMENT", ["project.view", "project.edit"]);
    const dViewer = await mkRole("D_VIEWER", "DEPARTMENT", ["project.view"]);
    const dFull = await mkRole("D_FULL", "DEPARTMENT", ["project.view", "project.edit", "project.delete", "project.create"]);
    const mkUser = async (tag: string) => {
      const u = await prisma.user.create({ data: { email: `bvpcol-${tag.toLowerCase()}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role: Role.USER, customRoleId: gNone.id, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const member = (userId: string, departmentId: string, customRoleId: string) =>
      membershipFixture.create({ data: { userId, departmentId, role: DepartmentRole.VIEWER, customRoleId, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const implEditor = await mkUser("implEditor"); await member(implEditor.id, IMPL.id, dEditor.id);
    const implViewer = await mkUser("implViewer"); await member(implViewer.id, IMPL.id, dViewer.id);
    const unrelEditor = await mkUser("unrelEditor"); await member(unrelEditor.id, UNREL.id, dEditor.id);
    const ownerAdmin = await mkUser("ownerAdmin"); await member(ownerAdmin.id, OWN.id, dFull.id);

    const project = await fixtureCreateProject(prisma, { data: { title: `${T} Project`, departmentId: OWN.id, ownerId: ownerAdmin.id, owners: { connect: [{ id: ownerAdmin.id }] }, status: ProjectStatus.IN_PROGRESS } as any }, { workspaces: [IMPL.id] });
    ids.projects.push(project.id);
    const membershipsBefore = await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } });

    const login = async (page: Page, email: string) => {
      await page.goto(`${BASE_URL}/login`);
      await page.fill("#credentials-email", email);
      await page.fill("#credentials-password", PASSWORD);
      await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
    };
    const openDetail = async (page: Page) => {
      await page.goto(`${BASE_URL}/projects/${project.id}`, { waitUntil: "domcontentloaded" });
      await page.getByText(/^Notes \(\d+\)$/).first().waitFor({ timeout: 60000 });
      await page.getByText(/^Related Links \(\d+\)$/).first().waitFor({ timeout: 60000 });
      await page.waitForLoadState("networkidle").catch(() => undefined);
    };
    const api = (page: Page, url: string, method: string, body?: unknown) =>
      page.evaluate(async ([u, m, b]) => (await fetch(u as string, { method: m as string, headers: { "content-type": "application/json" }, ...(b === null ? {} : { body: JSON.stringify(b) }) })).status, [url, method, body ?? null] as const);
    const apiUpload = (page: Page, url: string) =>
      page.evaluate(async (u) => { const fd = new FormData(); fd.append("file", new Blob([new Uint8Array([37, 80, 68, 70, 45, 49])], { type: "application/pdf" }), "forged.pdf"); return (await fetch(u, { method: "POST", body: fd })).status; }, url);
    const pid = project.id;

    // ═══ 1. Implementing editor — collaboration through the UI ═══
    console.log("\n=== 1. Implementing editor — Notes / Attachments / Related Links ===\n");
    const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await ctx1.newPage();
    await login(page, implEditor.email);
    await openDetail(page);
    const composer = page.getByPlaceholder("Write a note…");
    check("1a. Notes composer shown", (await composer.count()) === 1);
    check("1b. Attachments dropzone shown", (await page.getByTestId("attachment-file-input").count()) === 1);
    check("1c. Related Links form shown", (await page.getByRole("button", { name: "Add Link" }).count()) === 1);
    check("1d. no Delete Project (protected operation not exposed)", (await page.getByRole("button", { name: "Delete Project" }).count()) === 0);
    await shot(page, "1-impl-editor-detail");

    const noteText = `note through Implemented by ${RUN_ID}`;
    await composer.fill(noteText);
    const [noteRes] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/projects/${pid}/notes`) && r.request().method() === "POST", { timeout: 30000 }),
      page.getByRole("button", { name: "Add Note" }).click(),
    ]);
    await page.getByText(noteText).first().waitFor({ timeout: 15000 }).catch(() => undefined);
    const savedNote = await prisma.projectNote.findFirst({ where: { projectId: pid, body: noteText } });
    check("1e. adding a note works (201, shown, persisted with the session user as author)", noteRes.status() === 201 && (await page.getByText(noteText).count()) >= 1 && savedNote?.authorId === implEditor.id, String(noteRes.status()));

    const [upRes] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/projects/${pid}/attachments`) && r.request().method() === "POST", { timeout: 30000 }),
      page.getByTestId("attachment-file-input").setInputFiles(pdfPath),
    ]);
    await page.getByText(pdfName).first().waitFor({ timeout: 15000 }).catch(() => undefined);
    const att = await prisma.projectAttachment.findFirst({ where: { projectId: pid, originalName: pdfName } });
    check("1f. uploading an attachment works (201, listed, persisted)", upRes.status() === 201 && !!att && (await page.getByText(pdfName).count()) >= 1, String(upRes.status()));
    const attRow = page.locator("div.rounded-lg.border", { hasText: pdfName }).last();
    const [delAttRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/projects/${pid}/attachments/`) && r.request().method() === "DELETE", { timeout: 30000 }),
      attRow.getByRole("button").last().click(),
    ]);
    check("1g. deleting the attachment works (204, removed)", delAttRes.status() === 204 && !(att && (await prisma.projectAttachment.findUnique({ where: { id: att.id } }))), String(delAttRes.status()));

    const linkTitle = `link through Implemented by ${RUN_ID}`;
    await page.locator(`#related-link-url-${pid}`).fill(`https://example.invalid/${RUN_ID}`);
    await page.locator(`#related-link-title-${pid}`).fill(linkTitle);
    const [addLinkRes] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/api/projects/${pid}/related-links`) && r.request().method() === "POST", { timeout: 30000 }),
      page.getByRole("button", { name: "Add Link" }).click(),
    ]);
    const link = await prisma.relatedLink.findFirst({ where: { projectId: pid, title: linkTitle } });
    check("1h. adding a related link works (201, persisted)", addLinkRes.status() === 201 && !!link, String(addLinkRes.status()));
    await page.getByRole("button", { name: `Edit link: ${linkTitle}` }).click();
    const editedTitle = `${linkTitle} edited`;
    await page.locator(`#related-link-edit-title-${link?.id}`).fill(editedTitle).catch(() => undefined);
    const [editRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/projects/${pid}/related-links/`) && r.request().method() === "PATCH", { timeout: 30000 }),
      page.getByRole("button", { name: /^Save/ }).last().click(),
    ]);
    check("1i. editing the related link works (2xx, persisted)", editRes.ok() && (await prisma.relatedLink.findUnique({ where: { id: link!.id } }))?.title === editedTitle, String(editRes.status()));
    await page.getByRole("button", { name: `Delete link: ${editedTitle}` }).click();
    const [delLinkRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes(`/api/projects/${pid}/related-links/`) && r.request().method() === "DELETE", { timeout: 30000 }),
      page.getByRole("dialog").getByRole("button", { name: /Delete/ }).last().click(),
    ]);
    check("1j. deleting the related link works (2xx, removed)", delLinkRes.ok() && !(await prisma.relatedLink.findUnique({ where: { id: link!.id } })), String(delLinkRes.status()));
    await shot(page, "1-impl-editor-after");

    // ═══ 2. Protected operations stay refused in the same session ═══
    console.log("\n=== 2. Protected operations (same session) ===\n");
    const parent = await api(page, `/api/projects/${pid}/parent`, "PUT", { parentId: null, expectedCurrentParentId: null });
    const implChange = await api(page, `/api/projects/${pid}`, "PATCH", { implementationWorkspaces: [{ departmentId: OWN.id, subDepartmentId: null }] });
    const del = await api(page, `/api/projects/${pid}`, "DELETE");
    check("2a. Parent linking, Implemented by change and deletion -> 403 ×3", parent === 403 && implChange === 403 && del === 403, `${parent}/${implChange}/${del}`);
    await ctx1.close();

    // ═══ 3. Read-only implementing member ═══
    console.log("\n=== 3. Implementing member without project.edit ===\n");
    const ctx3 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const p3 = await ctx3.newPage();
    await login(p3, implViewer.email);
    await openDetail(p3);
    check("3a. no Notes composer", (await p3.getByPlaceholder("Write a note…").count()) === 0);
    check("3b. no Attachments dropzone", (await p3.getByTestId("attachment-file-input").count()) === 0);
    check("3c. no Related Links form", (await p3.getByRole("button", { name: "Add Link" }).count()) === 0);
    await shot(p3, "3-impl-viewer-detail");
    const before = { n: await prisma.projectNote.count({ where: { projectId: pid } }), a: await prisma.projectAttachment.count({ where: { projectId: pid } }), l: await prisma.relatedLink.count({ where: { projectId: pid } }) };
    const vNote = await api(p3, `/api/projects/${pid}/notes`, "POST", { body: "viewer note" });
    const vUp = await apiUpload(p3, `/api/projects/${pid}/attachments`);
    const vLink = await api(p3, `/api/projects/${pid}/related-links`, "POST", { url: "https://example.invalid/v", title: "viewer link" });
    const after = { n: await prisma.projectNote.count({ where: { projectId: pid } }), a: await prisma.projectAttachment.count({ where: { projectId: pid } }), l: await prisma.relatedLink.count({ where: { projectId: pid } }) };
    check("3d. direct API calls (note / upload / link) -> 403 ×3, nothing written", vNote === 403 && vUp === 403 && vLink === 403 && JSON.stringify(before) === JSON.stringify(after), `${vNote}/${vUp}/${vLink}`);
    await ctx3.close();

    // ═══ 4. Unrelated-Department editor ═══
    console.log("\n=== 4. Unrelated-Department editor ===\n");
    const ctx4 = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const p4 = await ctx4.newPage();
    await login(p4, unrelEditor.email);
    const uNote = await api(p4, `/api/projects/${pid}/notes`, "POST", { body: "unrelated note" });
    const uUp = await apiUpload(p4, `/api/projects/${pid}/attachments`);
    const uLink = await api(p4, `/api/projects/${pid}/related-links`, "POST", { url: "https://example.invalid/u", title: "unrelated link" });
    check("4a. direct API calls refused (403 / 404 ×3), nothing written", [uNote, uUp, uLink].every((s) => s === 403 || s === 404) && (await prisma.projectNote.count({ where: { projectId: pid } })) === after.n && (await prisma.relatedLink.count({ where: { projectId: pid } })) === after.l, `${uNote}/${uUp}/${uLink}`);
    await ctx4.close();

    check("5. no membership created by any of this", (await prisma.departmentMembership.count({ where: { userId: { in: ids.users } } })) === membershipsBefore);
  } finally {
    await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    const steps: [string, () => Promise<unknown>][] = [
      ["ws audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { OR: [{ entityId: { in: ids.projects } }, { entityLabel: { contains: String(RUN_ID) } }] } })],
      ["mentions", () => prisma.projectNoteMention.deleteMany({ where: { note: { projectId: { in: ids.projects } } } })],
      ["notes", () => prisma.projectNote.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["links", () => prisma.relatedLink.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["attachments", () => prisma.projectAttachment.deleteMany({ where: { projectId: { in: ids.projects } } })],
      ["projects", () => prisma.project.deleteMany({ where: { id: { in: ids.projects } } })],
      ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
      ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ["role permissions", () => prisma.rolePermission.deleteMany({ where: { roleKey: { in: ids.roleKeys } } })],
      ["roles", () => prisma.customRole.deleteMany({ where: { id: { in: ids.roles } } })],
      ["departments", () => deleteTestDepartments(ids.depts)],
      ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
    ];
    for (const [label, step] of steps) { try { await step(); } catch (e: any) { console.error(`cleanup ${label} failed: ${String(e.message).split("\n")[0]}`); } }
    const left = (await prisma.department.count({ where: { id: { in: ids.depts } } })) + (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.project.count({ where: { id: { in: ids.projects } } }));
    check("Cleanup: no fixture Department / user / Project left behind", left === 0, String(left));
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
