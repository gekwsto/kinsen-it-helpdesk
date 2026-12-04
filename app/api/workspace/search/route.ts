import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/permissions";
import { listAccessibleWorkspaces } from "@/lib/services/workspace-service";
import { canViewAllDepartments } from "@/lib/permissions";
import { holdsGlobalScope } from "@/lib/services/global-scope-service";
import { isModuleWorkspacePermissionKey } from "@/lib/workspace-module";

/**
 * Powers the workspace switcher's search box (components/workspace/workspace-selector.tsx)
 * — the workspace switcher intentionally only ever hydrates the first
 * WORKSPACE_LIST_TAKE accessible workspaces server-side (see
 * app/(main)/layout.tsx / lib/services/workspace-service.ts); anything
 * beyond that is reached through this endpoint, never by fetching everything
 * up front. Same authorization rule as the initial list — listAccessibleWorkspaces
 * scopes to every active department for a canViewAllDepartments role
 * (ADMIN/DIRECTOR), or only the caller's own active memberships otherwise —
 * this route never widens access beyond what the user could already see.
 */
export async function GET(req: NextRequest) {
  try {
    const session = await requireAuth();
    const q = req.nextUrl.searchParams.get("q") ?? "";
    // Module-aware, same rule as the switcher's current list
    // (getHeaderWorkspaces + lib/workspace-module.ts): every Department only
    // on a module page whose key the user holds organization-wide scope for;
    // memberships otherwise (Tickets and every other page).
    const permissionKey = req.nextUrl.searchParams.get("permissionKey");
    const orgWideScope =
      !canViewAllDepartments(session.user.role) &&
      isModuleWorkspacePermissionKey(permissionKey) &&
      (await holdsGlobalScope(session.user.id, session.user.role, permissionKey, session.user.customRoleId));
    const workspaces = await listAccessibleWorkspaces(session.user.id, session.user.role, { search: q, orgWideScope });
    return NextResponse.json({ workspaces });
  } catch (error: any) {
    if (error.message === "Unauthorized") {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
