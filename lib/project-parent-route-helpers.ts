import { NextResponse } from "next/server";
import { requireAuth, hasPermission } from "@/lib/permissions";
import { ProjectParentError } from "@/lib/services/project-parent-service";

/**
 * Gate for /api/admin/project-parents/... — the dedicated, GLOBAL-only
 * projectParent.manage permission (ADMIN has it unconditionally via
 * hasPermission; any other global role / global custom role only when
 * granted in /admin/roles). Null when signed in but not permitted.
 */
export async function requireProjectParentAdmin() {
  const session = await requireAuth();
  const allowed = await hasPermission(session.user.role, "projectParent.manage", session.user.customRoleId);
  return allowed ? session : null;
}

export const forbiddenProjectParentAdmin = () =>
  NextResponse.json({ code: "forbidden", error: "You do not have permission to manage Project Parents." }, { status: 403 });

/** Maps service errors / auth errors to the shared { code, error, ...details } contract. */
export function projectParentErrorResponse(error: any, label: string) {
  if (error instanceof ProjectParentError) {
    return NextResponse.json({ code: error.code, error: error.message, message: error.message, ...error.details }, { status: error.status });
  }
  if (error?.message === "Unauthorized" || error?.name === "SessionExpiredError") {
    return NextResponse.json({ code: "unauthorized", error: "Unauthorized" }, { status: 401 });
  }
  if (error instanceof SyntaxError) return NextResponse.json({ code: "invalid_json", error: "Invalid JSON body" }, { status: 400 });
  console.error(`[${label}] failed`, error);
  return NextResponse.json({ code: "internal_error", error: "Internal error" }, { status: 500 });
}
