/**
 * Browser verification — Knowledge Base (synthetic data only, cleaned up):
 *
 *  A. Navigation: every signed-in user (no membership, no Ticket rights) sees
 *     the Knowledge Base module; management links only for managers; mobile
 *     drawer carries the same entry.
 *  B. Home, category browsing, search (PDF page-level hit), FAQ list,
 *     native article view, draft not reachable by an ordinary user.
 *  C. PDF viewer: deep link to the matching page, page count, zoom, fit,
 *     in-document search, download returns the original bytes, feedback.
 *  D. New Ticket: suggestions from the category mapping and the typed text;
 *     opening a suggestion keeps the unsaved form; nothing is submitted.
 *  E. Ticket detail: related panel, explicit link (History), reply insertion
 *     (text inserted, nothing sent).
 *  F. Management: dashboard, items list, publish workflow (submit → confirm
 *     → publish), mappings page, import upload + preview (no apply).
 *  G. Responsive: desktop / tablet / mobile without horizontal overflow.
 *
 * Usage: BASE_URL=http://localhost:3000 node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx scripts/browser-verify-knowledge-base.ts
 * The app server and this script must share UPLOAD_DIR (default ./storage/uploads).
 */
import { chromium, type Browser, type Page } from "playwright";
import bcrypt from "bcryptjs";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { prisma } from "@/lib/prisma";
import { createDepartment } from "@/lib/services/department-service";
import { normalizeCompanyName } from "@/lib/services/organization-normalization";
import { AuthProvider, DepartmentRole, MembershipSource, Role, TicketSource } from "@prisma/client";
import { deleteTestDepartments } from "./department-fixture-cleanup";
import { membershipFixture } from "./membership-test-fixture";
import { browserScreenshotDir } from "./browser-artifacts";
import { makePdf, makeZip } from "./kb-test-fixtures";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const CLEANUP_ONLY = process.env.BVKB_CLEANUP_RUN_ID;
const RUN_ID = CLEANUP_ONLY ? Number(CLEANUP_ONLY) : Date.now();
const T = `BVKB ${RUN_ID}`;
const TOKEN = `zqkb${RUN_ID}`;
const PASSWORD = `Bvkb-${RUN_ID}-Pw!`;
const SHOTS = browserScreenshotDir("knowledge-base");
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true }).catch(() => undefined);

async function session(browser: Browser, email: string, viewport = { width: 1440, height: 1000 }): Promise<Page> {
  const ctx = await browser.newContext({ viewport, acceptDownloads: true });
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.dismiss().catch(() => undefined));
  // Diagnostics for viewer failures (reported in the failure detail, never ignored).
  const diag: string[] = [];
  (page as any).__diag = diag;
  page.on("console", (m) => { if (m.type() === "error") diag.push(`[console] ${m.text().slice(0, 300)}`); });
  page.on("pageerror", (e) => diag.push(`[pageerror] ${e.message.slice(0, 300)}`));
  page.on("requestfailed", (r) => { if (/knowledge-base\/(files|pdf-worker)/.test(r.url())) diag.push(`[requestfailed] ${r.url().replace(BASE_URL, "")} ${r.failure()?.errorText}`); });
  page.on("response", (r) => { if (r.status() >= 400 && r.url().includes("/knowledge-base/")) diag.push(`[http ${r.status()}] ${r.url().replace(BASE_URL, "")}`); });
  await page.goto(`${BASE_URL}/login`);
  await page.fill("#credentials-email", email);
  await page.fill("#credentials-password", PASSWORD);
  await Promise.all([page.waitForURL((u) => !u.pathname.includes("/login"), { timeout: 120000 }), page.click('button:has-text("Sign in as Admin")')]);
  await ctx.addCookies([{ name: "active_department_id", value: "ALL", url: BASE_URL }]);
  return page;
}
/**
 * Waits for the PDF viewer to reach a terminal state (data-state = ready | error)
 * — synchronised on the component's own state, not on sleeps. Returns the
 * state plus diagnostics (error reason, console errors, failed requests).
 */
async function viewerSettled(page: Page, timeout = 60000): Promise<{ state: string; detail: string }> {
  const state = await page
    .waitForFunction(() => {
      const v = document.querySelector('[data-testid="kb-pdf-viewer"]');
      const st = v?.getAttribute("data-state");
      return st === "ready" || st === "error" ? st : null;
    }, null, { timeout })
    .then((h) => h.jsonValue() as Promise<string>)
    .catch(async () => `timeout(state=${await page.locator('[data-testid="kb-pdf-viewer"]').first().getAttribute("data-state").catch(() => "absent")}, url=${page.url().replace(BASE_URL, "")})`);
  const reason = await page.getByTestId("kb-pdf-error").innerText().catch(() => "");
  const diag = ((page as any).__diag as string[] | undefined) ?? [];
  return { state, detail: [state, reason, ...diag.slice(-8)].filter(Boolean).join(" | ") };
}
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

/**
 * Removes everything one run of this suite created, re-derived from the
 * database by that run's own tags (BVKB <runId> names, bvkb-*-<runId>@kinsen.gr
 * users, zqkb<runId> search token) — never from in-memory ids, so an aborted
 * run is cleaned the same way. Nothing else is ever matched: the real
 * Knowledge Base acceptance data and real users carry none of these tags.
 * Returns how many tagged records are still left (0 = clean).
 */
async function cleanupRun(runId: number): Promise<number> {
  const T = `BVKB ${runId}`;
  const TOKEN = `zqkb${runId}`;
  const RUN_ID = runId;
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], tickets: [] as string[], ticketCats: [] as string[], kbCats: [] as string[] };
  ids.users = (await prisma.user.findMany({ where: { email: { endsWith: `-${RUN_ID}@kinsen.gr`, startsWith: "bvkb-" } }, select: { id: true } })).map((u) => u.id);
  ids.depts = (await prisma.department.findMany({ where: { name: { startsWith: T } }, select: { id: true } })).map((d) => d.id);
  ids.companies = (await prisma.company.findMany({ where: { name: { startsWith: T } }, select: { id: true } })).map((c) => c.id);
  ids.ticketCats = (await prisma.ticketCategory.findMany({ where: { name: { startsWith: T } }, select: { id: true } })).map((c) => c.id);
  ids.tickets = (await prisma.ticket.findMany({ where: { OR: [{ title: { startsWith: T } }, { requesterId: { in: ids.users } }] }, select: { id: true } })).map((t) => t.id);
  const kbc = await prisma.knowledgeBaseCategory.findMany({ where: { OR: [{ name: { startsWith: T } }, { name: { contains: `BVKB Import ${RUN_ID}` } }] }, select: { id: true, parentId: true } });
  ids.kbCats = [...kbc.filter((c) => c.parentId && kbc.some((x) => x.id === c.parentId)).map((c) => c.id), ...kbc.filter((c) => !(c.parentId && kbc.some((x) => x.id === c.parentId))).map((c) => c.id)];
  const { resolveKbPath, deleteImportArchive } = await import("@/lib/knowledge-base/storage");
  const itemIds = (await prisma.knowledgeBaseItem.findMany({ where: { OR: [{ versions: { some: { title: { contains: T } } } }, { createdById: { in: ids.users } }] }, select: { id: true } })).map((i) => i.id);
  const files = await prisma.knowledgeBaseFile.findMany({ where: { OR: [{ itemId: { in: itemIds } }, { uploadedById: { in: ids.users } }] }, select: { id: true, storedPath: true } });
  const runs = await prisma.knowledgeBaseImportRun.findMany({ where: { createdById: { in: ids.users } }, select: { id: true, archivePath: true } });
  const steps: [string, () => Promise<unknown>][] = [
    ["kb links", () => prisma.knowledgeBaseTicketLink.deleteMany({ where: { OR: [{ itemId: { in: itemIds } }, { ticketId: { in: ids.tickets } }] } })],
    ["kb usage marks", () => prisma.knowledgeBaseUsageMark.deleteMany({ where: { OR: [{ itemId: { in: itemIds } }, { userId: { in: ids.users } }] } })],
    ["kb audit", () => prisma.knowledgeBaseAuditLog.deleteMany({ where: { OR: [{ itemId: { in: itemIds } }, { actorId: { in: ids.users } }] } })],
    ["kb items", () => prisma.knowledgeBaseItem.deleteMany({ where: { id: { in: itemIds } } })],
    ["kb files", () => prisma.knowledgeBaseFile.deleteMany({ where: { id: { in: files.map((f) => f.id) } } })],
    ["kb file bytes", async () => { for (const f of files) { const abs = resolveKbPath(f.storedPath); if (abs) await fs.rm(abs, { force: true }); } }],
    ["kb imports", async () => { for (const r of runs) await deleteImportArchive(r.archivePath).catch(() => undefined); await prisma.knowledgeBaseImportRun.deleteMany({ where: { id: { in: runs.map((r) => r.id) } } }); }],
    ["kb import categories", () => prisma.knowledgeBaseCategory.deleteMany({ where: { name: { contains: `BVKB Import ${RUN_ID}` } } })],
    ["kb categories", async () => { for (const id of ids.kbCats) await prisma.knowledgeBaseCategory.deleteMany({ where: { id } }); }],
    ["kb search stats", () => prisma.knowledgeBaseSearchStat.deleteMany({ where: { OR: [{ queryKey: { contains: String(RUN_ID) } }, { queryKey: { contains: TOKEN } }] } })],
    ["ticket history", () => prisma.ticketHistory.deleteMany({ where: { ticketId: { in: ids.tickets } } })],
    ["ticket messages", () => prisma.ticketMessage.deleteMany({ where: { ticketId: { in: ids.tickets } } })],
    ["merged child tickets", () => prisma.ticket.deleteMany({ where: { id: { in: ids.tickets }, mergedIntoId: { not: null } } })],
    ["tickets", () => prisma.ticket.deleteMany({ where: { OR: [{ id: { in: ids.tickets } }, { requesterId: { in: ids.users } }] } })],
    ["ticket cancel reasons", () => prisma.ticketCancelReason.deleteMany({ where: { name: { startsWith: T } } })],
    ["ticket categories", () => prisma.ticketCategory.deleteMany({ where: { id: { in: ids.ticketCats } } })],
    ["notifications", () => prisma.notification.deleteMany({ where: { userId: { in: ids.users } } })],
    ["memberships", () => prisma.departmentMembership.deleteMany({ where: { userId: { in: ids.users } } })],
    ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
    ["departments", () => deleteTestDepartments(ids.depts)],
    ["companies", () => prisma.company.deleteMany({ where: { id: { in: ids.companies } } })],
  ];
  for (const [label, step] of steps) {
    try { await step(); } catch (err) { console.error(`Cleanup step "${label}" failed:`, err instanceof Error ? err.message.split("\n").slice(-2).join(" ") : err); }
  }
  return (await prisma.user.count({ where: { id: { in: ids.users } } })) + (await prisma.knowledgeBaseItem.count({ where: { versions: { some: { title: { contains: T } } } } })) + (await prisma.knowledgeBaseCategory.count({ where: { OR: [{ name: { contains: T } }, { name: { contains: `BVKB Import ${RUN_ID}` } }] } })) + (await prisma.ticket.count({ where: { id: { in: ids.tickets } } })) + (await prisma.department.count({ where: { id: { in: ids.depts } } }));
}

/**
 * Crash-safe reconciliation: a run that died before its own `finally`
 * (killed process, machine sleep, crash) leaves its tagged fixtures behind.
 * Every new run first finds such abandoned runs by this suite's own tags and
 * cleans them with cleanupRun(). Only runs that started more than
 * STALE_RUN_MS ago are touched (the run id IS its start time), so a run of
 * this suite still in progress elsewhere is never disturbed.
 */
const STALE_RUN_MS = process.env.BVKB_STALE_RUN_MS ? Number(process.env.BVKB_STALE_RUN_MS) : 90 * 60 * 1000;
async function reconcileAbandonedRuns(currentRunId: number) {
  const runIds = new Set<number>();
  const add = (text: string | null | undefined, re: RegExp) => { const m = text?.match(re); if (m) runIds.add(Number(m[1])); };
  for (const u of await prisma.user.findMany({ where: { email: { startsWith: "bvkb-" } }, select: { email: true } })) add(u.email, /^bvkb-.+-(\d{13})@kinsen\.gr$/);
  for (const d of await prisma.department.findMany({ where: { name: { startsWith: "BVKB " } }, select: { name: true } })) add(d.name, /^BVKB (\d{13})\b/);
  for (const c of await prisma.knowledgeBaseCategory.findMany({ where: { name: { contains: "BVKB " } }, select: { name: true } })) add(c.name, /BVKB (?:Import )?(\d{13})\b/);
  for (const v of await prisma.knowledgeBaseItemVersion.findMany({ where: { title: { contains: "BVKB " } }, select: { title: true }, distinct: ["itemId"] })) add(v.title, /BVKB (\d{13})\b/);
  const stale = [...runIds].filter((id) => id !== currentRunId && Date.now() - id > STALE_RUN_MS).sort();
  for (const id of stale) {
    const left = await cleanupRun(id);
    console.log(`  (reconciled abandoned run ${id}: ${left === 0 ? "clean" : `${left} tagged record(s) still left`})`);
  }
}

async function main() {
  const ids = { depts: [] as string[], companies: [] as string[], users: [] as string[], tickets: [] as string[], ticketCats: [] as string[], kbCats: [] as string[] };
  const browser = await chromium.launch();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bvkb-"));
  try {
    if (CLEANUP_ONLY) throw new Error("cleanup-only");
    await reconcileAbandonedRuns(RUN_ID);
    // ── fixtures ────────────────────────────────────────────────────────────
    const co = await prisma.company.create({ data: { name: `${T} Co`, normalizedName: normalizeCompanyName(`${T} Co`) } });
    ids.companies.push(co.id);
    const TD = await createDepartment({ name: `${T} Support`, slug: `bvkb-support-${RUN_ID}`, companyId: co.id });
    ids.depts.push(TD.id);
    const tc = await prisma.ticketCategory.create({ data: { name: `${T} Printers`, departmentId: TD.id } });
    ids.ticketCats.push(tc.id);
    const open = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: TD.id, isClosed: false } });
    const hash = await bcrypt.hash(PASSWORD, 10);
    const mkUser = async (tag: string, role: Role) => {
      const u = await prisma.user.create({ data: { email: `bvkb-${tag}-${RUN_ID}@kinsen.gr`, name: `${T} ${tag}`, role, authProvider: AuthProvider.CREDENTIALS, isActive: true, passwordHash: hash } });
      ids.users.push(u.id);
      return u;
    };
    const admin = await mkUser("admin", Role.ADMIN);
    const plain = await mkUser("plain", Role.USER); // no membership, no Ticket rights
    const OWN = await createDepartment({ name: `${T} Home`, slug: `bvkb-home-${RUN_ID}`, companyId: co.id });
    ids.depts.push(OWN.id);
    await membershipFixture.create({ data: { userId: admin.id, departmentId: OWN.id, role: DepartmentRole.VIEWER, source: MembershipSource.MANUAL, isPrimary: true, isActive: true } });
    const actor = { id: admin.id, role: admin.role, customRoleId: null };

    const cat = await import("@/lib/knowledge-base/category-service");
    const items = await import("@/lib/knowledge-base/item-service");
    const root = await cat.createCategory(actor, { name: `${T} Guides` } as any);
    ids.kbCats.push((root as any).id);
    const sub = await cat.createCategory(actor, { name: `${T} Sub`, parentId: (root as any).id } as any);
    ids.kbCats.unshift((sub as any).id);
    const rootId = (root as any).id as string;
    const pdf = makePdf([`Οδηγός εκτυπωτή ${T}`, "Second page with nothing special", `Third page mentions ${TOKEN} and the fix`]);
    const pub = async (input: any) => { const r = await items.createItem(actor, input); await items.publishVersion(actor, r.versionId, { confirmReviewed: true }); return r.itemId; };
    const DOC = await pub({ type: "DOCUMENT", categoryId: rootId, title: `${T} Printer manual`, summary: "Printer manual", pdf: { buffer: pdf, filename: "printer.pdf" } });
    const pdf2 = makePdf([`Second manual ${T}`, "Toner guide, second document"]);
    const DOC2 = await pub({ type: "DOCUMENT", categoryId: rootId, title: `${T} Toner manual`, summary: "Toner manual", pdf: { buffer: pdf2, filename: "toner.pdf" } });
    const ART = await pub({ type: "ARTICLE", categoryId: rootId, title: `${T} Paper jam fix`, bodyHtml: `<h2>Steps</h2><p>Open tray and remove paper ${TOKEN}art.</p><script>alert(1)</script>` });
    const FAQ = await pub({ type: "FAQ", categoryId: (sub as any).id, title: `${T} How do I reset the toner counter?`, bodyHtml: "<p>Hold the button for 5 seconds.</p>" });
    const draft = await items.createItem(actor, { type: "ARTICLE", categoryId: rootId, title: `${T} Draft article`, bodyHtml: "<p>Unpublished draft text.</p>" } as any);
    await cat.addItemMappings(actor, [ART], [tc.id]);
    const ticket = await prisma.ticket.create({ data: { title: `${T} Printer is jammed`, description: "The printer keeps jamming paper", source: TicketSource.WEB, requesterId: admin.id, departmentId: TD.id, categoryId: tc.id, statusId: open.id } });
    ids.tickets.push(ticket.id);

    // ── A. navigation ───────────────────────────────────────────────────────
    console.log("\n=== A. Navigation ===");
    const p = await session(browser, plain.email);
    await p.goto(`${BASE_URL}/knowledge-base`);
    await p.getByRole("heading", { name: /knowledge base/i }).first().waitFor({ timeout: 60000 });
    const sidebar = p.locator("aside").first();
    check("A1. ordinary user (no membership/Ticket rights) sees the Knowledge Base module", (await sidebar.getByText("Knowledge Base", { exact: true }).count()) > 0);
    check("A2. ordinary user: no management links", (await p.getByRole("link", { name: "Manage Knowledge Base" }).count()) === 0 && (await p.getByRole("link", { name: "My Articles" }).count()) === 0);
    const a = await session(browser, admin.email);
    await a.goto(`${BASE_URL}/knowledge-base`);
    await a.getByRole("heading", { name: /knowledge base/i }).first().waitFor({ timeout: 60000 });
    await a.locator("aside").first().getByText("Knowledge Base", { exact: true }).first().click().catch(() => undefined);
    check("A3. administrator sees Manage Knowledge Base", (await a.getByRole("link", { name: "Manage Knowledge Base" }).count()) > 0);

    // ── B. browsing ────────────────────────────────────────────────────────
    console.log("\n=== B. Browsing and search ===");
    check("B1. home shows the category with its original name", (await p.getByText(`${T} Guides`).count()) > 0);
    await shot(p, "B1-home");
    await p.goto(`${BASE_URL}/knowledge-base/browse?category=${rootId}`);
    await p.getByText(`${T} Printer manual`).first().waitFor({ timeout: 30000 });
    check("B2. category browsing lists its published items", (await p.getByText(`${T} Paper jam fix`).count()) > 0 && (await p.getByText(`${T} Draft article`).count()) === 0);
    await p.goto(`${BASE_URL}/knowledge-base/browse?q=${TOKEN}`);
    const hit = p.locator(`a[href*="/knowledge-base/items/${DOC}?page=3"]`).first();
    await hit.waitFor({ timeout: 30000 });
    check("B3. full-text search finds the PDF with a page-3 hit", await hit.isVisible());
    await shot(p, "B3-search");
    await p.goto(`${BASE_URL}/knowledge-base/browse?q=${encodeURIComponent("οδηγος εκτυπωτη " + RUN_ID)}`);
    await p.getByText(`${T} Printer manual`).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("B4. Greek search without accents finds the document", (await p.getByText(`${T} Printer manual`).count()) > 0);
    await p.goto(`${BASE_URL}/knowledge-base/faq`);
    await p.getByText(`${T} How do I reset the toner counter?`).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("B5. FAQ page lists the FAQ", (await p.getByText(`${T} How do I reset the toner counter?`).count()) > 0);
    await p.goto(`${BASE_URL}/knowledge-base/items/${ART}`);
    await p.locator(".kb-prose").first().waitFor({ timeout: 30000 });
    const prose = await p.locator(".kb-prose").first().innerHTML();
    check("B6. native article renders sanitized rich text", prose.includes("<h2") && prose.includes("remove paper") && !prose.includes("<script"));
    await p.goto(`${BASE_URL}/knowledge-base/items/${draft.itemId}`);
    check("B7. a draft is not reachable by an ordinary user", (await p.getByText(`${T} Draft article`).count()) === 0 && (await p.getByText("Unpublished draft text").count()) === 0);

    // ── C. PDF viewer ──────────────────────────────────────────────────────
    console.log("\n=== C. PDF viewer ===");
    await p.goto(`${BASE_URL}/knowledge-base/browse?q=${TOKEN}`);
    await p.locator(`a[href*="/knowledge-base/items/${DOC}?page=3"]`).first().click();
    const c0 = await viewerSettled(p);
    check("C0. the viewer loads the document (state = ready)", c0.state === "ready", c0.detail);
    // The ?page=3 deep link is applied after layout; wait for that exact state.
    await p.waitForFunction(() => (document.querySelector<HTMLInputElement>('input[aria-label="Page number"]')?.value ?? "") === "3", null, { timeout: 30000 }).catch(() => undefined);
    check("C1. viewer opened from the search hit on page 3 of 3", (await p.getByLabel("Page number").inputValue()) === "3" && (await p.getByTestId("kb-pdf-total").innerText()).includes("3"));
    const z0 = await p.getByTestId("kb-pdf-zoom").innerText();
    await p.getByLabel("Zoom in").click();
    await p.waitForFunction((z) => document.querySelector('[data-testid="kb-pdf-zoom"]')?.textContent !== z, z0, { timeout: 10000 }).catch(() => undefined);
    const z1 = await p.getByTestId("kb-pdf-zoom").innerText();
    await p.getByLabel("Fit to width").click();
    check("C2. zoom in and fit to width work", z0 !== z1, `${z0} → ${z1}`);
    await p.getByLabel("Search in this document").fill(TOKEN);
    await p.getByRole("button", { name: "Search in document" }).click();
    await p.getByTestId("kb-pdf-hits").waitFor({ timeout: 30000 }).catch(() => undefined);
    check("C3. in-document search lists the matching page", ((await p.getByTestId("kb-pdf-hits").innerText().catch(() => "")) || "").includes("3"));
    const href = await p.getByLabel("Download PDF").getAttribute("href");
    const dl = await p.request.get(`${BASE_URL}${href}`);
    check("C4. download returns the original PDF bytes", dl.status() === 200 && Buffer.compare(await dl.body(), pdf) === 0, String(dl.status()));
    await shot(p, "C-viewer");
    await p.getByRole("button", { name: /^helpful$/i }).click();
    await p.waitForTimeout(1000);
    const fb = await prisma.knowledgeBaseFeedback.findFirst({ where: { itemId: DOC, userId: plain.id } });
    check("C5. Helpful feedback is stored", !!fb && (fb as any).helpful === true, JSON.stringify(fb));
    const anon = await (await browser.newContext()).request.get(`${BASE_URL}${href}`, { maxRedirects: 0 });
    check("C6. the file is not served to unauthenticated visitors", anon.status() !== 200 || !(await anon.body()).subarray(0, 5).equals(Buffer.from("%PDF-")), String(anon.status()));

    // C7. Error state: the file request fails (simulated 404 for THIS page
    // only) → a clear reason, Retry, and working open/download fallbacks;
    // Retry recovers once the file is reachable again.
    const fileRoute = "**/api/knowledge-base/files/**";
    await p.route(fileRoute, (r) => r.fulfill({ status: 404, body: "not found" }));
    await p.goto(`${BASE_URL}/knowledge-base/items/${DOC}`);
    const c7 = await viewerSettled(p);
    const reason = await p.getByTestId("kb-pdf-error").innerText().catch(() => "");
    check("C7a. a failed load shows the error state with the reason", c7.state === "error" && /not found/i.test(reason), c7.detail);
    const openHref = await p.getByRole("link", { name: "Open in browser viewer" }).getAttribute("href").catch(() => null);
    const dlHref = await p.getByTestId("kb-pdf-fallback").getByRole("link", { name: "Download PDF" }).getAttribute("href").catch(() => null);
    check("C7b. the error state offers Retry, Open in browser viewer and Download", (await p.getByTestId("kb-pdf-retry").count()) === 1 && !!openHref && !!dlHref && dlHref.endsWith("?download=1"), `${openHref} ${dlHref}`);
    await p.unroute(fileRoute);
    const dlFallback = await p.request.get(`${BASE_URL}${dlHref}`);
    check("C7c. the Download fallback returns the original bytes", dlFallback.status() === 200 && Buffer.compare(await dlFallback.body(), pdf) === 0, String(dlFallback.status()));
    // Retry replaces the error element; wait for that exact transition before
    // reading the next terminal state (otherwise the old "error" is re-read).
    const errEl = await p.getByTestId("kb-pdf-viewer").elementHandle();
    await p.getByTestId("kb-pdf-retry").click();
    await p.waitForFunction((el) => !el || !el.isConnected || el.getAttribute("data-state") !== "error", errEl, { timeout: 30000 }).catch(() => undefined);
    const c7r = await viewerSettled(p);
    check("C7d. Retry loads the document once the file is reachable", c7r.state === "ready" && (await p.getByTestId("kb-pdf-total").innerText()).includes("3"), c7r.detail);
    check("C7e. a failed attempt leaves no extra PDF worker behind", p.workers().length <= 1, String(p.workers().length));

    // C8. Repeated client-side navigation between two documents (mount /
    // unmount cycles): every view shows the RIGHT document and at most one
    // PDF worker exists at any time.
    const manualsQuery = encodeURIComponent(`${T} manual`); // matches exactly the two fixture PDFs by title
    const docsSeen: string[] = [];
    let maxWorkers = 0;
    let wrongDoc = "";
    for (let i = 0; i < 6; i++) {
      const target = i % 2 === 0 ? DOC : DOC2;
      const expectPages = target === DOC ? "3" : "2";
      await p.goto(`${BASE_URL}/knowledge-base/browse?q=${manualsQuery}`);
      const link = p.locator(`a[href*="/knowledge-base/items/${target}"]`).first();
      if (!(await link.waitFor({ timeout: 30000 }).then(() => true).catch(() => false))) {
        const hrefs = await p.locator('a[href*="/knowledge-base/items/"]').evaluateAll((as) => as.map((x) => x.getAttribute("href")));
        wrongDoc += ` [${i}] no result link for ${target === DOC ? "DOC" : "DOC2"}; links: ${hrefs.join(", ") || "(none)"}`;
        continue;
      }
      await link.click();
      const st = await viewerSettled(p);
      const tot = await p.getByTestId("kb-pdf-total").innerText().catch(() => "");
      docsSeen.push(`${i}:${st.state}:${tot}`);
      if (st.state !== "ready" || !tot.includes(expectPages) || !p.url().includes(target)) wrongDoc += ` [${i}] ${st.detail} total=${tot} url=${p.url().replace(BASE_URL, "")}`;
      maxWorkers = Math.max(maxWorkers, p.workers().length);
    }
    check("C8a. 6 client-side navigations between two documents all show the right document", wrongDoc === "", wrongDoc || docsSeen.join(" "));
    check("C8b. at most one PDF worker is alive at any time (no stale workers)", maxWorkers <= 1, String(maxWorkers));

    // C8c. Leaving while the document is STILL LOADING: the file response is
    // held (simulated slow network, this page only) so the viewer is provably
    // mid-load; leaving through the in-app breadcrumb (client-side, the page
    // survives) must terminate that worker, and the next document must load
    // correctly with no stale state from the abandoned one.
    const workerGone = async () => { let n = p.workers().length; for (let k = 0; k < 50 && n > 0; k++) { await p.waitForTimeout(100); n = p.workers().length; } return n; }; // condition poll (≤5 s)
    let releaseHeld: () => void = () => undefined;
    const held = new Promise<void>((r) => { releaseHeld = r; });
    await p.route(fileRoute, async (r) => { await held; await r.continue().catch(() => undefined); });
    await p.goto(`${BASE_URL}/knowledge-base/browse?q=${manualsQuery}`);
    await p.locator(`a[href*="/knowledge-base/items/${DOC}"]`).first().click();
    const midLoad = await p.waitForFunction(() => document.querySelector('[data-testid="kb-pdf-viewer"]')?.getAttribute("data-state") === "loading", null, { timeout: 30000 }).then(() => true).catch(() => false);
    // Playwright registers a new worker asynchronously; wait for it (condition poll ≤5 s).
    let workersMidLoad = p.workers().length;
    for (let k = 0; k < 50 && workersMidLoad === 0; k++) { await p.waitForTimeout(100); workersMidLoad = p.workers().length; }
    await p.locator("main").getByRole("link", { name: "Knowledge Base", exact: true }).first().click();
    await p.waitForURL((u) => u.pathname === "/knowledge-base", { timeout: 30000 });
    const afterLeave = await workerGone();
    releaseHeld();
    await p.unroute(fileRoute);
    check("C8c. leaving while the document is still loading terminates its worker", midLoad && workersMidLoad === 1 && afterLeave === 0, `midLoad=${midLoad} workersMidLoad=${workersMidLoad} after=${afterLeave}`);
    await p.goto(`${BASE_URL}/knowledge-base/browse?q=${manualsQuery}`);
    await p.locator(`a[href*="/knowledge-base/items/${DOC2}"]`).first().click();
    const c8d = await viewerSettled(p);
    const tot2 = await p.getByTestId("kb-pdf-total").innerText().catch(() => "");
    check("C8d. the next document then loads correctly (no stale state from the abandoned load)", c8d.state === "ready" && tot2.includes("2") && p.url().includes(DOC2), `${c8d.detail} total=${tot2}`);
    const before = p.workers().length;
    await p.locator("main").getByRole("link", { name: "Knowledge Base", exact: true }).first().click();
    await p.waitForURL((u) => u.pathname === "/knowledge-base", { timeout: 30000 });
    const left = await workerGone();
    check("C8e. leaving a loaded document (client-side navigation) terminates its worker", before === 1 && left === 0, `before=${before} after=${left}`);

    // ── D. new ticket suggestions ──────────────────────────────────────────
    console.log("\n=== D. New Ticket suggestions ===");
    await a.context().addCookies([{ name: "active_department_id", value: OWN.id, url: BASE_URL }]);
    await a.goto(`${BASE_URL}/tickets/new`);
    const dest = a.getByTestId("ticket-destination-department");
    await dest.waitFor({ timeout: 60000 });
    await dest.click();
    await a.getByRole("option", { name: new RegExp(`${T} Support`) }).click();
    await a.getByTestId("ticket-category").click();
    await a.getByRole("option", { name: `${T} Printers` }).click();
    const card = a.getByTestId("kb-ticket-suggestions");
    await card.getByText(`${T} Paper jam fix`).waitFor({ timeout: 30000 }).catch(() => undefined);
    check("D1. category selected (no text yet): the mapped article is suggested", (await card.getByText(`${T} Paper jam fix`).count()) > 0);
    await a.fill("#title", `Need help ${TOKEN}`);
    await card.getByText(`${T} Printer manual`).waitFor({ timeout: 30000 }).catch(() => undefined);
    check("D2. typed text adds the text-matching PDF", (await card.getByText(`${T} Printer manual`).count()) > 0, (await card.innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 400));
    const ticketsBefore = await prisma.ticket.count({ where: { requesterId: admin.id } });
    const [popup] = await Promise.all([a.context().waitForEvent("page", { timeout: 30000 }), card.getByRole("link", { name: `${T} Paper jam fix` }).first().click()]);
    await popup.waitForLoadState().catch(() => undefined);
    check("D3. a suggestion opens in a new tab", popup.url().includes(`/knowledge-base/items/${ART}`));
    await popup.close();
    check("D4. the unsaved ticket form is preserved and nothing was submitted", (await a.inputValue("#title")) === `Need help ${TOKEN}` && (await prisma.ticket.count({ where: { requesterId: admin.id } })) === ticketsBefore);
    await shot(a, "D-new-ticket");

    // ── E. ticket detail ───────────────────────────────────────────────────
    console.log("\n=== E. Ticket detail ===");
    await a.goto(`${BASE_URL}/tickets/${ticket.id}`);
    const panel = a.getByTestId("kb-ticket-panel");
    await panel.waitFor({ timeout: 60000 });
    await panel.getByTestId("kb-ticket-recommended").waitFor({ timeout: 30000 }).catch(() => undefined);
    check("E1. Related Knowledge Base Articles recommends the mapped article", (await panel.getByTestId("kb-ticket-recommended").innerText().catch(() => "")).includes(`${T} Paper jam fix`));
    await panel.getByLabel(`Link ${T} Paper jam fix`).click();
    await panel.getByTestId("kb-ticket-linked").waitFor({ timeout: 30000 }).catch(() => undefined);
    await a.waitForTimeout(800);
    const links = await prisma.knowledgeBaseTicketLink.count({ where: { ticketId: ticket.id, itemId: ART } });
    check("E2. linking shows it under linked items and records Ticket History", (await panel.getByTestId("kb-ticket-linked").innerText().catch(() => "")).includes(`${T} Paper jam fix`) && links === 1 && (await prisma.ticketHistory.count({ where: { ticketId: ticket.id, type: "KNOWLEDGE_BASE_LINKED" as any } })) === 1);
    const msgsBefore = await prisma.ticketMessage.count({ where: { ticketId: ticket.id } });
    await a.getByTestId("kb-reply-insert").click();
    const dlg = a.getByRole("dialog");
    await dlg.getByLabel("Search the Knowledge Base").fill(`${T} Printer manual`);
    await dlg.getByRole("button", { name: new RegExp(`${T} Printer manual`) }).first().click({ timeout: 30000 });
    await a.waitForTimeout(500);
    const reply = await a.locator('textarea[placeholder^="Write a reply"]').inputValue();
    check("E3. reply insertion adds the title and the canonical link", reply.includes(`${T} Printer manual`) && reply.includes(`/knowledge-base/items/${DOC}`), reply);
    check("E4. nothing was sent", (await prisma.ticketMessage.count({ where: { ticketId: ticket.id } })) === msgsBefore);
    await shot(a, "E-ticket");

    // ── F. management ──────────────────────────────────────────────────────
    console.log("\n=== F. Management ===");
    await a.goto(`${BASE_URL}/knowledge-base/manage`);
    await a.getByText(/published/i).first().waitFor({ timeout: 60000 });
    check("F1. dashboard loads", (await a.getByText(/draft/i).count()) > 0);
    await a.goto(`${BASE_URL}/knowledge-base/manage/items?q=${encodeURIComponent(T)}`);
    await a.getByText(`${T} Draft article`).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("F2. managed items list shows drafts", (await a.getByText(`${T} Draft article`).count()) > 0);
    await a.goto(`${BASE_URL}/knowledge-base/manage/items/${draft.itemId}`);
    await a.getByTestId("kb-open-version").waitFor({ timeout: 60000 });
    await a.getByRole("button", { name: "Submit for review" }).click();
    // The review panel is already shown for the draft; wait until the submit
    // has completed and the panel re-rendered for the IN_REVIEW version (its
    // "Return for changes" action exists only then) — ticking the box earlier
    // is lost when the panel reloads for the new version state.
    await a.getByRole("button", { name: "Return for changes" }).waitFor({ timeout: 30000 });
    await a.getByTestId("kb-confirm-reviewed").waitFor({ timeout: 30000 });
    check("F3. publish is disabled until the confidentiality review is confirmed", await a.getByTestId("kb-publish").isDisabled());
    await a.getByTestId("kb-confirm-reviewed").check();
    await a.getByTestId("kb-publish").click();
    await a.waitForTimeout(1500);
    const dItem = await prisma.knowledgeBaseItem.findUniqueOrThrow({ where: { id: draft.itemId }, select: { status: true } });
    check("F4. submit → confirm → publish publishes the item", dItem.status === "PUBLISHED", dItem.status);
    await a.goto(`${BASE_URL}/knowledge-base/manage/mappings`);
    await a.getByText(`${T} Printers`).first().waitFor({ timeout: 30000 }).catch(() => undefined);
    check("F5. mappings page shows the Ticket Category mapping", (await a.getByText(`${T} Printers`).count()) > 0);
    await shot(a, "F-mappings");
    const zipPath = path.join(tmp, `bvkb-${RUN_ID}.zip`);
    await fs.writeFile(zipPath, makeZip([{ name: `BVKB Import ${RUN_ID}/guide.pdf`, data: makePdf(["Import preview page"]) }, { name: "__MACOSX/._guide.pdf", data: Buffer.from("x") }]));
    await a.goto(`${BASE_URL}/knowledge-base/manage/imports`);
    await a.getByTestId("kb-import-upload").waitFor({ timeout: 60000 });
    await a.getByLabel("ZIP archive").setInputFiles(zipPath);
    await a.getByRole("button", { name: /upload and preview/i }).click();
    await a.getByTestId("kb-import-detail").waitFor({ timeout: 60000 });
    await a.waitForFunction(() => /PREVIEW|READY/i.test(document.querySelector('[data-testid="kb-import-status"]')?.textContent ?? ""), null, { timeout: 60000 }).catch(() => undefined);
    await a.getByTestId("kb-import-summary").waitFor({ timeout: 60000 }).catch(() => undefined);
    const run = await prisma.knowledgeBaseImportRun.findFirst({ where: { createdById: admin.id }, orderBy: { createdAt: "desc" } });
    check("F6. import upload produces a preview without creating items", !!run && (await a.getByTestId("kb-import-summary").count()) > 0 && (await prisma.knowledgeBaseItem.count({ where: { category: { name: { contains: `BVKB Import ${RUN_ID}` } } } })) === 0, run?.status);
    await shot(a, "F-import-preview");

    // ── H. Create Knowledge Base Article: lifecycle + confidentiality ──────
    console.log("\n=== H. Draft from a ticket (lifecycle and confidentiality) ===");
    const stH = async (name: string) => prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: TD.id, name } });
    const reasonH = await prisma.ticketCancelReason.create({ data: { name: `${T} duplicate`, departmentId: TD.id } });
    const mkH = async (tag: string, status: string, extra: Record<string, unknown> = {}) => { const t = await prisma.ticket.create({ data: { title: `${T} ${tag} customer maria@client.gr`, description: `Customer Maria Ioannou, password: Secret99, cannot print (${tag})`, source: TicketSource.WEB, requesterId: admin.id, departmentId: TD.id, categoryId: tc.id, statusId: (await stH(status)).id, ...extra } }); ids.tickets.push(t.id); return t; };
    const hOpen = await mkH("open", "Open");
    const hResolved = await mkH("resolved", "Resolved");
    const hClosed = await mkH("closed", "Closed", { closedAt: new Date() });
    const hCancelled = await mkH("cancelled", "Closed", { cancelReasonId: reasonH.id, closedAt: new Date() });
    const { ensureMergedStatusForDepartment } = await import("@/lib/services/ticket-merge-status");
    const mergedSt = await ensureMergedStatusForDepartment(prisma, TD.id);
    const hChild = await mkH("merged child", "Closed", { statusId: (mergedSt as any).id, mergedIntoId: hClosed.id, mergedAt: new Date() });
    await prisma.ticketMessage.createMany({ data: [
      { ticketId: hResolved.id, authorId: admin.id, body: `${T} INTERNALNOTE supplier pricing`, direction: "INTERNAL_NOTE", isInternal: true },
      { ticketId: hResolved.id, authorId: admin.id, body: "Restart the print spooler service.", direction: "OUTBOUND", isInternal: false },
    ] });
    for (const [label, t, expect] of [["Open", hOpen, false], ["Resolved", hResolved, true], ["Closed", hClosed, true], ["Cancelled", hCancelled, false], ["Merged child", hChild, false]] as const) {
      await a.goto(`${BASE_URL}/tickets/${t.id}`);
      await a.getByTestId("kb-ticket-panel").waitFor({ timeout: 60000 });
      await a.getByTestId("kb-ticket-panel").getByText(/Linked|Suggested|Search/i).first().waitFor({ timeout: 30000 }).catch(() => undefined);
      await a.waitForTimeout(500);
      const has = (await a.getByTestId("kb-create-from-ticket").count()) > 0;
      check(`H. ${label} ticket: "Create Knowledge Base Article" ${expect ? "shown" : "not shown"}`, has === expect);
    }
    await a.goto(`${BASE_URL}/knowledge-base/manage/items/new?type=ARTICLE&fromTicket=${hResolved.id}`);
    await a.getByTestId("kb-from-ticket").getByTestId("kb-pick-title").waitFor({ timeout: 60000 });
    const fromBox = await a.getByTestId("kb-from-ticket").innerText();
    check("H. nothing is pre-filled from the ticket (title empty, nothing selected)", (await a.inputValue("#kb-title")) === "" && !(await a.getByTestId("kb-pick-title").isChecked()) && !(await a.getByTestId("kb-pick-problem").isChecked()) && (await a.getByTestId("kb-pick-message").count()) === 1 && !(await a.getByTestId("kb-pick-message").first().isChecked()));
    check("H. internal notes never offered; obvious email/password masked; best-effort warning shown", !fromBox.includes("INTERNALNOTE") && !fromBox.includes("maria@client.gr") && !fromBox.includes("Secret99") && /not complete/i.test(fromBox));
    await a.getByTestId("kb-pick-message").first().check();
    await a.getByTestId("kb-insert-from-ticket").click();
    await a.fill("#kb-title", `${T} Print spooler fix`);
    await a.selectOption("#kb-cat", { label: `${T} Guides` });
    const itemsBeforeH = await prisma.knowledgeBaseItem.count({ where: { sourceTicketId: hResolved.id } });
    await a.getByRole("button", { name: "Create draft" }).click();
    await a.waitForTimeout(1200);
    check("H. creating is blocked until the author confirms the confidentiality review", (await prisma.knowledgeBaseItem.count({ where: { sourceTicketId: hResolved.id } })) === itemsBeforeH && a.url().includes("/manage/items/new"));
    await a.getByTestId("kb-ticket-content-reviewed").check();
    await Promise.all([a.waitForURL(/\/knowledge-base\/manage\/items\/(?!new)/, { timeout: 60000 }), a.getByRole("button", { name: "Create draft" }).click()]);
    const hItem = await prisma.knowledgeBaseItem.findFirstOrThrow({ where: { sourceTicketId: hResolved.id }, include: { versions: true } });
    check("H. created as Draft with only the selected, editable content", hItem.status === "DRAFT" && hItem.versions[0].title === `${T} Print spooler fix` && (hItem.versions[0].bodyText ?? "").includes("print spooler") && !(hItem.versions[0].bodyText ?? "").includes("INTERNALNOTE") && !(hItem.versions[0].bodyText ?? "").includes("Maria"));
    await a.getByTestId("kb-derived-from-ticket").waitFor({ timeout: 30000 }).catch(() => undefined);
    check("H. reviewer sees the 'started from a ticket' confidentiality warning", (await a.getByTestId("kb-derived-from-ticket").count()) === 1);
    check("H. the ticket itself was not changed", (await prisma.ticket.findUniqueOrThrow({ where: { id: hResolved.id } })).statusId === (await stH("Resolved")).id);
    await shot(a, "H-draft-from-ticket");
    const fx2 = await p.request.get(`${BASE_URL}/api/tickets/${hCancelled.id}/knowledge-base/draft-source`);
    check("H. ordinary user: draft source of a ticket they cannot see → 404", fx2.status() === 404, String(fx2.status()));

    // ── G. responsive ──────────────────────────────────────────────────────
    console.log("\n=== G. Responsive ===");
    for (const [label, vp] of [["tablet", { width: 820, height: 1100 }], ["mobile", { width: 390, height: 844 }]] as const) {
      const m = await session(browser, plain.email, vp);
      for (const url of ["/knowledge-base", `/knowledge-base/browse?q=${TOKEN}`, `/knowledge-base/items/${DOC}`, `/knowledge-base/items/${ART}`, "/knowledge-base/faq"]) {
        await m.goto(`${BASE_URL}${url}`);
        await m.waitForLoadState("networkidle").catch(() => undefined);
        check(`G. ${label} ${url.split("?")[0]}: no horizontal overflow`, await noOverflow(m));
      }
      await shot(m, `G-${label}-article`);
      if (label === "mobile") {
        await m.getByLabel("Open navigation menu").click();
        await m.getByRole("dialog").getByText("Knowledge Base", { exact: true }).first().waitFor({ timeout: 15000 }).catch(() => undefined);
        check("G. mobile drawer contains the Knowledge Base module", (await m.getByRole("dialog").getByText("Knowledge Base", { exact: true }).count()) > 0);
      }
      await m.context().close();
    }
    const am = await session(browser, admin.email, { width: 390, height: 844 });
    for (const url of ["/knowledge-base/manage", "/knowledge-base/manage/items", "/knowledge-base/manage/mappings", "/knowledge-base/manage/imports", `/tickets/${ticket.id}`]) {
      await am.goto(`${BASE_URL}${url}`);
      await am.waitForLoadState("networkidle").catch(() => undefined);
      check(`G. mobile ${url}: no horizontal overflow`, await noOverflow(am));
    }
    await am.context().close();
  } finally {
    await browser.close().catch(() => undefined);
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    const left = await cleanupRun(RUN_ID);
    check("Cleanup: no fixture user / KB item / category / ticket / Department left", left === 0, String(left));
    await prisma.$disconnect();
  }
  if (CLEANUP_ONLY) { console.log(`cleanup of run ${RUN_ID} done (${failed} failed)`); process.exit(failed > 0 ? 1 : 0); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

// Ctrl-C / kill: still clean this run's tagged fixtures before exiting.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    console.error(`\n${sig} received — cleaning up run ${RUN_ID} before exit`);
    cleanupRun(RUN_ID).catch(() => undefined).finally(() => process.exit(130));
  });
}

main().catch((err) => { console.error(err); process.exit(1); });
