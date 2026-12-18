import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { getManagedItem } from "@/lib/knowledge-base/read-service";
import { updateItemMetadata, KbError } from "@/lib/knowledge-base/item-service";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    const view = await getManagedItem(actor, id);
    if (!view) throw new KbError("not_found", "Knowledge Base item not found.", 404);
    return json(view);
  });
}

const schema = z.object({
  categoryId: z.string().max(40).optional(),
  owningDepartmentId: z.string().max(40).nullable().optional(),
  responsibleUserId: z.string().max(40).nullable().optional(),
  lastReviewedAt: z.coerce.date().nullable().optional(),
  nextReviewAt: z.coerce.date().nullable().optional(),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    await updateItemMetadata(actor, id, schema.parse(await req.json()));
    return json({ ok: true });
  });
}
