"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { DepartmentRole } from "@prisma/client";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { getInitials } from "@/lib/utils";
import { Search, Plus, Loader2, UserX, UserCheck } from "lucide-react";
import {
  MEMBERSHIP_SOURCE_LABELS,
  MEMBERSHIP_SOURCE_COLORS,
} from "@/components/admin/department-role-info";

interface Membership {
  id: string;
  userId: string;
  role: DepartmentRole;
  customRoleId: string | null;
  customRole: { id: string; key: string; name: string; isActive: boolean } | null;
  source: "MANUAL" | "MICROSOFT_DEPARTMENT" | "MICROSOFT_GROUP" | "MICROSOFT_APP_ROLE";
  isPrimary: boolean;
  isActive: boolean;
  user: { id: string; name: string | null; email: string; image: string | null };
}

interface RoleOption {
  value: string;
  label: string;
  description?: string;
  isCustom: boolean;
  customRoleId?: string;
  isActive: boolean;
}

/** value like "AGENT_ASSIGNEE" or "custom:<id>" for a membership row, matching RoleOption.value. */
function membershipRoleValue(m: Pick<Membership, "role" | "customRoleId">): string {
  return m.customRoleId ? `custom:${m.customRoleId}` : m.role;
}

interface SearchUser {
  id: string;
  name: string | null;
  email: string;
  image?: string | null;
}

interface DepartmentMembersManagementProps {
  departmentId: string;
  departmentName: string;
  memberships: Membership[];
  /** All default true — preserves today's Admin behavior when omitted. A caller with only some of the three (e.g. a Department Manager with assign/unassign but not full manageMembers) gets a correspondingly narrower UI, not a page that renders then 403s on every action. */
  canAssign?: boolean;
  canUnassign?: boolean;
  canChangeRole?: boolean;
}

export function DepartmentMembersManagement({
  departmentId,
  departmentName,
  memberships: initialMemberships,
  canAssign = true,
  canUnassign = true,
  canChangeRole = true,
}: DepartmentMembersManagementProps) {
  const router = useRouter();
  const [memberships, setMemberships] = useState(initialMemberships);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [addOpen, setAddOpen] = useState(false);
  const [userQuery, setUserQuery] = useState("");
  const [userResults, setUserResults] = useState<SearchUser[]>([]);
  const [searching, setSearching] = useState(false);
  const [selectedUser, setSelectedUser] = useState<SearchUser | null>(null);
  // Fetched WITH disabled roles included so an existing membership already
  // on a since-disabled role still displays/behaves correctly (see
  // membershipRoleOptions below) — `assignableRoleOptions` (active only) is
  // what's actually offered for Add Member / a brand-new role choice,
  // unchanged from before this existed.
  const [allRoleOptions, setAllRoleOptions] = useState<RoleOption[]>([]);
  const roleOptions = allRoleOptions.filter((o) => o.isActive);
  const [selectedRoleValue, setSelectedRoleValue] = useState<string>(DepartmentRole.REQUESTER);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    fetch("/api/admin/department-roles/options?includeInactive=true")
      .then((r) => (r.ok ? r.json() : []))
      .then((options) => setAllRoleOptions(Array.isArray(options) ? options : []))
      .catch(() => {});
  }, []);

  /** Same reasoning as user-department-memberships.tsx's identically-named helper: the assignable list, plus a synthetic "current (disabled)" entry only when this row's actual role isn't in that list. */
  function membershipRoleOptions(m: Membership): RoleOption[] {
    const currentValue = membershipRoleValue(m);
    if (roleOptions.some((o) => o.value === currentValue)) return roleOptions;
    const known = allRoleOptions.find((o) => o.value === currentValue);
    const currentLabel = m.customRoleId ? (m.customRole?.name ?? known?.label ?? "Unknown role") : (known?.label ?? m.role);
    return [
      { value: currentValue, label: `${currentLabel} (disabled)`, isCustom: !!m.customRoleId, customRoleId: m.customRoleId ?? undefined, isActive: false },
      ...roleOptions,
    ];
  }

  useEffect(() => {
    if (!userQuery.trim() || selectedUser) {
      setUserResults([]);
      return;
    }
    const handle = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/admin/users?search=${encodeURIComponent(userQuery)}`);
        const data = await res.json();
        setUserResults(Array.isArray(data) ? data.slice(0, 8) : []);
      } catch {
        setUserResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
    return () => clearTimeout(handle);
  }, [userQuery, selectedUser]);

  const resetAdd = () => {
    setUserQuery("");
    setUserResults([]);
    setSelectedUser(null);
    setSelectedRoleValue(DepartmentRole.REQUESTER);
  };

  /**
   * Builds the POST body for either a built-in role or a custom department
   * role, from a RoleOption.value. Looks up against the FULL list
   * (allRoleOptions, active + inactive) rather than just the assignable
   * subset — this function also has to correctly resolve a REACTIVATE call
   * (membershipRoleValue of a membership whose role may since have been
   * disabled), not only a brand-new pick from the (active-only) dropdown.
   * What's actually offered as a NEW selectable choice is restricted by the
   * dropdown's own options list, not by this lookup.
   */
  const roleBody = (value: string): { role: DepartmentRole } | { customRoleId: string } => {
    const option = allRoleOptions.find((o) => o.value === value);
    if (option?.isCustom && option.customRoleId) return { customRoleId: option.customRoleId };
    return { role: value as DepartmentRole };
  };

  const refreshMemberships = useCallback(async () => {
    try {
      const res = await fetch(`/api/admin/departments/${departmentId}/members`);
      if (!res.ok) return;
      setMemberships(await res.json());
    } catch {
      // keep whatever we had — a background refresh failing isn't worth surfacing
    }
  }, [departmentId]);

  const handleAdd = async () => {
    if (!selectedUser) return;
    setAdding(true);
    try {
      const res = await fetch(`/api/admin/departments/${departmentId}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: selectedUser.id, ...roleBody(selectedRoleValue) }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to add member");
      }
      toast.success(`${selectedUser.name ?? selectedUser.email} added to ${departmentName}`);
      setAddOpen(false);
      resetAdd();
      await refreshMemberships();
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to add member");
    } finally {
      setAdding(false);
    }
  };

  const handleChangeRole = async (membership: Membership, roleValue: string) => {
    setBusyId(membership.id);
    try {
      const res = await fetch(`/api/admin/departments/${departmentId}/members`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: membership.userId, ...roleBody(roleValue) }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to change role");
      }
      await refreshMemberships();
      toast.success("Role updated");
    } catch (error: any) {
      toast.error(error.message ?? "Failed to change role");
    } finally {
      setBusyId(null);
    }
  };

  /**
   * Membership v2 revoke: removes the admin's MANUAL grant. If the access is
   * (also) granted automatically — Microsoft mapping / SQLGeneral HR / legacy —
   * removing the manual grant doesn't end it, so the server answers
   * `revoke_mode_required` (409) and the admin is asked whether to BLOCK the
   * department (persistent: survives later syncs, until unblocked).
   */
  const handleRevoke = async (membership: Membership) => {
    setBusyId(membership.id);
    try {
      const url = `/api/admin/departments/${departmentId}/members/${membership.id}`;
      let res = await fetch(url, { method: "DELETE" });
      if (res.status === 409) {
        const err = await res.json();
        if (err.code !== "revoke_mode_required") throw new Error(err.error ?? "Failed to revoke membership");
        const reason = window.prompt(
          "This access is granted automatically (Microsoft / SQLGeneral / legacy), not by a manual grant. " +
            "Block this department for the user? Blocked access stays blocked after future syncs until an admin unblocks it.\n\nReason:"
        );
        if (!reason?.trim()) return;
        res = await fetch(`${url}?mode=block&reason=${encodeURIComponent(reason.trim())}`, { method: "DELETE" });
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error ?? "Failed to revoke membership");
      }
      if (res.status === 200) {
        const info = await res.json().catch(() => ({}));
        if (info.stillActive) {
          toast.info("Manual access removed. The user still has access here through an automatic grant — use Revoke again to block it.");
          await refreshMemberships();
          return;
        }
      }
      setMemberships((prev) => prev.map((m) => (m.id === membership.id ? { ...m, isActive: false } : m)));
      toast.success("Membership revoked");
    } catch (error: any) {
      toast.error(error.message ?? "Failed to revoke membership");
    } finally {
      setBusyId(null);
    }
  };

  const handleReactivate = async (membership: Membership) => {
    // Reactivating via the admin UI is a deliberate action, so it goes
    // through the same grant endpoint (source becomes MANUAL) — matches
    // grantManualMembership's existing semantics, no separate endpoint.
    await handleChangeRole(membership, membershipRoleValue(membership));
    setMemberships((prev) => prev.map((m) => (m.id === membership.id ? { ...m, isActive: true, source: "MANUAL" } : m)));
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{memberships.length} membership{memberships.length !== 1 ? "s" : ""}</p>
        {canAssign && (
          <Button onClick={() => setAddOpen(true)} size="sm">
            <Plus className="h-4 w-4 mr-1.5" />
            Add Member
          </Button>
        )}
      </div>

      <div className="rounded-lg border overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/50">
              <TableHead>User</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Source</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-32"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {memberships.map((m) => (
              <TableRow key={m.id} className={!m.isActive ? "opacity-60" : undefined}>
                <TableCell>
                  <div className="flex items-center gap-3">
                    <Avatar className="h-8 w-8">
                      <AvatarImage src={m.user.image ?? undefined} />
                      <AvatarFallback className="text-xs">{getInitials(m.user.name)}</AvatarFallback>
                    </Avatar>
                    <div>
                      <p className="text-sm font-medium">{m.user.name ?? "—"}</p>
                      <p className="text-xs text-muted-foreground">{m.user.email}</p>
                    </div>
                  </div>
                </TableCell>
                <TableCell>
                  {canChangeRole ? (
                    <Select
                      value={membershipRoleValue(m)}
                      onValueChange={(v) => handleChangeRole(m, v)}
                      disabled={busyId === m.id || !m.isActive}
                    >
                      <SelectTrigger className="h-8 w-44 text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {membershipRoleOptions(m).map((option) => (
                          <SelectItem key={option.value} value={option.value} className="text-xs">
                            {option.label}{option.isCustom && option.isActive ? " (Custom)" : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {m.customRoleId ? (m.customRole?.name ?? "Unknown role") : (allRoleOptions.find((o) => o.value === membershipRoleValue(m))?.label ?? m.role)}
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  <span className={`text-xs font-medium px-2 py-0.5 rounded-full border ${MEMBERSHIP_SOURCE_COLORS[m.source]}`}>
                    {MEMBERSHIP_SOURCE_LABELS[m.source]}
                  </span>
                </TableCell>
                <TableCell>
                  {m.isActive ? (
                    <span className="flex items-center gap-1 text-xs text-green-700">
                      <UserCheck className="h-3.5 w-3.5" /> Active
                    </span>
                  ) : (
                    <span className="flex items-center gap-1 text-xs text-red-600">
                      <UserX className="h-3.5 w-3.5" /> Revoked
                    </span>
                  )}
                </TableCell>
                <TableCell>
                  {busyId === m.id ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                  ) : m.isActive ? (
                    canUnassign && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-orange-500 hover:text-orange-600 hover:bg-orange-50"
                        onClick={() => handleRevoke(m)}
                      >
                        Revoke
                      </Button>
                    )
                  ) : (
                    canAssign && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-green-600 hover:text-green-700 hover:bg-green-50"
                        onClick={() => handleReactivate(m)}
                      >
                        Reactivate
                      </Button>
                    )
                  )}
                </TableCell>
              </TableRow>
            ))}
            {memberships.length === 0 && (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-sm text-muted-foreground py-8">
                  No members yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>

      <Dialog open={addOpen} onOpenChange={(open) => { setAddOpen(open); if (!open) resetAdd(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Add member to {departmentName}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>User</Label>
              {selectedUser ? (
                <div className="flex items-center justify-between rounded-lg border p-2.5">
                  <div className="flex items-center gap-2.5">
                    <Avatar className="h-7 w-7">
                      <AvatarImage src={selectedUser.image ?? undefined} />
                      <AvatarFallback className="text-xs">{getInitials(selectedUser.name)}</AvatarFallback>
                    </Avatar>
                    <div>
                      <p className="text-sm font-medium">{selectedUser.name ?? "—"}</p>
                      <p className="text-xs text-muted-foreground">{selectedUser.email}</p>
                    </div>
                  </div>
                  <Button size="sm" variant="ghost" onClick={() => setSelectedUser(null)}>
                    Change
                  </Button>
                </div>
              ) : (
                <div className="relative">
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                  <Input
                    placeholder="Search by name or email..."
                    value={userQuery}
                    onChange={(e) => setUserQuery(e.target.value)}
                    className="pl-9"
                  />
                  {(searching || userResults.length > 0) && (
                    <div className="mt-1.5 rounded-lg border bg-popover shadow-sm max-h-56 overflow-y-auto">
                      {searching ? (
                        <div className="p-3 text-center">
                          <Loader2 className="h-4 w-4 animate-spin mx-auto text-muted-foreground" />
                        </div>
                      ) : (
                        userResults.map((u) => (
                          <button
                            key={u.id}
                            type="button"
                            onClick={() => { setSelectedUser(u); setUserResults([]); }}
                            className="w-full flex items-center gap-2.5 p-2.5 text-left hover:bg-muted/50 transition-colors"
                          >
                            <Avatar className="h-7 w-7">
                              <AvatarImage src={u.image ?? undefined} />
                              <AvatarFallback className="text-xs">{getInitials(u.name)}</AvatarFallback>
                            </Avatar>
                            <div>
                              <p className="text-sm font-medium">{u.name ?? "—"}</p>
                              <p className="text-xs text-muted-foreground">{u.email}</p>
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <Label>Role</Label>
              <Select value={selectedRoleValue} onValueChange={setSelectedRoleValue}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {roleOptions.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}{option.isCustom ? " (Custom)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {roleOptions.find((o) => o.value === selectedRoleValue)?.description && (
                <p className="text-xs text-muted-foreground">
                  {roleOptions.find((o) => o.value === selectedRoleValue)?.description}
                </p>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => { setAddOpen(false); resetAdd(); }}>Cancel</Button>
            <Button onClick={handleAdd} disabled={adding || !selectedUser}>
              {adding && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Add Member
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
