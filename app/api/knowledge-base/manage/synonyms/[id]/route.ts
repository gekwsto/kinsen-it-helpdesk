import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { upsertSynonym, deleteSynonym } from "@/lib/knowledge-base/category-service";

const schema = z.object({ term: z.string().min(1).max(80), synonyms: z.array(z.string().max(80)).max(30) });

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    return json(await upsertSynonym(actor, { id, ...schema.parse(await req.json()) }));
  });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    await deleteSynonym(actor, id);
    return json({ ok: true });
  });
}
