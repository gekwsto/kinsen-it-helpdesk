"use client";

import { formatDateTime, cn } from "@/lib/utils";
import { matchesSearch } from "@/lib/selection-order";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Check, ChevronsUpDown, GitMerge, Loader2, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

interface NamedRef {
  id: string;
  name: string;
}
interface SourceDepartment {
  id: string;
  name: string | null;
  company: string | null;
  isActive: boolean | null;
  parentDepartmentId: string | null;
}
interface MappingRow {
  sqlGeneralDepartmentId: string;
  approvedAt: string;
  approvedBy: { id: string; name: string | null; email: string };
  department: { id: string; name: string; isActive: boolean; company: NamedRef | null; businessUnit: NamedRef | null };
}
interface Target {
  id: string;
  name: string;
  company: NamedRef;
}
interface MappingsResponse {
  source: { ok: true } | { ok: false; reason: string };
  sourceDepartments: SourceDepartment[];
  mappings: MappingRow[];
  targets: Target[];
  focusDepartment: { id: string; name: string; company: NamedRef | null; eligible: boolean; ineligibleReason: string | null } | null;
}
interface Row {
  sourceId: string;
  sourceName: string | null;
  sourceCompany: string | null;
  sourceActive: boolean | null;
  inSource: boolean;
  mapping: MappingRow | null;
}
type StatusFilter = "all" | "approved" | "unmapped";

const normalize = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** Searchable picker over stable IDs — labels are display-only ("Name — Company"). */
function SearchablePicker<T extends { id: string }>({
  items,
  value,
  onChange,
  label,
  secondary,
  placeholder,
  emptyText,
  testId,
  disabled,
}: {
  items: T[];
  value: string;
  onChange: (id: string) => void;
  label: (item: T) => string;
  secondary: (item: T) => string | null;
  placeholder: string;
  emptyText: string;
  testId: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);
  const selected = items.find((i) => i.id === value) ?? null;
  const filtered = items.filter((i) => matchesSearch(query, [label(i), secondary(i), i.id]));
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="listbox"
        aria-expanded={open}
        data-testid={testId}
        data-selected-id={value || undefined}
        className="flex h-10 w-full items-center justify-between rounded-md border border-input bg-background px-3 py-2 text-left text-sm ring-offset-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className={cn("truncate", !selected && "text-muted-foreground")}>
          {selected ? (
            <>
              {label(selected)} {secondary(selected) && <span className="text-muted-foreground">— {secondary(selected)}</span>}
            </>
          ) : (
            placeholder
          )}
        </span>
        <ChevronsUpDown className="ml-2 h-4 w-4 flex-shrink-0 opacity-50" />
      </button>
      {open && (
        <div className="absolute z-50 mt-1 w-full rounded-md border bg-popover text-popover-foreground shadow-md" data-testid={`${testId}-options`}>
          <div className="flex items-center border-b px-2">
            <Search className="mr-2 h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
            <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search…" className="flex h-9 w-full bg-transparent py-2 text-sm outline-none placeholder:text-muted-foreground" />
          </div>
          <div className="max-h-64 overflow-y-auto p-1" role="listbox">
            {filtered.length === 0 ? (
              <p className="px-2 py-4 text-center text-sm text-muted-foreground">{items.length === 0 ? emptyText : "No matches."}</p>
            ) : (
              filtered.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={item.id === value}
                  data-option-id={item.id}
                  onClick={() => {
                    onChange(item.id);
                    setOpen(false);
                    setQuery("");
                  }}
                  className={cn("flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground", item.id === value && "bg-accent/50")}
                >
                  <span className="truncate">
                    {label(item)} {secondary(item) && <span className="text-muted-foreground">— {secondary(item)}</span>}
                  </span>
                  {item.id === value && <Check className="ml-2 h-3.5 w-3.5 flex-shrink-0" />}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Organization -> SQLGeneral Users -> "SQLGeneral Department Mappings".
 * Lists SQLGeneral source departments with their persisted approved
 * mapping (a SqlGeneralDepartmentMapping row IS an approval — there is no
 * pending state), and approves new ones through the existing
 * POST /api/admin/sqlgeneral-user-sync/department-mapping. No revoke or
 * replace actions — the existing API's replacement rule (an explicit
 * confirmReplaceExisting) is never sent from here, so an already-mapped
 * source is refused by the backend exactly as before.
 */
export function SqlGeneralDepartmentMappings({ focusDepartmentId }: { focusDepartmentId?: string | null }) {
  const [data, setData] = useState<MappingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [company, setCompany] = useState("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [focusId, setFocusId] = useState<string | null>(focusDepartmentId ?? null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [sourceId, setSourceId] = useState("");
  const [targetId, setTargetId] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const qs = focusDepartmentId ? `?departmentId=${encodeURIComponent(focusDepartmentId)}` : "";
      const res = await fetch(`/api/admin/sqlgeneral-user-sync/department-mappings${qs}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(body?.error ?? "Could not load SQLGeneral Department mappings.");
        return;
      }
      setData(body);
    } catch {
      setLoadError("Could not load SQLGeneral Department mappings.");
    } finally {
      setLoading(false);
    }
  }, [focusDepartmentId]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (focusDepartmentId && sectionRef.current) sectionRef.current.scrollIntoView({ block: "start" });
  }, [focusDepartmentId, data]);

  const rows: Row[] = useMemo(() => {
    if (!data) return [];
    const bySource = new Map(data.mappings.map((m) => [m.sqlGeneralDepartmentId, m]));
    const out: Row[] = data.sourceDepartments.map((s) => ({ sourceId: s.id, sourceName: s.name, sourceCompany: s.company, sourceActive: s.isActive, inSource: true, mapping: bySource.get(s.id) ?? null }));
    const seen = new Set(out.map((r) => r.sourceId));
    for (const m of data.mappings) {
      if (!seen.has(m.sqlGeneralDepartmentId)) out.push({ sourceId: m.sqlGeneralDepartmentId, sourceName: null, sourceCompany: null, sourceActive: null, inSource: false, mapping: m });
    }
    return out.sort((a, b) => Number(!!b.mapping) - Number(!!a.mapping) || (a.sourceName ?? a.sourceId).localeCompare(b.sourceName ?? b.sourceId));
  }, [data]);

  const companies = useMemo(() => {
    const names = new Set<string>();
    for (const r of rows) {
      if (r.sourceCompany) names.add(r.sourceCompany);
      if (r.mapping?.department.company) names.add(r.mapping.department.company.name);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const focus = data?.focusDepartment && focusId === data.focusDepartment.id ? data.focusDepartment : null;
  const shown = rows.filter((r) => {
    if (status === "approved" && !r.mapping) return false;
    if (status === "unmapped" && r.mapping) return false;
    if (company !== "all" && r.sourceCompany !== company && r.mapping?.department.company?.name !== company) return false;
    if (focus && !(r.mapping?.department.id === focus.id || (!r.mapping && normalize(r.sourceName) === normalize(focus.name)))) return false;
    return matchesSearch(query, [r.sourceName, r.sourceId, r.mapping?.department.name, r.sourceCompany, r.mapping?.department.company?.name]);
  });
  const approvedCount = rows.filter((r) => r.mapping).length;

  const unmappedSources = useMemo(() => rows.filter((r) => !r.mapping && r.inSource).map((r) => ({ id: r.sourceId, name: r.sourceName ?? r.sourceId, company: r.sourceCompany })), [rows]);
  // The dialog works on a snapshot of the unmapped sources taken when it
  // opens, so the post-approval list refresh (which makes the approved
  // source "mapped") can't blank the source picker while the dialog is
  // still closing.
  const [dialogSources, setDialogSources] = useState<typeof unmappedSources>([]);
  const selectedSource = dialogSources.find((s) => s.id === sourceId) ?? null;
  const selectedTarget = data?.targets.find((t) => t.id === targetId) ?? null;

  const openApprove = (presetSourceId?: string) => {
    setDialogSources(unmappedSources);
    setSourceId(presetSourceId ?? "");
    setTargetId(focus?.eligible ? focus.id : "");
    setConfirmed(false);
    setApproveError(null);
    setDialogOpen(true);
  };

  const approve = async () => {
    if (!sourceId || !targetId || !confirmed || submitting) return;
    setSubmitting(true);
    setApproveError(null);
    try {
      const res = await fetch("/api/admin/sqlgeneral-user-sync/department-mapping", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sqlGeneralDepartmentId: sourceId, targetDepartmentId: targetId }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setApproveError(body?.error ?? "The mapping could not be approved.");
        return;
      }
      toast.success("SQLGeneral Department mapping approved");
      setDialogOpen(false);
      await load();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card id="sqlgeneral-department-mappings" ref={sectionRef} data-testid="sqlgeneral-department-mappings">
      <CardHeader className="flex flex-col gap-2 pb-2 sm:flex-row sm:items-center sm:justify-between">
        <CardTitle className="flex items-center gap-2 text-base">
          <GitMerge className="h-4 w-4" />
          SQLGeneral Department Mappings
        </CardTitle>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={load} disabled={loading}>
            {loading ? <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-2 h-3.5 w-3.5" />}
            Refresh
          </Button>
          <Button size="sm" onClick={() => openApprove()} disabled={!data || !data.source.ok} data-testid="mapping-approve-open">
            Approve mapping…
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          An approved mapping makes SQLGeneral synchronization resolve a SQLGeneral source department to one IT Helpdesk department by its ID, whatever company it sits under — required before a SQLGeneral-managed department can be moved to another company.
        </p>

        {focus && (
          <div className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 p-2 text-xs" data-testid="mapping-focus">
            <span>
              Showing mappings for <strong>{focus.name}</strong>
              {focus.company ? ` (${focus.company.name})` : ""}
            </span>
            {!focus.eligible && <span className="text-amber-700 dark:text-amber-400">{focus.ineligibleReason}</span>}
            <Button size="sm" variant="ghost" className="h-6 px-2" onClick={() => setFocusId(null)} data-testid="mapping-focus-clear">
              <X className="mr-1 h-3 w-3" /> Show all
            </Button>
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-[1fr_200px_160px]">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search source or target department…" className="pl-7" data-testid="mapping-search" />
          </div>
          <Select value={company} onValueChange={setCompany}>
            <SelectTrigger data-testid="mapping-company-filter">
              <SelectValue placeholder="All companies" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All companies</SelectItem>
              {companies.map((c) => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={status} onValueChange={(v) => setStatus(v as StatusFilter)}>
            <SelectTrigger data-testid="mapping-status-filter">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All statuses</SelectItem>
              <SelectItem value="approved">Approved</SelectItem>
              <SelectItem value="unmapped">No approved mapping</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {data && !data.source.ok && (
          <p className="flex items-start gap-2 rounded-md border border-amber-500/40 p-2 text-amber-800 dark:text-amber-300" role="alert" data-testid="mapping-source-error">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            SQLGeneral source departments could not be loaded ({data.source.reason}). Approved mappings are still listed; approving new ones is unavailable until SQLGeneral is reachable.
          </p>
        )}

        {loadError ? (
          <p className="flex items-start gap-2 rounded-md border border-destructive/40 p-2 text-destructive" role="alert" data-testid="mapping-load-error">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            {loadError}
          </p>
        ) : loading && !data ? (
          <div className="flex items-center gap-2 py-6 text-muted-foreground" data-testid="mapping-loading">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading SQLGeneral departments…
          </div>
        ) : (
          <>
            <p className="text-xs text-muted-foreground" data-testid="mapping-counts">
              {approvedCount} approved · {rows.length - approvedCount} without an approved mapping · showing {shown.length}
            </p>
            <div className="max-h-[480px] overflow-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>SQLGeneral department</TableHead>
                    <TableHead>Target department</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="hidden lg:table-cell">Approval</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} className="py-6 text-center text-muted-foreground" data-testid="mapping-empty">
                        {rows.length === 0 ? "No SQLGeneral departments or mappings yet." : "No departments match these filters."}
                      </TableCell>
                    </TableRow>
                  ) : (
                    shown.map((r) => (
                      <TableRow key={r.sourceId} data-mapping-source-id={r.sourceId} data-mapping-status={r.mapping ? "approved" : "unmapped"}>
                        <TableCell>
                          <p className="font-medium">{r.sourceName ?? <span className="italic text-muted-foreground">Not in current SQLGeneral data</span>}</p>
                          <p className="text-xs text-muted-foreground">
                            ID {r.sourceId}
                            {r.sourceCompany ? ` · ${r.sourceCompany}` : ""}
                            {r.sourceActive === false ? " · inactive in SQLGeneral" : ""}
                          </p>
                        </TableCell>
                        <TableCell>
                          {r.mapping ? (
                            <>
                              <p className="font-medium">{r.mapping.department.name}</p>
                              <p className="text-xs text-muted-foreground">
                                {r.mapping.department.company?.name ?? "No company"}
                                {r.mapping.department.businessUnit ? ` · ${r.mapping.department.businessUnit.name}` : ""}
                                {!r.mapping.department.isActive ? " · inactive" : ""}
                              </p>
                            </>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell>
                          {r.mapping ? (
                            <Badge className="bg-emerald-100 text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-900/40 dark:text-emerald-300">Approved</Badge>
                          ) : (
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="outline" className="text-amber-700 dark:text-amber-400">No approved mapping</Badge>
                              {r.inSource && data?.source.ok && (
                                <Button size="sm" variant="outline" className="h-7" onClick={() => openApprove(r.sourceId)} data-testid="mapping-row-approve">
                                  Approve…
                                </Button>
                              )}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">
                          {r.mapping ? (
                            <>
                              {r.mapping.approvedBy.name ?? r.mapping.approvedBy.email}
                              <br />
                              {formatDateTime(r.mapping.approvedAt)}
                            </>
                          ) : (
                            "—"
                          )}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </>
        )}
      </CardContent>

      <Dialog open={dialogOpen} onOpenChange={(o) => !submitting && setDialogOpen(o)}>
        <DialogContent className="sm:max-w-lg" data-testid="mapping-approve-dialog">
          <DialogHeader>
            <DialogTitle>Approve SQLGeneral Department mapping</DialogTitle>
            <DialogDescription>Choose the SQLGeneral source department and the IT Helpdesk department it should resolve to.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-1">
            <div className="space-y-2">
              <Label>SQLGeneral source department</Label>
              <SearchablePicker
                items={dialogSources}
                value={sourceId}
                onChange={(id) => {
                  setSourceId(id);
                  setConfirmed(false);
                }}
                label={(s) => s.name}
                secondary={(s) => s.company}
                placeholder="Select a SQLGeneral department"
                emptyText="Every SQLGeneral department already has an approved mapping."
                testId="mapping-source-picker"
                disabled={submitting}
              />
              <p className="text-xs text-muted-foreground" data-testid="mapping-source-company">
                Source company: {selectedSource?.company ?? "—"}
                {selectedSource ? ` · SQLGeneral ID ${selectedSource.id}` : ""}
              </p>
            </div>
            <div className="space-y-2">
              <Label>Target IT Helpdesk department</Label>
              <SearchablePicker
                items={data?.targets ?? []}
                value={targetId}
                onChange={(id) => {
                  setTargetId(id);
                  setConfirmed(false);
                }}
                label={(t) => t.name}
                secondary={(t) => t.company.name}
                placeholder="Select a target department"
                emptyText="No eligible department. Targets must be active, directly under a company, and that company must have an approved SQLGeneral Company mapping."
                testId="mapping-target-picker"
                disabled={submitting}
              />
              <p className="text-xs text-muted-foreground" data-testid="mapping-target-company">
                Target company: {selectedTarget?.company.name ?? "—"} · Only active departments directly under a company with an approved SQLGeneral Company mapping are offered.
              </p>
            </div>
            {selectedSource && selectedTarget && (
              <label className="flex items-start gap-2 rounded-md border p-3 text-sm" data-testid="mapping-confirmation">
                <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={submitting} data-testid="mapping-confirm-checkbox" />
                <span>
                  Future SQLGeneral synchronization will resolve <strong>{selectedSource.name}</strong> ({selectedSource.company ?? "no company"}) to <strong>{selectedTarget.name}</strong> ({selectedTarget.company.name}), by department ID, even if it is later moved to another company. Users of this SQLGeneral department are placed there on their next sync.
                </span>
              </label>
            )}
            {approveError && (
              <p className="flex items-start gap-2 rounded-md border border-destructive/40 p-2 text-sm text-destructive" role="alert" data-testid="mapping-approve-error">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                {approveError}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={submitting}>
              Cancel
            </Button>
            <Button onClick={approve} disabled={!sourceId || !targetId || !confirmed || submitting} data-testid="mapping-approve-submit">
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Approve Mapping
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
