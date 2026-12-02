import { NextRequest, NextResponse } from "next/server";
import { ActivityStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/permissions";
import { apiError, unauthorizedResponse, forbiddenResponse, internalErrorResponse } from "@/lib/api-errors";
import { canManageGlobalLifecycleConfig, countActivitiesInStatus, getGlobalActivityStatusRows } from "@/lib/services/global-lifecycle-config";

// GLOBAL status -> progress% mapping for Activities
// (lib/services/global-lifecycle-config.ts). Authorization: GLOBAL
// activityProgress.edit (or ADMIN) only — never a Department membership.
// A `departmentId` sent by an older client is ignored.
//
// Effect on existing Activities: NONE. Their stored progress (historical
// snapshot / value set at their last status change) is never recalculated;
// a new percentage applies from an Activity's next status change.

const toClient = async () => (await getGlobalActivityStatusRows()).map((r) => ({ status: r.status, progressPercent: r.progressPercent, isEnabled: r.isEnabled, sortOrder: r.sortOrder }));

export async function GET() {
  try {
    const session = await requireAuth();
    const keys = ["activityProgress.create", "activityProgress.edit", "activityProgress.delete"] as const;
    const allowed = (await Promise.all(keys.map((k) => canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, k)))).some(Boolean);
    if (!allowed) return forbiddenResponse("Only users with a global activity configuration permission can view this.");
    return NextResponse.json({ departmentId: null, scope: "global", rows: await toClient() });
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    return internalErrorResponse();
  }
}

export async function PUT(req: NextRequest) {
  try {
    const session = await requireAuth();
    if (!(await canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, "activityProgress.edit"))) {
      return forbiddenResponse("Only users with the global activityProgress.edit permission can change organization-wide progress percentages.");
    }
    const { rows } = await req.json();
    if (!Array.isArray(rows) || rows.length === 0) return NextResponse.json(apiError("invalid_payload", "rows are required"), { status: 400 });
    const valid = Object.values(ActivityStatus) as string[];
    const seen = new Set<string>();
    for (const row of rows) {
      if (!valid.includes(row?.status)) return NextResponse.json(apiError("invalid_status", `Unknown status: ${row?.status}`, { field: "status" }), { status: 400 });
      if (seen.has(row.status)) return NextResponse.json(apiError("duplicate_status", `Duplicate status in request: ${row.status}`, { field: "status" }), { status: 400 });
      seen.add(row.status);
      if (!Number.isInteger(row.progressPercent) || row.progressPercent < 0 || row.progressPercent > 100) {
        return NextResponse.json(apiError("invalid_percentage", `${row.status} progress must be an integer between 0 and 100`, { field: "progressPercent" }), { status: 400 });
      }
      if (typeof row.isEnabled !== "boolean") return NextResponse.json(apiError("invalid_payload", `${row.status} isEnabled must be a boolean`, { field: "isEnabled" }), { status: 400 });
      if (!Number.isInteger(row.sortOrder)) return NextResponse.json(apiError("invalid_payload", `${row.status} sortOrder must be an integer`, { field: "sortOrder" }), { status: 400 });
    }
    const current = new Map((await getGlobalActivityStatusRows()).map((r) => [r.status, r]));
    for (const row of rows) {
      if (current.get(row.status)?.isEnabled && !row.isEnabled) {
        const n = await countActivitiesInStatus(row.status);
        if (n > 0) return NextResponse.json(apiError("item_in_use", `Cannot disable "${row.status}" — ${n} activit${n === 1 ? "y" : "ies"} currently ${n === 1 ? "has" : "have"} this status.`, { field: "isEnabled" }), { status: 409 });
      }
    }
    await prisma.$transaction(rows.map((row: any) => prisma.globalActivityStatusConfig.update({ where: { status: row.status }, data: { progressPercent: row.progressPercent, isEnabled: row.isEnabled, sortOrder: row.sortOrder } })));
    return NextResponse.json({ departmentId: null, scope: "global", rows: await toClient() });
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    return internalErrorResponse();
  }
}

const notApplicable = () =>
  NextResponse.json(apiError("not_applicable", "The global configuration always has exactly one row per Activity status — edit or disable a status instead."), { status: 405 });
export async function POST() { return notApplicable(); }
export async function DELETE() { return notApplicable(); }
