import { NextResponse } from "next/server";
import { listSqlGeneralUserSyncRuns } from "@/lib/services/sqlgeneral-user-directory-sync-service";
import { forbiddenSqlGeneralSync, requireSqlGeneralSyncAdmin, sqlGeneralSyncRouteError } from "@/lib/sqlgeneral-user-sync-route-helpers";

/** GET — "Synchronize Users" run history, each with its live placement status (queued / processing / placed / failed). */
export async function GET() {
  try {
    if (!(await requireSqlGeneralSyncAdmin())) return forbiddenSqlGeneralSync();
    return NextResponse.json(await listSqlGeneralUserSyncRuns());
  } catch (error) {
    return sqlGeneralSyncRouteError(error, "api/admin/sqlgeneral-user-sync/synchronize/runs");
  }
}
