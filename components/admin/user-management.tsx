"use client";

import { useState, useEffect } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { toast } from "sonner";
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
import { getInitials, formatDateTime } from "@/lib/utils";
import { Role } from "@prisma/client";
import { Search, Pencil, Loader2, UserCheck, UserX, Plus, Ban, ShieldCheck, Trash2, Link2, X } from "lucide-react";
import { UserDepartmentMemberships, type UserMembership } from "@/components/admin/user-department-memberships";
import { ProjectManagementAccess } from "@/components/admin/project-management-access";
import type { MembershipState } from "@/lib/services/membership/membership-service";
import { MEMBERSHIP_SOURCE_COLORS } from "@/components/admin/department-role-info";
import { PaginationControls } from "@/components/ui/pagination";
import type { PaginationMeta } from "@/lib/pagination";

/** A department-role choice — built-in DepartmentRole enum value or `custom:<CustomRole.id>` — from GET /api/admin/department-roles/options. */
interface DeptRoleOption {
  value: string;
  label: string;
  description?: string;
  isCustom: boolean;
  customRoleId?: string;
}

/** A Global Role choice — a Role enum value with a persisted, active CustomRole mirror, or `custom:<CustomRole.id>` — from GET /api/admin/roles/options. Mirrors DeptRoleOption exactly (see lib/services/global-role-options-service.ts). */
interface GlobalRoleOption {
  value: string;
  label: string;
  description?: string;
  isCustom: boolean;
  customRoleId?: string;
  isActive: boolean;
}

/** One "Department Memberships" row in the Add User dialog before the user is created. */
interface CreateMembershipRow {
  id: string;
  departmentId: string;
  roleValue: string;
}

interface User {
  id: string;
  name?: string | null;
  email: string;
  image?: string | null;
  role: Role;
  isActive: boolean;
  createdAt: string;
  department?: { id: string; name: string } | null;
  businessUnit?: { id: string; name: string } | null;
  customRole?: { id: string; key: string; name: string; isActive: boolean; isBuiltIn: boolean } | null;
  microsoftUserId?: string | null;
  lastMicrosoftSyncAt?: string | null;
  departmentMemberships: UserMembership[];
  subDepartmentMemberships?: { id: string; subDepartment: { id: string; name: string } }[];
  globalRoleSource?: "SYSTEM" | "MANUAL" | "MICROSOFT_DEPARTMENT";
  globalRoleUpdatedAt?: string | null;
  globalRoleMicrosoftMapping?: { microsoftValue: string; department: { name: string } } | null;
}

interface Department { id: string; name: string; slug: string; isActive?: boolean }
interface BusinessUnit { id: string; name: string }

interface UserManagementProps {
  users: User[];
  departments: Department[];
  businessUnits: BusinessUnit[];
  currentUserId: string;
  /** Server-computed (canManagePmGrants): may this operator manage Project Management Access grants? The API re-checks. */
  canManagePmAccess?: boolean;
  /** "all" or a department id — the server already filtered `users` accordingly; this just drives the Select's displayed value. */
  selectedDepartmentId?: string;
  /** The server-applied search term (already reflected in `users`) — drives the search input's displayed value, e.g. after a refresh or direct URL navigation. */
  search: string;
  /** Pagination metadata for the CURRENT, already-server-paginated `users` slice — never recomputed client-side. */
  pagination: PaginationMeta;
}

// Defensive legacy fallback ONLY — the normal display source is the
// persisted CustomRole.name via GlobalRoleOption/user.customRole (see
// getUserRoleDisplay below). Used only when a built-in enum role has no
// resolvable CustomRole row at all (e.g. a legacy user whose enum role, like
// DIRECTOR, has since lost its mirrored CustomRole — see
// lib/services/global-role-options-service.ts's doc comment on the ghost
// DIRECTOR production scenario). Never used to generate assignment options.
const ROLE_LABELS: Record<Role, string> = {
  ADMIN: "Administrator",
  IT_AGENT: "IT Agent",
  DEPARTMENT_MANAGER: "Dept. Manager",
  DIRECTOR: "Director",
  USER: "User",
};

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ROLE_COLORS: Record<Role, string> = {
  ADMIN: "bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-400",
  IT_AGENT: "bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400",
  DEPARTMENT_MANAGER: "bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-400",
  DIRECTOR: "bg-indigo-100 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-400",
  USER: "bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300",
};

/**
 * Shown under every Global Role picker. A custom global role REPLACES the
 * base global role's permissions while it is active (hasPermission in
 * lib/permissions.ts) — it is not added on top. Department Membership roles
 * are a separate source and are never affected by the global role.
 */
function GlobalRoleReplacementHint({ isCustom }: { isCustom: boolean }) {
  return (
    <p className="text-xs text-muted-foreground" data-testid="global-role-replacement-hint">
      {isCustom
        ? "Custom role: while active, its permissions replace the base global role's permissions entirely — grant every global permission this user needs (for example Ticket access) in the custom role. Department Membership permissions are not affected."
        : "Built-in role permissions apply. Assigning a custom role replaces them while that role is active; Department Membership permissions are never affected."}
    </p>
  );
}

export function UserManagement({
  users: initialUsers,
  departments,
  businessUnits,
  currentUserId,
  canManagePmAccess = false,
  selectedDepartmentId = "all",
  search: serverSearch,
  pagination,
}: UserManagementProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [users, setUsers] = useState(initialUsers);
  // Local, instantly-editable draft — debounced into the URL (and, from
  // there, the actual Prisma query) below, so typing doesn't push a new
  // route on every keystroke. Re-synced from the server-confirmed value on
  // navigation (back/forward, a bookmarked/shared URL, or the debounce
  // itself landing) rather than only ever being set once at mount.
  const [searchDraft, setSearchDraft] = useState(serverSearch);
  // Fetched WITH disabled roles included (includeInactive=true) so an
  // existing user already on a since-disabled — or, for a built-in enum
  // role, entirely CustomRole-less (ghost) — role can still be shown
  // correctly (see userGlobalRoleOptions below). `assignableGlobalRoleOptions`
  // (active only) is what's actually offered for a NEW selection. Mirrors
  // UserDepartmentMemberships' identical allDeptRoleOptions pattern.
  const [allGlobalRoleOptions, setAllGlobalRoleOptions] = useState<GlobalRoleOption[]>([]);
  const assignableGlobalRoleOptions = allGlobalRoleOptions.filter((o) => o.isActive);

  useEffect(() => {
    setSearchDraft(serverSearch);
  }, [serverSearch]);

  // Shared "update the URL, preserving every other param" helper — search,
  // department filter, and pagination controls all funnel through this so
  // none of them can accidentally drop one another's state. Changing
  // search/department resets page to 1 (a filter change invalidates
  // whatever the current page meant); page-size changes also reset to 1
  // (same reason); a plain page change does not touch anything else.
  const updateParams = (updates: Record<string, string | null>, opts: { resetPage?: boolean } = {}) => {
    const params = new URLSearchParams(searchParams.toString());
    for (const [key, value] of Object.entries(updates)) {
      if (value === null || value === "") params.delete(key);
      else params.set(key, value);
    }
    if (opts.resetPage) params.delete("page");
    router.push(`${pathname}?${params.toString()}`);
  };

  useEffect(() => {
    if (searchDraft === serverSearch) return;
    const timeout = setTimeout(() => {
      updateParams({ search: searchDraft || null }, { resetPage: true });
    }, 400);
    return () => clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchDraft]);

  const [editUser, setEditUser] = useState<User | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editRoleValue, setEditRoleValue] = useState<string>("");
  const [editEmail, setEditEmail] = useState("");
  const [editDept, setEditDept] = useState("");
  const [editBU, setEditBU] = useState("");
  const [editActive, setEditActive] = useState(true);
  // Explicit "Keep this Global Role" — protects an existing, unprotected
  // custom Global Role from Microsoft sign-in role sync without changing it.
  const [protectGlobalRole, setProtectGlobalRole] = useState(false);
  // Membership v2: the dialog's membership state always comes fresh from the
  // server (UserDepartmentMemberships loads it on open); `version` is sent
  // back on Save so a concurrent change is a 409, never a silent overwrite.
  const [membershipState, setMembershipState] = useState<MembershipState | null>(null);
  const [membershipReloadKey, setMembershipReloadKey] = useState(0);
  const [editDeptTouched, setEditDeptTouched] = useState(false);
  const [keepPreviousAccess, setKeepPreviousAccess] = useState(true);

  const [blockingId, setBlockingId] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Create user state
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createName, setCreateName] = useState("");
  const [createEmail, setCreateEmail] = useState("");
  const [createPassword, setCreatePassword] = useState("");
  // "AGENT_ASSIGNEE"-style raw enum value for a built-in role, or
  // `custom:<CustomRole.id>` — same encoding as editRoleValue, resolved via
  // resolveGlobalRoleSelection below.
  const [createRoleValue, setCreateRoleValue] = useState<string>(Role.USER);
  const [createDept, setCreateDept] = useState("");
  const [createBU, setCreateBU] = useState("");
  // Repeatable Department Memberships rows — only used once at least one
  // row is added; the single createDept select above covers the common
  // "just one department" case so most Add User flows never need this.
  const [createMemberships, setCreateMemberships] = useState<CreateMembershipRow[]>([]);
  const [createPrimaryRowId, setCreatePrimaryRowId] = useState<string | null>(null);
  const [deptRoleOptions, setDeptRoleOptions] = useState<DeptRoleOption[]>([]);

  useEffect(() => {
    fetch("/api/admin/roles/options?includeInactive=true")
      .then((r) => (r.ok ? r.json() : []))
      .then((options) => setAllGlobalRoleOptions(Array.isArray(options) ? options : []))
      .catch(() => {});
    fetch("/api/admin/department-roles/options")
      .then((r) => (r.ok ? r.json() : []))
      .then((options) => setDeptRoleOptions(Array.isArray(options) ? options : []))
      .catch(() => {});
  }, []);

  /** Resolves a GlobalRoleOption.value ("ADMIN" or "custom:<id>") into the {role, customRoleId} shape the API expects — mirrors deptRoleBody above. Deliberately does NOT require the value to be present in allGlobalRoleOptions: an existing user's current value (see openEdit) must resolve correctly even when it's a legacy enum role with no persisted CustomRole row at all (ghost DIRECTOR) — the value's own encoding (raw enum string vs `custom:` prefix) is sufficient, the server is the real authority (assertGlobalRoleAssignable). */
  const resolveGlobalRoleSelection = (value: string): { role: Role; customRoleId: string | null } => {
    if (value.startsWith("custom:")) {
      return { role: Role.USER, customRoleId: value.slice("custom:".length) };
    }
    return { role: value as Role, customRoleId: null };
  };

  /**
   * The options a SPECIFIC user's Global Role Select should render: the
   * normal assignable (active) list, plus — only if this user's CURRENT
   * role/customRoleId isn't already in that list (since disabled, or a
   * legacy enum role with no CustomRole row at all) — a synthetic entry so
   * the real current role is shown clearly instead of silently defaulting
   * to something else. Mirrors UserDepartmentMemberships.membershipRoleOptions.
   */
  function userGlobalRoleOptions(user: User): GlobalRoleOption[] {
    const currentValue = user.customRole ? `custom:${user.customRole.id}` : user.role;
    if (assignableGlobalRoleOptions.some((o) => o.value === currentValue)) return assignableGlobalRoleOptions;
    const known = allGlobalRoleOptions.find((o) => o.value === currentValue);
    const currentLabel = user.customRole
      ? (user.customRole.name ?? known?.label ?? "Unknown role")
      : (known?.label ?? ROLE_LABELS[user.role] ?? user.role);
    return [
      {
        value: currentValue,
        label: `${currentLabel} (disabled)`,
        isCustom: !!user.customRole,
        customRoleId: user.customRole?.id,
        isActive: false,
      },
      ...assignableGlobalRoleOptions,
    ];
  }

  /** Resolves a DeptRoleOption.value ("AGENT_ASSIGNEE" or "custom:<id>") into the {role} or {customRoleId} shape the API expects — mirrors the same pattern in department-members-management.tsx. */
  const deptRoleBody = (value: string): { role: string } | { customRoleId: string } => {
    const option = deptRoleOptions.find((o) => o.value === value);
    if (option?.isCustom && option.customRoleId) return { customRoleId: option.customRoleId };
    return { role: value };
  };

  const addMembershipRow = () => {
    const newId = `row-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setCreateMemberships((prev) => [...prev, { id: newId, departmentId: "", roleValue: "" }]);
    setCreatePrimaryRowId((prev) => prev ?? newId);
  };

  const removeMembershipRow = (rowId: string) => {
    setCreateMemberships((prev) => {
      const next = prev.filter((r) => r.id !== rowId);
      setCreatePrimaryRowId((prevPrimary) => (prevPrimary === rowId ? next[0]?.id ?? null : prevPrimary));
      return next;
    });
  };

  const updateMembershipRow = (rowId: string, patch: Partial<Pick<CreateMembershipRow, "departmentId" | "roleValue">>) => {
    setCreateMemberships((prev) => prev.map((r) => (r.id === rowId ? { ...r, ...patch } : r)));
  };

  // Re-sync when the server sends a new `users` prop — e.g. the department
  // filter below changes the URL, the Server Component re-queries, and this
  // client component needs to pick up the new list rather than keep
  // rendering whatever `initialUsers` was on first mount.
  useEffect(() => {
    setUsers(initialUsers);
  }, [initialUsers]);

  const handleDepartmentFilterChange = (value: string) => {
    updateParams({ departmentId: value === "all" ? null : value }, { resetPage: true });
  };

  const handlePageChange = (page: number) => {
    updateParams({ page: page === 1 ? null : String(page) });
  };

  const handlePageSizeChange = (pageSize: number) => {
    updateParams({ pageSize: pageSize === 20 ? null : String(pageSize) }, { resetPage: true });
  };

  const getUserRoleDisplay = (user: User) => {
    if (user.customRole) {
      return { label: `${user.customRole.name} (Custom)`, color: "bg-teal-100 dark:bg-teal-900/30 text-teal-700 dark:text-teal-400" };
    }
    // Prefer the persisted CustomRole.name for a renamed built-in role — the
    // static ROLE_LABELS fallback only fires when no matching CustomRole
    // row exists at all (see resolveGlobalRoleSelection's doc comment).
    const builtInOption = allGlobalRoleOptions.find((o) => !o.isCustom && o.value === user.role);
    return {
      label: builtInOption?.label ?? ROLE_LABELS[user.role] ?? user.role,
      color: ROLE_COLORS[user.role] ?? "bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300",
    };
  };

  const resetCreate = () => {
    setCreateName("");
    setCreateEmail("");
    setCreatePassword("");
    setCreateRoleValue(Role.USER);
    setCreateDept("");
    setCreateBU("");
    setCreateMemberships([]);
    setCreatePrimaryRowId(null);
  };

  // Client-side duplicate-department check — defense in depth alongside the
  // server's own rejection; the per-row Department selects already filter
  // out departments used by other rows, so this should rarely trigger.
  const createMembershipDeptIds = createMemberships.map((r) => r.departmentId).filter(Boolean);
  const hasDuplicateCreateDepartments = new Set(createMembershipDeptIds).size !== createMembershipDeptIds.length;
  const createMembershipsIncomplete = createMemberships.some((r) => !r.departmentId || !r.roleValue);

  const handleCreate = async () => {
    if (!createName.trim() || !createEmail.trim() || !createPassword.trim()) return;
    if (hasDuplicateCreateDepartments) {
      toast.error("The same department is selected more than once.");
      return;
    }
    if (createMembershipsIncomplete) {
      toast.error("Choose both a department and a role for every membership row.");
      return;
    }
    setCreating(true);
    try {
      const primaryRow = createMemberships.find((r) => r.id === createPrimaryRowId);
      const { role: createRole, customRoleId: createCustomRoleId } = resolveGlobalRoleSelection(createRoleValue);
      const res = await fetch("/api/admin/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: createName,
          email: createEmail,
          password: createPassword,
          role: createRole,
          customRoleId: createCustomRoleId,
          primaryDepartmentId: primaryRow ? primaryRow.departmentId : (createDept || null),
          departmentMemberships: createMemberships.map((r) => ({
            departmentId: r.departmentId,
            ...deptRoleBody(r.roleValue),
          })),
          businessUnitId: createBU || undefined,
          isActive: true,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to create user");
      }
      // No optimistic local append: under server-side pagination/sorting,
      // the new user may not even belong on the currently-viewed page (it
      // might sort elsewhere, or fall outside the active department/search
      // filter) — router.refresh() re-runs the Server Component's own
      // query, which is the only thing that actually knows where (or
      // whether) this user shows up in the current view.
      await res.json();
      toast.success("User created successfully");
      setCreateOpen(false);
      resetCreate();
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to create user");
    } finally {
      setCreating(false);
    }
  };

  const handleQuickBlock = async (user: User) => {
    setBlockingId(user.id);
    try {
      const res = await fetch(`/api/admin/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: user.role, isActive: !user.isActive }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to update");
      }
      const updated = await res.json();
      // Optimistic local update for instant feedback — safe here (unlike
      // create) because blocking/unblocking never changes which users
      // match the current filters or their sort position, so it can never
      // put the page out of sync. Still followed by router.refresh() so
      // every other derived value (e.g. a future active/inactive filter)
      // stays correct too.
      setUsers((prev) => prev.map((u) => (u.id === user.id ? { ...u, ...updated } : u)));
      toast.success(user.isActive ? "User blocked" : "User unblocked");
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to update user");
    } finally {
      setBlockingId(null);
    }
  };

  const handleDelete = async () => {
    if (!editUser) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/admin/users/${editUser.id}`, { method: "DELETE" });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to delete user");
      }
      setUsers((prev) => prev.filter((u) => u.id !== editUser.id));
      toast.success("User deleted");
      setEditOpen(false);
      setDeleteConfirm(false);
      // Re-runs the Server Component's query for the current URL — if this
      // was the last user on the last page, its own out-of-range check
      // (app/(main)/admin/users/page.tsx) redirects to the new last valid
      // page automatically; no special-casing needed here.
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to delete user");
    } finally {
      setDeleting(false);
    }
  };

  const openEdit = (user: User) => {
    setEditUser(user);
    // Determine current role value — user.customRole is only ever populated
    // for a genuinely custom role (a built-in role's User row always has
    // customRoleId: null, role: <the enum value> — see resolveGlobalRoleSelection).
    if (user.customRole) {
      setEditRoleValue(`custom:${user.customRole.id}`);
    } else {
      setEditRoleValue(user.role);
    }
    setEditEmail(user.email);
    setEditDept(user.department?.id ?? "");
    setEditDeptTouched(false);
    setKeepPreviousAccess(true);
    setMembershipState(null);
    setEditBU(user.businessUnit?.id ?? "");
    setEditActive(user.isActive);
    setProtectGlobalRole(false);
    setDeleteConfirm(false);
    setEditOpen(true);
  };

  const isEditEmailValid = EMAIL_REGEX.test(editEmail.trim());

  const handleSave = async () => {
    if (!editUser || !isEditEmailValid) return;
    setSaving(true);
    try {
      const { role, customRoleId } = resolveGlobalRoleSelection(editRoleValue);

      const res = await fetch(`/api/admin/users/${editUser.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role,
          customRoleId,
          ...(protectGlobalRole ? { protectGlobalRole: true } : {}),
          email: editEmail.trim(),
          // Primary Department = the organizational placement; only sent when
          // the admin actually changed it, so a stale list never clears it.
          ...(editDeptTouched ? { primaryDepartmentId: editDept || null, keepPreviousDepartmentAccess: keepPreviousAccess } : {}),
          ...(membershipState ? { expectedMembershipVersion: membershipState.version } : {}),
          businessUnitId: editBU || null,
          isActive: editActive,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        if (err.code === "membership_version_conflict") {
          // Someone (another admin, a login, a sync) changed this user's
          // memberships after the dialog loaded: show the fresh state, keep
          // the dialog open, change nothing.
          setMembershipReloadKey((k) => k + 1);
          setEditDeptTouched(false);
          toast.warning(err.error);
          return;
        }
        throw new Error(err.error ?? "Failed to update user");
      }
      const updated = await res.json();
      setUsers((prev) => prev.map((u) => (u.id === editUser.id ? { ...u, ...updated } : u)));
      toast.success("User updated successfully");
      setEditOpen(false);
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to update user");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="relative max-w-sm flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="Search users..."
            value={searchDraft}
            onChange={(e) => setSearchDraft(e.target.value)}
            className="pl-9"
          />
        </div>
        <Select value={selectedDepartmentId} onValueChange={handleDepartmentFilterChange}>
          <SelectTrigger className="w-[200px]">
            <SelectValue placeholder="All departments" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All departments</SelectItem>
            {departments.map((d) => (
              <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-sm text-muted-foreground whitespace-nowrap">
          {pagination.totalCount} users
        </span>
        <Button onClick={() => setCreateOpen(true)} size="sm">
          <Plus className="h-4 w-4 mr-1.5" />
          Add User
        </Button>
      </div>

      <div className="rounded-lg border overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="bg-muted/50">
              <TableHead>User</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Departments</TableHead>
              <TableHead>Sub-Departments</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Joined</TableHead>
              <TableHead className="w-24"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} className="text-center text-sm text-muted-foreground py-10">
                  No users match your search or filters.
                </TableCell>
              </TableRow>
            )}
            {users.map((user) => {
              const { label, color } = getUserRoleDisplay(user);
              return (
                <TableRow key={user.id}>
                  <TableCell>
                    <div className="flex items-center gap-3">
                      <Avatar className="h-8 w-8">
                        <AvatarImage src={user.image ?? undefined} />
                        <AvatarFallback className="text-xs">
                          {getInitials(user.name)}
                        </AvatarFallback>
                      </Avatar>
                      <div>
                        <div className="flex items-center gap-1.5">
                          <p className="text-sm font-medium">{user.name ?? "—"}</p>
                          {user.microsoftUserId && (
                            <Link2 className="h-3 w-3 text-blue-600 dark:text-blue-400" aria-label="Microsoft-linked" />
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">{user.email}</p>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${color}`}>
                      {label}
                    </span>
                  </TableCell>
                  <TableCell>
                    {(() => {
                      const active = (user.departmentMemberships ?? []).filter((m) => m.isActive);
                      if (active.length === 0) {
                        return <span className="text-sm text-muted-foreground">—</span>;
                      }
                      const shown = active.slice(0, 3);
                      const extra = active.length - shown.length;
                      return (
                        <div className="flex flex-wrap items-center gap-1">
                          {shown.map((m) => (
                            <span
                              key={m.id}
                              className={`text-[11px] font-medium px-1.5 py-0.5 rounded-full border ${MEMBERSHIP_SOURCE_COLORS[m.source]}`}
                            >
                              {m.department.name}
                            </span>
                          ))}
                          {extra > 0 && (
                            <span className="text-[11px] text-muted-foreground">+{extra} more</span>
                          )}
                        </div>
                      );
                    })()}
                  </TableCell>
                  <TableCell>
                    {(() => {
                      const subs = user.subDepartmentMemberships ?? [];
                      if (subs.length === 0) {
                        return <span className="text-sm text-muted-foreground">—</span>;
                      }
                      const shown = subs.slice(0, 3);
                      const extra = subs.length - shown.length;
                      return (
                        <div className="flex flex-wrap items-center gap-1">
                          {shown.map((m) => (
                            <span key={m.id} className="text-[11px] font-medium px-1.5 py-0.5 rounded-full border bg-slate-100 dark:bg-gray-800 text-slate-700 dark:text-gray-300 border-slate-200 dark:border-gray-700">
                              {m.subDepartment.name}
                            </span>
                          ))}
                          {extra > 0 && (
                            <span className="text-[11px] text-muted-foreground">+{extra} more</span>
                          )}
                        </div>
                      );
                    })()}
                  </TableCell>
                  <TableCell>
                    {user.isActive ? (
                      <span className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400">
                        <UserCheck className="h-3.5 w-3.5" /> Active
                      </span>
                    ) : (
                      <span className="flex items-center gap-1 text-xs text-red-600 dark:text-red-400">
                        <UserX className="h-3.5 w-3.5" /> Inactive
                      </span>
                    )}
                  </TableCell>
                  <TableCell>
                    <span className="text-xs text-muted-foreground">
                      {formatDateTime(user.createdAt)}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-0.5">
                      {user.id !== currentUserId && (
                        <Button
                          size="sm"
                          variant="ghost"
                          title={user.isActive ? "Block user" : "Unblock user"}
                          onClick={() => handleQuickBlock(user)}
                          disabled={blockingId === user.id}
                          className={user.isActive ? "text-orange-500 dark:text-orange-400 hover:text-orange-600 dark:hover:text-orange-400 hover:bg-orange-50 dark:hover:bg-orange-900/20" : "text-green-600 dark:text-green-400 hover:text-green-700 dark:hover:text-green-400 hover:bg-green-50 dark:hover:bg-green-900/20"}
                        >
                          {blockingId === user.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : user.isActive ? (
                            <Ban className="h-3.5 w-3.5" />
                          ) : (
                            <ShieldCheck className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => openEdit(user)}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <PaginationControls
        pagination={pagination}
        onPageChange={handlePageChange}
        onPageSizeChange={handlePageSizeChange}
        itemLabel="users"
      />

      {/* Create User Dialog */}
      <Dialog open={createOpen} onOpenChange={(open) => { setCreateOpen(open); if (!open) resetCreate(); }}>
        <DialogContent className="flex max-h-[calc(100vh-2rem)] w-[calc(100vw-1rem)] flex-col gap-0 overflow-hidden p-0 sm:w-full sm:max-w-2xl">
          <DialogHeader className="shrink-0 border-b px-5 py-3 pr-10">
            <DialogTitle>Add User</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
            <div className="space-y-2">
              <Label>Full Name</Label>
              <Input
                placeholder="Jane Smith"
                value={createName}
                onChange={(e) => setCreateName(e.target.value)}
                autoComplete="off"
                name="new-user-name"
              />
            </div>
            <div className="space-y-2">
              <Label>Email</Label>
              <Input
                type="email"
                placeholder="jane@example.com"
                value={createEmail}
                onChange={(e) => setCreateEmail(e.target.value)}
                autoComplete="off"
                name="new-user-email"
              />
            </div>
            <div className="space-y-2">
              <Label>Password</Label>
              <Input
                type="password"
                placeholder="Min. 8 characters"
                value={createPassword}
                onChange={(e) => setCreatePassword(e.target.value)}
                autoComplete="new-password"
                name="new-user-password"
              />
            </div>
            <div className="space-y-2">
              <Label>Global Role</Label>
              <Select value={createRoleValue} onValueChange={setCreateRoleValue}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {assignableGlobalRoleOptions.filter((o) => !o.isCustom).map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                  {assignableGlobalRoleOptions.some((o) => o.isCustom) && (
                    <>
                      <SelectItem value="__sep__" disabled className="text-muted-foreground text-xs font-semibold">
                        — Custom Roles —
                      </SelectItem>
                      {assignableGlobalRoleOptions.filter((o) => o.isCustom).map((o) => (
                        <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                      ))}
                    </>
                  )}
                </SelectContent>
              </Select>
              <GlobalRoleReplacementHint isCustom={!!assignableGlobalRoleOptions.find((o) => o.value === createRoleValue)?.isCustom} />
            </div>

            {createMemberships.length === 0 && (
              <div className="space-y-2">
                <Label>Primary Department (optional)</Label>
                <Select value={createDept} onValueChange={setCreateDept}>
                  <SelectTrigger><SelectValue placeholder="None" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">None</SelectItem>
                    {departments.map((d) => (
                      <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {createDept
                    ? "Selecting a primary department will also create a Department Membership for this user."
                    : "No primary department selected. A membership can be added later from Department Memberships."}
                </p>
              </div>
            )}

            <div className="space-y-2 pt-3 border-t">
              <div className="flex items-center justify-between">
                <Label>Department Memberships (optional)</Label>
                <Button type="button" size="sm" variant="outline" onClick={addMembershipRow}>
                  <Plus className="h-3.5 w-3.5 mr-1" />
                  Add Department
                </Button>
              </div>
              {createMemberships.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Add one or more departments to grant this user a Department Role in each — the first (or the one marked Primary) also becomes their default department.
                </p>
              ) : (
                <div className="space-y-2">
                  {createMemberships.map((row) => {
                    const otherUsedIds = createMemberships.filter((r) => r.id !== row.id).map((r) => r.departmentId);
                    const availableDepartments = departments.filter((d) => d.id === row.departmentId || !otherUsedIds.includes(d.id));
                    return (
                      <div key={row.id} className="flex items-start gap-2 rounded-lg border p-2.5">
                        <label className="flex items-center gap-1.5 pt-2 shrink-0" title="Primary department">
                          <input
                            type="radio"
                            name="create-primary-department"
                            checked={createPrimaryRowId === row.id}
                            onChange={() => setCreatePrimaryRowId(row.id)}
                            className="h-3.5 w-3.5"
                          />
                          <span className="text-[11px] text-muted-foreground">Primary</span>
                        </label>
                        <div className="flex-1 grid gap-2 sm:grid-cols-2">
                          <Select value={row.departmentId} onValueChange={(v) => updateMembershipRow(row.id, { departmentId: v })}>
                            <SelectTrigger className="h-9 text-xs"><SelectValue placeholder="Department…" /></SelectTrigger>
                            <SelectContent>
                              {availableDepartments.map((d) => (
                                <SelectItem key={d.id} value={d.id} className="text-xs">{d.name}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Select value={row.roleValue} onValueChange={(v) => updateMembershipRow(row.id, { roleValue: v })}>
                            <SelectTrigger className="h-9 text-xs"><SelectValue placeholder="Department role…" /></SelectTrigger>
                            <SelectContent>
                              {deptRoleOptions.map((o) => (
                                <SelectItem key={o.value} value={o.value} className="text-xs">
                                  {o.label}{o.isCustom ? " (Custom)" : ""}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="shrink-0 text-muted-foreground hover:text-destructive"
                          onClick={() => removeMembershipRow(row.id)}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    );
                  })}
                  {hasDuplicateCreateDepartments && (
                    <p className="text-xs text-destructive">The same department is selected more than once.</p>
                  )}
                </div>
              )}
            </div>
          </div>
          <DialogFooter className="shrink-0 gap-2 border-t px-5 py-3">
            <Button variant="outline" className="w-full sm:w-auto" onClick={() => { setCreateOpen(false); resetCreate(); }}>Cancel</Button>
            <Button
              className="w-full sm:w-auto"
              onClick={handleCreate}
              disabled={
                creating ||
                !createName.trim() ||
                !createEmail.trim() ||
                createPassword.length < 8 ||
                hasDuplicateCreateDepartments ||
                createMembershipsIncomplete
              }
            >
              {creating && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Create User
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Dialog */}
      <Dialog
        open={editOpen}
        onOpenChange={(open) => {
          setEditOpen(open);
          // Membership actions apply immediately — refresh the list so its
          // membership badges never show a stale state after the dialog closes.
          if (!open) router.refresh();
        }}
      >
        <DialogContent className="flex max-h-[calc(100vh-2rem)] w-[calc(100vw-1rem)] flex-col gap-0 overflow-hidden p-0 sm:w-full sm:max-w-2xl">
          <DialogHeader className="shrink-0 border-b px-5 py-3 pr-10">
            {editUser ? (
              <div className="flex items-center gap-3 min-w-0">
                <Avatar className="h-9 w-9 shrink-0">
                  <AvatarImage src={editUser.image ?? undefined} />
                  <AvatarFallback>{getInitials(editUser.name)}</AvatarFallback>
                </Avatar>
                <div className="min-w-0">
                  <DialogTitle className="text-base truncate">{editUser.name ?? editUser.email}</DialogTitle>
                  <p className="text-xs text-muted-foreground truncate">{editUser.email}</p>
                </div>
              </div>
            ) : (
              <DialogTitle>Edit User</DialogTitle>
            )}
          </DialogHeader>

          {editUser && (
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
              {/* Global Account */}
              <div className="space-y-3">
                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Global Account</p>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label className="text-xs">Email</Label>
                    <Input
                      type="email"
                      className="h-9"
                      value={editEmail}
                      onChange={(e) => setEditEmail(e.target.value)}
                      aria-invalid={editEmail.length > 0 && !isEditEmailValid}
                      autoComplete="off"
                      name="edit-user-email"
                    />
                    {editEmail.length > 0 && !isEditEmailValid && (
                      <p className="text-xs text-destructive">Enter a valid email address.</p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs">Global Role</Label>
                    <Select
                      value={editRoleValue}
                      onValueChange={setEditRoleValue}
                      disabled={editUser.id === currentUserId}
                    >
                      <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {(() => {
                          const options = userGlobalRoleOptions(editUser);
                          const builtIns = options.filter((o) => !o.isCustom);
                          const customs = options.filter((o) => o.isCustom);
                          return (
                            <>
                              <SelectItem value="__builtin__" disabled className="text-muted-foreground text-xs font-semibold">
                                — Built-in Roles —
                              </SelectItem>
                              {builtIns.map((o) => (
                                <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                              ))}
                              {customs.length > 0 && (
                                <>
                                  <SelectItem value="__sep__" disabled className="text-muted-foreground text-xs font-semibold">
                                    — Custom Roles —
                                  </SelectItem>
                                  {customs.map((o) => (
                                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                                  ))}
                                </>
                              )}
                            </>
                          );
                        })()}
                      </SelectContent>
                    </Select>
                    <GlobalRoleReplacementHint isCustom={!!userGlobalRoleOptions(editUser).find((o) => o.value === editRoleValue)?.isCustom} />
                    {editUser.id !== currentUserId &&
                      editUser.globalRoleSource !== "MANUAL" &&
                      !!editUser.customRole &&
                      editRoleValue === `custom:${editUser.customRole.id}` && (
                        <label className="flex items-start gap-2 text-xs" data-testid="protect-global-role">
                          <input
                            type="checkbox"
                            className="mt-0.5 h-3.5 w-3.5"
                            checked={protectGlobalRole}
                            onChange={(e) => setProtectGlobalRole(e.target.checked)}
                          />
                          <span>
                            Keep this Global Role — Microsoft sign-in will not replace it. This custom role is not yet
                            protected from Microsoft role sync.
                          </span>
                        </label>
                      )}
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs">Account Status</Label>
                    <Select
                      value={editActive ? "active" : "inactive"}
                      onValueChange={(v) => setEditActive(v === "active")}
                      disabled={editUser.id === currentUserId}
                    >
                      <SelectTrigger className="h-9"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="active">Active</SelectItem>
                        <SelectItem value="inactive">Inactive (blocked)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1.5">
                    <Label className="text-xs">Microsoft</Label>
                    <div className="rounded-md border px-2.5 py-1.5 text-xs bg-muted/30 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">Linked</span>
                        {editUser.microsoftUserId ? (
                          <span className="flex items-center gap-1 text-blue-700 dark:text-blue-400 font-medium">
                            <Link2 className="h-3 w-3" /> Yes
                          </span>
                        ) : (
                          <span className="font-medium">No</span>
                        )}
                      </div>
                      {editUser.microsoftUserId && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted-foreground shrink-0">User ID</span>
                          <code
                            className="text-[10px] bg-background px-1.5 py-0.5 rounded border truncate max-w-[120px]"
                            title={editUser.microsoftUserId}
                          >
                            {editUser.microsoftUserId}
                          </code>
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">Last sync</span>
                        <span className="font-medium truncate">
                          {editUser.lastMicrosoftSyncAt ? formatDateTime(editUser.lastMicrosoftSyncAt) : "Never"}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {editUser.id === currentUserId && (
                  <p className="text-xs text-muted-foreground">You cannot change your own role or status.</p>
                )}
                {editUser.globalRoleSource === "MICROSOFT_DEPARTMENT" && (
                  <p className="text-xs text-blue-700 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-md px-2 py-1.5">
                    Role source: Microsoft Department Mapping
                    {editUser.globalRoleMicrosoftMapping && (
                      <>
                        {" "}({editUser.globalRoleMicrosoftMapping.microsoftValue} → {editUser.globalRoleMicrosoftMapping.department.name})
                      </>
                    )}{" "}
                    — updates automatically on next Microsoft login.
                  </p>
                )}
                {editUser.globalRoleSource === "MANUAL" && (
                  <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-md px-2 py-1.5">
                    Role is manually overridden — Microsoft sync will not change it.
                  </p>
                )}
              </div>

              {/* Primary Department — selecting one also creates/reactivates the real primary DepartmentMembership (see setPrimaryDepartmentMembership) */}
              <div className="space-y-1.5 pt-3 border-t">
                <Label className="text-xs">Primary Department</Label>
                <Select value={editDept} onValueChange={(v) => { setEditDept(v); setEditDeptTouched(true); }}>
                  <SelectTrigger className="h-9"><SelectValue placeholder="None" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="">None</SelectItem>
                    {departments.map((d) => (
                      <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {(() => {
                  const currentPrimary = membershipState?.placement?.departmentId ?? "";
                  const changing = editDeptTouched && editDept !== currentPrimary;
                  return (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {editDept
                          ? "The primary department is the user's organizational placement and default department; it gives access to that department."
                          : "No primary department selected."}
                      </p>
                      {changing && currentPrimary && (
                        <label className="flex items-start gap-2 text-xs" data-testid="keep-previous-access">
                          <input type="checkbox" className="mt-0.5" checked={keepPreviousAccess} onChange={(e) => setKeepPreviousAccess(e.target.checked)} />
                          <span>
                            Keep access to the previous primary department ({membershipState?.placement?.departmentName}) as a manual membership.
                          </span>
                        </label>
                      )}
                    </>
                  );
                })()}
              </div>

              {/* Department Memberships — primary content */}
              <div className="space-y-2 pt-3 border-t">
                <div>
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Department Memberships</p>
                  <p className="text-xs text-muted-foreground">
                    Department Memberships are the source of truth for access. Primary Department is the default
                    department and will ensure a matching membership exists.
                  </p>
                </div>
                <UserDepartmentMemberships
                  userId={editUser.id}
                  reloadKey={membershipReloadKey}
                  // Add Department Membership offers ACTIVE departments only
                  // (the server rejects inactive ones too). Existing
                  // memberships in inactive departments are listed and kept
                  // as-is — they come from `memberships`, not this list.
                  departments={departments.filter((d) => d.isActive !== false)}
                  onStateChange={(state) => {
                    setMembershipState(state);
                    // Primary Department mirrors the CURRENT placement until the admin edits it.
                    if (state && !editDeptTouched) setEditDept(state.placement?.departmentId ?? "");
                  }}
                />
              </div>

              {/* Project Management Access — per-user, read-only Department visibility grants (own load/save) */}
              {canManagePmAccess && (
                <div className="space-y-2 pt-3 border-t" data-testid="pm-access-section">
                  <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Project Management Access</p>
                  <ProjectManagementAccess key={editUser.id} userId={editUser.id} />
                </div>
              )}

              {/* Legacy fields — low priority, collapsed by default */}
              <details className="pt-3 border-t">
                <summary className="cursor-pointer text-xs font-semibold text-muted-foreground uppercase tracking-wide select-none">
                  Legacy fields
                </summary>
                <div className="mt-3 space-y-1.5">
                  <Label className="text-xs">Business Unit</Label>
                  <Select value={editBU} onValueChange={setEditBU}>
                    <SelectTrigger className="h-9"><SelectValue placeholder="None" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="">None</SelectItem>
                      {businessUnits.map((b) => (
                        <SelectItem key={b.id} value={b.id}>{b.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </details>

              {/* Danger Zone — collapsed by default, kept out of the normal edit flow */}
              {editUser.id !== currentUserId && (
                <details className="pt-3 border-t">
                  <summary className="cursor-pointer text-xs font-medium text-destructive select-none">
                    Danger Zone
                  </summary>
                  <div className="mt-2">
                    {!deleteConfirm ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => setDeleteConfirm(true)}
                      >
                        <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                        Delete User
                      </Button>
                    ) : (
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-muted-foreground">Are you sure?</span>
                        <Button size="sm" variant="destructive" onClick={handleDelete} disabled={deleting}>
                          {deleting && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
                          Delete
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => setDeleteConfirm(false)}>
                          Cancel
                        </Button>
                      </div>
                    )}
                  </div>
                </details>
              )}
            </div>
          )}

          <DialogFooter className="shrink-0 gap-2 border-t px-5 py-3">
            <Button variant="outline" className="w-full sm:w-auto" onClick={() => setEditOpen(false)}>Cancel</Button>
            <Button className="w-full sm:w-auto" onClick={handleSave} disabled={saving || !isEditEmailValid}>
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save Changes
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
