import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { updateCategory, deleteCategory } from "@/lib/knowledge-base/category-service";

const schema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  parentId: z.string().max(40).nullable().optional(),
  sortOrder: z.number().int().min(-100000).max(100000).optional(),
  isActive: z.boolean().optional(),
  icon: z.string().max(40).nullable().optional(),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    return json(await updateCategory(actor, id, schema.parse(await req.json())));
  });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    await deleteCategory(actor, id);
    return json({ ok: true });
  });
}
