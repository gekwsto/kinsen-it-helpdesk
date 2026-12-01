"use client";

import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ShieldCheck } from "lucide-react";

const ALL = "__all__";

const STATUS_OPTIONS = [
  { value: "PENDING_INTERMEDIATE_APPROVAL", label: "Pending Intermediate Approval" },
  { value: "PENDING_APPROVAL", label: "Pending Final Approval" },
  { value: "APPROVED", label: "Approved" },
  { value: "REJECTED", label: "Rejected" },
  { value: "IMPORTED", label: "Imported" },
];

interface Option {
  id: string;
  name: string | null;
  email?: string;
}

interface AdminHistoryFiltersProps {
  companies: { id: string; name: string }[];
  departments: { id: string; name: string; companyId: string | null; isActive: boolean }[];
  requesters: { id: string; name: string | null; email: string }[];
  approvers: { id: string; name: string | null; email: string }[];
  values: { companyId?: string; departmentId?: string; status?: string; requesterId?: string; approverId?: string };
}

/**
 * Administrator-only filter bar for the History tab (every Project Request,
 * all companies/departments/statuses). URL-driven — each change pushes the
 * query string and the server page re-queries (the server re-checks ADMIN;
 * these filters only ever NARROW the admin's own full view).
 */
export function AdminHistoryFilters({ companies, departments, requesters, approvers, values }: AdminHistoryFiltersProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const push = (patch: Record<string, string | null>) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", "history");
    params.delete("page");
    for (const [k, v] of Object.entries(patch)) {
      if (v) params.set(k, v);
      else params.delete(k);
    }
    router.push(`${pathname}?${params.toString()}`);
  };

  const visibleDepartments = values.companyId ? departments.filter((d) => d.companyId === values.companyId) : departments;
  const userLabel = (u: Option) => u.name ?? u.email ?? u.id;
  const anyActive = Object.values(values).some(Boolean);

  const field = (id: string, label: string, value: string | undefined, allLabel: string, options: { value: string; label: string }[], onChange: (v: string | null) => void) => (
    <div className="space-y-1 min-w-0">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Select value={value ?? ALL} onValueChange={(v) => onChange(v === ALL ? null : v)}>
        <SelectTrigger id={id} className="h-9 w-full" aria-label={label}>
          <SelectValue placeholder={allLabel} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{allLabel}</SelectItem>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );

  return (
    <div className="rounded-lg border p-3 space-y-3" data-testid="admin-history-filters">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-sm font-medium">
          <ShieldCheck className="h-4 w-4 text-primary" />
          Administrator view — every Project Request
        </p>
        {anyActive && (
          <Button variant="ghost" size="sm" onClick={() => push({ companyId: null, departmentId: null, status: null, requesterId: null, approverId: null })}>
            Clear filters
          </Button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        {field("pr-admin-company", "Company", values.companyId, "All companies", companies.map((c) => ({ value: c.id, label: c.name })), (v) =>
          // A department from another company would contradict the new company — clear it.
          push({ companyId: v, departmentId: v && values.departmentId && departments.find((d) => d.id === values.departmentId)?.companyId !== v ? null : values.departmentId ?? null })
        )}
        {field(
          "pr-admin-department",
          "Department",
          values.departmentId,
          "All departments",
          visibleDepartments.map((d) => ({ value: d.id, label: d.isActive ? d.name : `${d.name} (inactive)` })),
          (v) => push({ departmentId: v })
        )}
        {field("pr-admin-status", "Status", values.status, "All statuses", STATUS_OPTIONS, (v) => push({ status: v }))}
        {field("pr-admin-requester", "Requester", values.requesterId, "All requesters", requesters.map((u) => ({ value: u.id, label: userLabel(u) })), (v) => push({ requesterId: v }))}
        {field("pr-admin-approver", "Approver", values.approverId, "All approvers", approvers.map((u) => ({ value: u.id, label: userLabel(u) })), (v) => push({ approverId: v }))}
      </div>
    </div>
  );
}
