"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Loader2, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { WorkspaceCombobox } from "@/components/projects/workspace-combobox";

type Kind = "projectBelongsTo" | "projectImplementedBy" | "activityBelongsTo" | "activityImplementedBy";
const KINDS: { key: Kind; label: string; permission: string; permissionName: string }[] = [
  { key: "projectBelongsTo", label: "Projects · Belongs To", permission: "project.view.belongsTo", permissionName: "View Projects by Owning Department" },
  { key: "projectImplementedBy", label: "Projects · Implemented By", permission: "project.view.implementedBy", permissionName: "View Projects by Implementing Department" },
  { key: "activityBelongsTo", label: "Activities · Belongs To", permission: "activity.view.belongsTo", permissionName: "View Activities by Owning Department" },
  { key: "activityImplementedBy", label: "Activities · Implemented By", permission: "activity.view.implementedBy", permissionName: "View Activities by Implementing Department" },
];

type Flags = Record<Kind, boolean>;
interface GrantRow extends Flags { departmentId: string; departmentName: string; companyName: string | null; departmentActive: boolean; effective?: Flags }
interface DeptOption { id: string; name: string; companyName: string | null; isActive: boolean }
interface State {
  user: { id: string; isActive: boolean };
  version: string;
  grants: GrantRow[];
  permissions: Flags;
  modules: { ganttView: boolean; resourcePlanningView: boolean };
  departments: DeptOption[];
}

const NONE: Flags = { projectBelongsTo: false, projectImplementedBy: false, activityBelongsTo: false, activityImplementedBy: false };
const sameRows = (a: GrantRow[], b: GrantRow[]) =>
  JSON.stringify(a.map((r) => [r.departmentId, ...KINDS.map((k) => r[k.key])]).sort()) === JSON.stringify(b.map((r) => [r.departmentId, ...KINDS.map((k) => r[k.key])]).sort());

/**
 * User Management → Project Management Access: per-user, READ-ONLY
 * Department visibility grants (lib/services/pm-visibility-service.ts).
 * Loads and saves through /api/admin/users/[id]/project-management-access,
 * independently of the Edit User form's own Save — only rendered for
 * operators who may manage these grants (server re-checks).
 */
export function ProjectManagementAccess({ userId }: { userId: string }) {
  const [state, setState] = useState<State | null>(null);
  const [rows, setRows] = useState<GrantRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState("");

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch(`/api/admin/users/${userId}/project-management-access`, { cache: "no-store" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Failed to load Project Management access.");
      setState(body);
      setRows(body.grants);
    } catch (e: any) {
      setLoadError(e.message ?? "Failed to load Project Management access.");
    }
  }, [userId]);
  useEffect(() => { void load(); }, [load]);

  const dirty = !!state && !sameRows(rows, state.grants);
  const deptOptions = useMemo(() => {
    const used = new Set(rows.map((r) => r.departmentId));
    return (state?.departments ?? [])
      .filter((d) => !used.has(d.id))
      .map((d) => ({ id: d.id, name: `${d.name}${d.companyName ? ` · ${d.companyName}` : ""}${d.isActive ? "" : " (inactive)"}`, companyName: d.companyName }));
  }, [state, rows]);

  const addDepartment = (id: string) => {
    const d = state?.departments.find((x) => x.id === id);
    if (!d) return;
    if (!d.isActive) { toast.error(`"${d.name}" is inactive and can't be newly granted.`); return; }
    setRows((prev) => (prev.some((r) => r.departmentId === id) ? prev : [...prev, { departmentId: d.id, departmentName: d.name, companyName: d.companyName, departmentActive: d.isActive, ...NONE }]));
    setAdding("");
  };
  const toggle = (departmentId: string, key: Kind, value: boolean) => setRows((prev) => prev.map((r) => (r.departmentId === departmentId ? { ...r, [key]: value } : r)));
  const remove = (departmentId: string) => setRows((prev) => prev.filter((r) => r.departmentId !== departmentId));

  const save = async () => {
    if (!state || saving) return;
    const empty = rows.filter((r) => !KINDS.some((k) => r[k.key]));
    if (empty.length) { toast.error(`Select at least one relationship for ${empty.map((r) => r.departmentName).join(", ")}, or remove it.`); return; }
    setSaving(true);
    try {
      const res = await fetch(`/api/admin/users/${userId}/project-management-access`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version: state.version, grants: rows.map((r) => ({ departmentId: r.departmentId, ...Object.fromEntries(KINDS.map((k) => [k.key, r[k.key]])) })) }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) await load();
        throw new Error(body.error ?? "Failed to save Project Management access.");
      }
      setState(body);
      setRows(body.grants);
      toast.success("Project Management access saved");
    } catch (e: any) {
      toast.error(e.message ?? "Failed to save Project Management access.");
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive flex items-center justify-between gap-2" data-testid="pm-access-error">
        <span>{loadError}</span>
        <Button size="sm" variant="outline" onClick={() => void load()}>Retry</Button>
      </div>
    );
  }
  if (!state) {
    return <div className="flex items-center gap-2 text-xs text-muted-foreground" data-testid="pm-access-loading"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading Project Management access…</div>;
  }

  const missingPerms = KINDS.filter((k) => !state.permissions[k.key] && rows.some((r) => r[k.key]));
  return (
    <div className="space-y-3" data-testid="pm-access">
      <p className="text-xs text-muted-foreground">
        These grants provide read-only Project Management visibility in the selected Departments. They do not create Department
        memberships or grant access to Tickets, Project Requests, creation, editing or deletion. They are added to any access the
        user already has: a user meant to monitor only these Departments must not also hold broader Project or Activity permissions.
      </p>

      <div className="flex flex-wrap gap-1.5 text-[11px]" data-testid="pm-access-permissions">
        {KINDS.map((k) => (
          <span key={k.key} className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${state.permissions[k.key] ? "border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-400" : "text-muted-foreground"}`}>
            {state.permissions[k.key] ? <CheckCircle2 className="h-3 w-3" /> : <AlertTriangle className="h-3 w-3" />}
            {k.permissionName}
          </span>
        ))}
        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${state.modules.ganttView ? "border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-400" : "text-muted-foreground"}`}>Gantt: {state.modules.ganttView ? "allowed" : "no gantt.view"}</span>
        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 ${state.modules.resourcePlanningView ? "border-emerald-300 text-emerald-700 dark:border-emerald-800 dark:text-emerald-400" : "text-muted-foreground"}`}>Resource Planning: {state.modules.resourcePlanningView ? "allowed" : "no resourcePlanning.view"}</span>
      </div>
      {missingPerms.length > 0 && (
        <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-md px-2 py-1.5" data-testid="pm-access-missing-permissions">
          Some configured relationships are not effective: the user&apos;s roles lack {missingPerms.map((k) => k.permissionName).join(", ")}. Grant
          the permission through <Link href="/admin/roles" className="underline">Role Management</Link>; saving here never changes roles.
        </p>
      )}
      {!state.user.isActive && <p className="text-xs text-muted-foreground">This user is inactive — no grant is effective.</p>}

      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground rounded-md border border-dashed px-3 py-3 text-center" data-testid="pm-access-empty">No Departments configured.</p>
      ) : (
        <ul className="space-y-2" data-testid="pm-access-rows">
          {rows.map((r) => {
            const saved = state.grants.find((g) => g.departmentId === r.departmentId);
            return (
              <li key={r.departmentId} className="rounded-md border px-3 py-2 space-y-2" data-testid="pm-access-row" data-department-id={r.departmentId}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium truncate">{r.departmentName}</p>
                    <p className="text-xs text-muted-foreground truncate">
                      {r.companyName ?? "No company"}
                      {!r.departmentActive && <span className="ml-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide">Inactive — not effective</span>}
                      {!saved && <span className="ml-1.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 px-1.5 py-0.5 text-[10px] uppercase tracking-wide">Unsaved</span>}
                    </p>
                  </div>
                  <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-destructive hover:text-destructive" onClick={() => remove(r.departmentId)} aria-label={`Remove ${r.departmentName}`}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {KINDS.map((k) => {
                    const id = `pm-${r.departmentId}-${k.key}`;
                    const configured = saved?.[k.key] ?? false;
                    const effective = saved?.effective?.[k.key] ?? false;
                    return (
                      <div key={k.key} className="text-xs">
                        <label htmlFor={id} className="flex items-center gap-2 cursor-pointer">
                          <input id={id} type="checkbox" className="h-3.5 w-3.5" checked={r[k.key]} onChange={(e) => toggle(r.departmentId, k.key, e.target.checked)} data-testid={`pm-flag-${k.key}`} />
                          <span>{k.label}</span>
                        </label>
                        {configured && r[k.key] && !effective && (
                          <p className="ml-5 text-[11px] text-amber-700 dark:text-amber-400" data-testid="pm-flag-not-effective">
                            {!state.permissions[k.key] ? `Configured — requires ${k.permissionName} permission.` : "Configured — not effective (inactive Department or user)."}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="flex-1 min-w-0" data-testid="pm-access-add">
          <WorkspaceCombobox
            id="pm-access-add-department"
            workspaces={deptOptions}
            value={adding}
            onChange={(id) => { setAdding(id); addDepartment(id); }}
            placeholder="Add Department…"
            searchPlaceholder="Search departments…"
            emptyText="No other Departments"
          />
        </div>
        <Button type="button" size="sm" className="gap-1.5" onClick={save} disabled={!dirty || saving} data-testid="pm-access-save">
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
          Save Project Management Access
        </Button>
      </div>
      {dirty && <p className="text-[11px] text-blue-700 dark:text-blue-300 flex items-center gap-1" data-testid="pm-access-unsaved"><Plus className="h-3 w-3 rotate-45" /> Unsaved changes</p>}
    </div>
  );
}
