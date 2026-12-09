"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Loader2, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DateInput } from "@/components/ui/date-input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatDateOnly } from "@/lib/utils";
import type { OutOfOfficeEntryDto } from "@/lib/services/out-of-office-service";

interface UserOption {
  id: string;
  name: string | null;
  email: string;
}

interface Props {
  initialEntries: OutOfOfficeEntryDto[];
  currentUserId: string;
  isAdmin: boolean;
  /** Active users (Administrators only) — whose entry to create / whose entries to list. */
  users: UserOption[];
}

type Scope = "mine" | "all";
const EMPTY = { startDate: "", endDate: "", notes: "" };
const rangeText = (e: Pick<OutOfOfficeEntryDto, "startDate" | "endDate">) =>
  e.startDate === e.endDate ? formatDateOnly(e.startDate) : `${formatDateOnly(e.startDate)} – ${formatDateOnly(e.endDate)}`;

export function OutOfOfficeManager({ initialEntries, currentUserId, isAdmin, users }: Props) {
  const [entries, setEntries] = useState(initialEntries);
  const [scope, setScope] = useState<Scope>("mine");
  const [form, setForm] = useState(EMPTY);
  const [targetUserId, setTargetUserId] = useState(currentUserId);
  const [editing, setEditing] = useState<OutOfOfficeEntryDto | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<OutOfOfficeEntryDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  async function reload(nextScope: Scope = scope) {
    const res = await fetch(`/api/out-of-office${nextScope === "all" ? "?scope=all" : ""}`, { cache: "no-store" });
    if (res.ok) setEntries(await res.json());
  }

  function resetForm() {
    setForm(EMPTY);
    setEditing(null);
    setError(null);
    setTargetUserId(currentUserId);
  }

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    setError(null);
    if (!form.startDate || !form.endDate) return setError("Start Date and End Date are required.");
    if (form.endDate < form.startDate) return setError("End Date cannot be before Start Date.");
    setSaving(true);
    try {
      const body = { startDate: form.startDate, endDate: form.endDate, notes: form.notes, ...(!editing && isAdmin ? { userId: targetUserId } : {}) };
      const res = await fetch(editing ? `/api/out-of-office/${editing.id}` : "/api/out-of-office", {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const fieldMsg = err.fieldErrors ? Object.values(err.fieldErrors as Record<string, string>)[0] : null;
        setError(fieldMsg ?? err.error ?? "Could not save the entry.");
        return;
      }
      toast.success(editing ? "Out of Office entry updated" : "Out of Office entry added");
      resetForm();
      await reload();
    } finally {
      setSaving(false);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    setDeleteBusy(true);
    try {
      const res = await fetch(`/api/out-of-office/${deleting.id}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        const err = await res.json().catch(() => ({}));
        toast.error(err.error ?? "Could not delete the entry.");
        return;
      }
      toast.success("Out of Office entry deleted");
      if (editing?.id === deleting.id) resetForm();
      setDeleting(null);
      await reload();
    } finally {
      setDeleteBusy(false);
    }
  }

  function startEdit(e: OutOfOfficeEntryDto) {
    setEditing(e);
    setError(null);
    setForm({ startDate: e.startDate, endDate: e.endDate, notes: e.notes ?? "" });
  }

  const showEmployee = isAdmin && scope === "all";

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] items-start">
      <Card>
        <CardHeader className="pb-4">
          <CardTitle className="text-base">{editing ? "Edit entry" : "Add entry"}</CardTitle>
          {editing && editing.userId !== currentUserId && (
            <CardDescription>For {editing.userName ?? editing.userEmail}</CardDescription>
          )}
        </CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-4" data-testid="ooo-form" noValidate>
            {isAdmin && !editing && (
              <div className="space-y-1.5">
                <Label htmlFor="ooo-user">Employee</Label>
                <Select value={targetUserId} onValueChange={setTargetUserId}>
                  <SelectTrigger id="ooo-user" data-testid="ooo-user">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {users.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.name ?? u.email}
                        {u.id === currentUserId ? " (you)" : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor="ooo-start">Start Date</Label>
                <DateInput id="ooo-start" value={form.startDate} onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value, endDate: f.endDate || e.target.value }))} required calendarLabel="Open Start Date calendar" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ooo-end">End Date</Label>
                <DateInput id="ooo-end" value={form.endDate} onChange={(e) => setForm((f) => ({ ...f, endDate: e.target.value }))} required calendarLabel="Open End Date calendar" />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ooo-notes">
                Notes <span className="text-muted-foreground font-normal">(optional, private)</span>
              </Label>
              <Textarea id="ooo-notes" rows={3} maxLength={1000} value={form.notes} onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))} />
              <p className="text-xs text-muted-foreground">Only you and Administrators can see notes.</p>
            </div>
            {error && (
              <p role="alert" data-testid="ooo-error" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              <Button type="submit" disabled={saving} data-testid="ooo-submit">
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {editing ? "Save changes" : "Add entry"}
              </Button>
              {editing && (
                <Button type="button" variant="outline" onClick={resetForm}>
                  Cancel
                </Button>
              )}
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3 flex flex-row items-center justify-between gap-3 space-y-0">
          <CardTitle className="text-base">{showEmployee ? "All entries" : "My entries"}</CardTitle>
          {isAdmin && (
            <Select
              value={scope}
              onValueChange={(v) => {
                const next = v as Scope;
                setScope(next);
                void reload(next);
              }}
            >
              <SelectTrigger className="h-8 w-[9.5rem] text-xs" data-testid="ooo-scope" aria-label="Show entries">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="mine">My entries</SelectItem>
                <SelectItem value="all">All users</SelectItem>
              </SelectContent>
            </Select>
          )}
        </CardHeader>
        <CardContent>
          {entries.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground" data-testid="ooo-empty">
              No Out of Office entries yet.
            </p>
          ) : (
            <ul className="divide-y" data-testid="ooo-list">
              {entries.map((e) => (
                <li key={e.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between" data-testid="ooo-entry" data-entry-id={e.id}>
                  <div className="min-w-0 space-y-0.5">
                    {showEmployee && <p className="text-sm font-medium truncate">{e.userName ?? e.userEmail}</p>}
                    <p className={showEmployee ? "text-sm" : "text-sm font-medium"} data-testid="ooo-entry-range">
                      {rangeText(e)}
                      {e.startDate === e.endDate && <span className="ml-2 text-xs text-muted-foreground">Single day</span>}
                    </p>
                    {e.notes && <p className="text-xs text-muted-foreground whitespace-pre-line break-words">{e.notes}</p>}
                    {/* Actions taken on the employee's behalf (e.g. by an Administrator). */}
                    {(e.createdById && e.createdById !== e.userId) || (e.updatedById && e.updatedById !== e.userId) ? (
                      <p className="text-[11px] text-muted-foreground" data-testid="ooo-entry-actors">
                        {e.createdById && e.createdById !== e.userId ? `Added by ${e.createdByName}` : null}
                        {e.createdById && e.createdById !== e.userId && e.updatedById && e.updatedById !== e.userId ? " · " : null}
                        {e.updatedById && e.updatedById !== e.userId ? `Last changed by ${e.updatedByName}` : null}
                      </p>
                    ) : null}
                  </div>
                  {e.canManage && (
                    <div className="flex gap-1 flex-shrink-0">
                      <Button type="button" variant="ghost" size="sm" onClick={() => startEdit(e)} aria-label={`Edit ${rangeText(e)}`}>
                        <Pencil className="h-3.5 w-3.5 mr-1" />
                        Edit
                      </Button>
                      <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setDeleting(e)} aria-label={`Delete ${rangeText(e)}`}>
                        <Trash2 className="h-3.5 w-3.5 mr-1" />
                        Delete
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!deleting} onOpenChange={(open) => !open && !deleteBusy && setDeleting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Out of Office entry?</DialogTitle>
            <DialogDescription>{deleting ? `${deleting.userId !== currentUserId ? `${deleting.userName ?? deleting.userEmail}: ` : ""}${rangeText(deleting)}` : ""}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteBusy}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirmDelete} disabled={deleteBusy} data-testid="ooo-confirm-delete">
              {deleteBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
