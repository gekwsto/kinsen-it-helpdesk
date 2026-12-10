"use client";

import { useEffect, useState } from "react";
import { ShieldOff } from "lucide-react";
import { DepartmentSelectionPanel, type DepartmentChoice } from "@/components/workspace/department-selection-panel";
import { useActiveWorkspace } from "@/components/workspace/active-workspace-provider";
import type { WorkspaceOption } from "@/types/department";

/** Zero accessible departments — pending setup, not a crash. */
export function NoWorkspaceState() {
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] text-center gap-4">
      <ShieldOff className="h-12 w-12 text-muted-foreground" />
      <h1 className="text-xl font-semibold">No department access yet</h1>
      <p className="text-muted-foreground text-sm max-w-sm">
        Your account isn&apos;t assigned to a department yet. Contact an administrator to get access.
      </p>
    </div>
  );
}

/**
 * 2+ accessible departments, none currently active (no cookie, no primary
 * membership) — per Phase 1's resolveActiveWorkspace contract, this is
 * exactly the state that means "ask the user to pick one," not a place to
 * silently guess. Reuses the same setActiveDepartment the topbar selector
 * uses, so the two pick-a-workspace paths stay identical.
 *
 * `departments` (the server's take-bounded initial list, id + name only) is
 * shown immediately as a fallback; the complete, company-aware list is then
 * loaded from GET /api/workspace/choices (same authorization rule, scoped to
 * the page's module permission key exactly like the topbar search) so the
 * panel can search/filter/group by company and distinguish same-named
 * departments across companies.
 */
export function ChooseWorkspaceState({ departments }: { departments: WorkspaceOption[] }) {
  const { switching, setActiveDepartment, permissionKey } = useActiveWorkspace();
  const [choices, setChoices] = useState<DepartmentChoice[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const qs = permissionKey ? `?permissionKey=${encodeURIComponent(permissionKey)}` : "";
    fetch(`/api/workspace/choices${qs}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error("Failed to load departments"))))
      .then((data) => {
        if (!cancelled) setChoices(Array.isArray(data.workspaces) ? data.workspaces : []);
      })
      .catch(() => {
        // Fallback: the server-provided initial list (no company data) —
        // still fully usable, never a dead end.
        if (!cancelled) setChoices(departments.map((d) => ({ id: d.id, name: d.name, companyId: null, companyName: null })));
      });
    return () => {
      cancelled = true;
    };
  }, [permissionKey, departments]);

  return (
    <DepartmentSelectionPanel
      choices={choices ?? []}
      loading={choices === null}
      busy={switching}
      onContinue={(id) => void setActiveDepartment(id)}
    />
  );
}
