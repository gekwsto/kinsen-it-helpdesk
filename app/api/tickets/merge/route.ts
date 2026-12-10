import { NextRequest, NextResponse } from "next/server";
import { after } from "next/server";
import { requireAuth, SessionExpiredError } from "@/lib/permissions";
import { mergeTickets, TicketMergeError } from "@/lib/services/ticket-merge-service";
import { notifyMergeCompleted } from "@/lib/services/ticket-merge-notification-service";
import { publishTicketEvent } from "@/lib/realtime/publisher";

/**
 * POST /api/tickets/merge — { parentTicketId, childTicketIds[] }.
 *
 * All validation, authorization and the atomic write live in
 * lib/services/ticket-merge-service.ts (re-checked under row locks inside
 * the transaction). Errors: 400 (payload), 403 (access/permission), 404
 * (missing ticket), 409 (ticket state / concurrent change) — each with a
 * stable `code` and, where safe, the affected `ticketNumbers`.
 *
 * Side effects run only AFTER the commit: realtime refresh of the parent,
 * children and lists, then notifications (after() — a delivery failure can
 * never turn a committed merge into an error response).
 */
export async function POST(req: NextRequest) {
  let session;
  try {
    session = await requireAuth();
  } catch (error) {
    if (error instanceof SessionExpiredError) return NextResponse.json({ error: "Your session has expired.", code: "SESSION_EXPIRED" }, { status: 401 });
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body.", code: "invalid_payload" }, { status: 400 });
  }

  try {
    const result = await mergeTickets({ userId: session.user.id, role: session.user.role, customRoleId: session.user.customRoleId }, body);

    publishTicketEvent("TICKET_UPDATED", result.parent.id, session.user.id, { merge: { childCount: result.children.length } });
    for (const child of result.children) {
      publishTicketEvent("TICKET_UPDATED", child.id, session.user.id, { merge: { merged: true } });
    }

    after(() =>
      notifyMergeCompleted({ parentId: result.parent.id, childIds: result.children.map((c) => c.id), mergedAt: result.mergedAt, actorId: session.user.id })
    );

    return NextResponse.json({
      parent: { id: result.parent.id, ticketNumber: result.parent.ticketNumber },
      children: result.children.map((c) => ({ id: c.id, ticketNumber: c.ticketNumber })),
      mergedAt: result.mergedAt.toISOString(),
    });
  } catch (error) {
    if (error instanceof TicketMergeError) {
      return NextResponse.json({ error: error.message, code: error.code, ticketNumbers: error.ticketNumbers }, { status: error.status });
    }
    console.error("[ticket-merge] unexpected error:", error);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
