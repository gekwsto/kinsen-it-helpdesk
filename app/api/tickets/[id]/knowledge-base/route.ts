import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { getTicketKnowledgeBasePanel, linkItemToTicket } from "@/lib/knowledge-base/ticket-integration-service";

/** Linked items + recommendations for a ticket the caller can VIEW (canViewTicket first; 404 otherwise). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    return json(await getTicketKnowledgeBasePanel(actor, id));
  });
}

const schema = z.object({ itemId: z.string().min(1).max(40) });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    await linkItemToTicket(actor, id, schema.parse(await req.json()).itemId);
    return json({ ok: true }, 201);
  });
}
