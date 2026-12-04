"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ArrowRight, FolderKanban, Link2, Loader2, Pencil, Plus, Search, Trash2, Unlink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export interface ProjectParentRow {
  id: string;
  name: string;
  description: string | null;
  projectCount: number;
}
interface LinkedProject {
  id: string;
  title: string;
  projectRequestId: string | null;
  department: { id: string; name: string } | null;
}
interface LinkableProject extends LinkedProject {
  parent: { id: string; name: string } | null;
}

const SEARCH_DEBOUNCE_MS = 275;

async function readError(res: Response, fallback: string) {
  const body = await res.json().catch(() => ({}));
  return { message: (body?.error as string) ?? fallback, body };
}

/**
 * Administration -> Project Parent (ADMIN only — every API call is
 * re-checked server-side). Parents are global: Projects from any Workspace
 * and of any origin can be linked here. Association changes go through the
 * shared setProjectParent service (stale-write + reassignment checks).
 */
export function ProjectParentManager({ initialParents }: { initialParents: ProjectParentRow[] }) {
  const [parents, setParents] = useState<ProjectParentRow[]>(initialParents);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<{ id?: string; name: string; description: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<ProjectParentRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [managing, setManaging] = useState<ProjectParentRow | null>(null);

  const reload = useCallback(async (q: string) => {
    const res = await fetch(`/api/admin/project-parents${q.trim() ? `?search=${encodeURIComponent(q.trim())}` : ""}`);
    if (res.ok) setParents(await res.json());
  }, []);

  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    if (debounce.current) clearTimeout(debounce.current);
    debounce.current = setTimeout(() => reload(search), SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [search, reload]);

  const save = async () => {
    if (!form) return;
    if (!form.name.trim()) return toast.error("A name is required.");
    setSaving(true);
    try {
      const res = await fetch(form.id ? `/api/admin/project-parents/${form.id}` : "/api/admin/project-parents", {
        method: form.id ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: form.name, description: form.description }),
      });
      if (!res.ok) throw new Error((await readError(res, "Failed to save the Project Parent")).message);
      toast.success(form.id ? "Project Parent updated" : "Project Parent created");
      setForm(null);
      await reload(search);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/admin/project-parents/${deleting.id}`, { method: "DELETE" });
      if (!res.ok) {
        setDeleteError((await readError(res, "Failed to delete the Project Parent")).message);
        await reload(search);
        return;
      }
      toast.success(`${deleting.name} deleted`);
      setDeleting(null);
      await reload(search);
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-xs">
          <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search Parents…" className="pl-8" aria-label="Search Parents" />
        </div>
        <Button onClick={() => setForm({ name: "", description: "" })}>
          <Plus className="h-4 w-4 mr-2" />
          New Project Parent
        </Button>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table data-testid="project-parent-table">
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead className="hidden md:table-cell">Description</TableHead>
                  <TableHead>Projects</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {parents.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={4} className="py-8 text-center text-sm text-muted-foreground">
                      {search.trim() ? "No Project Parents match your search." : "No Project Parents yet."}
                    </TableCell>
                  </TableRow>
                ) : (
                  parents.map((p) => (
                    <TableRow key={p.id} data-parent-id={p.id}>
                      <TableCell className="font-medium">{p.name}</TableCell>
                      <TableCell className="hidden md:table-cell max-w-md truncate text-muted-foreground">{p.description ?? "—"}</TableCell>
                      <TableCell data-testid="project-count">
                        <Badge variant="secondary">{p.projectCount}</Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button variant="ghost" size="sm" onClick={() => setManaging(p)} aria-label={`Manage Projects of ${p.name}`}>
                            <FolderKanban className="h-4 w-4 sm:mr-1.5" />
                            <span className="hidden sm:inline">Projects</span>
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => setForm({ id: p.id, name: p.name, description: p.description ?? "" })} aria-label={`Edit ${p.name}`}>
                            <Pencil className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            onClick={() => {
                              setDeleteError(null);
                              setDeleting(p);
                            }}
                            aria-label={`Delete ${p.name}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <Dialog open={form !== null} onOpenChange={(o) => !o && !saving && setForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{form?.id ? "Edit Project Parent" : "New Project Parent"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1.5">
              <Label htmlFor="project-parent-name">Name *</Label>
              <Input id="project-parent-name" value={form?.name ?? ""} maxLength={120} onChange={(e) => setForm((f) => (f ? { ...f, name: e.target.value } : f))} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="project-parent-description">Description</Label>
              <Textarea id="project-parent-description" rows={3} maxLength={2000} value={form?.description ?? ""} onChange={(e) => setForm((f) => (f ? { ...f, description: e.target.value } : f))} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setForm(null)} disabled={saving}>
              Cancel
            </Button>
            <Button onClick={save} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleting !== null} onOpenChange={(o) => !o && !deleteBusy && setDeleting(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete Project Parent?</DialogTitle>
            <DialogDescription>
              {deleting?.name} will be permanently deleted. Only Parents without linked Projects can be deleted; Projects are never deleted.
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <p className="text-sm text-destructive" role="alert">
              {deleteError}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleting(null)} disabled={deleteBusy}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={confirmDelete} disabled={deleteBusy}>
              {deleteBusy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
              Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {managing && (
        <ParentProjectsDialog
          parent={managing}
          onClose={() => {
            setManaging(null);
            reload(search);
          }}
        />
      )}
    </div>
  );
}

function ParentProjectsDialog({ parent, onClose }: { parent: ProjectParentRow; onClose: () => void }) {
  const [linked, setLinked] = useState<LinkedProject[] | null>(null);
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<LinkableProject[]>([]);
  const [searching, setSearching] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<LinkableProject | null>(null);

  const loadLinked = useCallback(async () => {
    const res = await fetch(`/api/admin/project-parents/${parent.id}/projects`);
    setLinked(res.ok ? await res.json() : []);
  }, [parent.id]);
  useEffect(() => {
    loadLinked();
  }, [loadLinked]);

  const runSearch = useCallback(async (q: string) => {
    setSearching(true);
    try {
      const res = await fetch(`/api/admin/project-parents/linkable-projects?search=${encodeURIComponent(q.trim())}`);
      setResults(res.ok ? await res.json() : []);
    } finally {
      setSearching(false);
    }
  }, []);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
    if (!search.trim()) {
      setResults([]);
      return;
    }
    debounce.current = setTimeout(() => runSearch(search), SEARCH_DEBOUNCE_MS);
    return () => {
      if (debounce.current) clearTimeout(debounce.current);
    };
  }, [search, runSearch]);

  const link = async (p: LinkableProject, confirmReassign: boolean) => {
    setBusyId(p.id);
    try {
      const res = await fetch(`/api/admin/project-parents/${parent.id}/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: p.id, expectedCurrentParentId: p.parent?.id ?? null, confirmReassign }),
      });
      if (!res.ok) {
        const { message, body } = await readError(res, "Failed to link the Project");
        if (body?.code === "reassign_requires_confirmation" || body?.code === "stale_parent_association") {
          // Show the CURRENT association (it may just have changed) and ask again.
          const updated = { ...p, parent: body.currentParent ?? null };
          setResults((rs) => rs.map((r) => (r.id === p.id ? updated : r)));
          if (updated.parent && updated.parent.id !== parent.id) setConfirming(updated);
          toast.error(message);
          return;
        }
        throw new Error(message);
      }
      toast.success(`${p.title} linked to ${parent.name}`);
      setConfirming(null);
      setResults((rs) => rs.map((r) => (r.id === p.id ? { ...r, parent: { id: parent.id, name: parent.name } } : r)));
      await loadLinked();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusyId(null);
    }
  };

  const unlink = async (p: LinkedProject) => {
    setBusyId(p.id);
    try {
      const res = await fetch(`/api/admin/project-parents/${parent.id}/projects`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: p.id, expectedCurrentParentId: parent.id }),
      });
      if (!res.ok) throw new Error((await readError(res, "Failed to unlink the Project")).message);
      toast.success(`${p.title} unlinked`);
      setResults((rs) => rs.map((r) => (r.id === p.id ? { ...r, parent: null } : r)));
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusyId(null);
      await loadLinked();
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busyId && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        {confirming ? (
          <>
            <DialogHeader>
              <DialogTitle>Move Project to this Parent?</DialogTitle>
              <DialogDescription>{confirming.title} is already linked to another Parent.</DialogDescription>
            </DialogHeader>
            <div className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="rounded-md border px-2 py-1">{confirming.parent?.name}</span>
              <ArrowRight className="h-4 w-4 text-muted-foreground" />
              <span className="rounded-md border border-primary px-2 py-1 font-medium">{parent.name}</span>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirming(null)} disabled={!!busyId}>
                Cancel
              </Button>
              <Button onClick={() => link(confirming, true)} disabled={!!busyId}>
                {busyId && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                Move Project
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{parent.name} — Projects</DialogTitle>
              <DialogDescription>Link Projects from any Department. Unlinking never deletes a Project.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 min-w-0">
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Linked Projects ({linked?.length ?? "…"})
                </p>
                <div className="max-h-56 overflow-y-auto rounded-md border divide-y" data-testid="linked-projects">
                  {linked === null ? (
                    <p className="p-3 text-sm text-muted-foreground">Loading…</p>
                  ) : linked.length === 0 ? (
                    <p className="p-3 text-sm text-muted-foreground">No linked Projects.</p>
                  ) : (
                    linked.map((p) => (
                      <div key={p.id} className="flex items-center justify-between gap-2 p-2.5 text-sm" data-linked-project-id={p.id}>
                        <div className="min-w-0">
                          <Link href={`/projects/${p.id}`} className="block truncate font-medium text-primary hover:underline">
                            {p.title}
                          </Link>
                          <p className="truncate text-xs text-muted-foreground">
                            {p.department?.name ?? "No Department"} · {p.projectRequestId ? "From Project Request" : "Manual"}
                          </p>
                        </div>
                        <Button variant="outline" size="sm" onClick={() => unlink(p)} disabled={busyId === p.id} aria-label={`Unlink ${p.title}`}>
                          {busyId === p.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Unlink className="h-3.5 w-3.5 sm:mr-1.5" />}
                          <span className="hidden sm:inline">Unlink</span>
                        </Button>
                      </div>
                    ))
                  )}
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="link-project-search" className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Link Project
                </Label>
                <Input id="link-project-search" placeholder="Search Projects by title…" value={search} onChange={(e) => setSearch(e.target.value)} />
                {search.trim() && (
                  <div className="max-h-56 overflow-y-auto rounded-md border divide-y" data-testid="linkable-projects">
                    {searching && results.length === 0 ? (
                      <p className="p-3 text-sm text-muted-foreground">Searching…</p>
                    ) : results.length === 0 ? (
                      <p className="p-3 text-sm text-muted-foreground">No Projects found.</p>
                    ) : (
                      results.map((p) => {
                        const here = p.parent?.id === parent.id;
                        return (
                          <div key={p.id} className="flex items-center justify-between gap-2 p-2.5 text-sm" data-linkable-project-id={p.id}>
                            <div className="min-w-0">
                              <p className="truncate font-medium">{p.title}</p>
                              <p className="truncate text-xs text-muted-foreground">
                                {p.department?.name ?? "No Department"}
                                {p.parent && !here && <> · Currently in {p.parent.name}</>}
                              </p>
                            </div>
                            {here ? (
                              <Badge variant="secondary">Linked</Badge>
                            ) : (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busyId === p.id}
                                onClick={() => (p.parent ? setConfirming(p) : link(p, false))}
                                aria-label={`Link ${p.title}`}
                              >
                                {busyId === p.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Link2 className="h-3.5 w-3.5 sm:mr-1.5" />}
                                <span className="hidden sm:inline">Link</span>
                              </Button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={onClose} disabled={!!busyId}>
                Close
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
