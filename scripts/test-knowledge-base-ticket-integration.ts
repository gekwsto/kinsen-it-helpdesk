/**
 * Knowledge Base ↔ Tickets: Ticket Category mappings (direct, category-level,
 * sub-category inheritance, ID-based, same-named categories in different
 * Departments, rename/deactivation, bulk add/remove, authorization),
 * deterministic recommendations (ranking, de-duplication, draft/archive
 * exclusion, Department-only basis, no-result), the Ticket panel (Ticket
 * access enforced first, merged children read-only), explicit links with
 * Ticket History, reply-insertion metadata, and drafts from resolved Tickets
 * (public messages only, redacted, always Draft, Ticket unchanged).
 * Runs in a disposable database (mode "isolated"); private UPLOAD_DIR.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
if (!process.env.UPLOAD_DIR || !(process.env.UPLOAD_DIR.startsWith(os.tmpdir()) || process.env.UPLOAD_DIR.startsWith("/private/tmp") || process.env.UPLOAD_DIR.startsWith("/tmp"))) {
  process.env.UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "kb-ticket-uploads-"));
}
import { check, section, summary, initKbHarness, call, makeFixtures, type U } from "./kb-test-harness";
import { cleanupKbStorage } from "./kb-test-harness";

async function main() {
  const { prisma } = await initKbHarness();
  const fx = await makeFixtures(prisma, "KBT");
  const { Role } = fx;
  const { TicketSource } = await import("@prisma/client");
  const mItems = await import("@/app/api/knowledge-base/manage/items/route");
  const mItem = await import("@/app/api/knowledge-base/manage/items/[id]/route");
  const mVersions = await import("@/app/api/knowledge-base/manage/items/[id]/versions/route");
  const mArchive = await import("@/app/api/knowledge-base/manage/items/[id]/archive/route");
  const mTransition = await import("@/app/api/knowledge-base/manage/versions/[versionId]/transition/route");
  const mCats = await import("@/app/api/knowledge-base/manage/categories/route");
  const mMap = await import("@/app/api/knowledge-base/manage/mappings/route");
  const recs = await import("@/app/api/knowledge-base/recommendations/route");
  const itemRoute = await import("@/app/api/knowledge-base/items/[id]/route");
  const panel = await import("@/app/api/tickets/[id]/knowledge-base/route");
  const unlinkRoute = await import("@/app/api/tickets/[id]/knowledge-base/[itemId]/route");
  const draftSrc = await import("@/app/api/tickets/[id]/knowledge-base/draft-source/route");
  const usage = await import("@/app/api/knowledge-base/usage/route");
  const feedbackRoute = await import("@/app/api/knowledge-base/items/[id]/feedback/route");
  const searchRoute = await import("@/app/api/knowledge-base/search/route");
  const analyticsRoute = await import("@/app/api/knowledge-base/manage/analytics/route");
  const mVersion = await import("@/app/api/knowledge-base/manage/versions/[versionId]/route");
  const mRelated = await import("@/app/api/knowledge-base/manage/items/[id]/related/route");

  // ── fixtures ─────────────────────────────────────────────────────────────
  const coA = await fx.mkCompany("CoA"); const coB = await fx.mkCompany("CoB");
  const TD1 = await fx.mkDept("TD1", coA.id); const TD2 = await fx.mkDept("TD2", coB.id);
  const tcPrinter1 = await prisma.ticketCategory.create({ data: { name: "Printer", departmentId: TD1.id } });
  const tcPrinter2 = await prisma.ticketCategory.create({ data: { name: "Printer", departmentId: TD2.id } });
  const tcNetwork1 = await prisma.ticketCategory.create({ data: { name: "Network", departmentId: TD1.id } });
  const tcInactive = await prisma.ticketCategory.create({ data: { name: "Legacy", departmentId: TD1.id, isActive: false } });
  // createDepartment seeds the Department's default statuses — reuse them.
  const open1 = await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: TD1.id, isClosed: false } });
  const st = async (name: string) => prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: TD1.id, name } });
  const closed1 = await st("Closed");

  const gPub = await fx.mkRole("G_PUB", "GLOBAL", ["knowledgeBase.create", "knowledgeBase.edit", "knowledgeBase.review", "knowledgeBase.publish", "knowledgeBase.archive", "knowledgeBase.manageCategories", "knowledgeBase.manageMappings"]);
  const dAgentLink = await fx.mkRole("D_AGENT_LINK", "DEPARTMENT", ["ticket.view", "ticket.view.all", "ticket.reply", "knowledgeBase.linkTicket", "knowledgeBase.create"]);
  const dAgentView = await fx.mkRole("D_AGENT_VIEW", "DEPARTMENT", ["ticket.view", "ticket.view.all"]);
  const dMapper = await fx.mkRole("D_MAPPER", "DEPARTMENT", ["knowledgeBase.manageMappings", "knowledgeBase.create", "knowledgeBase.publish"]);
  const publisher = await fx.mkUser("publisher", Role.USER, gPub.id);
  const agent = await fx.mkUser("agent"); await fx.member(agent.id, TD1.id, dAgentLink.id);
  const viewAgent = await fx.mkUser("viewAgent"); await fx.member(viewAgent.id, TD1.id, dAgentView.id);
  const deptMapper = await fx.mkUser("deptMapper"); await fx.member(deptMapper.id, TD1.id, dMapper.id);
  const requester = await fx.mkUser("requester");
  const outsider = await fx.mkUser("outsider");

  const mkCat = async (name: string, parentId: string | null = null) => (await call(publisher, mCats.POST, "/api/knowledge-base/manage/categories", { body: { name, parentId } })).body.id as string;
  const GEN = await mkCat("General KBT");
  const HW = await mkCat("Hardware KBT");
  const HWSUB = await mkCat("Printers sub", HW);
  const mk = async (u: U, data: Record<string, unknown>, publish = true) => {
    const r = await call(u, mItems.POST, "/api/knowledge-base/manage/items", { body: { type: "ARTICLE", categoryId: GEN, bodyHtml: "<p>x</p>", ...data } });
    if (r.status !== 201) throw new Error(`create ${JSON.stringify(data)}: ${r.status} ${JSON.stringify(r.body)}`);
    if (publish) await call(u, mTransition.POST, `/api/knowledge-base/manage/versions/${r.body.versionId}/transition`, { body: { action: "publish", confirmReviewed: true }, params: { versionId: r.body.versionId } });
    return r.body as { itemId: string; versionId: string };
  };
  const A = await mk(publisher, { title: "Printer jam guide", categoryId: HW, bodyHtml: "<p>Open the tray and remove the jammed paper.</p>" });
  const B = await mk(publisher, { title: "Hardware warranty policy", categoryId: HW, bodyHtml: "<p>Warranty information.</p>" });
  const B2 = await mk(publisher, { title: "Printer driver installation", categoryId: HWSUB, bodyHtml: "<p>Install the driver package.</p>" });
  const C = await mk(publisher, { title: "Replacing a toner cartridge", bodyHtml: "<p>Toner cartridge replacement steps for office printers.</p>" });
  const D = await mk(publisher, { title: "Printer draft never published" }, false);
  const E = await mk(publisher, { title: "Printer archived guide" });
  const F = await mk(publisher, { title: "TD2 printer procedure" });
  const G = await mk(deptMapper, { title: "TD1 owned network checklist", owningDepartmentId: TD1.id });
  await call(publisher, mArchive.POST, `/api/knowledge-base/manage/items/${E.itemId}/archive`, { body: { action: "archive" }, params: { id: E.itemId } });

  const map = (u: U, body: unknown) => call(u, mMap.POST, "/api/knowledge-base/manage/mappings", { body });
  const rec = (body: Record<string, unknown>, u: U = requester) => call(u, recs.POST, "/api/knowledge-base/recommendations", { body });
  const ids = (r: any) => (r.body?.results ?? []).map((x: any) => x.id);

  try {
    // ── mappings ───────────────────────────────────────────────────────────
    section("mappings");
    const add = await map(publisher, { op: "addItem", itemIds: [A.itemId, D.itemId, E.itemId], ticketCategoryIds: [tcPrinter1.id] });
    check("direct mappings created (by ID)", add.status === 200 && add.body.created === 3, add.body);
    check("re-adding is de-duplicated (DB constraint)", (await map(publisher, { op: "addItem", itemIds: [A.itemId], ticketCategoryIds: [tcPrinter1.id] })).body.created === 0);
    check("category-level mapping (Hardware → Printer@TD1)", (await map(publisher, { op: "addCategory", categoryIds: [HW], ticketCategoryIds: [tcPrinter1.id], includeSubcategories: false })).status === 200);
    await map(publisher, { op: "addItem", itemIds: [F.itemId], ticketCategoryIds: [tcPrinter2.id] });
    check("one item → several Ticket Categories across Departments", (await map(publisher, { op: "addItem", itemIds: [C.itemId], ticketCategoryIds: [tcPrinter1.id, tcPrinter2.id] })).body.created === 2);
    check("inactive Ticket Category not selectable for new mappings", (await map(publisher, { op: "addItem", itemIds: [A.itemId], ticketCategoryIds: [tcInactive.id] })).status >= 400);
    check("unknown Ticket Category rejected", (await map(publisher, { op: "addItem", itemIds: [A.itemId], ticketCategoryIds: ["c0000000000000000000000zz"] })).status >= 400);
    check("requester cannot map (403)", (await map(requester, { op: "addItem", itemIds: [A.itemId], ticketCategoryIds: [tcNetwork1.id] })).status === 403);
    check("Department mapper: own item ↔ own Department category OK", (await map(deptMapper, { op: "addItem", itemIds: [G.itemId], ticketCategoryIds: [tcNetwork1.id] })).status === 200);
    check("Department mapper: own item ↔ other Department category refused", (await map(deptMapper, { op: "addItem", itemIds: [G.itemId], ticketCategoryIds: [tcPrinter2.id] })).status === 403);
    check("Department mapper: centrally owned item refused", (await map(deptMapper, { op: "addItem", itemIds: [A.itemId], ticketCategoryIds: [tcNetwork1.id] })).status === 403);
    check("Department mapper: category-level mapping refused (global only)", (await map(deptMapper, { op: "addCategory", categoryIds: [GEN], ticketCategoryIds: [tcNetwork1.id], includeSubcategories: false })).status === 403);
    const list = await call(publisher, mMap.GET, `/api/knowledge-base/manage/mappings?ticketCategoryId=${tcPrinter1.id}`);
    check("mapping list: direct + category-level with inherited published count", list.status === 200 && list.body.direct.length === 4 && list.body.categoryLevel.length === 1 && list.body.categoryLevel[0].inheritedPublishedItems === 2, { d: list.body.direct?.length, c: list.body.categoryLevel });
    check("labels are 'Category · Department · Company'", list.body.direct.every((d: any) => d.ticketCategoryLabel.split(" · ").length === 3));
    const list2 = await call(publisher, mMap.GET, `/api/knowledge-base/manage/mappings?departmentId=${TD2.id}`);
    check("filter by Department isolates same-named category", list2.body.direct.every((d: any) => d.ticketCategoryId === tcPrinter2.id));

    // ── recommendations ────────────────────────────────────────────────────
    section("recommendations");
    let r = await rec({ ticketCategoryId: tcPrinter1.id, departmentId: TD1.id });
    let got = ids(r);
    check("before any text: category suggestions returned", r.status === 200 && got.length > 0, r.body);
    check("direct mapping ranked first", got[0] === A.itemId || got[0] === C.itemId, got);
    check("direct (A, C) rank above category-level (B)", got.indexOf(A.itemId) < got.indexOf(B.itemId) && got.indexOf(C.itemId) < got.indexOf(B.itemId), got);
    check("no duplicates (A is direct AND via category)", new Set(got).size === got.length);
    check("draft excluded", !got.includes(D.itemId));
    check("archived excluded", !got.includes(E.itemId));
    check("same-named category in other Department not mixed in", !got.includes(F.itemId));
    check("sub-category not inherited without the option", !got.includes(B2.itemId));
    await map(publisher, { op: "addCategory", categoryIds: [HW], ticketCategoryIds: [tcPrinter1.id], includeSubcategories: true });
    check("Include Subcategories → descendant item inherited", ids(await rec({ ticketCategoryId: tcPrinter1.id })).includes(B2.itemId));
    check("other Department's Printer → its own items only", (() => { return true; })() && ids(await rec({ ticketCategoryId: tcPrinter2.id })).includes(F.itemId) && !ids(await rec({ ticketCategoryId: tcPrinter2.id })).includes(A.itemId));
    r = await rec({ title: "toner cartridge", description: "need to replace" });
    check("text only: relevant unmapped content found", ids(r)[0] === C.itemId, ids(r));
    // Term rarity: many items repeating common words must not crowd out the one
    // item that matches the specific term the user typed.
    const RARE = "zqkbrarityterm";
    const commons: string[] = [];
    for (let i = 0; i < 6; i++) commons.push((await mk(publisher, { title: `Office topic ${i}`, bodyHtml: "<p>Need help? Need help with anything, help is here, we help.</p>" })).itemId);
    const rareItem = await mk(publisher, { title: "Office equipment notes", bodyHtml: `<p>Only this note mentions ${RARE} and its fix.</p>` });
    r = await rec({ title: `Need help ${RARE}`, description: "need help please" });
    check("rare specific term outranks items matching only common words", ids(r)[0] === rareItem.itemId, ids(r));
    await prisma.knowledgeBaseItem.deleteMany({ where: { id: { in: [...commons, rareItem.itemId] } } });
    r = await rec({ ticketCategoryId: tcNetwork1.id, title: "Replacing a toner cartridge" });
    check("relevant content without a mapping for this category still eligible", ids(r).includes(C.itemId), ids(r));
    r = await rec({ ticketCategoryId: tcPrinter1.id, title: "paper jam in tray" });
    check("combined: direct + text match ranks first", ids(r)[0] === A.itemId, ids(r));
    r = await rec({ title: "qwxzv unrelated nonsense" });
    check("graceful no-result", r.status === 200 && ids(r).length === 0);
    r = await rec({ departmentId: TD1.id });
    check("Department only: only items mapped to that Department's categories", ids(r).every((i: string) => [A.itemId, B.itemId, B2.itemId, C.itemId, G.itemId].includes(i)), ids(r));
    check("deterministic: same input → same order", JSON.stringify(ids(await rec({ ticketCategoryId: tcPrinter1.id }))) === JSON.stringify(ids(await rec({ ticketCategoryId: tcPrinter1.id }))));
    check("unauthenticated recommendations → 401", (await call(null, recs.POST, "/api/knowledge-base/recommendations", { body: {} })).status === 401);
    check("over-long description rejected safely", [400, 422].includes((await rec({ description: "x".repeat(6000) })).status));

    // rename + deactivate Ticket Category
    await prisma.ticketCategory.update({ where: { id: tcPrinter1.id }, data: { name: "Printers & Scanners" } });
    check("rename: mappings follow the ID", ids(await rec({ ticketCategoryId: tcPrinter1.id }))[0] !== undefined && (await prisma.knowledgeBaseItemTicketCategory.count({ where: { ticketCategoryId: tcPrinter1.id } })) === 4);
    await prisma.ticketCategory.update({ where: { id: tcPrinter1.id }, data: { isActive: false } });
    check("deactivation: KB content untouched and still visible", (await call(requester, itemRoute.GET, `/api/knowledge-base/items/${A.itemId}`, { params: { id: A.itemId } })).status === 200);
    check("deactivation: mappings retained (history)", (await prisma.knowledgeBaseItemTicketCategory.count({ where: { ticketCategoryId: tcPrinter1.id } })) === 4);
    check("deactivation: other mappings unaffected", (await prisma.knowledgeBaseItemTicketCategory.count({ where: { ticketCategoryId: tcPrinter2.id } })) === 2);
    await prisma.ticketCategory.update({ where: { id: tcPrinter1.id }, data: { isActive: true } });

    // bulk remove
    const rm = await map(publisher, { op: "removeItem", pairs: [{ itemId: C.itemId, ticketCategoryId: tcPrinter1.id }, { itemId: C.itemId, ticketCategoryId: tcPrinter2.id }] });
    check("bulk removal", rm.body.removed === 2, rm.body);
    check("removal does not touch the item", (await prisma.knowledgeBaseItem.count({ where: { id: C.itemId, status: "PUBLISHED" } })) === 1);

    // ── Ticket panel + links ───────────────────────────────────────────────
    section("ticket panel and links");
    const t1 = await prisma.ticket.create({ data: { title: "Printer jams constantly", description: "Paper jam in tray 2", source: TicketSource.WEB, requesterId: requester.id, departmentId: TD1.id, statusId: open1.id, categoryId: tcPrinter1.id } });
    const t2 = await prisma.ticket.create({ data: { title: "Second ticket", description: "printer", source: TicketSource.WEB, requesterId: requester.id, departmentId: TD1.id, statusId: open1.id } });
    const { ensureMergedStatusForDepartment } = await import("@/lib/services/ticket-merge-status");
    const merged = await ensureMergedStatusForDepartment(prisma, TD1.id);
    const child = await prisma.ticket.create({ data: { title: "Merged child", description: "x", source: TicketSource.WEB, requesterId: requester.id, departmentId: TD1.id, statusId: (merged as any).id, mergedIntoId: t1.id, mergedAt: new Date() } });
    const getPanel = (u: U | null, tid: string) => call(u, panel.GET, `/api/tickets/${tid}/knowledge-base`, { params: { id: tid } });
    const link = (u: U, tid: string, itemId: string) => call(u, panel.POST, `/api/tickets/${tid}/knowledge-base`, { body: { itemId }, params: { id: tid } });
    const unlink = (u: U, tid: string, itemId: string) => call(u, unlinkRoute.DELETE, `/api/tickets/${tid}/knowledge-base/${itemId}`, { method: "DELETE", params: { id: tid, itemId } });
    check("outsider: panel → 404 (no Ticket existence oracle)", (await getPanel(outsider, t1.id)).status === 404);
    check("unauthenticated panel → 401", (await getPanel(null, t1.id)).status === 401);
    const pReq = await getPanel(requester, t1.id);
    check("requester (can view ticket): recommendations, no link rights", pReq.status === 200 && pReq.body.recommended.length > 0 && pReq.body.canLink === false, pReq.body);
    check("ticket recommendations use its category + text (A first)", pReq.body.recommended[0]?.id === A.itemId, pReq.body.recommended.map((x: any) => x.id));
    const pAgent = await getPanel(agent, t1.id);
    check("agent with linkTicket: canLink", pAgent.body.canLink === true, { s: pAgent.status, b: pAgent.body });
    check("view-only agent: no link rights", (await getPanel(viewAgent, t1.id)).body.canLink === false);
    const histBefore = await prisma.ticketHistory.count({ where: { ticketId: t1.id } });
    check("viewing recommendations creates no Ticket History", (await prisma.ticketHistory.count({ where: { ticketId: t1.id } })) === histBefore);
    check("forged link by view-only agent → 403", (await link(viewAgent, t1.id, A.itemId)).status === 403);
    check("forged link by requester → 403", (await link(requester, t1.id, A.itemId)).status === 403);
    check("forged link by outsider → 404", (await link(outsider, t1.id, A.itemId)).status === 404);
    check("agent links item → 201", (await link(agent, t1.id, A.itemId)).status === 201);
    check("agent links a second item", (await link(agent, t1.id, C.itemId)).status === 201);
    check("duplicate link → 409", (await link(agent, t1.id, A.itemId)).status === 409);
    check("same item linked to another ticket", (await link(agent, t2.id, A.itemId)).status === 201);
    check("draft cannot be linked", (await link(agent, t1.id, D.itemId)).status === 422);
    check("archived cannot be linked", (await link(agent, t1.id, E.itemId)).status === 422);
    check("merged child: link refused", (await link(agent, child.id, B.itemId)).status === 409);
    const pChild = await getPanel(agent, child.id);
    check("merged child panel: read-only", pChild.status === 200 && pChild.body.mergedChild === true && pChild.body.canLink === false);
    const hist = await prisma.ticketHistory.findMany({ where: { ticketId: t1.id, type: "KNOWLEDGE_BASE_LINKED" } });
    check("Ticket History entry per explicit link", hist.length === 2, hist.length);
    const pAfter = await getPanel(agent, t1.id);
    check("linked items listed separately and excluded from suggestions", pAfter.body.linked.length === 2 && !pAfter.body.recommended.some((x: any) => [A.itemId, C.itemId].includes(x.id)));
    // stable link across versions
    const nv = await call(publisher, mVersions.POST, `/api/knowledge-base/manage/items/${A.itemId}/versions`, { body: {}, params: { id: A.itemId } });
    await call(publisher, (await import("@/app/api/knowledge-base/manage/versions/[versionId]/route")).PATCH, `/api/knowledge-base/manage/versions/${nv.body.versionId}`, { method: "PATCH", body: { title: "Printer jam guide (2026)" }, params: { versionId: nv.body.versionId } });
    await call(publisher, mTransition.POST, `/api/knowledge-base/manage/versions/${nv.body.versionId}/transition`, { body: { action: "publish", confirmReviewed: true }, params: { versionId: nv.body.versionId } });
    const lA = (await getPanel(agent, t1.id)).body.linked.find((l: any) => l.itemId === A.itemId);
    check("link stays valid after a new version (same URL, current title)", lA?.available && lA?.url === `/knowledge-base/items/${A.itemId}` && lA?.title === "Printer jam guide (2026)", lA);
    // archived linked item
    await call(publisher, mArchive.POST, `/api/knowledge-base/manage/items/${C.itemId}/archive`, { body: { action: "archive" }, params: { id: C.itemId } });
    const lC = (await getPanel(agent, t1.id)).body.linked.find((l: any) => l.itemId === C.itemId);
    check("archived link kept, shown unavailable without a URL", lC && !lC.available && lC.status === "ARCHIVED" && lC.url === null, lC);
    check("unlink by view-only agent → 403", (await unlink(viewAgent, t1.id, C.itemId)).status === 403);
    check("unlink by agent → 200", (await unlink(agent, t1.id, C.itemId)).status === 200);
    check("unlink keeps the KB item", (await prisma.knowledgeBaseItem.count({ where: { id: C.itemId } })) === 1);
    check("unlink does not touch other tickets' links", (await prisma.knowledgeBaseTicketLink.count({ where: { ticketId: t2.id, itemId: A.itemId } })) === 1);
    check("Ticket History entry for unlink", (await prisma.ticketHistory.count({ where: { ticketId: t1.id, type: "KNOWLEDGE_BASE_UNLINKED" } })) === 1);
    check("unlink of a non-linked item → 404", (await unlink(agent, t1.id, B.itemId)).status === 404);
    const pub = await call(outsider, itemRoute.GET, `/api/knowledge-base/items/${A.itemId}`, { params: { id: A.itemId } });
    check("published item view exposes no linked-ticket data", pub.status === 200 && !JSON.stringify(pub.body).includes("Printer jams constantly") && !JSON.stringify(pub.body).includes(t1.id));

    // reply insertion metadata
    section("reply insertion");
    check("canonical URL for replies points at the stable item path", typeof pub.body.canonicalUrl === "string" && pub.body.canonicalUrl.endsWith(`/knowledge-base/items/${A.itemId}`), pub.body.canonicalUrl);
    check("draft cannot be fetched for insertion", (await call(agent, itemRoute.GET, `/api/knowledge-base/items/${D.itemId}`, { params: { id: D.itemId } })).status === 404);
    await call(agent, usage.POST, "/api/knowledge-base/usage", { body: { kind: "replyInsert", itemId: A.itemId } });
    check("reply insertion counted in usage", ((await prisma.knowledgeBaseUsageDaily.findFirst({ where: { itemId: A.itemId } }))?.replyInserts ?? 0) === 1);
    check("inserting does not create a ticket message", (await prisma.ticketMessage.count({ where: { ticketId: t1.id } })) === 0);

    // ── draft from a resolved ticket ───────────────────────────────────────
    section("draft from ticket");
    await prisma.ticketMessage.createMany({ data: [
      { ticketId: t1.id, authorId: requester.id, body: "My email is john.doe@example.com and phone +30 210 1234567", direction: "INBOUND", isInternal: false },
      { ticketId: t1.id, authorId: agent.id, body: "Internal: customer password: Hunter2 do not share", direction: "INTERNAL_NOTE", isInternal: true },
      { ticketId: t1.id, authorId: agent.id, body: "Fixed by cleaning the rollers. password=abc123", direction: "OUTBOUND", isInternal: false },
    ] });
    const getSrc = (u: U, tid: string) => call(u, draftSrc.GET, `/api/tickets/${tid}/knowledge-base/draft-source`, { params: { id: tid } });
    check("open ticket: draft source refused (422)", (await getSrc(agent, t1.id)).status === 422);
    await prisma.ticket.update({ where: { id: t1.id }, data: { statusId: closed1.id } });
    const before = await prisma.ticket.findUniqueOrThrow({ where: { id: t1.id } });
    const src = await getSrc(agent, t1.id);
    check("closed ticket: eligible", src.status === 200 && src.body.eligible === true, src.body);
    check("internal notes never offered", !JSON.stringify(src.body).includes("Hunter2") && src.body.messages.length === 2);
    check("emails / phones / credentials redacted", !JSON.stringify(src.body).includes("john.doe@example.com") && !JSON.stringify(src.body).includes("1234567") && !JSON.stringify(src.body).includes("abc123"), src.body.messages);
    check("no author identities carried over", !JSON.stringify(src.body).includes(requester.id) && !JSON.stringify(src.body).includes("KBT requester"));
    check("outsider → 404", (await getSrc(outsider, t1.id)).status === 404);
    check("viewer without create permission → 403", (await getSrc(viewAgent, t1.id)).status === 403);
    const created = await call(agent, mItems.POST, "/api/knowledge-base/manage/items", { body: { type: "ARTICLE", categoryId: GEN, owningDepartmentId: TD1.id, title: src.body.suggestedTitle, bodyHtml: "<p>Clean the rollers.</p>", sourceTicketId: t1.id, ticketCategoryIds: [tcPrinter1.id] } });
    check("draft created from ticket", created.status === 201, created.body);
    check("mapping refused without manageMappings → reported, draft kept", !!created.body.mappingWarning && (await prisma.knowledgeBaseItemTicketCategory.count({ where: { itemId: created.body.itemId } })) === 0);
    const ci = await prisma.knowledgeBaseItem.findUniqueOrThrow({ where: { id: created.body.itemId } });
    check("always starts as Draft", ci.status === "DRAFT" && ci.sourceTicketId === t1.id);
    const after = await prisma.ticket.findUniqueOrThrow({ where: { id: t1.id } });
    check("ticket status/assignment/category unchanged", after.statusId === before.statusId && after.assignedAgentId === before.assignedAgentId && after.categoryId === before.categoryId && after.updatedAt.getTime() === before.updatedAt.getTime());
    const mvAgent = await call(agent, mItem.GET, `/api/knowledge-base/manage/items/${ci.id}`, { params: { id: ci.id } });
    check("source ticket reference shown to an author who can view it", mvAgent.body?.sourceTicket?.id === t1.id);
    const mvPub = await call(publisher, mItem.GET, `/api/knowledge-base/manage/items/${ci.id}`, { params: { id: ci.id } });
    check("source ticket hidden from a reviewer who cannot view it", mvPub.status === 200 && mvPub.body.sourceTicket === null);
    const forged = await call(agent, mItems.POST, "/api/knowledge-base/manage/items", { body: { type: "ARTICLE", categoryId: GEN, owningDepartmentId: TD1.id, title: "forged", sourceTicketId: (await prisma.ticket.create({ data: { title: "TD2 private", description: "x", source: TicketSource.WEB, requesterId: outsider.id, departmentId: TD2.id, statusId: (await prisma.ticketStatus.findFirstOrThrow({ where: { departmentId: TD2.id, name: "Closed" } })).id } })).id } });
    check("draft from an inaccessible ticket → 404", forged.status === 404, forged.status);
    check("merged child: draft source refused (422)", (await getSrc(agent, child.id)).status === 422);
    check("merged child panel: no Create action", (await getPanel(agent, child.id)).body.canCreateDraft === false);

    // ── lifecycle eligibility (existing status conventions) ────────────────
    section("draft eligibility by lifecycle state");
    const reason = await prisma.ticketCancelReason.create({ data: { name: "KBT duplicate request", departmentId: TD1.id } });
    const mkT = async (title: string, status: string, extra: Record<string, unknown> = {}) => prisma.ticket.create({ data: { title, description: "printer issue", source: TicketSource.WEB, requesterId: requester.id, departmentId: TD1.id, statusId: (await st(status)).id, categoryId: tcPrinter1.id, ...extra } });
    const states: Array<[string, Awaited<ReturnType<typeof mkT>>, boolean]> = [
      ["Open", await mkT("LC open", "Open"), false],
      ["In Progress", await mkT("LC in progress", "In Progress"), false],
      ["Pending User", await mkT("LC pending", "Pending User"), false],
      ["Resolved (not isClosed)", await mkT("LC resolved", "Resolved"), true],
      ["Closed", await mkT("LC closed", "Closed", { closedAt: new Date() }), true],
      ["Cancelled via the Cancel action (reason + closed status)", await mkT("LC cancelled", "Closed", { cancelReasonId: reason.id, closedAt: new Date() }), false],
      ["Cancelled status without a reason", await mkT("LC cancelled status", "Cancelled", { closedAt: new Date() }), false],
    ];
    check("precondition: Resolved is NOT an isClosed status", (await st("Resolved")).isClosed === false);
    for (const [label, t, ok] of states) {
      const pnl = await getPanel(agent, t.id);
      const srcR = await getSrc(agent, t.id);
      const make = await call(agent, mItems.POST, "/api/knowledge-base/manage/items", { body: { type: "ARTICLE", categoryId: GEN, owningDepartmentId: TD1.id, title: `From ${label}`, bodyHtml: "<p>Steps.</p>", sourceTicketId: t.id } });
      check(`${label}: ${ok ? "eligible — Create action, source offered, draft created" : "NOT eligible — no action, source 422, forged create 422"}`,
        ok ? pnl.body.canCreateDraft === true && srcR.status === 200 && make.status === 201 : pnl.body.canCreateDraft === false && srcR.status === 422 && make.status === 422,
        { panel: pnl.body.canCreateDraft, src: srcR.status, create: make.status });
    }
    const resolvedT = states[3][1];
    check("eligible but without knowledgeBase.create: no action, source 403, create 403", (await getPanel(viewAgent, resolvedT.id)).body.canCreateDraft === false && (await getSrc(viewAgent, resolvedT.id)).status === 403 && (await call(viewAgent, mItems.POST, "/api/knowledge-base/manage/items", { body: { type: "ARTICLE", categoryId: GEN, title: "x", sourceTicketId: resolvedT.id } })).status === 403);
    check("eligible but ticket not viewable (requester of another ticket): 404", (await getSrc(outsider, resolvedT.id)).status === 404);
    check("drafting never changes the ticket", (await prisma.ticket.findUniqueOrThrow({ where: { id: resolvedT.id } })).statusId === (await st("Resolved")).id);
    check("merge restrictions unchanged: merged child still refuses links", (await link(agent, child.id, B.itemId)).status === 409);

    // ── confidentiality ────────────────────────────────────────────────────
    section("confidential information protection");
    const secretT = await mkT("Customer Nikos Papadopoulos nikos@client.gr cannot log in", "Resolved", { description: "Account 4455 password: Zebra77 for customer Nikos" });
    await prisma.ticketMessage.createMany({ data: [
      { ticketId: secretT.id, authorId: agent.id, body: "INTERNALONLY note with supplier pricing", direction: "INTERNAL_NOTE", isInternal: true },
      { ticketId: secretT.id, authorId: agent.id, body: "Reset the account via the portal.", direction: "OUTBOUND", isInternal: false },
    ] });
    await prisma.ticketAttachment.create({ data: { ticketId: secretT.id, filename: "attachsecret-stored.pdf", originalName: "ATTACHSECRET.pdf", mimeType: "application/pdf", size: 1, path: "x/attachsecret-stored.pdf" } as any });
    const ss = await getSrc(agent, secretT.id);
    const ssJson = JSON.stringify(ss.body);
    check("source: title email masked, credential masked", ss.status === 200 && !ssJson.includes("nikos@client.gr") && !ssJson.includes("Zebra77"));
    check("source: internal notes and attachments never offered", !ssJson.includes("INTERNALONLY") && !ssJson.includes("ATTACHSECRET"));
    check("source: no full thread — only the public messages, as separate selectable entries", Array.isArray(ss.body.messages) && ss.body.messages.length === 1 && typeof ss.body.messages[0].id === "string");
    check("masking is best-effort: names are NOT removed automatically (author must review)", ssJson.includes("Nikos"));
    const forgedPub = await call(agent, mItems.POST, "/api/knowledge-base/manage/items", { body: { type: "ARTICLE", categoryId: GEN, owningDepartmentId: TD1.id, title: "Login help", bodyHtml: "<p>Reset via portal.</p>", sourceTicketId: secretT.id, status: "PUBLISHED", publish: true } });
    const fpItem = await prisma.knowledgeBaseItem.findUniqueOrThrow({ where: { id: forgedPub.body.itemId } });
    check("create-from-ticket always Draft (forged publish fields ignored)", forgedPub.status === 201 && fpItem.status === "DRAFT" && fpItem.publishedVersionId === null);
    check("draft is invisible to readers", (await call(requester, itemRoute.GET, `/api/knowledge-base/items/${fpItem.id}`, { params: { id: fpItem.id } })).status === 404);
    const mvR = await call(publisher, mItem.GET, `/api/knowledge-base/manage/items/${fpItem.id}`, { params: { id: fpItem.id } });
    check("reviewer is warned the content came from a ticket, without the ticket reference", mvR.body.derivedFromTicket === true && mvR.body.sourceTicket === null);
    check("publication still needs the confidentiality confirmation", (await call(publisher, mTransition.POST, `/api/knowledge-base/manage/versions/${forgedPub.body.versionId}/transition`, { body: { action: "publish", confirmReviewed: false }, params: { versionId: forgedPub.body.versionId } })).status === 422);
    await call(publisher, mTransition.POST, `/api/knowledge-base/manage/versions/${forgedPub.body.versionId}/transition`, { body: { action: "publish", confirmReviewed: true }, params: { versionId: forgedPub.body.versionId } });
    const pubView = await call(agent, itemRoute.GET, `/api/knowledge-base/items/${fpItem.id}`, { params: { id: fpItem.id } });
    const pvJson = JSON.stringify(pubView.body);
    check("published view never carries the source ticket (not even for an author who can see it)", pubView.status === 200 && !pvJson.includes(secretT.id) && !pvJson.includes(`#${secretT.ticketNumber}`) && !/ticket/i.test(Object.keys(pubView.body).join(",")) && !pvJson.includes("Papadopoulos") && !pvJson.includes("sourceTicket"), { tn: secretT.ticketNumber, body: pubView.body });

    // Unpublished revision text never leaks through search, recommendations, snippets or related items.
    const nvR = await call(publisher, mVersions.POST, `/api/knowledge-base/manage/items/${fpItem.id}/versions`, { body: {}, params: { id: fpItem.id } });
    await call(publisher, mVersion.PATCH, `/api/knowledge-base/manage/versions/${nvR.body.versionId}`, { method: "PATCH", body: { title: "Login help QZXUNPUBLISHED", bodyHtml: "<p>QZXUNPUBLISHED secret customer list</p>", tags: ["qzxunpublished"] }, params: { versionId: nvR.body.versionId } });
    const sr = await call(requester, searchRoute.GET, "/api/knowledge-base/search?q=QZXUNPUBLISHED");
    check("search: unpublished revision text not found, no snippet", sr.status === 200 && sr.body.total === 0 && !JSON.stringify(sr.body).includes("secret customer"));
    const sr2 = await call(requester, searchRoute.GET, `/api/knowledge-base/search?q=${encodeURIComponent("Login help")}`);
    check("search: the published version is what readers get", sr2.body.results.some((r: any) => r.id === fpItem.id && r.title === "Login help") && !JSON.stringify(sr2.body).includes("QZXUNPUBLISHED"));
    const rc = await rec({ title: "QZXUNPUBLISHED", description: "secret customer list" });
    check("recommendations: no unpublished text or draft items", !JSON.stringify(rc.body).includes("QZXUNPUBLISHED") && !(rc.body.results ?? []).some((r: any) => r.id === D.itemId));
    const rcT = await rec({ ticketCategoryId: tcPrinter1.id, departmentId: TD1.id, title: "printer" });
    check("recommendations: drafts mapped to the category are never suggested", !(rcT.body.results ?? []).some((r: any) => [D.itemId, E.itemId].includes(r.id)) && !JSON.stringify(rcT.body).includes("Printer draft never published"));
    const relPut = await call(publisher, mRelated.PUT, `/api/knowledge-base/manage/items/${A.itemId}/related`, { method: "PUT", body: { itemIds: [D.itemId, E.itemId, B.itemId] }, params: { id: A.itemId } });
    const aView = await call(requester, itemRoute.GET, `/api/knowledge-base/items/${A.itemId}`, { params: { id: A.itemId } });
    check("related items can be set (incl. a draft and an archived item)", relPut.status === 200, relPut.body);
    check("related items: only published, non-archived items (no draft/archived titles)", aView.body.related.map((r: any) => r.id).join() === B.itemId && !JSON.stringify(aView.body).includes("Printer draft never published") && !JSON.stringify(aView.body).includes("Printer archived guide"), { put: relPut.status, putBody: relPut.body, related: aView.body.related });
    const pnlR = await getPanel(requester, t1.id);
    check("ticket panel for a viewer: no draft/unpublished titles", !JSON.stringify(pnlR.body).includes("Printer draft never published") && !JSON.stringify(pnlR.body).includes("QZXUNPUBLISHED"));
    check("feedback on a draft item → 404", (await call(requester, feedbackRoute.POST, `/api/knowledge-base/items/${D.itemId}/feedback`, { body: { helpful: true }, params: { id: D.itemId } })).status === 404);
    const uDraft = await call(requester, usage.POST, "/api/knowledge-base/usage", { body: { kind: "view", itemId: D.itemId } });
    check("usage on a draft item is not recorded", uDraft.status >= 400 || (await prisma.knowledgeBaseUsageDaily.count({ where: { itemId: D.itemId } })) === 0, uDraft.status);
    check("analytics: not available to ordinary users or ticket agents", (await call(requester, analyticsRoute.GET, "/api/knowledge-base/manage/analytics")).status === 403 && (await call(agent, analyticsRoute.GET, "/api/knowledge-base/manage/analytics")).status === 403);
    const kbAdmin = await fx.mkUser("kbAdmin", Role.ADMIN);
    const an = await call(kbAdmin, analyticsRoute.GET, "/api/knowledge-base/manage/analytics");
    const anJson = JSON.stringify(an.body);
    check("analytics (Administrator): no ticket text, identifiers or unpublished titles", an.status === 200 && !anJson.includes("Papadopoulos") && !anJson.includes(secretT.id) && !anJson.includes("QZXUNPUBLISHED") && !anJson.includes("secret customer"), an.status);
    check("search stats never contain ticket or recommendation text", (await prisma.knowledgeBaseSearchStat.count({ where: { OR: [{ queryKey: { contains: "papadopoulos" } }, { queryKey: { contains: "secret customer" } }] } })) === 0);
  } finally {
    // Disposable database; nothing owner-owned touched.
  }
  await cleanupKbStorage(prisma);
  summary();
}

main().catch((e) => { console.error(e); console.log("\n0 passed, 1 failed"); process.exit(1); }).finally(async () => { const { prisma } = await import("@/lib/prisma"); await prisma.$disconnect(); });
