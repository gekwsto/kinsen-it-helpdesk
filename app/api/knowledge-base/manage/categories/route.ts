import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { createCategory } from "@/lib/knowledge-base/category-service";
import { getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

/** Full catalogue incl. inactive categories, with item counts — for any Knowledge Base manager (selectors) */
export async function GET() {
  return withKb(async (actor) => {
    const caps = await getKbCapabilities(actor);
    if (!caps.canManageAny) throw new KbError("forbidden", "You do not have access to Knowledge Base management.", 403);
    const cats = await prisma.knowledgeBaseCategory.findMany({
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, description: true, parentId: true, sortOrder: true, isActive: true, icon: true, _count: { select: { items: true, children: true } } },
    });
    return json({ categories: cats.map(({ _count, ...c }) => ({ ...c, itemCount: _count.items, childCount: _count.children })), canManage: caps.manageCategories });
  });
}

const schema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  parentId: z.string().max(40).nullable().optional(),
  sortOrder: z.number().int().min(-100000).max(100000).optional(),
  isActive: z.boolean().optional(),
  icon: z.string().max(40).nullable().optional(),
});

export async function POST(req: NextRequest) {
  return withKb(async (actor) => json(await createCategory(actor, schema.parse(await req.json())), 201));
}
