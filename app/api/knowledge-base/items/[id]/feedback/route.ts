import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { setFeedback } from "@/lib/knowledge-base/analytics-service";
import { KbError } from "@/lib/knowledge-base/item-service";

const schema = z.object({ helpful: z.boolean(), comment: z.string().max(2000).nullable().optional() });

/** One feedback per user per item; posting again updates it. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    const body = schema.parse(await req.json());
    try {
      return json(await setFeedback(actor.id, id, body.helpful, body.comment ?? null));
    } catch (err) {
      if ((err as { status?: number }).status === 404) throw new KbError("not_found", "Knowledge Base item not found.", 404);
      throw err;
    }
  });
}
