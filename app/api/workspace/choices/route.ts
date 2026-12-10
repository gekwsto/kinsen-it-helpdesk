import { NextRequest, NextResponse } from "next/server";
import { requireAuth, canViewAllDepartments } from "@/lib/permissions";
import { listAccessibleWorkspaceChoices } from "@/lib/services/workspace-service";
import { holdsGlobalScope } from "@/lib/services/global-scope-service";
import { isModuleWorkspacePermissionKey } from "@/lib/workspace-module";

/**
 * Powers the "Choose a department" panel (components/workspace/department-selection-panel.tsx):
 * the complete, company-aware list of workspaces the caller may switch to.
 * Same authorization as GET /api/workspace/search (listAccessibleWorkspaces'
 * rule, including the module organization-wide scope for `permissionKey`) —
 * never widens access. Selecting one still goes through the existing
 * active-workspace endpoint, which re-validates it server-side.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const permissionKey = req.nextUrl.searchParams.get("permissionKey");
    const orgWideScope =
      !canViewAllDepartments(session.user.role) &&
      isModuleWorkspacePermissionKey(permissionKey) &&
      (await holdsGlobalScope(session.user.id, session.user.role, permissionKey, session.user.customRoleId));
    const workspaces = await listAccessibleWorkspaceChoices(session.user.id, session.user.role, { orgWideScope });
    return NextResponse.json({ workspaces });
  } catch (error: any) {
    if (error?.message === "Unauthorized") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
