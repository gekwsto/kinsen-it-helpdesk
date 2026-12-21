/**
 * Knowledge Base search, indexing and Ticket recommendations (PostgreSQL
 * only — no external search engine, no AI/embeddings).
 *
 * INDEX: every version's searchVector is built from text normalized in the
 * application (normalizeSearchText: accents/case removed, ς→σ), using BOTH
 * the 'greek' configuration (Greek Snowball stemming; Latin words use the
 * English stemmer) and 'simple' (exact tokens), weighted
 *   A title, tags, keywords · B summary, category path · C article/FAQ body ·
 *   D PDF text (all pages).
 * PDF pages carry their own vectors for page-level hits.
 *
 * VISIBILITY: ordinary search/recommendations only ever join the item's
 * publishedVersionId on a PUBLISHED (non-archived) item — drafts, versions
 * in review, superseded versions and archived items can never match.
 *
 * QUERIES: user text is reduced to letter/digit tokens (tokenize) before it
 * is placed in a to_tsquery() expression, and every value is a bound
 * parameter (Prisma.sql) — no user text is ever concatenated into SQL.
 */
import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { normalizeSearchText, normalizeNameKey, significantTokens, tokenize, buildSnippet } from "@/lib/knowledge-base/text-normalize";

type Db = Prisma.TransactionClient | typeof prisma;

const MAX_VECTOR_TEXT = 400_000; // tsvector hard limit is 1 MB

// ─── Capabilities ────────────────────────────────────────────────────────────

let trgmAvailable: boolean | null = null;
export async function isTrigramAvailable(): Promise<boolean> {
  if (trgmAvailable !== null) return trgmAvailable;
  try {
    const rows = await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') AS ok`;
    trgmAvailable = !!rows[0]?.ok;
  } catch {
    trgmAvailable = false;
  }
  return trgmAvailable;
}

// ─── Synonyms ────────────────────────────────────────────────────────────────

type SynonymGroup = string[][]; // each alternative = list of normalized tokens
let synonymCache: { at: number; map: Map<string, SynonymGroup> } | null = null;

export function invalidateSynonymCache() {
  synonymCache = null;
}

/**
 * Synonym lookup keyed by the normalized text of EVERY alternative, single-
 * or multi-word ("d365" and "dynamics 365" both map to the whole group).
 */
async function synonymMap(): Promise<Map<string, SynonymGroup>> {
  if (synonymCache && Date.now() - synonymCache.at < 60_000) return synonymCache.map;
  const rows = await prisma.knowledgeBaseSynonym.findMany({ select: { term: true, synonyms: true } });
  const map = new Map<string, SynonymGroup>();
  for (const r of rows) {
    const alts = [r.term, ...r.synonyms].map((s) => tokenize(normalizeSearchText(s))).filter((t) => t.length > 0);
    for (const alt of alts) {
      const key = alt.join(" ");
      const existing = map.get(key) ?? [];
      for (const a of alts) if (!existing.some((e) => e.join(" ") === a.join(" "))) existing.push(a);
      map.set(key, existing);
    }
  }
  synonymCache = { at: Date.now(), map };
  return map;
}

// ─── Query building ──────────────────────────────────────────────────────────

export type ParsedQuery = {
  tokens: string[];
  /** tsquery text (tokens are [\p{L}\p{N}]+ only — safe), AND of tokens, each with synonym alternatives. */
  andQuery: string;
  /** Same tokens OR-ed (fallback / recommendations). */
  orQuery: string;
  /** Per-token (or synonym-span) tsquery expressions, used for rarity (IDF) weighting. */
  exprs: string[];
  phrase: string | null;
  normalized: string;
};

const altExpr = (a: string[]) => (a.length === 1 ? `${a[0]}:*` : `(${a.map((t) => `${t}:*`).join(" & ")})`);

/** Expression for a run of tokens (1..n) that matched a synonym group, or a single plain token. */
function spanExpr(span: string[], syn: Map<string, SynonymGroup>): string {
  const alts = syn.get(span.join(" "));
  if (!alts) return span.map((t) => `${t}:*`).join(" & ");
  const parts = alts.map(altExpr);
  const own = altExpr(span);
  if (!parts.includes(own)) parts.unshift(own);
  return `(${parts.join(" | ")})`;
}

/** Greedy longest-match of multi-word synonym alternatives (up to 4 tokens). */
function tokenExprs(tokens: string[], syn: Map<string, SynonymGroup>): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    let len = 1;
    for (let n = Math.min(4, tokens.length - i); n > 1; n--) {
      if (syn.has(tokens.slice(i, i + n).join(" "))) { len = n; break; }
    }
    out.push(spanExpr(tokens.slice(i, i + len), syn));
    i += len;
  }
  return out;
}

export async function parseQuery(raw: string, maxTokens = 12): Promise<ParsedQuery | null> {
  const text = (raw ?? "").slice(0, 500);
  const tokens = significantTokens(text, maxTokens);
  // Single short tokens (e.g. "D3") are still allowed when they are the whole query.
  if (tokens.length === 0) {
    const fallback = tokenize(normalizeSearchText(text)).filter((t) => t.length >= 1).slice(0, 1);
    if (fallback.length === 0) return null;
    tokens.push(...fallback);
  }
  const syn = await synonymMap();
  const exprs = tokenExprs(tokens, syn);
  const quoted = /"([^"]{2,200})"/u.exec(text);
  const phraseTokens = quoted ? tokenize(normalizeSearchText(quoted[1])) : [];
  return {
    tokens,
    andQuery: exprs.join(" & "),
    orQuery: exprs.join(" | "),
    exprs,
    phrase: phraseTokens.length >= 2 ? phraseTokens.join(" ") : null,
    normalized: normalizeNameKey(text).slice(0, 200),
  };
}

// ─── Indexing ────────────────────────────────────────────────────────────────

async function categoryPathNames(db: Db, categoryId: string): Promise<string[]> {
  const names: string[] = [];
  let id: string | null = categoryId;
  for (let guard = 0; id && guard < 20; guard++) {
    const c: { name: string; parentId: string | null } | null = await db.knowledgeBaseCategory.findUnique({ where: { id }, select: { name: true, parentId: true } });
    if (!c) break;
    names.unshift(c.name);
    id = c.parentId;
  }
  return names;
}

/** (Re)builds the search representation of one version and its pages. Idempotent. */
export async function indexVersion(db: Db, versionId: string): Promise<void> {
  const v = await db.knowledgeBaseItemVersion.findUnique({
    where: { id: versionId },
    select: { id: true, title: true, summary: true, tags: true, keywords: true, bodyText: true, item: { select: { categoryId: true } }, pages: { select: { id: true, pageNumber: true, text: true }, orderBy: { pageNumber: "asc" } } },
  });
  if (!v) return;
  const cat = (await categoryPathNames(db, v.item.categoryId)).join(" ");
  const title = normalizeSearchText(v.title);
  const kw = normalizeSearchText([...v.tags, ...v.keywords].join(" "));
  const b = normalizeSearchText(`${v.summary ?? ""} ${cat}`);
  const c = normalizeSearchText(v.bodyText ?? "").slice(0, MAX_VECTOR_TEXT);
  const d = normalizeSearchText(v.pages.map((p) => p.text).join("\n")).slice(0, MAX_VECTOR_TEXT);
  const titleNorm = `${title} ${kw}`.trim();
  await db.$executeRaw`
    UPDATE "KnowledgeBaseItemVersion" SET
      "searchTitleNorm" = ${titleNorm},
      "searchVector" =
        setweight(to_tsvector('greek', ${title}), 'A') || setweight(to_tsvector('simple', ${title}), 'A') ||
        setweight(to_tsvector('greek', ${kw}), 'A') || setweight(to_tsvector('simple', ${kw}), 'A') ||
        setweight(to_tsvector('greek', ${b}), 'B') || setweight(to_tsvector('simple', ${b}), 'B') ||
        setweight(to_tsvector('greek', ${c}), 'C') || setweight(to_tsvector('simple', ${c}), 'C') ||
        setweight(to_tsvector('greek', ${d}), 'D') || setweight(to_tsvector('simple', ${d}), 'D')
    WHERE "id" = ${versionId}`;
  if (v.pages.length) {
    const ids = v.pages.map((p) => p.id);
    const texts = v.pages.map((p) => normalizeSearchText(p.text).slice(0, MAX_VECTOR_TEXT));
    await db.$executeRaw`
      UPDATE "KnowledgeBaseDocumentPage" AS p SET "searchVector" = to_tsvector('greek', u.t) || to_tsvector('simple', u.t)
      FROM unnest(${ids}::text[], ${texts}::text[]) AS u(id, t)
      WHERE p."id" = u.id`;
  }
}

/** Re-index the published versions of every item in the given categories (after a rename). */
export async function reindexCategories(categoryIds: string[]): Promise<number> {
  if (!categoryIds.length) return 0;
  const versions = await prisma.knowledgeBaseItemVersion.findMany({
    where: { item: { categoryId: { in: categoryIds } }, status: { in: ["PUBLISHED", "DRAFT", "IN_REVIEW"] } },
    select: { id: true },
  });
  for (const v of versions) await indexVersion(prisma, v.id);
  return versions.length;
}

// ─── Category tree helpers ───────────────────────────────────────────────────

export type CategoryNode = { id: string; name: string; parentId: string | null; isActive: boolean; sortOrder: number };

export async function loadCategoryTree(db: Db = prisma): Promise<CategoryNode[]> {
  return db.knowledgeBaseCategory.findMany({ select: { id: true, name: true, parentId: true, isActive: true, sortOrder: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] });
}

export function descendantIds(nodes: CategoryNode[], rootId: string): string[] {
  const out = [rootId];
  for (let i = 0; i < out.length; i++) for (const n of nodes) if (n.parentId === out[i] && !out.includes(n.id)) out.push(n.id);
  return out;
}

export function categoryPath(nodes: CategoryNode[], id: string): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const names: string[] = [];
  let cur = byId.get(id);
  for (let guard = 0; cur && guard < 20; guard++) {
    names.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return names;
}

// ─── Result shaping ──────────────────────────────────────────────────────────

export type KbSnippet = { text: string; highlights: Array<[number, number]> };

export type KbResult = {
  id: string;
  type: "DOCUMENT" | "ARTICLE" | "FAQ";
  title: string;
  summary: string | null;
  categoryId: string;
  categoryPath: string[];
  pageCount: number | null;
  updatedAt: string | null;
  tags: string[];
  helpful: { up: number; down: number } | null;
  snippet: KbSnippet | null;
  pageHits: Array<{ pageNumber: number; snippet: KbSnippet | null }>;
  url: string;
  score?: number;
  reasons?: string[];
};

export const MIN_FEEDBACK_FOR_RATING = 3;

async function decorate(rows: Array<{ itemId: string; versionId: string; score?: number; reasons?: string[] }>, parsed: ParsedQuery | null, nodes: CategoryNode[], withPages: boolean): Promise<KbResult[]> {
  if (!rows.length) return [];
  const versionIds = rows.map((r) => r.versionId);
  const itemIds = rows.map((r) => r.itemId);
  const [versions, feedback] = await Promise.all([
    prisma.knowledgeBaseItemVersion.findMany({
      where: { id: { in: versionIds } },
      select: { id: true, title: true, summary: true, tags: true, bodyText: true, pageCount: true, publishedAt: true, item: { select: { id: true, type: true, categoryId: true, lastPublishedAt: true } } },
    }),
    prisma.knowledgeBaseFeedback.groupBy({ by: ["itemId", "helpful"], where: { itemId: { in: itemIds } }, _count: { _all: true } }),
  ]);
  const byVersion = new Map(versions.map((v) => [v.id, v]));
  const fb = new Map<string, { up: number; down: number }>();
  for (const f of feedback) {
    const e = fb.get(f.itemId) ?? { up: 0, down: 0 };
    if (f.helpful) e.up += f._count._all;
    else e.down += f._count._all;
    fb.set(f.itemId, e);
  }
  const pageHits = new Map<string, Array<{ pageNumber: number; text: string }>>();
  if (withPages && parsed) {
    const docVersionIds = versions.filter((v) => v.item.type === "DOCUMENT").map((v) => v.id);
    if (docVersionIds.length) {
      const hits = await prisma.$queryRaw<Array<{ versionId: string; pageNumber: number; text: string }>>`
        SELECT "versionId", "pageNumber", "text" FROM (
          SELECT p."versionId", p."pageNumber", p."text",
                 row_number() OVER (PARTITION BY p."versionId" ORDER BY GREATEST(ts_rank(p."searchVector", to_tsquery('greek', ${parsed.orQuery})), ts_rank(p."searchVector", to_tsquery('simple', ${parsed.orQuery}))) DESC, p."pageNumber") AS rn
          FROM "KnowledgeBaseDocumentPage" p
          WHERE p."versionId" = ANY(${docVersionIds}::text[])
            AND (p."searchVector" @@ to_tsquery('greek', ${parsed.orQuery}) OR p."searchVector" @@ to_tsquery('simple', ${parsed.orQuery}))
        ) ranked WHERE rn <= 3`;
      for (const h of hits) {
        const list = pageHits.get(h.versionId) ?? [];
        list.push({ pageNumber: h.pageNumber, text: h.text });
        pageHits.set(h.versionId, list);
      }
    }
  }
  const out: KbResult[] = [];
  for (const r of rows) {
    const v = byVersion.get(r.versionId);
    if (!v) continue;
    const tokens = parsed?.tokens ?? [];
    const pages = (pageHits.get(v.id) ?? []).sort((a, b) => a.pageNumber - b.pageNumber);
    let snippet: KbSnippet | null = null;
    if (tokens.length) {
      snippet = buildSnippet(v.summary ?? "", tokens) ?? buildSnippet(v.bodyText ?? "", tokens) ?? (pages[0] ? buildSnippet(pages[0].text, tokens) : null);
    }
    const f = fb.get(v.item.id);
    out.push({
      id: v.item.id,
      type: v.item.type,
      title: v.title,
      summary: v.summary,
      categoryId: v.item.categoryId,
      categoryPath: categoryPath(nodes, v.item.categoryId),
      pageCount: v.pageCount,
      updatedAt: (v.item.lastPublishedAt ?? v.publishedAt)?.toISOString() ?? null,
      tags: v.tags,
      helpful: f && f.up + f.down >= MIN_FEEDBACK_FOR_RATING ? f : null,
      snippet,
      pageHits: pages.map((p) => ({ pageNumber: p.pageNumber, snippet: buildSnippet(p.text, tokens, 80) })),
      url: `/knowledge-base/items/${v.item.id}`,
      ...(r.score !== undefined ? { score: Math.round(r.score * 100) / 100 } : {}),
      ...(r.reasons ? { reasons: r.reasons } : {}),
    });
  }
  return out;
}

// ─── Published search ────────────────────────────────────────────────────────

export type KbSearchParams = {
  q?: string | null;
  categoryId?: string | null;
  includeSubcategories?: boolean;
  type?: "DOCUMENT" | "ARTICLE" | "FAQ" | null;
  tag?: string | null;
  owningDepartmentId?: string | null;
  ticketCategoryId?: string | null;
  sort?: "relevance" | "popular" | "updated" | "title";
  page?: number;
  pageSize?: number;
};

export type KbSearchResponse = { results: KbResult[]; total: number; page: number; pageSize: number; query: string | null; usedFallback: boolean };

function mappedItemsCondition(ticketCategoryId: string, nodes: CategoryNode[], catMappings: Array<{ categoryId: string; includeSubcategories: boolean }>): Prisma.Sql {
  const catIds = new Set<string>();
  for (const m of catMappings) for (const id of m.includeSubcategories ? descendantIds(nodes, m.categoryId) : [m.categoryId]) catIds.add(id);
  const ids = [...catIds];
  return Prisma.sql`(EXISTS (SELECT 1 FROM "KnowledgeBaseItemTicketCategory" m WHERE m."itemId" = i."id" AND m."ticketCategoryId" = ${ticketCategoryId})${ids.length ? Prisma.sql` OR i."categoryId" = ANY(${ids}::text[])` : Prisma.empty})`;
}

export async function searchPublished(params: KbSearchParams): Promise<KbSearchResponse> {
  const pageSize = Math.min(Math.max(params.pageSize ?? 20, 1), 50);
  const page = Math.min(Math.max(params.page ?? 1, 1), 500);
  const parsed = params.q ? await parseQuery(params.q) : null;
  const nodes = await loadCategoryTree();

  const where: Prisma.Sql[] = [Prisma.sql`i."status" = 'PUBLISHED'`, Prisma.sql`i."archivedAt" IS NULL`];
  if (params.categoryId) {
    const ids = params.includeSubcategories === false ? [params.categoryId] : descendantIds(nodes, params.categoryId);
    where.push(Prisma.sql`i."categoryId" = ANY(${ids}::text[])`);
  }
  if (params.type) where.push(Prisma.sql`i."type" = ${params.type}::"KnowledgeBaseItemType"`);
  if (params.tag) where.push(Prisma.sql`${params.tag.slice(0, 100)} = ANY(v."tags")`);
  if (params.owningDepartmentId) where.push(Prisma.sql`i."owningDepartmentId" = ${params.owningDepartmentId}`);
  if (params.ticketCategoryId) {
    const catMappings = await prisma.knowledgeBaseCategoryTicketCategory.findMany({ where: { ticketCategoryId: params.ticketCategoryId }, select: { categoryId: true, includeSubcategories: true } });
    where.push(mappedItemsCondition(params.ticketCategoryId, nodes, catMappings));
  }

  const run = async (tsq: string | null): Promise<{ rows: Array<{ itemId: string; versionId: string }>; total: number }> => {
    const conds = [...where];
    if (tsq) conds.push(Prisma.sql`(v."searchVector" @@ to_tsquery('greek', ${tsq}) OR v."searchVector" @@ to_tsquery('simple', ${tsq}))`);
    if (tsq && parsed?.phrase) conds.push(Prisma.sql`v."searchVector" @@ phraseto_tsquery('simple', ${parsed.phrase})`);
    const whereSql = Prisma.join(conds, " AND ");
    const sort = params.sort ?? (tsq ? "relevance" : "updated");
    const rankExpr = tsq
      ? Prisma.sql`GREATEST(ts_rank_cd(v."searchVector", to_tsquery('greek', ${tsq})), ts_rank_cd(v."searchVector", to_tsquery('simple', ${tsq})))`
      : Prisma.sql`(0)::real`; // an expression, never a bare literal (a bare 0 in ORDER BY is a column position)
    const popExpr = Prisma.sql`COALESCE((SELECT SUM(u."views") FROM "KnowledgeBaseUsageDaily" u WHERE u."itemId" = i."id" AND u."day" >= (CURRENT_DATE - 90)), 0)`;
    const order =
      sort === "popular" ? Prisma.sql`${popExpr} DESC, ${rankExpr} DESC, i."id"`
      : sort === "title" ? Prisma.sql`lower(v."title") ASC, i."id"`
      : sort === "updated" ? Prisma.sql`i."lastPublishedAt" DESC NULLS LAST, i."id"`
      : Prisma.sql`${rankExpr} DESC, i."lastPublishedAt" DESC NULLS LAST, i."id"`;
    const [rows, count] = await Promise.all([
      prisma.$queryRaw<Array<{ itemId: string; versionId: string }>>`
        SELECT i."id" AS "itemId", v."id" AS "versionId"
        FROM "KnowledgeBaseItem" i JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
        WHERE ${whereSql}
        ORDER BY ${order}
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*)::bigint AS n FROM "KnowledgeBaseItem" i JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId" WHERE ${whereSql}`,
    ]);
    return { rows, total: Number(count[0]?.n ?? 0) };
  };

  let usedFallback = false;
  let res = await run(parsed ? parsed.andQuery : null);
  if (parsed && res.total === 0 && parsed.tokens.length > 1) {
    res = await run(parsed.orQuery);
    usedFallback = true;
  }
  // Typo tolerance: trigram similarity on titles/keywords, first page only.
  if (parsed && page === 1 && res.rows.length < pageSize && (await isTrigramAvailable())) {
    const conds = Prisma.join(where, " AND ");
    const seen = res.rows.map((r) => r.itemId);
    const extra = await prisma.$queryRaw<Array<{ itemId: string; versionId: string }>>`
      SELECT i."id" AS "itemId", v."id" AS "versionId"
      FROM "KnowledgeBaseItem" i JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
      WHERE ${conds} AND NOT (i."id" = ANY(${seen}::text[]))
        AND word_similarity(${parsed.normalized}, v."searchTitleNorm") >= 0.5
      ORDER BY word_similarity(${parsed.normalized}, v."searchTitleNorm") DESC, i."id"
      LIMIT ${pageSize - res.rows.length}`;
    if (extra.length) {
      res = { rows: [...res.rows, ...extra], total: res.total + extra.length };
      usedFallback = usedFallback || res.total === extra.length;
    }
  }
  const results = await decorate(res.rows, parsed, nodes, true);
  return { results, total: res.total, page, pageSize, query: params.q ?? null, usedFallback };
}

/** Page-level search inside ONE published document (viewer "search in document"). */
export async function searchWithinVersion(versionId: string, q: string): Promise<Array<{ pageNumber: number; snippet: KbSnippet | null }>> {
  const parsed = await parseQuery(q);
  if (!parsed) return [];
  const rows = await prisma.$queryRaw<Array<{ pageNumber: number; text: string }>>`
    SELECT p."pageNumber", p."text" FROM "KnowledgeBaseDocumentPage" p
    WHERE p."versionId" = ${versionId}
      AND (p."searchVector" @@ to_tsquery('greek', ${parsed.andQuery}) OR p."searchVector" @@ to_tsquery('simple', ${parsed.andQuery}))
    ORDER BY p."pageNumber" LIMIT 200`;
  return rows.map((r) => ({ pageNumber: r.pageNumber, snippet: buildSnippet(r.text, parsed.tokens, 80) }));
}

// ─── Recommendations ─────────────────────────────────────────────────────────

export type RecommendationInput = {
  departmentId?: string | null;
  ticketCategoryId?: string | null;
  title?: string | null;
  description?: string | null;
  limit?: number;
  excludeItemIds?: string[];
};

export type RecommendationResponse = { results: KbResult[]; hasMore: boolean; basis: "category" | "text" | "category+text" | "department" | "none" };

/**
 * Deterministic ranking (docs/knowledge-base.md §Recommendation ranking):
 *   100  direct mapping to the selected Ticket Category
 *    80  category-level mapping (only when not also direct)
 *   ≤50  title/tag/keyword text relevance (A-weight rank, normalized to the best candidate)
 *   ≤25  overall text relevance incl. body/PDF (normalized)
 *    ≤5  popularity: ln(1 + views in the last 90 days), capped
 *   ±3  helpfulness, only with ≥3 votes
 * Content relevance weights each matched query term by its rarity (IDF over
 * published items), so common words cannot crowd out a specific term.
 * Ties: item id. Text-only candidates must reach ≥25% of the best overall
 * text relevance. Unrelated items are never added to fill the list.
 */
export async function recommend(input: RecommendationInput): Promise<RecommendationResponse> {
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 20);
  const nodes = await loadCategoryTree();
  const exclude = input.excludeItemIds ?? [];
  const textRaw = `${input.title ?? ""} ${input.title ?? ""} ${input.description ?? ""}`.trim();
  const parsed = textRaw ? await parseQuery(textRaw.slice(0, 2000), 16) : null;

  const direct = new Set<string>();
  const catLevel = new Set<string>();
  if (input.ticketCategoryId) {
    const [d, cm] = await Promise.all([
      prisma.knowledgeBaseItemTicketCategory.findMany({ where: { ticketCategoryId: input.ticketCategoryId, item: { status: "PUBLISHED" } }, select: { itemId: true } }),
      prisma.knowledgeBaseCategoryTicketCategory.findMany({ where: { ticketCategoryId: input.ticketCategoryId }, select: { categoryId: true, includeSubcategories: true } }),
    ]);
    d.forEach((x) => direct.add(x.itemId));
    const catIds = new Set<string>();
    for (const m of cm) for (const id of m.includeSubcategories ? descendantIds(nodes, m.categoryId) : [m.categoryId]) catIds.add(id);
    if (catIds.size) {
      const items = await prisma.knowledgeBaseItem.findMany({ where: { status: "PUBLISHED", categoryId: { in: [...catIds] } }, select: { id: true }, take: 500 });
      items.forEach((x) => catLevel.add(x.id));
    }
  }

  type Cand = { itemId: string; versionId: string; aRank: number; allRank: number; idf: number; views: number; up: number; down: number };
  const candidates = new Map<string, Cand>();
  const mappedIds = [...new Set([...direct, ...catLevel])];

  // Term rarity: ts_rank has no IDF, so common words ("need", "help") in a long
  // ticket text would otherwise outrank — and crowd out of the candidate cap —
  // documents matching the specific, rare term the user actually typed.
  const matchSql = (e: string) => Prisma.sql`(v."searchVector" @@ to_tsquery('greek', ${e}) OR v."searchVector" @@ to_tsquery('simple', ${e}))`;
  let idfSql: Prisma.Sql = Prisma.sql`0`;
  if (parsed && parsed.exprs.length) {
    const exprs = [...new Set(parsed.exprs)];
    const dfRow = await prisma.$queryRaw<Array<Record<string, bigint>>>`
      SELECT COUNT(*)::bigint AS "n", ${Prisma.join(exprs.map((e, i) => Prisma.sql`COUNT(*) FILTER (WHERE ${matchSql(e)})::bigint AS ${Prisma.raw(`"d${i}"`)}`), ", ")}
      FROM "KnowledgeBaseItem" i JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
      WHERE i."status" = 'PUBLISHED' AND i."archivedAt" IS NULL`;
    const n = Number(dfRow[0]?.n ?? 0);
    const terms = exprs
      .map((e, i) => ({ e, df: Number(dfRow[0]?.[`d${i}`] ?? 0) }))
      .filter((t) => t.df > 0)
      // BM25 IDF: terms present in a large share of items weigh little.
      .map((t) => ({ e: t.e, w: Math.log(1 + (n - t.df + 0.5) / (t.df + 0.5)) }));
    if (terms.length) idfSql = Prisma.join(terms.map((t) => Prisma.sql`(CASE WHEN ${matchSql(t.e)} THEN ${t.w}::float8 ELSE 0 END)`), " + ");
  }

  const fetchCands = async (ids: string[] | null, tsq: string | null, cap: number) => {
    const conds: Prisma.Sql[] = [Prisma.sql`i."status" = 'PUBLISHED'`, Prisma.sql`i."archivedAt" IS NULL`];
    if (ids) conds.push(Prisma.sql`i."id" = ANY(${ids}::text[])`);
    if (exclude.length) conds.push(Prisma.sql`NOT (i."id" = ANY(${exclude}::text[]))`);
    if (tsq && !ids) conds.push(Prisma.sql`(v."searchVector" @@ to_tsquery('greek', ${tsq}) OR v."searchVector" @@ to_tsquery('simple', ${tsq}))`);
    const aRank = tsq ? Prisma.sql`GREATEST(ts_rank('{0,0,0,1}', v."searchVector", to_tsquery('greek', ${tsq})), ts_rank('{0,0,0,1}', v."searchVector", to_tsquery('simple', ${tsq})))` : Prisma.sql`0`;
    const allRank = tsq ? Prisma.sql`GREATEST(ts_rank(v."searchVector", to_tsquery('greek', ${tsq})), ts_rank(v."searchVector", to_tsquery('simple', ${tsq})))` : Prisma.sql`0`;
    const idf = tsq ? idfSql : Prisma.sql`0`;
    const rows = await prisma.$queryRaw<Array<{ itemId: string; versionId: string; aRank: number; allRank: number; idf: number; views: bigint | null }>>`
      SELECT i."id" AS "itemId", v."id" AS "versionId", ${aRank}::float8 AS "aRank", ${allRank}::float8 AS "allRank", (${idf})::float8 AS "idf",
             (SELECT SUM(u."views") FROM "KnowledgeBaseUsageDaily" u WHERE u."itemId" = i."id" AND u."day" >= (CURRENT_DATE - 90))::bigint AS "views"
      FROM "KnowledgeBaseItem" i JOIN "KnowledgeBaseItemVersion" v ON v."id" = i."publishedVersionId"
      WHERE ${Prisma.join(conds, " AND ")}
      ORDER BY "idf" DESC, "allRank" DESC, i."id"
      LIMIT ${cap}`;
    for (const r of rows) {
      const prev = candidates.get(r.itemId);
      candidates.set(r.itemId, { itemId: r.itemId, versionId: r.versionId, aRank: Math.max(prev?.aRank ?? 0, Number(r.aRank)), allRank: Math.max(prev?.allRank ?? 0, Number(r.allRank)), idf: Math.max(prev?.idf ?? 0, Number(r.idf)), views: Number(r.views ?? 0), up: 0, down: 0 });
    }
  };

  if (mappedIds.length) await fetchCands(mappedIds, parsed?.orQuery ?? null, 500);
  if (parsed) await fetchCands(null, parsed.orQuery, 100);

  let basis: RecommendationResponse["basis"] = mappedIds.length && parsed ? "category+text" : mappedIds.length ? "category" : parsed ? "text" : "none";

  // Department only: popular items mapped to that Department's active Ticket Categories.
  if (!mappedIds.length && !parsed && input.departmentId) {
    const cats = await prisma.ticketCategory.findMany({ where: { departmentId: input.departmentId, isActive: true }, select: { id: true } });
    const catIds = cats.map((c) => c.id);
    if (catIds.length) {
      const [d, cm] = await Promise.all([
        prisma.knowledgeBaseItemTicketCategory.findMany({ where: { ticketCategoryId: { in: catIds } }, select: { itemId: true } }),
        prisma.knowledgeBaseCategoryTicketCategory.findMany({ where: { ticketCategoryId: { in: catIds } }, select: { categoryId: true, includeSubcategories: true } }),
      ]);
      const kbCats = new Set<string>();
      for (const m of cm) for (const id of m.includeSubcategories ? descendantIds(nodes, m.categoryId) : [m.categoryId]) kbCats.add(id);
      const fromCats = kbCats.size ? await prisma.knowledgeBaseItem.findMany({ where: { status: "PUBLISHED", categoryId: { in: [...kbCats] } }, select: { id: true }, take: 500 }) : [];
      const ids = [...new Set([...d.map((x) => x.itemId), ...fromCats.map((x) => x.id)])];
      if (ids.length) {
        await fetchCands(ids, null, 500);
        basis = "department";
      }
    }
  }
  if (!candidates.size) return { results: [], hasMore: false, basis };

  const fb = await prisma.knowledgeBaseFeedback.groupBy({ by: ["itemId", "helpful"], where: { itemId: { in: [...candidates.keys()] } }, _count: { _all: true } });
  for (const f of fb) {
    const c = candidates.get(f.itemId);
    if (!c) continue;
    if (f.helpful) c.up += f._count._all;
    else c.down += f._count._all;
  }
  const maxA = Math.max(0, ...[...candidates.values()].map((c) => c.aRank));
  const maxAll = Math.max(0, ...[...candidates.values()].map((c) => c.allRank));
  const maxIdf = Math.max(0, ...[...candidates.values()].map((c) => c.idf));
  const scored: Array<{ itemId: string; versionId: string; score: number; reasons: string[] }> = [];
  for (const c of candidates.values()) {
    const isDirect = direct.has(c.itemId);
    const isCat = !isDirect && catLevel.has(c.itemId);
    const aNorm = maxA > 0 ? c.aRank / maxA : 0;
    // Content relevance: rarity-weighted term coverage (dominant) + ts_rank density.
    const allNorm = maxIdf > 0 ? 0.8 * (c.idf / maxIdf) + 0.2 * (maxAll > 0 ? c.allRank / maxAll : 0) : maxAll > 0 ? c.allRank / maxAll : 0;
    if (!isDirect && !isCat && basis !== "department" && allNorm < 0.25) continue;
    const reasons: string[] = [];
    let score = 0;
    if (isDirect) { score += 100; reasons.push("Mapped to the selected Ticket Category"); }
    if (isCat) { score += 80; reasons.push("Knowledge Base category mapped to the selected Ticket Category"); }
    if (aNorm > 0) { score += 50 * aNorm; reasons.push("Matches title or keywords"); }
    if (allNorm > 0) { score += 25 * allNorm; if (aNorm === 0) reasons.push("Matches content"); }
    score += Math.min(5, Math.log(1 + c.views));
    const votes = c.up + c.down;
    if (votes >= MIN_FEEDBACK_FOR_RATING) score += 6 * (c.up / votes - 0.5);
    scored.push({ itemId: c.itemId, versionId: c.versionId, score, reasons });
  }
  scored.sort((a, b) => b.score - a.score || (a.itemId < b.itemId ? -1 : 1));
  const top = scored.slice(0, limit);
  const results = await decorate(top, parsed, nodes, true);
  return { results, hasMore: scored.length > limit, basis };
}
