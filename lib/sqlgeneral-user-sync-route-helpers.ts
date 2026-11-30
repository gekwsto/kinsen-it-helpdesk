import { NextResponse } from "next/server";
import { requireAuth, hasPermission } from "@/lib/permissions";

/** organization.sqlgeneralSync — the same permission every existing SQLGeneral admin action uses (ADMIN bypasses). */
export async function requireSqlGeneralSyncAdmin() {
  const session = await requireAuth();
  const allowed = await hasPermission(session.user.role, "organization.sqlgeneralSync", session.user.customRoleId);
  return allowed ? session : null;
}

export const forbiddenSqlGeneralSync = () =>
  NextResponse.json({ code: "forbidden", error: "You do not have permission to synchronize users from SQLGeneral." }, { status: 403 });

export function sqlGeneralSyncRouteError(error: any, label: string) {
  if (error?.message === "Unauthorized" || error?.name === "SessionExpiredError") return NextResponse.json({ code: "unauthorized", error: "Unauthorized" }, { status: 401 });
  console.error(`[${label}] failed`, error);
  return NextResponse.json({ code: "internal_error", error: "Internal error" }, { status: 500 });
}
