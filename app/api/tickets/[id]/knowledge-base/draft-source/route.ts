import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { getTicketDraftSource } from "@/lib/knowledge-base/ticket-integration-service";

/** Redacted, PUBLIC-message-only material the author may choose from (never internal notes, attachments or identities). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    return json(await getTicketDraftSource(actor, id));
  });
}
