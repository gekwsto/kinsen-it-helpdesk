"use client";

import { createContext, useCallback, useContext, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { ALL_WORKSPACES_VALUE } from "@/types/department";
import type { ActiveWorkspaceContext, WorkspaceOption } from "@/types/department";
import { workspacePermissionKeyForPath } from "@/lib/workspace-module";

interface ActiveWorkspaceContextValue {
  departmentId: string | null;
  departments: WorkspaceOption[];
  isSystemAdmin: boolean;
  /** True for Role.ADMIN or Role.DIRECTOR — offers the "All Workspaces" choice. */
  canViewAllDepartments: boolean;
  /** True when "All Workspaces" is the current selection (departmentId is null in this case). */
  isAllSelected: boolean;
  /** True while a switch is in flight — selector/gate UI can disable itself to avoid double-submits. */
  switching: boolean;
  setActiveDepartment: (departmentId: string) => Promise<void>;
  /** The module key whose organization-wide workspace is shown (lib/workspace-module.ts), or null for the membership workspace — passed to /api/workspace/search. */
  permissionKey: string | null;
}

const ActiveWorkspaceContext = createContext<ActiveWorkspaceContextValue | null>(null);

interface ActiveWorkspaceProviderProps {
  /** What membership pages (Tickets, Ticket configuration, settings…) resolve — getActiveWorkspace. */
  membership: ActiveWorkspaceContext;
  /**
   * Organization-wide module scope only (getHeaderWorkspaces): the
   * every-Department context Project/Activity pages resolve for the listed
   * module keys. Null for everyone else.
   */
  orgWide: { context: ActiveWorkspaceContext; permissionKeys: string[] } | null;
  children: React.ReactNode;
}

/**
 * Hydrated from a single server-side getHeaderWorkspaces() call in
 * app/(main)/layout.tsx. Only exists so client components (the selector,
 * the workspace-gate chooser) can read/switch the active department without
 * prop-drilling — every actual data-scoping decision still happens
 * server-side, re-validated from the cookie on each request.
 *
 * Module-aware: the layout persists across client navigations, so the
 * current page's module is read from the URL (lib/workspace-module.ts — the
 * same key the page itself passes to getModuleWorkspace). On a module page
 * covered by the user's organization-wide scope it shows that every-
 * Department workspace; everywhere else (Tickets…) the membership workspace
 * the page really uses. One cookie backs both, so a selection made on a
 * Project page is preserved for Project pages while Ticket pages truthfully
 * show their own membership workspace.
 *
 * Switching updates local state optimistically (no flicker while the
 * request is in flight) then calls router.refresh() so every Server
 * Component — this layout included — re-reads the updated cookie; a failed
 * switch rolls the optimistic update back.
 */
export function ActiveWorkspaceProvider({ membership, orgWide, children }: ActiveWorkspaceProviderProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const moduleKey = workspacePermissionKeyForPath(pathname ?? "", searchParams?.get("tab"));
  const usesOrgWide = !!orgWide && !!moduleKey && orgWide.permissionKeys.includes(moduleKey);
  const base = usesOrgWide ? orgWide.context : membership;

  // Optimistic selection, tied to the exact context object it was made in:
  // a refresh (new props) or a module change (different base) drops it.
  const [optimistic, setOptimistic] = useState<{ base: ActiveWorkspaceContext; departmentId: string | null; isAllSelected: boolean } | null>(null);
  const current = optimistic && optimistic.base === base ? optimistic : base;
  const [switching, setSwitching] = useState(false);

  const setActiveDepartment = useCallback(
    async (id: string) => {
      const nextIsAllSelected = id === ALL_WORKSPACES_VALUE;
      setSwitching(true);
      setOptimistic({ base, departmentId: nextIsAllSelected ? null : id, isAllSelected: nextIsAllSelected });
      try {
        const res = await fetch("/api/workspace/active", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ departmentId: id, ...(usesOrgWide ? { permissionKey: moduleKey } : {}) }),
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new Error(body.error ?? "Failed to switch department");
        }
        router.refresh();
      } catch (error: any) {
        setOptimistic(null);
        toast.error(error.message ?? "Failed to switch department");
      } finally {
        setSwitching(false);
      }
    },
    [base, usesOrgWide, moduleKey, router]
  );

  return (
    <ActiveWorkspaceContext.Provider
      value={{
        departmentId: current.departmentId,
        departments: base.departments,
        isSystemAdmin: base.isSystemAdmin,
        canViewAllDepartments: base.canViewAllDepartments,
        isAllSelected: current.isAllSelected,
        switching,
        setActiveDepartment,
        permissionKey: usesOrgWide ? moduleKey : null,
      }}
    >
      {children}
    </ActiveWorkspaceContext.Provider>
  );
}

export function useActiveWorkspace(): ActiveWorkspaceContextValue {
  const ctx = useContext(ActiveWorkspaceContext);
  if (!ctx) throw new Error("useActiveWorkspace must be used within an ActiveWorkspaceProvider");
  return ctx;
}
