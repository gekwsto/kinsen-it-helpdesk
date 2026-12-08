/**
 * Test-fixture helper for the Multi-Workspace model.
 *
 * Application code NEVER derives implementation Workspaces from
 * departmentId (no auto-copy, no hidden primary Workspace). Tests that seed
 * Projects/Activities directly through Prisma (bypassing the API, which
 * requires "Implemented by") must therefore attach their Workspaces
 * explicitly — this helper is that explicit step, used only by test
 * scripts.
 */
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";

type WorkspaceSpec = string | { departmentId: string; subDepartmentId?: string | null };
// A bare id never overwrites an existing association's sub-department.
const norm = (w: WorkspaceSpec): { departmentId: string; subDepartmentId?: string | null } => (typeof w === "string" ? { departmentId: w } : { departmentId: w.departmentId, subDepartmentId: w.subDepartmentId ?? null });

/** Attach implementation Workspaces to a Project (idempotent). */
export async function attachProjectWorkspaces(projectId: string, workspaces: WorkspaceSpec[]) {
  for (const w of workspaces.map(norm)) {
    await prisma.projectImplementationWorkspace.upsert({
      where: { projectId_departmentId: { projectId, departmentId: w.departmentId } },
      create: { projectId, departmentId: w.departmentId, subDepartmentId: w.subDepartmentId ?? null },
      update: w.subDepartmentId !== undefined ? { subDepartmentId: w.subDepartmentId } : {},
    });
  }
}

/** Attach implementation Workspaces to an Activity (idempotent). */
export async function attachActivityWorkspaces(activityId: string, workspaces: WorkspaceSpec[]) {
  for (const w of workspaces.map(norm)) {
    await prisma.activityImplementationWorkspace.upsert({
      where: { activityId_departmentId: { activityId, departmentId: w.departmentId } },
      create: { activityId, departmentId: w.departmentId, subDepartmentId: w.subDepartmentId ?? null },
      update: w.subDepartmentId !== undefined ? { subDepartmentId: w.subDepartmentId } : {},
    });
  }
}

/**
 * Convenience for single-department fixtures: give each listed Project /
 * Activity a Workspace equal to its own departmentId (and sub-department).
 * Explicit, test-only — the production equivalent was the one-time
 * migration backfill, never runtime behaviour.
 */
export async function attachOwnDepartmentWorkspaces(ids: { projectIds?: string[]; activityIds?: string[] }) {
  if (ids.projectIds?.length) {
    const rows = await prisma.project.findMany({ where: { id: { in: ids.projectIds } }, select: { id: true, departmentId: true, subDepartmentId: true } });
    for (const p of rows) if (p.departmentId) await attachProjectWorkspaces(p.id, [{ departmentId: p.departmentId, subDepartmentId: p.subDepartmentId }]);
  }
  if (ids.activityIds?.length) {
    const rows = await prisma.projectActivity.findMany({ where: { id: { in: ids.activityIds } }, select: { id: true, departmentId: true, subDepartmentId: true, projectId: true } });
    for (const a of rows) {
      if (!a.departmentId) continue;
      if (a.projectId) await attachProjectWorkspaces(a.projectId, [a.departmentId]);
      await attachActivityWorkspaces(a.id, [{ departmentId: a.departmentId, subDepartmentId: a.subDepartmentId }]);
    }
  }
}

type RouteHandler = (req: any, ...rest: any[]) => Promise<Response> | Response;

async function rebuild(req: any, body: unknown) {
  const { NextRequest } = await import("next/server");
  const headers = new Headers(req.headers);
  headers.set("content-type", "application/json");
  return new NextRequest(req.url, { method: req.method, headers, body: JSON.stringify(body) });
}

async function readJson(req: any): Promise<Record<string, unknown> | null> {
  if (!(req.headers?.get?.("content-type") ?? "").includes("application/json")) return null;
  try {
    return (await req.clone().json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Explicit, TEST-ONLY opt-in for suites whose subject is NOT Workspaces but
 * which create Projects/Activities through the real routes as fixtures:
 * when a request body omits `implementationWorkspaces`, supply "Implemented
 * by" = the record's own Department (Projects / standalone Activities), or —
 * for a Project Activity — the Project Workspace matching the Activity's
 * department (else the Project's first Workspace). Bodies that DO carry
 * `implementationWorkspaces` (including an explicit empty array) pass
 * through untouched. Application code never does this; rejection without
 * Workspaces is covered by scripts/test-multi-workspace.ts.
 */
export function withImplementedBy<H extends RouteHandler>(kind: "project" | "activity" | "setup", handler: H): H {
  return (async (req: any, ...rest: any[]) => {
    const body = await readJson(req);
    if (!body || body.implementationWorkspaces !== undefined) return handler(req, ...rest);
    let departmentId: string | null = typeof body.departmentId === "string" ? body.departmentId : null;
    if (kind === "setup" && !departmentId) {
      const params = await rest[0]?.params;
      const request = params?.id ? await prisma.projectRequest.findUnique({ where: { id: params.id }, select: { departmentId: true } }) : null;
      departmentId = request?.departmentId ?? null;
    }
    if (kind === "activity" && typeof body.projectId === "string") {
      const ws = await prisma.projectImplementationWorkspace.findMany({ where: { projectId: body.projectId }, select: { departmentId: true }, orderBy: { createdAt: "asc" } });
      const project = await prisma.project.findUnique({ where: { id: body.projectId }, select: { departmentId: true } });
      const wanted = departmentId ?? project?.departmentId ?? null;
      departmentId = ws.find((w) => w.departmentId === wanted)?.departmentId ?? ws[0]?.departmentId ?? wanted;
    }
    if (!departmentId) return handler(req, ...rest);
    return handler(await rebuild(req, { ...body, implementationWorkspaces: [{ departmentId }] }), ...rest);
  }) as H;
}

// ─── Transactional fixture creation (database integrity rules) ─────────────
//
// Since 20261209100000_multi_workspace_integrity, PostgreSQL itself rejects
// (at COMMIT) any Project/Activity without implementation Workspaces, and any
// Activity Workspace outside its Project's. Fixtures therefore create the
// record AND its associations in ONE transaction — exactly like the
// application. `workspaces` is explicit when the test cares; when omitted the
// fixture is implemented by its own Department (a TEST-ONLY convenience that
// mirrors the migration's historical rule; production code never does this).

type AnyClient = any;
type CreateArgs = { data: any; select?: any; include?: any };

async function inTx<T>(client: AnyClient, fn: (tx: AnyClient) => Promise<T>): Promise<T> {
  return typeof client.$transaction === "function" ? client.$transaction(fn, { timeout: 20000 }) : fn(client);
}

/**
 * A legacy NULL-department fixture row only exists, post-migration, in its
 * migrated form: implemented by the legacy default Department (migration
 * steps 3/5). Test-only; production code never resolves a Workspace.
 */
async function legacyWorkspace(client: AnyClient): Promise<string | null> {
  // Resolved through the SAME client the fixture writes with (never the
  // global app client): an isolated database — e.g. the temporary databases
  // of verify-working-days-backfill.ts — must get ITS OWN legacy Department,
  // not the id of the one in the default database. Same slug rule as
  // getDefaultLegacyDepartmentId (lib/services/department-service.ts).
  const slug = process.env.DEFAULT_DEPARTMENT_SLUG || "it";
  const department = await client.department.findUnique({ where: { slug }, select: { id: true } });
  return department?.id ?? null;
}

async function ensureProjectWorkspaces(tx: AnyClient, projectId: string, workspaces?: WorkspaceSpec[]) {
  const row = await tx.project.findUniqueOrThrow({ where: { id: projectId }, select: { departmentId: true, subDepartmentId: true, subDepartment: { select: { departmentId: true } } } });
  const legacy = !workspaces && !row.departmentId ? await legacyWorkspace(tx) : null;
  const specs = (workspaces?.map(norm)) ?? (row.departmentId ? [{ departmentId: row.departmentId, subDepartmentId: row.subDepartment?.departmentId === row.departmentId ? row.subDepartmentId : null }] : legacy ? [{ departmentId: legacy, subDepartmentId: null }] : []);
  if (specs.length === 0) throw new Error(`fixture: Project ${projectId} has no Department Belongs to and no explicit Workspaces — not a valid post-migration Project`);
  for (const w of specs) {
    await tx.projectImplementationWorkspace.upsert({
      where: { projectId_departmentId: { projectId, departmentId: w.departmentId } },
      create: { projectId, departmentId: w.departmentId, subDepartmentId: w.subDepartmentId ?? null },
      update: {},
    });
  }
}

async function ensureActivityWorkspaces(tx: AnyClient, activityId: string, workspaces?: WorkspaceSpec[]) {
  const row = await tx.projectActivity.findUniqueOrThrow({ where: { id: activityId }, select: { departmentId: true, subDepartmentId: true, projectId: true, subDepartment: { select: { departmentId: true } } } });
  const legacy = !workspaces && !row.departmentId ? await legacyWorkspace(tx) : null;
  const specs = (workspaces?.map(norm)) ?? (row.departmentId ? [{ departmentId: row.departmentId, subDepartmentId: row.subDepartment?.departmentId === row.departmentId ? row.subDepartmentId : null }] : legacy ? [{ departmentId: legacy, subDepartmentId: null }] : []);
  if (specs.length === 0) throw new Error(`fixture: Activity ${activityId} has no Department Belongs to and no explicit Workspaces — not a valid post-migration Activity`);
  for (const w of specs) {
    // Fixture convenience (no longer a rule — Activity Workspaces are independent):
    // the parent Project is implemented by it too, so existing fixtures keep their shape.
    if (row.projectId) {
      await tx.projectImplementationWorkspace.upsert({
        where: { projectId_departmentId: { projectId: row.projectId, departmentId: w.departmentId } },
        create: { projectId: row.projectId, departmentId: w.departmentId },
        update: {},
      });
    }
    await tx.activityImplementationWorkspace.upsert({
      where: { activityId_departmentId: { activityId, departmentId: w.departmentId } },
      create: { activityId, departmentId: w.departmentId, subDepartmentId: w.subDepartmentId ?? null },
      update: {},
    });
  }
}

/** Drop-in for `client.project.create(args)`: Project + Workspaces (+ Workspaces of nested Activities) in one transaction. */
export async function fixtureCreateProject<A extends Prisma.ProjectCreateArgs>(client: AnyClient, args: Prisma.SelectSubset<A, Prisma.ProjectCreateArgs>, opts: { workspaces?: WorkspaceSpec[] } = {}): Promise<Prisma.ProjectGetPayload<A>> {
  return inTx(client, async (tx) => {
    const created = await tx.project.create(args);
    const id = created?.id ?? (await tx.project.findFirstOrThrow({ where: { title: (args as CreateArgs).data.title }, orderBy: { createdAt: "desc" }, select: { id: true } })).id;
    await ensureProjectWorkspaces(tx, id, opts.workspaces);
    for (const a of await tx.projectActivity.findMany({ where: { projectId: id, implementationWorkspaces: { none: {} } }, select: { id: true } })) await ensureActivityWorkspaces(tx, a.id);
    return created;
  });
}

/** Drop-in for `client.projectActivity.create(args)`: Activity + Workspaces in one transaction (its Project gains a missing Workspace — fixture convenience). */
export async function fixtureCreateActivity<A extends Prisma.ProjectActivityCreateArgs>(client: AnyClient, args: Prisma.SelectSubset<A, Prisma.ProjectActivityCreateArgs>, opts: { workspaces?: WorkspaceSpec[] } = {}): Promise<Prisma.ProjectActivityGetPayload<A>> {
  return inTx(client, async (tx) => {
    const created = await tx.projectActivity.create(args);
    const id = created?.id ?? (await tx.projectActivity.findFirstOrThrow({ where: { title: (args as CreateArgs).data.title }, orderBy: { createdAt: "desc" }, select: { id: true } })).id;
    await ensureActivityWorkspaces(tx, id, opts.workspaces);
    return created;
  });
}

/** Drop-in for `client.projectActivity.createMany({ data: [...] })`. */
export async function fixtureCreateManyActivities(client: AnyClient, args: { data: Prisma.ProjectActivityCreateManyInput[] }): Promise<{ count: number }> {
  return inTx(client, async (tx) => {
    const rows = await tx.projectActivity.createManyAndReturn({ data: args.data, select: { id: true } });
    for (const r of rows) await ensureActivityWorkspaces(tx, r.id);
    return { count: rows.length };
  });
}
