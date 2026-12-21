import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { listMappings, addItemMappings, removeItemMappings, addCategoryMappings, removeCategoryMappings } from "@/lib/knowledge-base/category-service";
import { getKbCapabilities, scopeIsEmpty } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

const id = z.string().min(1).max(40);

export async function GET(req: NextRequest) {
  return withKb(async (actor) => {
    const caps = await getKbCapabilities(actor);
    if (scopeIsEmpty(caps.manageMappings)) throw new KbError("forbidden", "You do not have permission to manage Knowledge Base mappings.", 403);
    const sp = req.nextUrl.searchParams;
    return json(await listMappings({ ticketCategoryId: sp.get("ticketCategoryId"), categoryId: sp.get("categoryId"), departmentId: sp.get("departmentId"), companyId: sp.get("companyId") }));
  });
}

const schema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("addItem"), itemIds: z.array(id).min(1).max(200), ticketCategoryIds: z.array(id).min(1).max(100) }),
  z.object({ op: z.literal("removeItem"), pairs: z.array(z.object({ itemId: id, ticketCategoryId: id })).min(1).max(1000) }),
  z.object({ op: z.literal("addCategory"), categoryIds: z.array(id).min(1).max(100), ticketCategoryIds: z.array(id).min(1).max(100), includeSubcategories: z.boolean() }),
  z.object({ op: z.literal("removeCategory"), pairs: z.array(z.object({ categoryId: id, ticketCategoryId: id })).min(1).max(1000) }),
]);

export async function POST(req: NextRequest) {
  return withKb(async (actor) => {
    const body = schema.parse(await req.json());
    if (body.op === "addItem") return json(await addItemMappings(actor, body.itemIds, body.ticketCategoryIds));
    if (body.op === "removeItem") return json(await removeItemMappings(actor, body.pairs));
    if (body.op === "addCategory") return json(await addCategoryMappings(actor, body.categoryIds, body.ticketCategoryIds, body.includeSubcategories));
    return json(await removeCategoryMappings(actor, body.pairs));
  });
}
