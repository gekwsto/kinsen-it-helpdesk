import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { unlinkItemFromTicket } from "@/lib/knowledge-base/ticket-integration-service";

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string; itemId: string }> }) {
  return withKb(async (actor) => {
    const { id, itemId } = await params;
    await unlinkItemFromTicket(actor, id, itemId);
    return json({ ok: true });
  });
}
