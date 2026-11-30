import { NextRequest, NextResponse } from "next/server";
import { requestSqlGeneralUserSync } from "@/lib/services/sqlgeneral-user-directory-sync-service";
import { forbiddenSqlGeneralSync, requireSqlGeneralSyncAdmin, sqlGeneralSyncRouteError } from "@/lib/sqlgeneral-user-sync-route-helpers";

/**
 * POST /api/admin/sqlgeneral-user-sync/synchronize/apply { confirm: true }
 * Persists a durable Synchronize Users job and returns 202 + runId WITHOUT
 * doing the bulk work: the existing SQLGeneral worker route (cron / sidecar)
 * plans and applies it in bounded, resumable batches, and the existing
 * placement worker places the queued users. Progress: GET .../runs/[id].
 * 409 when SQLGENERAL_SYNC_ENABLED is off or a run is already in progress.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await requireSqlGeneralSyncAdmin();
    if (!session) return forbiddenSqlGeneralSync();
    const body = await req.json().catch(() => null);
    if (body?.confirm !== true) return NextResponse.json({ code: "confirmation_required", error: "Apply requires explicit confirmation ({ confirm: true })." }, { status: 400 });
    const result = await requestSqlGeneralUserSync(session.user.id);
    if (!result.ok) {
      return NextResponse.json({ code: result.code, error: result.reason, ...(result.code === "sync_already_running" ? { runId: result.runId } : {}) }, { status: 409 });
    }
    return NextResponse.json({ runId: result.runId, status: "RUNNING", phase: "queued" }, { status: 202 });
  } catch (error) {
    return sqlGeneralSyncRouteError(error, "api/admin/sqlgeneral-user-sync/synchronize/apply");
  }
}
