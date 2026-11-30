import { NextResponse } from "next/server";
import { isSqlGeneralSyncEnabled, isSqlGeneralPrimaryPlacementEnabled } from "@/lib/sqlgeneral-api-client";
import { planSqlGeneralUserSync, toPublicRow } from "@/lib/services/sqlgeneral-user-directory-sync-service";
import { forbiddenSqlGeneralSync, requireSqlGeneralSyncAdmin, sqlGeneralSyncRouteError } from "@/lib/sqlgeneral-user-sync-route-helpers";

/**
 * POST /api/admin/sqlgeneral-user-sync/synchronize/preview — READ-ONLY plan
 * of "Synchronize Users" (never writes; not gated on SQLGENERAL_SYNC_ENABLED,
 * like the existing preview). Same planner Apply uses.
 */
export async function POST() {
  try {
    if (!(await requireSqlGeneralSyncAdmin())) return forbiddenSqlGeneralSync();
    const plan = await planSqlGeneralUserSync();
    if (!plan.ok) return NextResponse.json({ code: plan.code, error: plan.code === "sqlgeneral_unavailable" ? `SQLGeneral could not be read: ${plan.reason}` : `Microsoft Entra could not be read: ${plan.reason}` }, { status: 502 });
    return NextResponse.json({ counts: plan.counts, rows: plan.rows.map(toPublicRow), syncEnabled: isSqlGeneralSyncEnabled(), primaryPlacementEnabled: isSqlGeneralPrimaryPlacementEnabled() });
  } catch (error) {
    return sqlGeneralSyncRouteError(error, "api/admin/sqlgeneral-user-sync/synchronize/preview");
  }
}
