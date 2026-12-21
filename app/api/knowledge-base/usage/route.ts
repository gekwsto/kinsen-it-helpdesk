import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { recordUsage, recordImpressions } from "@/lib/knowledge-base/analytics-service";

/**
 * Usage events from the UI. Only item ids and an event kind are accepted —
 * never search text or Ticket content. Unknown/unpublished items are ignored.
 */
const schema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("impression"), itemIds: z.array(z.string().max(40)).max(20) }),
  z.object({ kind: z.enum(["view", "click", "replyInsert", "selfResolved"]), itemId: z.string().max(40) }),
]);

export async function POST(req: NextRequest) {
  return withKb(async (actor) => {
    const body = schema.parse(await req.json());
    if (body.kind === "impression") {
      await recordImpressions(body.itemIds);
      return json({ ok: true });
    }
    return json(await recordUsage(actor.id, body.itemId, body.kind));
  });
}
