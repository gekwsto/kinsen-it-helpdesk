import { NextRequest, NextResponse } from "next/server";
import { ActivityStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/permissions";
import { apiError, unauthorizedResponse, forbiddenResponse, internalErrorResponse } from "@/lib/api-errors";
import { canManageGlobalLifecycleConfig, countActivitiesInStatus, getGlobalActivityStatusRows } from "@/lib/services/global-lifecycle-config";

// GLOBAL Activity status configuration (label / colour / order / enabled /
// terminal) for Projects & Activities — lib/services/global-lifecycle-config.ts.
// Authorization: a GLOBAL activityProgress.* grant (or ADMIN); Department
// memberships never grant it. A `departmentId` sent by an older client is
// ignored. Every status always has exactly one row (fixed enum): rows are
// edited or disabled, never created/deleted.

const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
function isValidRow(row: any): row is { status: ActivityStatus; label: string; color: string; sortOrder: number; isEnabled: boolean; isTerminal: boolean } {
  return (
    row && (Object.values(ActivityStatus) as string[]).includes(row.status) &&
    typeof row.label === "string" && row.label.trim().length > 0 && row.label.trim().length <= 60 &&
    typeof row.color === "string" && COLOR_RE.test(row.color) &&
    Number.isInteger(row.sortOrder) && typeof row.isEnabled === "boolean" && typeof row.isTerminal === "boolean"
  );
}
const toClient = async () => (await getGlobalActivityStatusRows()).map(({ progressPercent: _p, ...r }) => r);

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

export async function PATCH(req: NextRequest) {
  try {
    const session = await requireAuth();
    if (!(await canManageGlobalLifecycleConfig(session.user.role, session.user.customRoleId, "activityProgress.edit"))) {
      return forbiddenResponse("Only users with the global activityProgress.edit permission can change organization-wide Activity statuses.");
    }
    const { rows } = await req.json();
    if (!Array.isArray(rows) || rows.length === 0) return NextResponse.json(apiError("invalid_payload", "rows are required"), { status: 400 });
    const seen = new Set<string>();
    for (const row of rows) {
      if (!isValidRow(row)) {
        return NextResponse.json(apiError("invalid_payload", `Each row needs a valid status, a non-empty label, a valid #RRGGBB color, an integer sortOrder, and boolean isEnabled/isTerminal.${row?.status ? ` (status: ${row.status})` : ""}`), { status: 400 });
      }
      if (seen.has(row.status)) return NextResponse.json(apiError("duplicate_status", `Duplicate status in request: ${row.status}`, { field: "status" }), { status: 400 });
      seen.add(row.status);
    }
    const current = new Map((await getGlobalActivityStatusRows()).map((r) => [r.status, r]));
    for (const row of rows) {
      if (current.get(row.status)?.isEnabled && !row.isEnabled) {
        const n = await countActivitiesInStatus(row.status);
        if (n > 0) return NextResponse.json(apiError("item_in_use", `Cannot disable "${row.label}" — ${n} activit${n === 1 ? "y" : "ies"} currently ${n === 1 ? "has" : "have"} this status.`, { field: "isEnabled" }), { status: 409 });
      }
    }
    await prisma.$transaction(rows.map((row: any) => prisma.globalActivityStatusConfig.update({ where: { status: row.status }, data: { label: row.label.trim(), color: row.color, sortOrder: row.sortOrder, isEnabled: row.isEnabled, isTerminal: row.isTerminal } })));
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
