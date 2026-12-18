/**
 * Knowledge Base usage analytics — aggregated, privacy-preserving.
 *  - Per-item DAILY counters only (no per-user event log, no ticket text).
 *  - Unique views / self-resolution confirmations are de-duplicated per
 *    user per day through short-lived marks (purged after 35 days).
 *  - Standalone Knowledge Base search terms are aggregated per day without
 *    user ids, retained 180 days; Ticket-form recommendation input is NEVER
 *    recorded anywhere.
 *  - "Self-service resolution" counts only explicit "This solved my issue"
 *    confirmations — never views or abandoned Ticket forms.
 */
import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export type UsageKind = "view" | "download" | "impression" | "click" | "replyInsert" | "selfResolved" | "ticketLink";

const COLUMN: Record<UsageKind, Prisma.Sql> = {
  view: Prisma.sql`"views"`,
  download: Prisma.sql`"downloads"`,
  impression: Prisma.sql`"impressions"`,
  click: Prisma.sql`"clicks"`,
  replyInsert: Prisma.sql`"replyInserts"`,
  selfResolved: Prisma.sql`"selfResolved"`,
  ticketLink: Prisma.sql`"ticketLinks"`,
};

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function bump(itemId: string, kind: UsageKind, extraUnique: boolean, by = 1) {
  const col = COLUMN[kind];
  const uniq = extraUnique ? Prisma.sql`, "uniqueViews" = "KnowledgeBaseUsageDaily"."uniqueViews" + 1` : Prisma.empty;
  await prisma.$executeRaw`
    INSERT INTO "KnowledgeBaseUsageDaily" ("itemId", "day", ${col}${extraUnique ? Prisma.sql`, "uniqueViews"` : Prisma.empty})
    VALUES (${itemId}, ${today()}::date, ${by}${extraUnique ? Prisma.sql`, 1` : Prisma.empty})
    ON CONFLICT ("itemId", "day") DO UPDATE SET ${col} = "KnowledgeBaseUsageDaily".${col} + ${by}${uniq}`;
}

/** First mark of (item, user, kind, day)? Inserts it. */
async function firstMark(itemId: string, userId: string, kind: string): Promise<boolean> {
  const n = await prisma.$executeRaw`
    INSERT INTO "KnowledgeBaseUsageMark" ("itemId", "userId", "kind", "day") VALUES (${itemId}, ${userId}, ${kind}, ${today()}::date)
    ON CONFLICT DO NOTHING`;
  return n === 1;
}

/** Records one usage event for a PUBLISHED item. Silently ignores unknown/unpublished items. */
export async function recordUsage(userId: string, itemId: string, kind: UsageKind): Promise<{ recorded: boolean }> {
  const item = await prisma.knowledgeBaseItem.findUnique({ where: { id: itemId }, select: { status: true } });
  if (!item || item.status !== "PUBLISHED") return { recorded: false };
  if (kind === "view") {
    const unique = await firstMark(itemId, userId, "view");
    await bump(itemId, "view", unique);
    return { recorded: true };
  }
  if (kind === "selfResolved") {
    if (!(await firstMark(itemId, userId, "selfResolved"))) return { recorded: false };
  }
  await bump(itemId, kind, false);
  return { recorded: true };
}

/** Batch impressions (recommendation cards) — one increment per item. */
export async function recordImpressions(itemIds: string[]): Promise<void> {
  const ids = [...new Set(itemIds)].slice(0, 20);
  if (!ids.length) return;
  const published = await prisma.knowledgeBaseItem.findMany({ where: { id: { in: ids }, status: "PUBLISHED" }, select: { id: true } });
  for (const p of published) await bump(p.id, "impression", false);
}

export async function recordSearch(queryKey: string, zeroResults: boolean): Promise<void> {
  const key = queryKey.slice(0, 100).trim();
  if (key.length < 2) return;
  await prisma.$executeRaw`
    INSERT INTO "KnowledgeBaseSearchStat" ("day", "queryKey", "searches", "zeroResults") VALUES (${today()}::date, ${key}, 1, ${zeroResults ? 1 : 0})
    ON CONFLICT ("day", "queryKey") DO UPDATE SET "searches" = "KnowledgeBaseSearchStat"."searches" + 1, "zeroResults" = "KnowledgeBaseSearchStat"."zeroResults" + ${zeroResults ? 1 : 0}`;
}

let lastPurge = 0;
/** Retention: marks 35 days, search stats 180 days. Cheap; runs at most hourly per process. */
export async function purgeExpiredAnalytics(force = false): Promise<void> {
  if (!force && Date.now() - lastPurge < 3_600_000) return;
  lastPurge = Date.now();
  await prisma.$executeRaw`DELETE FROM "KnowledgeBaseUsageMark" WHERE "day" < CURRENT_DATE - 35`;
  await prisma.$executeRaw`DELETE FROM "KnowledgeBaseSearchStat" WHERE "day" < CURRENT_DATE - 180`;
}

export async function setFeedback(userId: string, itemId: string, helpful: boolean, comment: string | null): Promise<{ helpful: boolean }> {
  const item = await prisma.knowledgeBaseItem.findUnique({ where: { id: itemId }, select: { status: true, publishedVersionId: true } });
  if (!item || item.status !== "PUBLISHED") throw Object.assign(new Error("not_found"), { status: 404 });
  const c = comment?.trim().slice(0, 2000) || null;
  await prisma.knowledgeBaseFeedback.upsert({
    where: { itemId_userId: { itemId, userId } },
    create: { itemId, userId, helpful, comment: c, versionId: item.publishedVersionId },
    update: { helpful, comment: c, versionId: item.publishedVersionId },
  });
  return { helpful };
}

// ─── Reports (knowledgeBase.viewAnalytics) ───────────────────────────────────

export type ItemStatRow = { itemId: string; title: string; type: string; value: number; extra?: number };

export async function getAnalyticsReport(days = 90) {
  const since = Prisma.sql`(CURRENT_DATE - ${days}::int)`;
  const top = async (col: Prisma.Sql) =>
    prisma.$queryRaw<Array<{ itemId: string; title: string; type: string; value: bigint }>>`
      SELECT i."id" AS "itemId", COALESCE(v."title", '(unpublished)') AS "title", i."type"::text AS "type", SUM(u.${col})::bigint AS "value"
      FROM "KnowledgeBaseUsageDaily" u JOIN "KnowledgeBaseItem" i ON i."id" = u."itemId" LEFT JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
      WHERE u."day" >= ${since}
      GROUP BY i."id", v."title", i."type" HAVING SUM(u.${col}) > 0
      ORDER BY "value" DESC, i."id" LIMIT 10`;
  const [mostViewed, mostDownloaded, mostUsedInTickets, selfResolved, totals, feedback, searches, zeroSearches, coverage] = await Promise.all([
    top(Prisma.sql`"views"`),
    top(Prisma.sql`"downloads"`),
    prisma.$queryRaw<Array<{ itemId: string; title: string; type: string; value: bigint }>>`
      SELECT i."id" AS "itemId", COALESCE(v."title", '(unpublished)') AS "title", i."type"::text AS "type", SUM(u."ticketLinks" + u."replyInserts")::bigint AS "value"
      FROM "KnowledgeBaseUsageDaily" u JOIN "KnowledgeBaseItem" i ON i."id" = u."itemId" LEFT JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
      WHERE u."day" >= ${since}
      GROUP BY i."id", v."title", i."type" HAVING SUM(u."ticketLinks" + u."replyInserts") > 0
      ORDER BY "value" DESC, i."id" LIMIT 10`,
    top(Prisma.sql`"selfResolved"`),
    prisma.$queryRaw<Array<{ views: bigint; uniqueViews: bigint; downloads: bigint; impressions: bigint; clicks: bigint; ticketLinks: bigint; replyInserts: bigint; selfResolved: bigint }>>`
      SELECT COALESCE(SUM("views"),0)::bigint AS views, COALESCE(SUM("uniqueViews"),0)::bigint AS "uniqueViews", COALESCE(SUM("downloads"),0)::bigint AS downloads,
             COALESCE(SUM("impressions"),0)::bigint AS impressions, COALESCE(SUM("clicks"),0)::bigint AS clicks, COALESCE(SUM("ticketLinks"),0)::bigint AS "ticketLinks",
             COALESCE(SUM("replyInserts"),0)::bigint AS "replyInserts", COALESCE(SUM("selfResolved"),0)::bigint AS "selfResolved"
      FROM "KnowledgeBaseUsageDaily" WHERE "day" >= ${since}`,
    prisma.$queryRaw<Array<{ itemId: string; title: string; type: string; up: bigint; down: bigint }>>`
      SELECT i."id" AS "itemId", COALESCE(v."title", '(unpublished)') AS "title", i."type"::text AS "type",
             SUM(CASE WHEN f."helpful" THEN 1 ELSE 0 END)::bigint AS up, SUM(CASE WHEN f."helpful" THEN 0 ELSE 1 END)::bigint AS down
      FROM "KnowledgeBaseFeedback" f JOIN "KnowledgeBaseItem" i ON i."id" = f."itemId" LEFT JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
      GROUP BY i."id", v."title", i."type" HAVING COUNT(*) >= 3`,
    prisma.$queryRaw<Array<{ queryKey: string; searches: bigint; zeroResults: bigint }>>`
      SELECT "queryKey", SUM("searches")::bigint AS searches, SUM("zeroResults")::bigint AS "zeroResults" FROM "KnowledgeBaseSearchStat"
      WHERE "day" >= ${since} GROUP BY "queryKey" ORDER BY searches DESC, "queryKey" LIMIT 20`,
    prisma.$queryRaw<Array<{ queryKey: string; searches: bigint; zeroResults: bigint }>>`
      SELECT "queryKey", SUM("searches")::bigint AS searches, SUM("zeroResults")::bigint AS "zeroResults" FROM "KnowledgeBaseSearchStat"
      WHERE "day" >= ${since} GROUP BY "queryKey" HAVING SUM("zeroResults") > 0 ORDER BY "zeroResults" DESC, "queryKey" LIMIT 20`,
    getCoverageReport(),
  ]);
  const num = (b: bigint) => Number(b);
  const ratio = (r: { up: bigint; down: bigint }) => num(r.up) / (num(r.up) + num(r.down));
  const fbRows = feedback.map((r) => ({ itemId: r.itemId, title: r.title, type: r.type, up: num(r.up), down: num(r.down), ratio: ratio(r) }));
  const t = totals[0];
  return {
    days,
    totals: t ? Object.fromEntries(Object.entries(t).map(([k, v]) => [k, num(v as bigint)])) : {},
    mostViewed: mostViewed.map((r) => ({ ...r, value: num(r.value) })),
    mostDownloaded: mostDownloaded.map((r) => ({ ...r, value: num(r.value) })),
    mostUsedInTickets: mostUsedInTickets.map((r) => ({ ...r, value: num(r.value) })),
    selfResolved: selfResolved.map((r) => ({ ...r, value: num(r.value) })),
    mostHelpful: [...fbRows].sort((a, b) => b.ratio - a.ratio || b.up - a.up).slice(0, 10),
    leastHelpful: [...fbRows].sort((a, b) => a.ratio - b.ratio || b.down - a.down).slice(0, 10),
    topSearches: searches.map((r) => ({ queryKey: r.queryKey, searches: num(r.searches), zeroResults: num(r.zeroResults) })),
    zeroResultSearches: zeroSearches.map((r) => ({ queryKey: r.queryKey, searches: num(r.searches), zeroResults: num(r.zeroResults) })),
    coverage,
  };
}

/** Active Ticket Categories with the number of PUBLISHED items mapped to them (direct + category-level). */
export async function getCoverageReport() {
  const rows = await prisma.$queryRaw<Array<{ id: string; name: string; department: string; company: string | null; direct: bigint; viaCategory: bigint }>>`
    WITH RECURSIVE tree AS (
      SELECT m."ticketCategoryId", c."id" AS "categoryId" FROM "KnowledgeBaseCategoryTicketCategory" m JOIN "KnowledgeBaseCategory" c ON c."id" = m."categoryId"
      UNION
      SELECT t."ticketCategoryId", ch."id" FROM tree t
        JOIN "KnowledgeBaseCategoryTicketCategory" m ON m."ticketCategoryId" = t."ticketCategoryId" AND m."includeSubcategories" = true
        JOIN "KnowledgeBaseCategory" ch ON ch."parentId" = t."categoryId"
    )
    SELECT tc."id", tc."name", d."name" AS "department", co."name" AS "company",
      (SELECT COUNT(*) FROM "KnowledgeBaseItemTicketCategory" m JOIN "KnowledgeBaseItem" i ON i."id" = m."itemId" WHERE m."ticketCategoryId" = tc."id" AND i."status" = 'PUBLISHED')::bigint AS "direct",
      (SELECT COUNT(DISTINCT i."id") FROM tree t JOIN "KnowledgeBaseItem" i ON i."categoryId" = t."categoryId" WHERE t."ticketCategoryId" = tc."id" AND i."status" = 'PUBLISHED')::bigint AS "viaCategory"
    FROM "TicketCategory" tc JOIN "Department" d ON d."id" = tc."departmentId" LEFT JOIN "Company" co ON co."id" = d."companyId"
    WHERE tc."isActive" = true AND d."isActive" = true
    ORDER BY d."name", tc."name"`;
  return rows.map((r) => ({ id: r.id, name: r.name, department: r.department, company: r.company, direct: Number(r.direct), viaCategory: Number(r.viaCategory) }));
}

/**
 * Management dashboard, limited to the items the viewer may manage-view
 * (itemWhere from kbManageableItemWhere; {} = everything).
 */
export async function getDashboardStats(itemWhere: Prisma.KnowledgeBaseItemWhereInput = {}) {
  const versionScope: Prisma.KnowledgeBaseItemVersionWhereInput = { item: itemWhere };
  const [byStatus, pendingExtraction, failedExtraction, reviewDue, inReview, recent] = await Promise.all([
    prisma.knowledgeBaseItem.groupBy({ by: ["status"], where: itemWhere, _count: { _all: true } }),
    prisma.knowledgeBaseItemVersion.count({ where: { ...versionScope, extractionStatus: "PENDING", status: { in: ["DRAFT", "IN_REVIEW", "PUBLISHED"] } } }),
    prisma.knowledgeBaseItemVersion.findMany({
      where: { ...versionScope, extractionStatus: { in: ["FAILED", "EMPTY"] }, status: { in: ["DRAFT", "IN_REVIEW", "PUBLISHED"] } },
      select: { id: true, title: true, extractionStatus: true, extractionError: true, itemId: true, versionNumber: true },
      take: 50,
    }),
    prisma.knowledgeBaseItem.findMany({
      where: { AND: [itemWhere, { nextReviewAt: { lte: new Date() }, status: { not: "ARCHIVED" } }] },
      select: { id: true, nextReviewAt: true, responsibleUser: { select: { name: true, email: true } }, publishedVersion: { select: { title: true } }, versions: { select: { title: true }, orderBy: { versionNumber: "desc" }, take: 1 } },
      orderBy: { nextReviewAt: "asc" },
      take: 50,
    }),
    prisma.knowledgeBaseItemVersion.findMany({ where: { ...versionScope, status: "IN_REVIEW" }, select: { id: true, title: true, itemId: true, submittedAt: true }, orderBy: { submittedAt: "asc" }, take: 50 }),
    (Object.keys(itemWhere).length
      ? prisma.knowledgeBaseItem.findMany({ where: itemWhere, select: { id: true } }).then((rows) => ({ itemId: { in: rows.map((r) => r.id) } }))
      : Promise.resolve({})
    ).then((auditWhere) => prisma.knowledgeBaseAuditLog.findMany({ where: auditWhere, orderBy: { createdAt: "desc" }, take: 20, select: { id: true, action: true, entityType: true, itemId: true, createdAt: true, actor: { select: { name: true, email: true } } } })),
  ]);
  const counts: Record<string, number> = { DRAFT: 0, IN_REVIEW: 0, PUBLISHED: 0, ARCHIVED: 0 };
  for (const r of byStatus) counts[r.status] = r._count._all;
  return {
    total: Object.values(counts).reduce((a, b) => a + b, 0),
    counts,
    pendingExtraction,
    extractionIssues: failedExtraction,
    reviewDue: reviewDue.map((r) => ({ id: r.id, title: r.publishedVersion?.title ?? r.versions[0]?.title ?? "", nextReviewAt: r.nextReviewAt?.toISOString() ?? null, responsible: r.responsibleUser?.name ?? r.responsibleUser?.email ?? null })),
    inReview: inReview.map((r) => ({ ...r, submittedAt: r.submittedAt?.toISOString() ?? null })),
    recent: recent.map((r) => ({ ...r, createdAt: r.createdAt.toISOString(), actor: r.actor?.name ?? r.actor?.email ?? null })),
  };
}
