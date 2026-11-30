import { NextResponse } from "next/server";
import { Role } from "@prisma/client";
import { requireAuth } from "@/lib/permissions";
import { ProjectParentError } from "@/lib/services/project-parent-service";

/** ADMIN-only gate for /api/admin/project-parents/... — null when the caller is signed in but not ADMIN. */
export async function requireProjectParentAdmin() {
  const session = await requireAuth();
  return session.user.role === Role.ADMIN ? session : null;
}

export const forbiddenProjectParentAdmin = () =>
  NextResponse.json({ code: "forbidden", error: "Only administrators can manage Project Parents." }, { status: 403 });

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
