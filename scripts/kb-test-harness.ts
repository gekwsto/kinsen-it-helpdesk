/**
 * Shared harness for the Knowledge Base integration suites: mocked session,
 * route-handler calls, fixture users/roles (fixture-only; never touches owner
 * roles, permissions, memberships or grants), and check()/summary output in
 * the integration-gate format ("N passed, M failed").
 */
import { mock } from "node:test";
import { membershipFixture } from "./membership-test-fixture";

export let passed = 0;
export let failed = 0;
export function check(label: string, condition: boolean | undefined | null, detail?: unknown) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)?.slice(0, 600)}` : ""}`); failed++; }
}
export function section(t: string) { console.log(`\n=== ${t} ===`); }
export function summary() {
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

/**
 * Removes every Knowledge Base file and import archive referenced by THIS
 * (disposable) database from UPLOAD_DIR, so a suite leaves no stored bytes
 * behind in a shared test upload directory. Refuses outside a disposable DB.
 */
export async function cleanupKbStorage(prisma: any) {
  const db = new URL(process.env.DATABASE_URL ?? "postgres://x/none").pathname.slice(1);
  if (!db.startsWith("kinsen_disposable_")) return;
  const { resolveKbPath, deleteImportArchive } = await import("@/lib/knowledge-base/storage");
  const fsp = await import("node:fs/promises");
  for (const f of await prisma.knowledgeBaseFile.findMany({ select: { storedPath: true } })) {
    const abs = resolveKbPath(f.storedPath);
    if (abs) await fsp.rm(abs, { force: true }).catch(() => undefined);
  }
  for (const r of await prisma.knowledgeBaseImportRun.findMany({ select: { archivePath: true } })) await deleteImportArchive(r.archivePath).catch(() => undefined);
}

export type U = { id: string; role: any; customRoleId: string | null };
let currentSession: { user: U } | null = null;

export async function initKbHarness() {
  mock.module("server-only", { namedExports: {} });
  mock.module("@/lib/auth", { namedExports: { auth: async () => currentSession, handlers: {}, signIn: async () => {}, signOut: async () => {} } });
  mock.module("next/headers", { namedExports: { cookies: async () => ({ get: () => undefined, getAll: () => [] }), headers: async () => new Headers() } });
  const realNextServer = await import("next/server");
  // Background work scheduled with after() is driven explicitly by the tests.
  mock.module("next/server", { namedExports: { ...realNextServer, after: (_cb: () => unknown) => {} } });
  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  return { prisma, NextRequest };
}

export function setSession(u: U | null) { currentSession = u ? { user: u } : null; }

export async function as<R>(u: U | null, fn: () => Promise<R>): Promise<R> {
  const prev = currentSession;
  setSession(u);
  try { return await fn(); } finally { currentSession = prev; }
}

export type ApiResult = { status: number; body: any; headers: Headers; bytes?: Buffer };

/** Calls a route handler as `u` and returns status + parsed JSON (or bytes). */
export async function call(u: U | null, handler: (req: any, ctx: any) => Promise<Response>, url: string, opts: { method?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string>; params?: Record<string, string>; bytes?: boolean } = {}): Promise<ApiResult> {
  const { NextRequest } = await import("next/server");
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: BodyInit | undefined = opts.raw;
  if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers["content-type"] = "application/json"; }
  const req = new NextRequest(`http://localhost${url}`, { method: opts.method ?? (body ? "POST" : "GET"), body, headers, ...(body instanceof ReadableStream ? { duplex: "half" } : {}) } as any);
  return as(u, async () => {
    try {
      const res = await handler(req, { params: Promise.resolve(opts.params ?? {}) });
      if (opts.bytes) return { status: res.status, body: null, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
      const text = await res.text();
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
      return { status: res.status, body: parsed, headers: res.headers };
    } catch (e: any) {
      return { status: -1, body: { thrown: e?.message ?? String(e) }, headers: new Headers() };
    }
  });
}

export function multipart(fields: Record<string, string | { name: string; data: Buffer; type?: string }>): { raw: BodyInit; headers: Record<string, string> } {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === "string") fd.append(k, v);
    else fd.append(k, new Blob([new Uint8Array(v.data)], { type: v.type ?? "application/pdf" }), v.name);
  }
  return { raw: fd, headers: {} };
}

export async function makeFixtures(prisma: any, tag: string) {
  const { Role, AuthProvider, DepartmentRole, MembershipSource } = await import("@prisma/client");
  const ids = { users: [] as string[], roles: [] as string[], roleKeys: [] as string[], depts: [] as string[], companies: [] as string[] };
  const run = `${tag}${Date.now()}`;
  const mkUser = async (t: string, role: any = Role.USER, customRoleId: string | null = null, isActive = true): Promise<U> => {
    const u = await prisma.user.create({ data: { email: `${run}-${t.toLowerCase()}@example.com`, name: `${tag} ${t}`, role, customRoleId, authProvider: AuthProvider.CREDENTIALS, isActive } });
    ids.users.push(u.id);
    return { id: u.id, role: u.role, customRoleId: u.customRoleId };
  };
  const mkRole = async (t: string, scope: "DEPARTMENT" | "GLOBAL", keys: string[]) => {
    const r = await prisma.customRole.create({ data: { key: `${run}_${t}`.toUpperCase().replace(/[^A-Z0-9_]/g, "_"), name: `${tag} ${t}`, isBuiltIn: false, scope, isActive: true } });
    ids.roles.push(r.id); ids.roleKeys.push(r.key);
    for (const k of keys) await prisma.rolePermission.create({ data: { roleKey: r.key, permissionId: (await prisma.permission.findUniqueOrThrow({ where: { key: k } })).id } });
    return r;
  };
  const mkCompany = async (t: string) => {
    const { normalizeCompanyName } = await import("@/lib/services/organization-normalization");
    const c = await prisma.company.create({ data: { name: `${tag} ${t} ${run}`, normalizedName: normalizeCompanyName(`${tag} ${t} ${run}`) } });
    ids.companies.push(c.id);
    return c;
  };
  const mkDept = async (t: string, companyId: string | null = null) => {
    const { createDepartment } = await import("@/lib/services/department-service");
    const d = await createDepartment({ name: `${tag} ${t} ${run}`, slug: `${run}-${t}`.toLowerCase().replace(/[^a-z0-9-]/g, "-"), ...(companyId ? { companyId } : {}) } as any);
    ids.depts.push(d.id);
    return d;
  };
  const member = (userId: string, departmentId: string, customRoleId: string | null, role: any = DepartmentRole.VIEWER) =>
    membershipFixture.create({ data: { userId, departmentId, role, customRoleId, source: MembershipSource.MANUAL, isPrimary: false, isActive: true } });
  return { ids, run, mkUser, mkRole, mkCompany, mkDept, member, Role };
}
