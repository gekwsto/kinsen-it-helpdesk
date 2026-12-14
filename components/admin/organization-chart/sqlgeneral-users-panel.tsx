"use client";

import { formatDateTime } from "@/lib/utils";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, RefreshCw, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { SqlGeneralDepartmentMappings } from "@/components/admin/organization-chart/sqlgeneral-department-mappings";

type PlanAction = "provision" | "queue" | "unchanged" | "skipped" | "conflict";
interface PlanRow {
  username: string;
  mail: string | null;
  company: string | null;
  department: string | null;
  action: PlanAction;
  reason: string;
  reasonLabel: string;
  attemptStatus: string | null;
}
interface Preview {
  counts: { total: number; provision: number; queue: number; unchanged: number; skipped: number; conflict: number };
  rows: PlanRow[];
  syncEnabled: boolean;
  primaryPlacementEnabled: boolean;
}
type Counts = { total: number; provisioned: number; queued: number; unchanged: number; skipped: number; conflict: number; failed: number };
type Placement = { queued: number; processing: number; placed: number; failed: number; other: number };
type Progress = { phase: "queued" | "planning" | "applying" | "completed" | "failed"; applied: number; planned: number; takeovers: number; lastHeartbeatAt: string | null } | null;

function progressText(status: string, p: Progress): string | null {
  if (!p || status !== "RUNNING") return null;
  if (p.phase === "queued") return "Waiting for the background worker to start…";
  if (p.phase === "planning") return "Planning: reading SQLGeneral and Microsoft Entra…";
  return `Applying: ${p.applied} of ${p.planned} users processed${p.takeovers ? ` (resumed ${p.takeovers}×)` : ""}`;
}
interface RunRow {
  id: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
  lastError: string | null;
  counts: Counts | null;
  placement: Placement | null;
  progress: Progress;
}
interface RunDetail extends Omit<RunRow, "placement"> {
  placement: Placement;
  primaryPlacementEnabled: boolean;
  users: { userId: string; email: string | null; name: string | null; provisioned: boolean; status: string | null; lastError: string | null }[];
  issues: { username: string; mail: string | null; category: string; reason: string; reasonLabel: string }[];
  issuesTruncated: boolean;
}

const ACTION_LABEL: Record<PlanAction, string> = { provision: "New user", queue: "Queue placement", unchanged: "Unchanged", skipped: "Skipped", conflict: "Conflict" };
const ACTION_CLASS: Record<PlanAction, string> = {
  provision: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300",
  queue: "bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300",
  unchanged: "bg-muted text-muted-foreground",
  skipped: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300",
  conflict: "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300",
};
const PLACEMENT_LABEL: Record<string, string> = {
  PENDING: "Queued — waiting for worker",
  PROCESSING: "Processing",
  SUCCEEDED: "Placed",
  FAILED_PERMANENT: "Placement failed",
  SKIPPED_NO_USERNAME: "No username",
};

function Stat({ label, value, testId, tone }: { label: string; value: number | string; testId: string; tone?: string }) {
  return (
    <div className="rounded-lg border p-3" data-testid={testId}>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className={`text-xl font-semibold ${tone ?? ""}`}>{value}</p>
    </div>
  );
}

/**
 * Organization -> SQLGeneral Users (organization.sqlgeneralSync). One
 * "Synchronize Users" action: read-only Preview, then explicit Apply.
 * Apply provisions + queues; PLACEMENT is done by the existing background
 * worker, so results distinguish provisioned / queued / processing / placed
 * / failed — a queued user is never shown as synchronized.
 */
export function SqlGeneralUsersPanel({ mappingDepartmentId = null }: { mappingDepartmentId?: string | null } = {}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [filter, setFilter] = useState<PlanAction | "all">("all");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [detail, setDetail] = useState<RunDetail | null>(null);

  const loadRuns = useCallback(async () => {
    const res = await fetch("/api/admin/sqlgeneral-user-sync/synchronize/runs");
    if (res.ok) setRuns(await res.json());
  }, []);
  useEffect(() => {
    loadRuns();
  }, [loadRuns]);

  const runPreview = async () => {
    setPreviewing(true);
    setPreviewError(null);
    try {
      const res = await fetch("/api/admin/sqlgeneral-user-sync/synchronize/preview", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPreview(null);
        setPreviewError(body?.error ?? "Preview failed.");
        return;
      }
      setPreview(body);
      setFilter("all");
    } finally {
      setPreviewing(false);
    }
  };

  const openDetail = async (id: string) => {
    const res = await fetch(`/api/admin/sqlgeneral-user-sync/synchronize/runs/${id}`);
    if (res.ok) setDetail(await res.json());
    else toast.error("Could not load the run.");
  };

  const apply = async () => {
    setApplying(true);
    try {
      const res = await fetch("/api/admin/sqlgeneral-user-sync/synchronize/apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirm: true }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body?.error ?? "Synchronize Users failed.");
        if (body?.code === "sync_already_running" && body.runId) {
          setConfirmOpen(false);
          await loadRuns();
          await openDetail(body.runId);
        }
        return;
      }
      // 202: the run is persisted; the background worker does the work.
      toast.success("Synchronize Users started — it runs in the background. Use Refresh status to follow progress.");
      setConfirmOpen(false);
      setPreview(null);
      await loadRuns();
      await openDetail(body.runId);
    } finally {
      setApplying(false);
    }
  };

  const shownRows = useMemo(() => (preview ? (filter === "all" ? preview.rows : preview.rows.filter((r) => r.action === filter)) : []), [preview, filter]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto" data-testid="sqlgeneral-users-panel">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Users className="h-4 w-4" />
            Synchronize Users from SQLGeneral
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Creates missing kinsen.gr / saracakis.gr users who are active in SQLGeneral and verified in Microsoft Entra, and queues every matched user for SQLGeneral placement. Companies and Departments are created by the placement worker as needed. Nothing is ever deleted, deactivated or reactivated, and roles and memberships are not changed.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={runPreview} disabled={previewing}>
              {previewing ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-2" />}
              Synchronize Users
            </Button>
            <span className="text-xs text-muted-foreground">Starts with a read-only preview — nothing changes until you apply.</span>
          </div>
          {previewError && (
            <p className="flex items-start gap-2 rounded-md border border-destructive/40 p-2 text-destructive" role="alert">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              {previewError}
            </p>
          )}
        </CardContent>
      </Card>

      {preview && (
        <Card data-testid="sync-preview">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Preview</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <Stat label="SQLGeneral records" value={preview.counts.total} testId="preview-total" />
              <Stat label="New users" value={preview.counts.provision} testId="preview-provision" tone="text-emerald-600" />
              <Stat label="Queue placement" value={preview.counts.queue} testId="preview-queue" tone="text-blue-600" />
              <Stat label="Unchanged" value={preview.counts.unchanged} testId="preview-unchanged" />
              <Stat label="Skipped" value={preview.counts.skipped} testId="preview-skipped" tone="text-amber-600" />
              <Stat label="Conflicts" value={preview.counts.conflict} testId="preview-conflict" tone="text-red-600" />
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge variant={preview.syncEnabled ? "secondary" : "destructive"}>SQLGeneral sync {preview.syncEnabled ? "enabled" : "disabled"}</Badge>
              <Badge variant="secondary">Primary placement {preview.primaryPlacementEnabled ? "on" : "off (secondary membership only)"}</Badge>
            </div>
            <div className="flex flex-wrap gap-1">
              {(["all", "provision", "queue", "unchanged", "skipped", "conflict"] as const).map((f) => (
                <Button key={f} size="sm" variant={filter === f ? "default" : "outline"} onClick={() => setFilter(f)}>
                  {f === "all" ? "All" : ACTION_LABEL[f]}
                </Button>
              ))}
            </div>
            <div className="max-h-[420px] overflow-auto rounded-md border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead className="hidden md:table-cell">SQLGeneral placement</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="hidden sm:table-cell">Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shownRows.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={4} className="py-6 text-center text-muted-foreground">No records.</TableCell>
                    </TableRow>
                  ) : (
                    shownRows.map((r, i) => (
                      <TableRow key={`${r.username}-${i}`} data-preview-username={r.username} data-preview-action={r.action}>
                        <TableCell>
                          <p className="font-medium">{r.mail ?? "—"}</p>
                          <p className="text-xs text-muted-foreground">{r.username}</p>
                        </TableCell>
                        <TableCell className="hidden md:table-cell text-xs text-muted-foreground">{[r.company, r.department].filter(Boolean).join(" / ") || "—"}</TableCell>
                        <TableCell>
                          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${ACTION_CLASS[r.action]}`}>{ACTION_LABEL[r.action]}</span>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell text-xs text-muted-foreground">{r.reasonLabel}</TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!preview.syncEnabled && <span className="text-xs text-destructive">Apply is unavailable while SQLGeneral sync is disabled (SQLGENERAL_SYNC_ENABLED).</span>}
              <Button variant="outline" onClick={() => setPreview(null)}>
                Close preview
              </Button>
              <Button onClick={() => setConfirmOpen(true)} disabled={!preview.syncEnabled || preview.counts.provision + preview.counts.queue === 0}>
                Apply…
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <SqlGeneralDepartmentMappings focusDepartmentId={mappingDepartmentId} />

      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-base">Run history</CardTitle>
          <Button size="sm" variant="outline" onClick={loadRuns} aria-label="Refresh run history">
            <RefreshCw className="h-3.5 w-3.5 sm:mr-1.5" />
            <span className="hidden sm:inline">Refresh status</span>
          </Button>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table data-testid="sync-runs">
              <TableHeader>
                <TableRow>
                  <TableHead>Started</TableHead>
                  <TableHead>Run</TableHead>
                  <TableHead>Created / queued</TableHead>
                  <TableHead>Placement (live)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-6 text-center text-muted-foreground">No runs yet.</TableCell>
                  </TableRow>
                ) : (
                  runs.map((r) => (
                    <TableRow key={r.id} className="cursor-pointer" onClick={() => openDetail(r.id)} data-run-id={r.id}>
                      <TableCell className="text-xs">{formatDateTime(r.startedAt)}</TableCell>
                      <TableCell>
                        <Badge variant={r.status === "SUCCEEDED" ? "secondary" : r.status === "RUNNING" ? "outline" : "destructive"}>{r.status}</Badge>
                      </TableCell>
                      <TableCell className="text-xs" data-testid="run-counts">
                        {progressText(r.status, r.progress) && <p className="font-medium text-blue-600 dark:text-blue-400" data-testid="run-progress">{progressText(r.status, r.progress)}</p>}
                        {r.counts ? (
                          <>
                            {r.counts.provisioned} created · {r.counts.queued} queued
                            <span className="text-muted-foreground"> · {r.counts.skipped} skipped · {r.counts.conflict} conflicts{r.counts.failed ? ` · ${r.counts.failed} failed` : ""}</span>
                          </>
                        ) : (
                          "—"
                        )}
                      </TableCell>
                      <TableCell className="text-xs" data-testid="run-placement">
                        {r.placement ? (
                          <>
                            {r.placement.placed} placed · {r.placement.queued} queued · {r.placement.processing} processing
                            {r.placement.failed ? <span className="text-destructive"> · {r.placement.failed} failed</span> : null}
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
        </CardContent>
      </Card>

      <Dialog open={confirmOpen} onOpenChange={(o) => !applying && setConfirmOpen(o)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Apply Synchronize Users?</DialogTitle>
            <DialogDescription>
              About {preview?.counts.provision ?? 0} new users will be created and {(preview?.counts.provision ?? 0) + (preview?.counts.queue ?? 0)} users queued for SQLGeneral placement (re-checked when the run executes). The run is processed by the background worker in batches; placement, including any missing Companies and Departments, follows over the next minutes. Skipped and conflicting records are not changed.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={applying}>
              Cancel
            </Button>
            <Button onClick={apply} disabled={applying}>
              {applying && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Apply
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={detail !== null} onOpenChange={(o) => !o && setDetail(null)}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>Synchronize Users — run details</DialogTitle>
            <DialogDescription>{detail && formatDateTime(detail.startedAt)} · Placement status is live from the worker queue.</DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="min-w-0 space-y-3 text-sm" data-testid="run-detail">
              {progressText(detail.status, detail.progress) && (
                <p className="flex items-center gap-2 rounded-md border border-blue-300 bg-blue-50 p-2 text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100" data-testid="detail-progress">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {progressText(detail.status, detail.progress)}
                </p>
              )}
              {detail.counts && (
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
                  <Stat label="Created" value={detail.counts.provisioned} testId="detail-provisioned" />
                  <Stat label="Queued" value={detail.counts.queued} testId="detail-queued" />
                  <Stat label="Unchanged" value={detail.counts.unchanged} testId="detail-unchanged" />
                  <Stat label="Skipped" value={detail.counts.skipped} testId="detail-skipped" />
                  <Stat label="Conflicts" value={detail.counts.conflict} testId="detail-conflict" />
                  <Stat label="Failed" value={detail.counts.failed} testId="detail-failed" />
                </div>
              )}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Stat label="Waiting for worker" value={detail.placement.queued} testId="detail-placement-queued" />
                <Stat label="Processing" value={detail.placement.processing} testId="detail-placement-processing" />
                <Stat label="Placed" value={detail.placement.placed} testId="detail-placement-placed" tone="text-emerald-600" />
                <Stat label="Placement failed" value={detail.placement.failed} testId="detail-placement-failed" tone="text-red-600" />
              </div>
              <div className="max-h-56 overflow-auto rounded-md border divide-y">
                {detail.users.length === 0 ? (
                  <p className="p-3 text-muted-foreground">No users were created or queued by this run.</p>
                ) : (
                  detail.users.map((u) => (
                    <div key={u.userId} className="flex flex-wrap items-center justify-between gap-2 p-2" data-run-user={u.email ?? u.userId}>
                      <div className="min-w-0">
                        <p className="truncate font-medium">{u.email ?? u.userId}</p>
                        <p className="text-xs text-muted-foreground">{u.provisioned ? "Created by this run" : "Existing user"}{u.lastError && u.status !== "SUCCEEDED" ? ` · ${u.lastError}` : ""}</p>
                      </div>
                      <Badge variant={u.status === "FAILED_PERMANENT" ? "destructive" : "secondary"}>{u.status ? PLACEMENT_LABEL[u.status] ?? u.status : "Not queued"}</Badge>
                    </div>
                  ))
                )}
              </div>
              {detail.issues.length > 0 && (
                <div className="max-h-48 overflow-auto rounded-md border divide-y" data-testid="run-issues">
                  {detail.issues.map((i, idx) => (
                    <div key={idx} className="flex flex-wrap items-center justify-between gap-2 p-2 text-xs">
                      <span className="min-w-0 truncate">{i.mail ?? i.username}</span>
                      <span className="text-muted-foreground">
                        <span className="font-medium capitalize">{i.category}</span> — {i.reasonLabel}
                      </span>
                    </div>
                  ))}
                  {detail.issuesTruncated && <p className="p-2 text-xs text-muted-foreground">More issues were recorded than shown.</p>}
                </div>
              )}
              {detail.lastError && <p className="text-xs text-destructive">{detail.lastError}</p>}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => detail && openDetail(detail.id)}>
              Refresh status
            </Button>
            <Button onClick={() => setDetail(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
