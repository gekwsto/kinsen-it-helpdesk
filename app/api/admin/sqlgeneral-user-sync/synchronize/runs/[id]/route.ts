import { NextRequest, NextResponse } from "next/server";
import { getSqlGeneralUserSyncRunDetail } from "@/lib/services/sqlgeneral-user-directory-sync-service";
import { forbiddenSqlGeneralSync, requireSqlGeneralSyncAdmin, sqlGeneralSyncRouteError } from "@/lib/sqlgeneral-user-sync-route-helpers";

/** GET — one run: counts, per-user placement status (live from the queue), skipped/conflict/failed details. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    if (!(await requireSqlGeneralSyncAdmin())) return forbiddenSqlGeneralSync();
    const { id } = await params;
    const detail = await getSqlGeneralUserSyncRunDetail(id);
    if (!detail) return NextResponse.json({ code: "not_found", error: "Run not found." }, { status: 404 });
    return NextResponse.json(detail);
  } catch (error) {
    return sqlGeneralSyncRouteError(error, "api/admin/sqlgeneral-user-sync/synchronize/runs/[id]");
  }
}
