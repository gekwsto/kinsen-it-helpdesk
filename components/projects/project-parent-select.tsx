"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Label } from "@/components/ui/label";
import { WorkspaceCombobox, type WorkspaceComboboxOption } from "@/components/projects/workspace-combobox";

/** Sentinel option id for "No Project Parent" (never sent to the server). */
export const NO_PROJECT_PARENT = "__no_project_parent__";

type ParentOption = { id: string; name: string };

async function fetchParentOptions(search?: string): Promise<ParentOption[]> {
  const q = search?.trim();
  const res = await fetch(`/api/project-parents${q ? `?search=${encodeURIComponent(q)}` : ""}`);
  if (!res.ok) return [];
  const rows: { id: string; name: string }[] = await res.json();
  return rows.map((r) => ({ id: r.id, name: r.name }));
}

/**
 * "Project Parent (Optional)" for the two Project creation flows. Rendered
 * only when the caller has already decided the user may associate a Parent
 * (so its options are never fetched otherwise). Lists Parent names only —
 * the same identity-only GET /api/project-parents the Project Details
 * picker uses; the creation route re-checks authorization and existence.
 */
export function ProjectParentSelect({ value, onChange }: { value: string | null; onChange: (parentId: string | null) => void }) {
  const [options, setOptions] = useState<ParentOption[]>([]);
  useEffect(() => {
    let cancelled = false;
    fetchParentOptions()
      .then((rows) => {
        if (!cancelled) setOptions(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const noneOption: WorkspaceComboboxOption = { id: NO_PROJECT_PARENT, name: "No Project Parent" };
  const workspaces = useMemo(() => [noneOption, ...options], [options]); // eslint-disable-line react-hooks/exhaustive-deps
  const remoteSearch = useCallback(async (q: string) => fetchParentOptions(q), []);

  return (
    <div className="space-y-2" data-testid="project-parent-create-field">
      <Label htmlFor="project-parent">
        Project Parent <span className="text-muted-foreground font-normal">(Optional)</span>
      </Label>
      <WorkspaceCombobox
        id="project-parent"
        workspaces={workspaces}
        value={value ?? NO_PROJECT_PARENT}
        onChange={(id) => onChange(id === NO_PROJECT_PARENT ? null : id)}
        remoteSearch={remoteSearch}
        placeholder="No Project Parent"
        searchPlaceholder="Search Project Parents…"
        emptyText="No Project Parents available."
        noMatchText="No Project Parents match your search."
        aria-describedby="project-parent-help"
      />
      <p id="project-parent-help" className="text-xs text-muted-foreground">
        Optional — groups this Project under an existing Project Parent. It grants no access to other Projects under it.
      </p>
    </div>
  );
}
