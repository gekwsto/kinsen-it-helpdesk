import { cn } from "@/lib/utils";

export interface WorkspaceBadgeItem {
  departmentId: string;
  department: { name: string; company?: { name: string } | null; isActive?: boolean };
}

/**
 * "Workspace" (implementation Workspaces) display for list rows — compact
 * badges, at most `max` shown with a "+N" overflow; the complete list is
 * always available (tooltip title + screen-reader text). Same-named
 * Departments are disambiguated with their Company. One cell, never extra
 * table rows.
 */
export function WorkspaceBadges({ workspaces, max = 2, className }: { workspaces: WorkspaceBadgeItem[]; max?: number; className?: string }) {
  if (!workspaces || workspaces.length === 0) return <span className="text-muted-foreground">—</span>;
  const counts = new Map<string, number>();
  for (const w of workspaces) counts.set(w.department.name.toLowerCase(), (counts.get(w.department.name.toLowerCase()) ?? 0) + 1);
  const label = (w: WorkspaceBadgeItem) =>
    `${w.department.name}${(counts.get(w.department.name.toLowerCase()) ?? 0) > 1 && w.department.company?.name ? ` · ${w.department.company.name}` : ""}${w.department.isActive === false ? " (inactive)" : ""}`;
  const all = workspaces.map(label);
  const shown = workspaces.slice(0, max);
  const hidden = workspaces.length - shown.length;
  return (
    <div className={cn("flex max-w-[16rem] flex-wrap items-center gap-1", className)} title={all.join(", ")} data-testid="workspace-badges">
      <span className="sr-only">{all.join(", ")}</span>
      {shown.map((w) => (
        <span key={w.departmentId} aria-hidden className="inline-flex max-w-[10rem] items-center rounded-full border bg-muted/40 px-2 py-0.5 text-[11px] font-medium">
          <span className="truncate">{label(w)}</span>
        </span>
      ))}
      {hidden > 0 && (
        <span aria-hidden className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-[11px] text-muted-foreground">
          +{hidden}
        </span>
      )}
    </div>
  );
}
