import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";

/** Active category tree with PUBLISHED item counts (direct + including descendants). */
export async function GET() {
  return withKb(async () => {
    const [cats, counts] = await Promise.all([
      prisma.knowledgeBaseCategory.findMany({ where: { isActive: true }, select: { id: true, name: true, description: true, parentId: true, sortOrder: true, icon: true }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
      prisma.knowledgeBaseItem.groupBy({ by: ["categoryId", "type"], where: { status: "PUBLISHED" }, _count: { _all: true } }),
    ]);
    const direct = new Map<string, Record<string, number>>();
    for (const c of counts) {
      const e = direct.get(c.categoryId) ?? { DOCUMENT: 0, ARTICLE: 0, FAQ: 0 };
      e[c.type] = c._count._all;
      direct.set(c.categoryId, e);
    }
    return json({ categories: cats.map((c) => ({ ...c, counts: direct.get(c.id) ?? { DOCUMENT: 0, ARTICLE: 0, FAQ: 0 } })) });
  });
}
