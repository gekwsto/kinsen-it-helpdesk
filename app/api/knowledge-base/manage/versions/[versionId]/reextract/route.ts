import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { reextractVersion } from "@/lib/knowledge-base/item-service";

export async function POST(_req: NextRequest, { params }: { params: Promise<{ versionId: string }> }) {
  return withKb(async (actor) => {
    const { versionId } = await params;
    return json(await reextractVersion(actor, versionId));
  });
}
