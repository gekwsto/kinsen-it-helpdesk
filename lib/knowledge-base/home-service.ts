import "server-only";
import { prisma } from "@/lib/prisma";
import { searchPublished, loadCategoryTree, descendantIds } from "@/lib/knowledge-base/search-service";

/** Data for /knowledge-base — published content only, identical for every signed-in user. */
export async function getKnowledgeBaseHome() {
  const [nodes, counts, popular, recent, faqs, activeCats] = await Promise.all([
    loadCategoryTree(),
    prisma.knowledgeBaseItem.groupBy({ by: ["categoryId", "type"], where: { status: "PUBLISHED" }, _count: { _all: true } }),
    searchPublished({ sort: "popular", pageSize: 6 }),
    searchPublished({ sort: "updated", pageSize: 6 }),
    searchPublished({ type: "FAQ", sort: "popular", pageSize: 6 }),
    prisma.knowledgeBaseCategory.findMany({ where: { isActive: true, parentId: null }, select: { id: true, name: true, description: true, sortOrder: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
  ]);
  const direct = new Map<string, { DOCUMENT: number; ARTICLE: number; FAQ: number }>();
  for (const c of counts) {
    const e = direct.get(c.categoryId) ?? { DOCUMENT: 0, ARTICLE: 0, FAQ: 0 };
    e[c.type] += c._count._all;
    direct.set(c.categoryId, e);
  }
  const categories = activeCats.map((c) => {
    const total = { DOCUMENT: 0, ARTICLE: 0, FAQ: 0 };
    for (const id of descendantIds(nodes, c.id)) {
      const e = direct.get(id);
      if (e) { total.DOCUMENT += e.DOCUMENT; total.ARTICLE += e.ARTICLE; total.FAQ += e.FAQ; }
    }
    return { ...c, counts: total, subcategories: nodes.filter((n) => n.parentId === c.id && n.isActive).map((n) => ({ id: n.id, name: n.name })) };
  });
  // Popular only when real usage exists — otherwise it would just repeat "recent".
  const hasUsage = await prisma.knowledgeBaseUsageDaily.findFirst({ where: { views: { gt: 0 } }, select: { itemId: true } });
  return { categories, popular: hasUsage ? popular.results : [], recent: recent.results, faqs: faqs.results, totalPublished: recent.total };
}
