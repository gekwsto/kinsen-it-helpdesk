import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { archiveItem, restoreItem } from "@/lib/knowledge-base/item-service";

const schema = z.object({ action: z.enum(["archive", "restore"]), reason: z.string().max(1000).nullable().optional() });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    const body = schema.parse(await req.json());
    if (body.action === "archive") await archiveItem(actor, id, body.reason ?? null);
    else await restoreItem(actor, id);
    return json({ ok: true });
  });
}
