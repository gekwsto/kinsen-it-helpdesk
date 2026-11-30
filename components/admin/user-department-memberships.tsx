"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { toast } from "sonner";
import { DepartmentRole, MembershipSource } from "@prisma/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDateTime } from "@/lib/utils";
import { Loader2, Plus, ShieldOff, ShieldCheck, Star, Lock, History, RotateCcw, Trash2, CheckCircle2 } from "lucide-react";
import type { MembershipState, MembershipStateDepartment } from "@/lib/services/membership/membership-service";

/** Kept for compatibility with callers that still type a user's DepartmentMembership rows. */
export interface UserMembership {
  id: string;
  departmentId: string;
  role: DepartmentRole;
  customRoleId: string | null;
  customRole: { id: string; name: string; isActive: boolean } | null;
  source: MembershipSource;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  department: { id: string; name: string; slug: string };
}

/** A department-role choice — built-in DepartmentRole enum value or `custom:<CustomRole.id>` — from GET /api/admin/department-roles/options. */
interface DeptRoleOption {
  value: string;
  label: string;
  isCustom: boolean;
  customRoleId?: string;
  isActive: boolean;
}

interface AuditEventView {
  id: string;
  createdAt: string;
  action: string;
  departmentName: string | null;
  actorType: string;
  actorName: string | null;
  source: string | null;
  reason: string;
}

const JUSTIFICATION_LABEL: Record<string, string> = {
  MANUAL: "Manual (admin)",
  PLACEMENT: "Primary placement",
  MICROSOFT_MAPPING: "Microsoft mapping",
  SQLGENERAL_HR: "SQLGeneral HR department",
  LEGACY_UNVERIFIED: "Legacy — unverified",
};
const PLACEMENT_SOURCE_LABEL: Record<string, string> = { MANUAL: "set by admin", SQLGENERAL: "SQLGeneral", MICROSOFT: "Microsoft", LEGACY: "legacy" };
const ACTOR_LABEL: Record<string, string> = {
  ADMIN: "Admin",
  MICROSOFT_LOGIN: "Microsoft login",
  MICROSOFT_DIRECTORY_SYNC: "Microsoft directory sync",
  SQLGENERAL_WORKER: "SQLGeneral sync",
  MIGRATION: "Migration",
  SYSTEM: "System",
};

const roleValueOf = (role: DepartmentRole | null | undefined, customRoleId: string | null | undefined) => (customRoleId ? `custom:${customRoleId}` : role ?? "");

interface UserDepartmentMembershipsProps {
  userId: string;
  /** Departments offered by "Add Membership" (active departments). */
  departments: { id: string; name: string; slug: string }[];
  /** Fresh state after every load / action — the parent uses `version` and `placement` for Save. */
  onStateChange?: (state: MembershipState | null) => void;
  /** Bump to force a reload (e.g. after the parent's Save got a version conflict). */
  reloadKey?: number;
}

/**
 * Membership v2 editor for one user (Edit User dialog). Always shows the
 * CURRENT server state: it loads GET /api/admin/users/{id}/membership-state on
 * open, and every action (POST /api/admin/users/{id}/memberships) sends the
 * stateVersion it was built from and replaces the local state with the
 * server's response — a concurrent change (another admin, a login, a sync)
 * is surfaced as a 409 with the fresh state, never silently overwritten.
 */
export function UserDepartmentMemberships({ userId, departments, onStateChange, reloadKey = 0 }: UserDepartmentMembershipsProps) {
  const [state, setState] = useState<MembershipState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [allDeptRoleOptions, setAllDeptRoleOptions] = useState<DeptRoleOption[]>([]);
  const assignableRoleOptions = allDeptRoleOptions.filter((o) => o.isActive);
  const [addOpen, setAddOpen] = useState(false);
  const [addDeptId, setAddDeptId] = useState("");
  const [addRoleValue, setAddRoleValue] = useState("");
  const [blockTarget, setBlockTarget] = useState<MembershipStateDepartment | null>(null);
  const [blockReason, setBlockReason] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<AuditEventView[] | null>(null);

  // The parent's callback lives in a ref so a new function identity on every
  // parent render never retriggers the load effect.
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const applyState = useCallback((next: MembershipState | null) => {
    setState(next);
    onStateChangeRef.current?.(next);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/admin/users/${userId}/membership-state`, { cache: "no-store" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Failed to load memberships");
      applyState(await res.json());
    } catch (e: any) {
      toast.error(e.message ?? "Failed to load memberships");
      applyState(null);
    } finally {
      setLoading(false);
    }
  }, [userId, applyState]);

  useEffect(() => {
    load();
    setHistory(null);
  }, [load, reloadKey]);

  useEffect(() => {
    fetch("/api/admin/department-roles/options?includeInactive=true")
      .then((r) => (r.ok ? r.json() : []))
      .then((options) => setAllDeptRoleOptions(Array.isArray(options) ? options : []))
      .catch(() => {});
  }, []);

  const loadHistory = useCallback(async () => {
    const res = await fetch(`/api/admin/users/${userId}/membership-audit?take=30`, { cache: "no-store" });
    if (res.ok) setHistory((await res.json()).events);
  }, [userId]);

  async function act(key: string, body: Record<string, unknown>, success: string) {
    if (!state) return false;
    setBusyKey(key);
    try {
      const res = await fetch(`/api/admin/users/${userId}/memberships`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, expectedVersion: state.version }),
      });
      const json = await res.json().catch(() => ({}));
      if (json.state) applyState(json.state);
      if (!res.ok) {
        if (json.code === "membership_version_conflict") toast.warning(json.error);
        else toast.error(typeof json.error === "string" ? json.error : "Membership update failed");
        return false;
      }
      toast.success(success);
      if (historyOpen) loadHistory();
      return true;
    } catch {
      toast.error("Membership update failed");
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  const roleBody = (value: string) => {
    const option = allDeptRoleOptions.find((o) => o.value === value);
    return option?.isCustom && option.customRoleId ? { customRoleId: option.customRoleId } : { role: value as DepartmentRole };
  };

  function rowRoleOptions(d: MembershipStateDepartment): DeptRoleOption[] {
    const current = currentRoleValue(d);
    if (!current || assignableRoleOptions.some((o) => o.value === current)) return assignableRoleOptions;
    const known = allDeptRoleOptions.find((o) => o.value === current);
    return [{ value: current, label: `${known?.label ?? current} (disabled)`, isCustom: current.startsWith("custom:"), isActive: false }, ...assignableRoleOptions];
  }
  const currentRoleValue = (d: MembershipStateDepartment) =>
    d.effective.isActive ? roleValueOf(d.effective.role, d.effective.customRoleId) : roleValueOf(d.row?.role, d.row?.customRoleId);

  const departmentsShown = (state?.departments ?? []).filter((d) => d.row || d.grants.length > 0 || d.isPlacement || d.suppression);
  const activeDeptIds = new Set(departmentsShown.filter((d) => d.effective.isActive).map((d) => d.departmentId));
  const availableDepartments = departments.filter((d) => !activeDeptIds.has(d.id));

  if (loading && !state) {
    return (
      <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground" data-testid="memberships-loading">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading current memberships…
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="user-department-memberships" data-version={state?.version ?? ""}>
      {state?.placementSuppressed && (
        <p className="text-xs rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          The organizational primary department ({state.placement?.departmentName}) is blocked for this user, so it gives no access. Unblock it, or change the primary department.
        </p>
      )}

      {departmentsShown.length === 0 ? (
        <p className="text-sm text-muted-foreground py-2">No department memberships yet.</p>
      ) : (
        <ul className="divide-y rounded-lg border">
          {departmentsShown.map((d) => {
            const manual = d.grants.find((g) => g.source === "MANUAL");
            const legacy = d.grants.find((g) => g.source === "LEGACY_UNVERIFIED");
            const busy = busyKey?.startsWith(d.departmentId) ?? false;
            return (
              <li key={d.departmentId} className="p-3 space-y-2" data-testid="membership-row" data-department-id={d.departmentId} data-active={d.effective.isActive}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-sm">{d.departmentName}</span>
                  {d.isPlacement && (
                    <Badge variant="outline" className="gap-1 text-[11px]">
                      <Star className="h-3 w-3" /> Primary · {PLACEMENT_SOURCE_LABEL[state!.placement!.source] ?? state!.placement!.source}
                      {state!.placement!.lockedById && <Lock className="h-3 w-3" aria-label="Locked" />}
                    </Badge>
                  )}
                  {d.suppression ? (
                    <Badge variant="destructive" className="gap-1 text-[11px]"><ShieldOff className="h-3 w-3" /> Blocked</Badge>
                  ) : d.effective.isActive ? (
                    <Badge className="text-[11px] bg-emerald-100 text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-900/30 dark:text-emerald-300">Active</Badge>
                  ) : (
                    <Badge variant="secondary" className="text-[11px]">Revoked</Badge>
                  )}
                  {!d.departmentIsActive && <Badge variant="secondary" className="text-[11px]">Department inactive</Badge>}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={currentRoleValue(d)}
                    onValueChange={(v) => act(`${d.departmentId}:role`, { action: "set_manual", departmentId: d.departmentId, ...roleBody(v) }, "Role updated (manual grant)")}
                    disabled={busy || !!d.suppression}
                  >
                    <SelectTrigger className="h-8 w-48 text-xs" aria-label={`Role in ${d.departmentName}`}><SelectValue placeholder="Role…" /></SelectTrigger>
                    <SelectContent>
                      {rowRoleOptions(d).map((o) => (
                        <SelectItem key={o.value} value={o.value} className="text-xs">{o.label}{o.isCustom ? " (Custom)" : ""}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground" data-testid="membership-justifications">
                  <span>Access from:</span>
                  {d.effective.justifications.length === 0 ? (
                    <span className="italic">nothing</span>
                  ) : (
                    d.effective.justifications.map((j) => (
                      <span key={j} className={`rounded-full border px-2 py-0.5 ${d.effective.winner === j ? "border-primary/50 text-foreground" : ""}`}>
                        {JUSTIFICATION_LABEL[j] ?? j}
                      </span>
                    ))
                  )}
                  {d.effective.legacyPinned && <span className="text-amber-700 dark:text-amber-400">· role kept from legacy access until reviewed</span>}
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {!d.effective.isActive && !d.suppression && (
                    <Button size="sm" variant="outline" className="h-7 text-xs gap-1" disabled={busy || !currentRoleValue(d)}
                      onClick={() => act(`${d.departmentId}:restore`, { action: "set_manual", departmentId: d.departmentId, ...roleBody(currentRoleValue(d)) }, `Restored ${d.departmentName}`)}>
                      <RotateCcw className="h-3.5 w-3.5" /> Restore
                    </Button>
                  )}
                  {manual && (
                    <Button size="sm" variant="outline" className="h-7 text-xs gap-1" disabled={busy}
                      onClick={() => act(`${d.departmentId}:remove`, { action: "remove_manual", departmentId: d.departmentId }, "Manual access removed")}
                      title="Removes the admin grant only; automatically justified access remains">
                      <Trash2 className="h-3.5 w-3.5" /> Remove manual access
                    </Button>
                  )}
                  {legacy && (
                    <>
                      <Button size="sm" variant="outline" className="h-7 text-xs gap-1" disabled={busy}
                        onClick={() => act(`${d.departmentId}:confirm`, { action: "confirm_legacy", departmentId: d.departmentId }, "Legacy access confirmed as a manual grant")}>
                        <CheckCircle2 className="h-3.5 w-3.5" /> Confirm legacy access
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs gap-1" disabled={busy}
                        onClick={() => act(`${d.departmentId}:rmlegacy`, { action: "remove_legacy", departmentId: d.departmentId }, "Legacy access removed")}>
                        Remove legacy access
                      </Button>
                    </>
                  )}
                  {d.suppression ? (
                    <Button size="sm" variant="outline" className="h-7 text-xs gap-1" disabled={busy}
                      onClick={() => act(`${d.departmentId}:unblock`, { action: "unblock", departmentId: d.departmentId }, `Unblocked ${d.departmentName}`)}>
                      <ShieldCheck className="h-3.5 w-3.5" /> Unblock
                    </Button>
                  ) : (
                    !d.isPlacement && (
                      <Button size="sm" variant="ghost" className="h-7 text-xs gap-1 text-destructive hover:text-destructive" disabled={busy}
                        onClick={() => { setBlockTarget(d); setBlockReason(""); }}>
                        <ShieldOff className="h-3.5 w-3.5" /> Block…
                      </Button>
                    )
                  )}
                </div>
                {d.suppression && <p className="text-[11px] text-muted-foreground">Blocked: {d.suppression.reason}</p>}
              </li>
            );
          })}
        </ul>
      )}

      {!addOpen ? (
        <Button type="button" size="sm" variant="outline" onClick={() => setAddOpen(true)} disabled={availableDepartments.length === 0 || !state}>
          <Plus className="h-3.5 w-3.5 mr-1" /> Add Membership
        </Button>
      ) : (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border p-2.5">
          <Select value={addDeptId} onValueChange={setAddDeptId}>
            <SelectTrigger className="h-8 w-40 text-xs"><SelectValue placeholder="Department…" /></SelectTrigger>
            <SelectContent>
              {availableDepartments.map((d) => (<SelectItem key={d.id} value={d.id} className="text-xs">{d.name}</SelectItem>))}
            </SelectContent>
          </Select>
          <Select value={addRoleValue} onValueChange={setAddRoleValue}>
            <SelectTrigger className="h-8 w-40 text-xs"><SelectValue placeholder="Role…" /></SelectTrigger>
            <SelectContent>
              {assignableRoleOptions.map((o) => (<SelectItem key={o.value} value={o.value} className="text-xs">{o.label}{o.isCustom ? " (Custom)" : ""}</SelectItem>))}
            </SelectContent>
          </Select>
          <Button type="button" size="sm" disabled={!!busyKey || !addDeptId || !addRoleValue}
            onClick={async () => {
              const name = departments.find((d) => d.id === addDeptId)?.name ?? "department";
              if (await act(`${addDeptId}:add`, { action: "set_manual", departmentId: addDeptId, ...roleBody(addRoleValue) }, `Added to ${name}`)) {
                setAddOpen(false); setAddDeptId(""); setAddRoleValue("");
              }
            }}>
            {busyKey?.endsWith(":add") && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />} Add
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => { setAddOpen(false); setAddDeptId(""); setAddRoleValue(""); }}>Cancel</Button>
        </div>
      )}

      <div>
        <Button type="button" size="sm" variant="ghost" className="h-7 gap-1 text-xs px-1.5"
          onClick={() => { const next = !historyOpen; setHistoryOpen(next); if (next) loadHistory(); }}>
          <History className="h-3.5 w-3.5" /> {historyOpen ? "Hide" : "Show"} membership history
        </Button>
        {historyOpen && (
          <ul className="mt-2 max-h-56 overflow-y-auto space-y-1 rounded-md border p-2 text-[11px]" data-testid="membership-history">
            {history === null ? (
              <li className="text-muted-foreground">Loading…</li>
            ) : history.length === 0 ? (
              <li className="text-muted-foreground">No membership changes recorded yet.</li>
            ) : (
              history.map((e) => (
                <li key={e.id} className="flex flex-wrap gap-x-2">
                  <span className="text-muted-foreground">{formatDateTime(e.createdAt)}</span>
                  <span className="font-medium">{e.action.replaceAll("_", " ").toLowerCase()}</span>
                  {e.departmentName && <span>{e.departmentName}</span>}
                  {e.source && <span className="text-muted-foreground">[{e.source}]</span>}
                  <span className="text-muted-foreground">by {e.actorName ?? ACTOR_LABEL[e.actorType] ?? e.actorType}</span>
                  <span className="text-muted-foreground">({e.reason})</span>
                </li>
              ))
            )}
          </ul>
        )}
      </div>

      <Dialog open={!!blockTarget} onOpenChange={(o) => { if (!o) setBlockTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Block {blockTarget?.departmentName}?</DialogTitle>
            <DialogDescription>
              The user loses access to this department and keeps it lost even when Microsoft or SQLGeneral would grant it again, until an admin unblocks it. Any manual grant here is removed.
            </DialogDescription>
          </DialogHeader>
          <Textarea value={blockReason} onChange={(e) => setBlockReason(e.target.value)} placeholder="Reason (required)" className="text-sm" aria-label="Block reason" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setBlockTarget(null)}>Cancel</Button>
            <Button variant="destructive" disabled={!blockReason.trim() || !!busyKey}
              onClick={async () => {
                if (blockTarget && (await act(`${blockTarget.departmentId}:block`, { action: "block", departmentId: blockTarget.departmentId, reason: blockReason.trim() }, `Blocked ${blockTarget.departmentName}`))) setBlockTarget(null);
              }}>
              Block access
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
