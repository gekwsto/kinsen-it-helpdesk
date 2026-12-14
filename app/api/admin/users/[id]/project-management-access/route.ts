import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth, SessionExpiredError } from "@/lib/permissions";
import { canManagePmGrants, getPmGrantState, listPmGrantDepartmentOptions, PmGrantError, replacePmGrants } from "@/lib/services/pm-grant-admin-service";

/**
 * User Management → Project Management Access (Department-scoped, READ-ONLY
 * Project Management visibility grants). GET returns the target user's
 * configured grants, effective status, held permissions and the Department
 * picker options; PUT replaces the grant set (optimistic `version`).
 * Both require canManagePmGrants (ADMIN, or global user.manage AND
 * role.manage). Never touches memberships, roles or permissions.
 */
const flags = { projectBelongsTo: z.boolean(), projectImplementedBy: z.boolean(), activityBelongsTo: z.boolean(), activityImplementedBy: z.boolean() };
const putSchema = z.object({
  version: z.string().max(64).nullable(),
  grants: z.array(z.object({ departmentId: z.string().min(1).max(64), ...flags }).strict()).max(500),
}).strict();

function authError(error: unknown) {
  if (error instanceof SessionExpiredError) return NextResponse.json({ error: "Your session has expired. Please sign in again.", code: "SESSION_EXPIRED" }, { status: 401 });
  if (error instanceof Error && error.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized", code: "unauthorized" }, { status: 401 });
  return null;
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    if (!(await canManagePmGrants(session.user))) return NextResponse.json({ error: "You don't have permission to manage Project Management access.", code: "missing_permission" }, { status: 403 });
    const state = await getPmGrantState(id);
    if (!state) return NextResponse.json({ error: "User not found", code: "user_not_found" }, { status: 404 });
    return NextResponse.json({ ...state, departments: await listPmGrantDepartmentOptions() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return authError(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const session = await requireAuth();
    if (!(await canManagePmGrants(session.user))) return NextResponse.json({ error: "You don't have permission to manage Project Management access.", code: "missing_permission" }, { status: 403 });
    const parsed = putSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Invalid Project Management access payload.", code: "validation_failed", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, { status: 400 });
    await replacePmGrants(session.user.id, id, parsed.data.grants, parsed.data.version);
    const state = await getPmGrantState(id);
    return NextResponse.json({ ...state, departments: await listPmGrantDepartmentOptions() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof PmGrantError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    return authError(error) ?? NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
