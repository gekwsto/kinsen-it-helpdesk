import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { submitForReview, returnForChanges, publishVersion, discardVersion } from "@/lib/knowledge-base/item-service";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("submit") }),
  z.object({ action: z.literal("return"), note: z.string().max(4000).nullable().optional() }),
  z.object({ action: z.literal("publish"), confirmReviewed: z.boolean(), note: z.string().max(4000).nullable().optional() }),
  z.object({ action: z.literal("discard") }),
]);

export async function POST(req: NextRequest, { params }: { params: Promise<{ versionId: string }> }) {
  return withKb(async (actor) => {
    const { versionId } = await params;
    const body = schema.parse(await req.json());
    if (body.action === "submit") await submitForReview(actor, versionId);
    else if (body.action === "return") await returnForChanges(actor, versionId, body.note ?? null);
    else if (body.action === "publish") await publishVersion(actor, versionId, { confirmReviewed: body.confirmReviewed, note: body.note ?? null });
    else await discardVersion(actor, versionId);
    return json({ ok: true });
  });
}
