"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import Link from "next/link";
import { Info, Loader2 } from "lucide-react";
import { BusinessUnitCombobox, type BusinessUnitOption } from "@/components/admin/business-unit-combobox";

interface DepartmentSettingsFormProps {
  department: {
    id: string;
    name: string;
    slug: string;
    description: string | null;
    isActive: boolean;
    businessUnitId: string | null;
    /** The department's current EFFECTIVE Company: its Business Unit's Company, else its direct Company. */
    effectiveCompanyId: string | null;
    /**
     * SQLGeneral placement restrictions (mirrors the PATCH route's guard in
     * lib/services/department-placement-service.ts, which stays
     * authoritative): managed = imported by SQLGeneral sync.
     */
    sqlGeneral?: { managed: boolean; hasApprovedMapping: boolean };
  };
  /** organization.sqlgeneralSync — may open SQLGeneral Department Mappings. */
  canManageSqlGeneralMappings?: boolean;
  /** Activate/deactivate is a structural, System-Admin-only action (see Phase 3 plan) — hidden for Department Admins. */
  canToggleActive: boolean;
  /**
   * Business Unit reassignment requires the stronger global department.update
   * AND businessUnit.update permissions (see app/api/admin/departments/[id]/route.ts)
   * — a department.manageSettings grant alone (which can be department-scoped)
   * isn't enough, since this changes the whole organizational ancestry, not
   * just this department's own settings. `businessUnits` is only fetched/passed
   * by the server page when this is true.
   */
  canChangeBusinessUnit: boolean;
  businessUnits: BusinessUnitOption[];
  /** Fetched/passed together with `businessUnits` (same canChangeBusinessUnit gate). */
  companies?: { id: string; name: string }[];
}

export function DepartmentSettingsForm({ department, canToggleActive, canChangeBusinessUnit, businessUnits, companies = [], canManageSqlGeneralMappings = false }: DepartmentSettingsFormProps) {
  const router = useRouter();
  const [name, setName] = useState(department.name);
  const [slug, setSlug] = useState(department.slug);
  const [description, setDescription] = useState(department.description ?? "");
  const [isActive, setIsActive] = useState(department.isActive);
  // department.businessUnitId is `null` for a department placed directly
  // under a Company (no meaningful Business Unit to nest under — always
  // true for a Microsoft/Entra-sourced department; see the schema comment
  // on Department.companyId). Normalized to "" once, here, as the single
  // source of truth for "no Business Unit selected" — every comparison
  // below diffs against THIS, never against the raw `department.businessUnitId`
  // (which would make `"" !== null` look like a change on every render for
  // a perfectly valid, untouched direct-Company department).
  const initialBusinessUnitId = department.businessUnitId ?? "";
  const [businessUnitId, setBusinessUnitId] = useState(initialBusinessUnitId);
  // Company is preselected with the department's current EFFECTIVE company
  // and normalized to "" the same way as the Business Unit above.
  const initialCompanyId = department.effectiveCompanyId ?? "";
  const [companyId, setCompanyId] = useState(initialCompanyId);
  const [saving, setSaving] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const [confirmCrossCompanyOpen, setConfirmCrossCompanyOpen] = useState(false);

  // SQLGeneral-managed department: without an approved mapping its
  // placement can't change at all; with one it may change company but must
  // stay directly under a company (no Business Unit).
  const sqlGeneralManaged = department.sqlGeneral?.managed === true;
  const sqlGeneralPlacementLocked = sqlGeneralManaged && !department.sqlGeneral?.hasApprovedMapping;
  const mappingsHref = `/organization?tab=sqlgeneral-users&departmentId=${encodeURIComponent(department.id)}#sqlgeneral-department-mappings`;

  const businessUnitChanged = businessUnitId !== initialBusinessUnitId;
  const companyChanged = companyId !== initialCompanyId;
  // Business Unit is optional: "" = placed directly under the selected
  // Company. Only the Business Units of the selected Company are offered.
  const businessUnitsForCompany = companyId ? businessUnits.filter((bu) => bu.company.id === companyId) : businessUnits;

  const companyName = (id: string) => companies.find((c) => c.id === id)?.name ?? businessUnits.find((bu) => bu.company.id === id)?.company.name ?? "—";
  const currentBusinessUnit = businessUnits.find((bu) => bu.id === department.businessUnitId) ?? null;
  const selectedBusinessUnit = businessUnits.find((bu) => bu.id === businessUnitId) ?? null;
  // Cross-company = the effective Company actually changes away from an
  // existing one (a department that never had a Company just gets one).
  const isCrossCompanyMove = canChangeBusinessUnit && companyChanged && initialCompanyId !== "";

  const handleCompanyChange = (nextCompanyId: string) => {
    setCompanyId(nextCompanyId);
    // Clear a Business Unit that doesn't belong to the newly selected Company.
    const bu = businessUnits.find((b) => b.id === businessUnitId);
    if (bu && bu.company.id !== nextCompanyId) setBusinessUnitId("");
  };

  const handleBusinessUnitChange = (nextBusinessUnitId: string) => {
    setBusinessUnitId(nextBusinessUnitId);
    const bu = businessUnits.find((b) => b.id === nextBusinessUnitId);
    if (bu && bu.company.id !== companyId) setCompanyId(bu.company.id);
  };

  const doSave = async () => {
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        name,
        slug,
        description: description.trim() || null,
      };
      // Only ever included when the Business Unit genuinely changed — a
      // simple name/slug/description edit must never submit businessUnitId
      // at all (never even `""`, which the backend's own schema rejects
      // outright — see updateDepartmentSchema), so an untouched
      // direct-Company department stays direct-Company.
      // Same rule for Company: only sent when it changed. An empty Business
      // Unit is sent as null (= directly under the Company).
      if (canChangeBusinessUnit && companyChanged && companyId) {
        body.companyId = companyId;
      }
      if (canChangeBusinessUnit && businessUnitChanged) {
        body.businessUnitId = businessUnitId || null;
      }
      const res = await fetch(`/api/admin/departments/${department.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to update department");
      }
      toast.success("Department updated");
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to update department");
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (isCrossCompanyMove) {
      setConfirmCrossCompanyOpen(true);
      return;
    }
    await doSave();
  };

  const handleConfirmCrossCompanyMove = async () => {
    setConfirmCrossCompanyOpen(false);
    await doSave();
  };

  const handleToggleActive = async () => {
    const next = !isActive;
    setTogglingActive(true);
    try {
      const res = await fetch(`/api/admin/departments/${department.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: next }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error ?? "Failed to update department");
      }
      setIsActive(next);
      toast.success(next ? "Department activated" : "Department deactivated");
      router.refresh();
    } catch (error: any) {
      toast.error(error.message ?? "Failed to update department");
    } finally {
      setTogglingActive(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Settings</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label>Slug</Label>
          <Input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} />
          <p className="text-xs text-muted-foreground">Lowercase letters, numbers and hyphens only.</p>
        </div>
        <div className="space-y-2">
          <Label>Description</Label>
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
        </div>

        {canChangeBusinessUnit && sqlGeneralManaged && (
          <div
            className="flex gap-2 rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200"
            role="note"
            data-testid={sqlGeneralPlacementLocked ? "sqlgeneral-placement-locked" : "sqlgeneral-placement-direct-only"}
          >
            <Info className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-1">
              <p className="font-medium">SQLGeneral managed department</p>
              {sqlGeneralPlacementLocked ? (
                <>
                  <p>An approved SQLGeneral Department mapping is required before changing this department&apos;s organizational placement.</p>
                  {canManageSqlGeneralMappings ? (
                    <Link href={mappingsHref} className="inline-block font-medium underline underline-offset-2" data-testid="sqlgeneral-mappings-link">
                      Manage SQLGeneral Department Mappings
                    </Link>
                  ) : (
                    <p className="text-xs" data-testid="sqlgeneral-mappings-unauthorized">
                      An administrator with SQLGeneral synchronization access must approve the mapping. You can still edit the other settings.
                    </p>
                  )}
                </>
              ) : (
                <p>
                  This department has an approved SQLGeneral mapping and can be moved to another company. It must remain directly under a company to preserve synchronization compatibility.
                </p>
              )}
            </div>
          </div>
        )}

        {canChangeBusinessUnit && (
          <div className="space-y-2">
            <Label>Company</Label>
            <Select value={companyId} onValueChange={handleCompanyChange} disabled={saving || sqlGeneralPlacementLocked}>
              <SelectTrigger data-testid="department-company-select">
                <SelectValue placeholder="Select a company" />
              </SelectTrigger>
              <SelectContent>
                {companies.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {isCrossCompanyMove && (
              <p className="text-xs text-amber-600">This moves the department to a different company.</p>
            )}
          </div>
        )}

        {canChangeBusinessUnit && (
          <div className="space-y-2">
            <Label>Business Unit</Label>
            <BusinessUnitCombobox
              businessUnits={sqlGeneralManaged ? [] : businessUnitsForCompany}
              value={businessUnitId}
              onChange={handleBusinessUnitChange}
              disabled={saving || sqlGeneralPlacementLocked}
              noneLabel={companyId ? "No business unit (directly under the company)" : undefined}
              emptyMessage={
                sqlGeneralManaged
                  ? "SQLGeneral-managed departments must stay directly under a company."
                  : companyId
                    ? "The selected company has no business units."
                    : undefined
              }
              testId="department-business-unit-select"
            />
            <p className="text-xs text-muted-foreground">
              {sqlGeneralManaged
                ? "Not available for SQLGeneral-managed departments — they stay directly under a company."
                : "Optional — leave empty to place the department directly under the company."}
            </p>
          </div>
        )}

        {canToggleActive && (
          <div className="flex items-center justify-between rounded-lg border p-3">
            <div>
              <p className="text-sm font-medium">Active</p>
              <p className="text-xs text-muted-foreground">
                Inactive departments can&apos;t be selected as the active department by non-admin users.
              </p>
            </div>
            <div className="flex items-center gap-2">
              {togglingActive && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
              <Switch checked={isActive} onCheckedChange={handleToggleActive} disabled={togglingActive} />
            </div>
          </div>
        )}

        <div className="flex justify-end">
          <Button
            onClick={handleSave}
            disabled={saving || !name.trim() || !slug.trim()}
          >
            {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
            Save Changes
          </Button>
        </div>
      </CardContent>

      <Dialog open={confirmCrossCompanyOpen} onOpenChange={setConfirmCrossCompanyOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Move department to a different company?</DialogTitle>
            <DialogDescription>
              This department is moving from <strong>{companyName(initialCompanyId)}</strong>
              {currentBusinessUnit ? <> ({currentBusinessUnit.name})</> : null} to{" "}
              <strong>{companyName(companyId)}</strong>
              {selectedBusinessUnit ? <> ({selectedBusinessUnit.name})</> : <> (directly under the company)</>}. This changes the
              department&apos;s entire organizational ancestry. The department keeps its ID — users, memberships, tickets, projects and
              sync mappings stay linked to it; only its place in the organization tree changes.
            </DialogDescription>
          </DialogHeader>
          {initialBusinessUnitId === "" && (
            <div className="space-y-1 text-sm text-muted-foreground" data-testid="cross-company-microsoft-note">
              <p className="font-medium text-foreground">Microsoft Directory Sync after this move</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>Users already in this department keep their placement and memberships — nobody is moved or removed.</li>
                <li>
                  Newly synced users whose Microsoft company is still <strong>{companyName(initialCompanyId)}</strong> with this
                  department name are placed in that company&apos;s Unassigned department; approved Microsoft Department mappings can
                  still give them membership here.
                </li>
                <li>Newly synced users of <strong>{companyName(companyId)}</strong> with this department name are matched to this department.</li>
              </ul>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmCrossCompanyOpen(false)}>Cancel</Button>
            <Button onClick={handleConfirmCrossCompanyMove} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Confirm Move
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
