import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { setRelatedItems } from "@/lib/knowledge-base/item-service";

const schema = z.object({ itemIds: z.array(z.string().max(40)).max(30) });

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    await setRelatedItems(actor, id, schema.parse(await req.json()).itemIds);
    return json({ ok: true });
  });
}
