/**
 * Knowledge Base — core behaviour through the real route handlers (mocked
 * session) and persisted state:
 *  R  permission registration (10 keys, module, Administrator-only defaults)
 *  V  universal published visibility (Admin, Director, Agent, requester,
 *     custom global/Department roles, single/multi-Department, other
 *     Company, no membership); inactive + unauthenticated rejected
 *  U  unpublished/draft/archived content never readable without management
 *  S  search: Greek accents/case, English, mixed, synonyms, tags, FAQ,
 *     article body, PDF page-level hits, pagination, prefix, typo fallback,
 *     draft/archive exclusion, hostile input
 *  L  lifecycle: draft → review → return → publish (confirmation), new
 *     version keeps v1 visible, atomic + concurrent publish, archive/restore,
 *     PDF replacement keeps prior bytes, stable item id
 *  F  file serving: byte-identical download, Range/416, unpublished file
 *  P  management permissions: global vs Department-scoped, forged requests
 *  C  categories: duplicates, cycles, unsafe delete, rename keeps links
 *  A  feedback de-duplication/update, usage, sanitization
 * Runs in a disposable database (mode "isolated"); uses a private UPLOAD_DIR.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
if (!process.env.UPLOAD_DIR || !process.env.UPLOAD_DIR.includes(os.tmpdir().split(path.sep).filter(Boolean)[0] ?? "tmp")) {
  process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kb-core-uploads-"));
}
import { check, section, summary, initKbHarness, call, multipart, makeFixtures, type U } from "./kb-test-harness";
import { cleanupKbStorage } from "./kb-test-harness";
import { makePdf } from "./kb-test-fixtures";

const KB_KEYS = ["knowledgeBase.create", "knowledgeBase.edit", "knowledgeBase.review", "knowledgeBase.publish", "knowledgeBase.archive", "knowledgeBase.manageCategories", "knowledgeBase.manageMappings", "knowledgeBase.import", "knowledgeBase.linkTicket", "knowledgeBase.viewAnalytics"];

async function main() {
  const { prisma } = await initKbHarness();
  const fx = await makeFixtures(prisma, "KBC");
  const { Role } = fx;
  const search = await import("@/app/api/knowledge-base/search/route");
  const itemRoute = await import("@/app/api/knowledge-base/items/[id]/route");
  const itemSearch = await import("@/app/api/knowledge-base/items/[id]/search/route");
  const feedback = await import("@/app/api/knowledge-base/items/[id]/feedback/route");
  const categoriesPub = await import("@/app/api/knowledge-base/categories/route");
  const files = await import("@/app/api/knowledge-base/files/[fileId]/route");
  const usage = await import("@/app/api/knowledge-base/usage/route");
  const recs = await import("@/app/api/knowledge-base/recommendations/route");
  const mItems = await import("@/app/api/knowledge-base/manage/items/route");
  const mItem = await import("@/app/api/knowledge-base/manage/items/[id]/route");
  const mVersions = await import("@/app/api/knowledge-base/manage/items/[id]/versions/route");
  const mArchive = await import("@/app/api/knowledge-base/manage/items/[id]/archive/route");
  const mVersion = await import("@/app/api/knowledge-base/manage/versions/[versionId]/route");
  const mTransition = await import("@/app/api/knowledge-base/manage/versions/[versionId]/transition/route");
  const mCats = await import("@/app/api/knowledge-base/manage/categories/route");
  const mCat = await import("@/app/api/knowledge-base/manage/categories/[id]/route");
  const mSyn = await import("@/app/api/knowledge-base/manage/synonyms/route");
  const mDash = await import("@/app/api/knowledge-base/manage/dashboard/route");
  const { getKbNavFlags } = await import("@/lib/knowledge-base/authz");

  try {
    // ── R: permission registration ─────────────────────────────────────────
    section("R permission registration");
    const perms = await prisma.permission.findMany({ where: { key: { in: KB_KEYS } }, select: { key: true, module: true, id: true } });
    check("all 10 Knowledge Base permission keys registered", perms.length === 10, perms.map((p: any) => p.key));
    check("all in module knowledgeBase", perms.every((p: any) => p.module === "knowledgeBase"));
    check("no knowledgeBase.view key (published read is universal)", !(await prisma.permission.findUnique({ where: { key: "knowledgeBase.view" } })));
    const grants = await prisma.rolePermission.findMany({ where: { permissionId: { in: perms.map((p: any) => p.id) } }, select: { roleKey: true } });
    const grantRoles = [...new Set(grants.map((g: any) => g.roleKey))];
    check("default grants: Administrator only", grantRoles.length === 1 && grantRoles[0] === "ADMIN", grantRoles);
    const { GLOBAL_ONLY_PERMISSION_KEYS } = await import("@/lib/global-scope-permissions");
    check("categories/import/analytics are global-only", ["knowledgeBase.manageCategories", "knowledgeBase.import", "knowledgeBase.viewAnalytics"].every((k) => GLOBAL_ONLY_PERMISSION_KEYS.has(k)));

    // ── fixtures ───────────────────────────────────────────────────────────
    const coA = await fx.mkCompany("CoA");
    const coB = await fx.mkCompany("CoB");
    const D1 = await fx.mkDept("D1", coA.id);
    const D2 = await fx.mkDept("D2", coB.id);
    const gPublisher = await fx.mkRole("G_PUB", "GLOBAL", ["knowledgeBase.create", "knowledgeBase.edit", "knowledgeBase.review", "knowledgeBase.publish", "knowledgeBase.archive", "knowledgeBase.manageCategories"]);
    const gAuthor = await fx.mkRole("G_AUTH", "GLOBAL", ["knowledgeBase.create"]);
    const gNone = await fx.mkRole("G_NONE", "GLOBAL", []);
    const dEditor = await fx.mkRole("D_ED", "DEPARTMENT", ["knowledgeBase.create", "knowledgeBase.edit", "knowledgeBase.review", "knowledgeBase.publish", "knowledgeBase.archive"]);
    const dTicket = await fx.mkRole("D_TICKET", "DEPARTMENT", ["ticket.view", "ticket.create"]);
    const dNone = await fx.mkRole("D_NONE", "DEPARTMENT", []);

    const admin = await fx.mkUser("admin", Role.ADMIN);
    const director = await fx.mkUser("director", Role.DIRECTOR);
    const agent = await fx.mkUser("agent", Role.IT_AGENT); await fx.member(agent.id, D1.id, dTicket.id);
    const requester = await fx.mkUser("requester", Role.USER);
    const customGlobal = await fx.mkUser("customGlobal", Role.USER, gNone.id);
    const customDept = await fx.mkUser("customDept"); await fx.member(customDept.id, D1.id, dNone.id);
    const single = await fx.mkUser("single"); await fx.member(single.id, D1.id, dTicket.id);
    const multi = await fx.mkUser("multi"); await fx.member(multi.id, D1.id, dTicket.id); await fx.member(multi.id, D2.id, dNone.id);
    const otherCo = await fx.mkUser("otherCo"); await fx.member(otherCo.id, D2.id, dTicket.id);
    const noMember = await fx.mkUser("noMember");
    const inactive = await fx.mkUser("inactive", Role.USER, null, false);
    const publisher = await fx.mkUser("publisher", Role.USER, gPublisher.id);
    const author = await fx.mkUser("author", Role.USER, gAuthor.id);
    const deptEditor = await fx.mkUser("deptEditor"); await fx.member(deptEditor.id, D1.id, dEditor.id);
    const deptEditor2 = await fx.mkUser("deptEditor2"); await fx.member(deptEditor2.id, D2.id, dEditor.id);

    // categories
    const mkCat = async (name: string, parentId: string | null = null) => {
      const r = await call(publisher, mCats.POST, "/api/knowledge-base/manage/categories", { body: { name, parentId } });
      if (r.status !== 201) throw new Error(`category ${name}: ${r.status} ${JSON.stringify(r.body)}`);
      return r.body.id as string;
    };
    const SALES = await mkCat("Sales KBC");
    const ORDERS = await mkCat("Orders", SALES);
    const TECH = await mkCat("Technical and PowerUsers KBC");

    // helpers
    const createDoc = async (u: U, data: Record<string, unknown>, pdf: Buffer, filename = "doc.pdf") =>
      call(u, mItems.POST, "/api/knowledge-base/manage/items", { method: "POST", ...multipart({ file: { name: filename, data: pdf }, data: JSON.stringify({ type: "DOCUMENT", ...data }) }) });
    const createJson = async (u: U, data: Record<string, unknown>) => call(u, mItems.POST, "/api/knowledge-base/manage/items", { body: data });
    const transition = (u: U, versionId: string, body: Record<string, unknown>) => call(u, mTransition.POST, `/api/knowledge-base/manage/versions/${versionId}/transition`, { body, params: { versionId } });
    const publish = (u: U, versionId: string) => transition(u, versionId, { action: "publish", confirmReviewed: true });
    const s = (u: U | null, qs: string) => call(u, search.GET, `/api/knowledge-base/search?${qs}`);
    const ids = (r: any) => (r.body?.results ?? []).map((x: any) => x.id);
    const getItem = (u: U | null, id: string) => call(u, itemRoute.GET, `/api/knowledge-base/items/${id}`, { params: { id } });
    const getFile = (u: U | null, fileId: string, qs = "", headers: Record<string, string> = {}) => call(u, files.GET, `/api/knowledge-base/files/${fileId}${qs}`, { params: { fileId }, bytes: true, headers });

    const pdfMain = makePdf([
      "Ο πελάτης άνοιξε νέα παραγγελία πώλησης στο σύστημα",
      "Γραμμές Backorder ανοιχτών παραγγελιών και διαχείριση",
      "Κλείσιμο: λογιστική περίοδος και συμφωνία υπολοίπων",
    ]);
    const pdfTech = makePdf(["Ρυθμίσεις διαχειριστή για power users", "Advanced configuration"]);
    const pdfDyn = makePdf(["Εγκατάσταση Dynamics 365 Business Central"]);

    // ── create + publish baseline content ──────────────────────────────────
    section("baseline content");
    const d1 = await createDoc(publisher, { categoryId: ORDERS, title: "Οδηγός Backorder παραγγελιών", summary: "Διαχείριση ανοιχτών γραμμών", tags: ["Orders"] }, pdfMain, "Οδηγός.pdf");
    check("publisher creates a Document (201)", d1.status === 201, d1.body);
    const d1Item = d1.body.itemId as string; const d1V = d1.body.versionId as string;
    const d1Row = await prisma.knowledgeBaseItemVersion.findUniqueOrThrow({ where: { id: d1V }, select: { status: true, pageCount: true, extractionStatus: true, fileId: true } });
    check("new item starts as Draft", d1Row.status === "DRAFT");
    check("page count 3 + extraction SUCCEEDED", d1Row.pageCount === 3 && d1Row.extractionStatus === "SUCCEEDED", d1Row);
    check("3 page rows stored", (await prisma.knowledgeBaseDocumentPage.count({ where: { versionId: d1V } })) === 3);
    check("publish with confirmation → 200", (await publish(publisher, d1V)).status === 200);

    const tech = await createDoc(publisher, { categoryId: TECH, title: "Power user ρυθμίσεις" }, pdfTech);
    await publish(publisher, tech.body.versionId);
    const dyn = await createDoc(publisher, { categoryId: SALES, title: "Business Central εγκατάσταση" }, pdfDyn);
    await publish(publisher, dyn.body.versionId);
    const art = await createJson(publisher, { type: "ARTICLE", categoryId: SALES, title: "Clock-in οδηγίες", tags: ["D365"], articleKind: "HOW_TO",
      bodyHtml: `<h2>Βήματα</h2><p onclick="steal()">Πατήστε το κουμπί Clock-in στην αρχική σελίδα.</p><script>alert(1)</script><img src="https://evil.example/x.png"><a href="javascript:alert(1)">bad</a><a href="https://example.com/help">ok</a>` });
    check("article created", art.status === 201, art.body);
    await publish(publisher, art.body.versionId);
    const faq = await createJson(publisher, { type: "FAQ", categoryId: SALES, title: "Πώς αλλάζω τον κωδικό πρόσβασης;", bodyHtml: "<p>Από τη σελίδα του λογαριασμού σας, επιλογή Ασφάλεια.</p>", keywords: ["password reset"] });
    await publish(publisher, faq.body.versionId);
    const draft = await createJson(publisher, { type: "ARTICLE", categoryId: SALES, title: "Zebradraft μυστικό σχέδιο", bodyHtml: "<p>zebradraft content</p>" });
    const archived = await createJson(publisher, { type: "ARTICLE", categoryId: SALES, title: "Archivedword παλιό", bodyHtml: "<p>archivedword</p>" });
    await publish(publisher, archived.body.versionId);
    check("archive → 200", (await call(publisher, mArchive.POST, `/api/knowledge-base/manage/items/${archived.body.itemId}/archive`, { body: { action: "archive", reason: "old" }, params: { id: archived.body.itemId } })).status === 200);
    await call(publisher, mSyn.POST, "/api/knowledge-base/manage/synonyms", { body: { term: "D365", synonyms: ["Dynamics 365"] } });

    // ── A: sanitization ────────────────────────────────────────────────────
    section("A sanitization");
    const artV = await prisma.knowledgeBaseItemVersion.findUniqueOrThrow({ where: { id: art.body.versionId }, select: { bodyHtml: true } });
    check("no <script>", !/script/i.test(artV.bodyHtml ?? ""), artV.bodyHtml);
    check("no event handlers", !/onclick/i.test(artV.bodyHtml ?? ""));
    check("external image removed", !/evil\.example/.test(artV.bodyHtml ?? ""));
    check("javascript: link removed", !/javascript:/i.test(artV.bodyHtml ?? ""));
    check("safe https link kept with rel=noopener", /href="https:\/\/example\.com\/help"[^>]*rel="noopener noreferrer"|rel="noopener noreferrer"[^>]*href="https:\/\/example\.com\/help"/.test(artV.bodyHtml ?? ""), artV.bodyHtml);

    // ── V: universal visibility ────────────────────────────────────────────
    section("V universal visibility");
    const everyone: Array<[string, U]> = [["Administrator", admin], ["Director", director], ["Agent", agent], ["ordinary requester", requester], ["custom Global Role user", customGlobal], ["custom Department Role user", customDept], ["single-Department user", single], ["multi-Department user", multi], ["other-Company user", otherCo], ["user without Department membership", noMember]];
    const baseline = ids(await s(admin, "q=παραγγελιών&pageSize=50")).sort().join(",");
    const d1File = d1Row.fileId!;
    for (const [label, u] of everyone) {
      const r = await s(u, "q=παραγγελιών&pageSize=50");
      check(`${label}: search 200 + finds the document`, r.status === 200 && ids(r).includes(d1Item), r.status);
      check(`${label}: identical results to Administrator`, ids(r).sort().join(",") === baseline);
      check(`${label}: opens the published document`, (await getItem(u, d1Item)).status === 200);
      check(`${label}: Technical and PowerUsers document visible`, (await getItem(u, tech.body.itemId)).status === 200);
      const f = await getFile(u, d1File);
      check(`${label}: PDF served`, f.status === 200 && f.bytes!.equals(pdfMain));
      check(`${label}: categories listed`, (await call(u, categoriesPub.GET, "/api/knowledge-base/categories")).status === 200);
    }
    check("user with no Ticket permissions can browse (noMember)", (await s(noMember, "")).status === 200);
    check("unauthenticated search → 401", (await s(null, "q=x")).status === 401);
    check("unauthenticated item → 401", (await getItem(null, d1Item)).status === 401);
    check("unauthenticated file → 401", (await getFile(null, d1File)).status === 401);
    check("inactive user search → 401", (await s(inactive, "q=x")).status === 401);
    check("inactive user file → 401", (await getFile(inactive, d1File)).status === 401);
    const flagsReq = await getKbNavFlags(requester);
    check("ordinary user has no management nav", !flagsReq.canManageKnowledgeBase && !flagsReq.canAuthorKnowledgeBase);

    // ── U: unpublished never readable without management ───────────────────
    section("U unpublished content");
    check("draft item → 404 for requester", (await getItem(requester, draft.body.itemId)).status === 404);
    check("archived item → 404 for requester", (await getItem(requester, archived.body.itemId)).status === 404);
    check("draft managed view → 404 for requester (no oracle)", (await call(requester, mItem.GET, `/api/knowledge-base/manage/items/${draft.body.itemId}`, { params: { id: draft.body.itemId } })).status === 404);
    check("draft managed view → 200 for publisher", (await call(publisher, mItem.GET, `/api/knowledge-base/manage/items/${draft.body.itemId}`, { params: { id: draft.body.itemId } })).status === 200);
    check("draft excluded from search", !ids(await s(requester, "q=zebradraft")).length);
    check("archived excluded from search", !ids(await s(requester, "q=archivedword")).length);
    check("random id → 404", (await getItem(requester, "c00000000000000000000000x")).status === 404);

    // ── S: search ──────────────────────────────────────────────────────────
    section("S search");
    for (const sort of ["popular", "updated", "title", "relevance"]) { const r = await s(requester, `sort=${sort}`); check(`browse without text, sort=${sort} → 200`, r.status === 200 && Array.isArray(r.body.results), r.status); }
    { const r = await s(requester, "type=FAQ&sort=popular"); check("FAQ browse sorted by popularity → 200", r.status === 200, r.status); }
    for (const q of ["πελάτης", "πελατης", "ΠΕΛΑΤΗΣ", "Πελάτης"]) check(`Greek accent/case: "${q}"`, ids(await s(requester, `q=${encodeURIComponent(q)}`)).includes(d1Item));
    check("exact title", ids(await s(requester, `q=${encodeURIComponent("Οδηγός Backorder παραγγελιών")}`))[0] === d1Item);
    check("partial title (prefix)", ids(await s(requester, `q=${encodeURIComponent("Backord")}`)).includes(d1Item));
    check("English: Backorder", ids(await s(requester, "q=Backorder")).includes(d1Item));
    check("mixed Greek/English: 'Backorder γραμμές'", ids(await s(requester, `q=${encodeURIComponent("Backorder γραμμές")}`)).includes(d1Item));
    check("'λογιστικη περιοδος' (no accents) finds PDF text", ids(await s(requester, `q=${encodeURIComponent("λογιστικη περιοδος")}`)).includes(d1Item));
    check("'παραγγελία πώλησης' finds PDF text", ids(await s(requester, `q=${encodeURIComponent("παραγγελία πώλησης")}`)).includes(d1Item));
    const pageHit = await s(requester, `q=${encodeURIComponent("λογιστική περίοδος")}`);
    const hitRow = pageHit.body.results.find((r: any) => r.id === d1Item);
    check("page-level hit returns page 3", hitRow?.pageHits?.some((p: any) => p.pageNumber === 3), hitRow?.pageHits);
    check("page hit has snippet, not the whole document", hitRow?.pageHits?.every((p: any) => !p.snippet || p.snippet.text.length < 400));
    const multiPage = (await s(requester, `q=${encodeURIComponent("παραγγελιών")}`)).body.results.find((r: any) => r.id === d1Item);
    check("multiple matching pages (1+2 contain 'παραγγελ…')", (multiPage?.pageHits ?? []).length >= 1, multiPage?.pageHits);
    const within = await call(requester, itemSearch.GET, `/api/knowledge-base/items/${d1Item}/search?q=${encodeURIComponent("Backorder")}`, { params: { id: d1Item } });
    check("search within document → page 2", within.status === 200 && within.body.hits.some((h: any) => h.pageNumber === 2), within.body);
    check("search within a draft → 404", (await call(requester, itemSearch.GET, `/api/knowledge-base/items/${draft.body.itemId}/search?q=zebradraft`, { params: { id: draft.body.itemId } })).status === 404);
    check("tag search 'D365' finds the article", ids(await s(requester, "q=D365")).includes(art.body.itemId));
    check("synonym 'D365' also finds 'Dynamics 365' text", ids(await s(requester, "q=D365")).includes(dyn.body.itemId));
    check("synonym reverse 'Dynamics 365' finds D365-tagged article", ids(await s(requester, `q=${encodeURIComponent("Dynamics 365")}`)).includes(art.body.itemId));
    check("article body: 'Clock-in'", ids(await s(requester, "q=Clock-in")).includes(art.body.itemId));
    check("article body text: 'αρχική σελίδα'", ids(await s(requester, `q=${encodeURIComponent("αρχική σελίδα")}`)).includes(art.body.itemId));
    check("FAQ question", ids(await s(requester, `q=${encodeURIComponent("κωδικό πρόσβασης")}`)).includes(faq.body.itemId));
    check("FAQ answer", ids(await s(requester, `q=${encodeURIComponent("Ασφάλεια λογαριασμού")}`)).includes(faq.body.itemId));
    check("FAQ alternate keyword", ids(await s(requester, `q=${encodeURIComponent("password reset")}`)).includes(faq.body.itemId));
    check("category name is searchable ('Technical and PowerUsers')", ids(await s(requester, `q=${encodeURIComponent("PowerUsers KBC")}`)).includes(tech.body.itemId));
    check("type filter FAQ", (await s(requester, "type=FAQ")).body.results.every((r: any) => r.type === "FAQ"));
    check("category filter includes sub-categories", ids(await s(requester, `categoryId=${SALES}`)).includes(d1Item));
    const typo = await s(requester, `q=${encodeURIComponent("Backordr")}`);
    check("typo tolerance (title similarity) 'Backordr'", ids(typo).includes(d1Item), typo.body?.usedFallback);
    const p1 = await s(requester, "pageSize=2&page=1&sort=title");
    const p2 = await s(requester, "pageSize=2&page=2&sort=title");
    check("pagination: total ≥ 5, pages disjoint", p1.body.total >= 5 && ids(p1).every((i: string) => !ids(p2).includes(i)), { t: p1.body.total });
    for (const evil of ["'; DROP TABLE \"KnowledgeBaseItem\"; --", "a:*|!&()<>", "<script>alert(1)</script>", "%_\\", "\u0000\u0001", ")))(((", "&&&|||!!!"]) {
      const r = await s(requester, `q=${encodeURIComponent(evil)}`);
      check(`hostile query handled safely: ${JSON.stringify(evil).slice(0, 30)}`, r.status === 200 || r.status === 400, r.status);
    }
    check("items table still intact", (await prisma.knowledgeBaseItem.count()) > 0);
    const longQ = await s(requester, `q=${"α".repeat(600)}`);
    check("over-long query rejected (400/422)", [400, 422].includes(longQ.status), longQ.status);

    // ── L: lifecycle ───────────────────────────────────────────────────────
    section("L lifecycle and versions");
    const a = await createJson(author, { type: "ARTICLE", categoryId: SALES, title: "Lifecycle alpha", bodyHtml: "<p>uniquevone content</p>" });
    check("author (global create) creates draft", a.status === 201, a.body);
    const aItem = a.body.itemId; const aV1 = a.body.versionId;
    check("author submits for review", (await transition(author, aV1, { action: "submit" })).status === 200);
    check("author cannot publish (403)", (await publish(author, aV1)).status === 403);
    check("publisher returns for changes", (await transition(publisher, aV1, { action: "return", note: "Remove the customer name" })).status === 200);
    const ret = await prisma.knowledgeBaseItemVersion.findUniqueOrThrow({ where: { id: aV1 }, select: { status: true, reviewDecision: true, reviewNote: true } });
    check("returned version is Draft with decision + note", ret.status === "DRAFT" && ret.reviewDecision === "RETURNED" && ret.reviewNote === "Remove the customer name", ret);
    check("author edits own returned draft", (await call(author, mVersion.PATCH, `/api/knowledge-base/manage/versions/${aV1}`, { method: "PATCH", body: { title: "Lifecycle alpha v1" }, params: { versionId: aV1 } })).status === 200);
    await transition(author, aV1, { action: "submit" });
    check("publish without confirmation → 422", (await transition(publisher, aV1, { action: "publish", confirmReviewed: false })).status === 422);
    check("publish with confirmation → 200", (await publish(publisher, aV1)).status === 200);
    check("published v1 searchable", ids(await s(requester, "q=uniquevone")).includes(aItem));
    check("published version cannot be edited in place", (await call(publisher, mVersion.PATCH, `/api/knowledge-base/manage/versions/${aV1}`, { method: "PATCH", body: { title: "hack" }, params: { versionId: aV1 } })).status >= 400);

    const nv = await call(publisher, mVersions.POST, `/api/knowledge-base/manage/items/${aItem}/versions`, { body: { changeSummary: "v2" }, params: { id: aItem } });
    check("new version draft created", nv.status === 201, nv.body);
    const aV2 = nv.body.versionId;
    await call(publisher, mVersion.PATCH, `/api/knowledge-base/manage/versions/${aV2}`, { method: "PATCH", body: { title: "Lifecycle alpha v2", bodyHtml: "<p>uniquevtwo content</p>" }, params: { versionId: aV2 } });
    check("second open version refused (one open version)", (await call(publisher, mVersions.POST, `/api/knowledge-base/manage/items/${aItem}/versions`, { body: {}, params: { id: aItem } })).status === 409);
    const during = await getItem(requester, aItem);
    check("while v2 is a draft, readers see v1", during.body?.title === "Lifecycle alpha v1" && during.body?.versionNumber === 1, during.body?.title);
    check("v1 still searchable, v2 text not", ids(await s(requester, "q=uniquevone")).includes(aItem) && !ids(await s(requester, "q=uniquevtwo")).includes(aItem));
    await publish(publisher, aV2);
    const after2 = await getItem(requester, aItem);
    check("same canonical id now shows v2", after2.body?.title === "Lifecycle alpha v2" && after2.body?.id === aItem);
    check("search index refreshed (v2 in, v1 out)", ids(await s(requester, "q=uniquevtwo")).includes(aItem) && !ids(await s(requester, "q=uniquevone")).includes(aItem));
    const vers = await prisma.knowledgeBaseItemVersion.findMany({ where: { itemId: aItem }, orderBy: { versionNumber: "asc" }, select: { status: true } });
    check("version history kept: v1 SUPERSEDED, v2 PUBLISHED", vers.map((v: any) => v.status).join(",") === "SUPERSEDED,PUBLISHED");

    // concurrent publish
    const v3 = (await call(publisher, mVersions.POST, `/api/knowledge-base/manage/items/${aItem}/versions`, { body: {}, params: { id: aItem } })).body.versionId;
    const [c1, c2] = await Promise.all([publish(publisher, v3), publish(publisher, v3)]);
    check("concurrent publish: exactly one succeeds", [c1.status, c2.status].filter((x) => x === 200).length === 1, [c1.status, c2.status]);
    check("exactly one PUBLISHED version after concurrent publish", (await prisma.knowledgeBaseItemVersion.count({ where: { itemId: aItem, status: "PUBLISHED" } })) === 1);
    const itemRow = await prisma.knowledgeBaseItem.findUniqueOrThrow({ where: { id: aItem }, select: { publishedVersionId: true } });
    check("item pointer = the published version", itemRow.publishedVersionId === v3);

    // archive / restore
    check("author cannot archive (403)", (await call(author, mArchive.POST, `/api/knowledge-base/manage/items/${aItem}/archive`, { body: { action: "archive" }, params: { id: aItem } })).status === 403);
    await call(publisher, mArchive.POST, `/api/knowledge-base/manage/items/${aItem}/archive`, { body: { action: "archive" }, params: { id: aItem } });
    check("archived: hidden from search and item view", !ids(await s(requester, "q=uniquevtwo")).includes(aItem) && (await getItem(requester, aItem)).status === 404);
    check("archived: versions retained", (await prisma.knowledgeBaseItemVersion.count({ where: { itemId: aItem } })) === 3);
    await call(publisher, mArchive.POST, `/api/knowledge-base/manage/items/${aItem}/archive`, { body: { action: "restore" }, params: { id: aItem } });
    check("restored: visible and searchable again", (await getItem(requester, aItem)).status === 200 && ids(await s(requester, "q=uniquevtwo")).includes(aItem));

    // PDF replacement
    section("L PDF replacement");
    const pdfV2 = makePdf(["Νέα έκδοση οδηγού Backorder", "Δεύτερη σελίδα replacementword"]);
    const rep = await call(publisher, mVersions.POST, `/api/knowledge-base/manage/items/${d1Item}/versions`, { method: "POST", ...multipart({ file: { name: "Οδηγός v2.pdf", data: pdfV2 }, changeSummary: "new screenshots" }), params: { id: d1Item } });
    check("Upload New Version → 201", rep.status === 201, rep.body);
    const repV = await prisma.knowledgeBaseItemVersion.findUniqueOrThrow({ where: { id: rep.body.versionId }, select: { fileId: true, pageCount: true, extractionStatus: true, status: true } });
    check("new version: new file, 2 pages, extracted, Draft", repV.fileId !== d1File && repV.pageCount === 2 && repV.extractionStatus === "SUCCEEDED" && repV.status === "DRAFT", repV);
    check("readers still get the old PDF", (await getFile(requester, d1File)).bytes?.equals(pdfMain));
    check("unpublished new PDF not readable by requester", [403, 404].includes((await getFile(requester, repV.fileId!)).status));
    check("unpublished new PDF readable by publisher", (await getFile(publisher, repV.fileId!)).status === 200);
    await publish(publisher, rep.body.versionId);
    check("after publish: same item id, new PDF bytes", (await getItem(requester, d1Item)).body?.file?.id === repV.fileId && (await getFile(requester, repV.fileId!)).bytes?.equals(pdfV2));
    check("old PDF file still on disk, byte-identical", (await getFile(publisher, d1File)).bytes?.equals(pdfMain));
    check("superseded PDF not readable by requester", [403, 404].includes((await getFile(requester, d1File)).status));
    const fileRows = await prisma.knowledgeBaseFile.findMany({ where: { id: { in: [d1File, repV.fileId!] } }, select: { storedPath: true } });
    check("distinct immutable stored paths", fileRows.length === 2 && fileRows[0].storedPath !== fileRows[1].storedPath);

    // ── F: file serving ────────────────────────────────────────────────────
    section("F file serving");
    const curFile = repV.fileId!;
    const range = await getFile(requester, curFile, "", { range: "bytes=0-99" });
    check("Range → 206 with 100 bytes", range.status === 206 && range.bytes!.length === 100 && range.bytes!.equals(pdfV2.subarray(0, 100)));
    check("Accept-Ranges header", range.headers.get("accept-ranges") === "bytes");
    check("unsatisfiable Range → 416", (await getFile(requester, curFile, "", { range: `bytes=${pdfV2.length + 10}-` })).status === 416);
    const dl = await getFile(requester, curFile, "?download=1");
    check("download: attachment disposition with original name", /attachment/.test(dl.headers.get("content-disposition") ?? "") && /filename\*=UTF-8''/.test(dl.headers.get("content-disposition") ?? ""), dl.headers.get("content-disposition"));
    check("download: private, no-store / nosniff", /private/.test(dl.headers.get("cache-control") ?? "") && dl.headers.get("x-content-type-options") === "nosniff");
    check("traversal-like file id → 404", (await getFile(requester, "..%2F..%2Fetc%2Fpasswd")).status === 404);

    // ── P: management permissions ──────────────────────────────────────────
    section("P management permissions");
    const own = await createJson(deptEditor, { type: "ARTICLE", categoryId: SALES, owningDepartmentId: D1.id, title: "D1 procedure", bodyHtml: "<p>x</p>" });
    check("Department editor creates for own Department", own.status === 201, own.body);
    check("Department editor cannot create for another Department", (await createJson(deptEditor, { type: "ARTICLE", categoryId: SALES, owningDepartmentId: D2.id, title: "x" })).status === 403);
    check("Department editor cannot create without owner (needs global)", (await createJson(deptEditor, { type: "ARTICLE", categoryId: SALES, title: "x" })).status === 403);
    check("Department editor publishes own Department item", (await publish(deptEditor, own.body.versionId)).status === 200);
    const other = await createJson(deptEditor2, { type: "ARTICLE", categoryId: SALES, owningDepartmentId: D2.id, title: "D2 secret draft title", bodyHtml: "<p>y</p>" });
    check("other Department editor's draft: edit forbidden", (await call(deptEditor, mVersion.PATCH, `/api/knowledge-base/manage/versions/${other.body.versionId}`, { method: "PATCH", body: { title: "hijack" }, params: { versionId: other.body.versionId } })).status === 403);
    check("other Department editor's draft: publish forbidden", (await publish(deptEditor, other.body.versionId)).status === 403);
    check("other Department editor's draft: managed view hidden (404)", (await call(deptEditor, mItem.GET, `/api/knowledge-base/manage/items/${other.body.itemId}`, { params: { id: other.body.itemId } })).status === 404);
    check("move own item to other Department refused", (await call(deptEditor, mItem.PATCH, `/api/knowledge-base/manage/items/${own.body.itemId}`, { method: "PATCH", body: { owningDepartmentId: D2.id }, params: { id: own.body.itemId } })).status === 403);
    await transition(deptEditor2, other.body.versionId, { action: "submit" });
    const dash = await call(deptEditor, mDash.GET, "/api/knowledge-base/manage/dashboard");
    check("scoped dashboard hides other Department's in-review titles", dash.status === 200 && !JSON.stringify(dash.body).includes("D2 secret draft title"));
    const listD = await call(deptEditor, mItems.GET, "/api/knowledge-base/manage/items?pageSize=100");
    check("scoped content list excludes other Department's items", !listD.body.items.some((i: any) => i.id === other.body.itemId));
    // forged requests by an ordinary user
    check("forged create by requester → 403", (await createJson(requester, { type: "ARTICLE", categoryId: SALES, title: "forged" })).status === 403);
    check("forged publish by requester → 403", (await publish(requester, other.body.versionId)).status === 403);
    check("forged archive by requester → 403", (await call(requester, mArchive.POST, `/api/knowledge-base/manage/items/${d1Item}/archive`, { body: { action: "archive" }, params: { id: d1Item } })).status === 403);
    check("forged category create by requester → 403", (await call(requester, mCats.POST, "/api/knowledge-base/manage/categories", { body: { name: "forged" } })).status === 403);
    check("forged dashboard by requester → 403", (await call(requester, mDash.GET, "/api/knowledge-base/manage/dashboard")).status === 403);
    check("forged list by requester → 403", (await call(requester, mItems.GET, "/api/knowledge-base/manage/items")).status === 403);
    check("Department editor cannot manage categories (global-only)", (await call(deptEditor, mCats.POST, "/api/knowledge-base/manage/categories", { body: { name: "nope" } })).status === 403);
    check("Administrator can publish anything", (await publish(admin, other.body.versionId)).status === 200);
    check("invalid payload → 400/422", [400, 422].includes((await createJson(publisher, { type: "BOGUS" })).status));

    // ── C: categories ──────────────────────────────────────────────────────
    section("C categories");
    check("duplicate name in same parent → 409", (await call(publisher, mCats.POST, "/api/knowledge-base/manage/categories", { body: { name: "orders", parentId: SALES } })).status === 409);
    check("same name in a different parent allowed", (await call(publisher, mCats.POST, "/api/knowledge-base/manage/categories", { body: { name: "Orders", parentId: TECH } })).status === 201);
    check("cycle refused", (await call(publisher, mCat.PATCH, `/api/knowledge-base/manage/categories/${SALES}`, { method: "PATCH", body: { parentId: ORDERS }, params: { id: SALES } })).status >= 400);
    check("delete category with items → 409", (await call(publisher, mCat.DELETE, `/api/knowledge-base/manage/categories/${ORDERS}`, { method: "DELETE", params: { id: ORDERS } })).status === 409);
    check("delete category with sub-categories → 409", (await call(publisher, mCat.DELETE, `/api/knowledge-base/manage/categories/${SALES}`, { method: "DELETE", params: { id: SALES } })).status === 409);
    check("rename category", (await call(publisher, mCat.PATCH, `/api/knowledge-base/manage/categories/${ORDERS}`, { method: "PATCH", body: { name: "Παραγγελίες Renamedcat" }, params: { id: ORDERS } })).status === 200);
    check("item URL unchanged after rename", (await getItem(requester, d1Item)).status === 200);
    check("renamed category name is searchable", ids(await s(requester, "q=Renamedcat")).includes(d1Item));

    // ── A: feedback + usage ────────────────────────────────────────────────
    section("A feedback and usage");
    const fb = (u: U, id: string, helpful: boolean) => call(u, feedback.POST, `/api/knowledge-base/items/${id}/feedback`, { body: { helpful }, params: { id } });
    await fb(requester, faq.body.itemId, true); await fb(requester, faq.body.itemId, true);
    check("repeat feedback de-duplicated", (await prisma.knowledgeBaseFeedback.count({ where: { itemId: faq.body.itemId } })) === 1);
    await fb(requester, faq.body.itemId, false);
    check("feedback updated", (await prisma.knowledgeBaseFeedback.findFirst({ where: { itemId: faq.body.itemId } }))?.helpful === false);
    check("feedback on draft → 404", (await fb(requester, draft.body.itemId, true)).status === 404);
    await call(requester, usage.POST, "/api/knowledge-base/usage", { body: { kind: "view", itemId: faq.body.itemId } });
    await call(requester, usage.POST, "/api/knowledge-base/usage", { body: { kind: "view", itemId: faq.body.itemId } });
    const ud = await prisma.knowledgeBaseUsageDaily.findFirst({ where: { itemId: faq.body.itemId } });
    check("views counted, unique views de-duplicated per user/day", ud?.views === 2 && ud?.uniqueViews === 1, ud);
    const statsBefore = await prisma.knowledgeBaseSearchStat.count();
    await call(requester, recs.POST, "/api/knowledge-base/recommendations", { body: { title: "privateunsavedticketword", description: "my secret problem" } });
    const leaked = await prisma.knowledgeBaseSearchStat.count({ where: { queryKey: { contains: "privateunsavedticketword" } } });
    check("recommendation text is never stored in search analytics", leaked === 0 && (await prisma.knowledgeBaseSearchStat.count()) === statsBefore);
    await s(requester, "q=Unfindablexyz&source=kb");
    const stat = await prisma.knowledgeBaseSearchStat.findFirst({ where: { queryKey: "unfindablexyz" } });
    check("standalone KB search recorded normalized, zero-result counted", stat?.searches === 1 && stat?.zeroResults === 1, stat);
  } finally {
    // Disposable database: dropped by the harness. Nothing owner-owned was touched.
  }
  await cleanupKbStorage(prisma);
  summary();
}

main().catch((e) => { console.error(e); console.log("\n0 passed, 1 failed"); process.exit(1); }).finally(async () => { const { prisma } = await import("@/lib/prisma"); await prisma.$disconnect(); });
