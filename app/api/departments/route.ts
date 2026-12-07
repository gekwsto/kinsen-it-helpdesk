import { NextRequest, NextResponse } from "next/server";
import { getCreatableDepartmentOptions } from "@/lib/services/department-scope-service";
import { listActiveDepartmentPickerOptions } from "@/lib/services/department-service";
import { prisma } from "@/lib/prisma";
import { requireAuth } from "@/lib/permissions";
import { unauthorizedResponse, internalErrorResponse } from "@/lib/api-errors";

/**
 * Plain, lightweight "pick a Department" list — any authenticated user, no
 * special permission required (merely appearing in this picker list grants
 * nothing; actual selection is independently re-validated server-side
 * wherever it's submitted — see resolveProjectAudienceOrganizationalIds).
 * Active departments only, matching the one existing precedent for this
 * exact kind of picker (GET /api/users for Owner(s)/Audience — "any active
 * user in the system").
 *
 * Added for the Project Audience "Departments" selection group
 * (components/projects/project-form.tsx / the standalone edit page) — the
 * app previously had no plain, non-admin-gated department list endpoint at
 * all (only /api/admin/departments, which requires department management
 * permission, and /api/departments/[id]/* sub-resources scoped to one
 * already-known department).
 */
const CREATE_PERMISSIONS = new Set(["activity.create", "project.create"]);

/**
 * `?permission=activity.create|project.create` (Multi-Workspace "Implemented
 * by" pickers): only the Departments where the caller holds that permission
 * (getCreatableDepartmentOptions; ADMIN/Director: all active). A picker
 * aid only — every create/edit re-authorizes per Workspace server-side.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const permission = req.nextUrl.searchParams.get("permission");
    if (permission && CREATE_PERMISSIONS.has(permission)) {
      // {id, name, companyName} — companyName lets the shared pickers disambiguate same-named Departments.
      return NextResponse.json(await getCreatableDepartmentOptions(session.user.id, session.user.role, permission));
    }
    // Every active Department of every Company, with its Company name
    // ({ id, name, companyName }) — also the "Implemented by" candidates of
    // the inline Project dialog (implementation needs no project.create).
    return NextResponse.json(await listActiveDepartmentPickerOptions());
  } catch (error: any) {
    if (error.message === "Unauthorized") return unauthorizedResponse();
    return internalErrorResponse();
  }
}
