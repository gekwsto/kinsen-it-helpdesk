/**
 * Isolated, disposable PostgreSQL databases for DESTRUCTIVE tests.
 *
 * Migration tests and other tests that delete / recreate / rewrite
 * Permission definitions, RolePermission grants, built-in roles or other
 * existing configuration MUST NOT run against the shared local database
 * (they used to — and a cascade delete wiped an owner-configured grant).
 * They run here instead: a brand-new database on the SAME local server,
 * created from scratch with every migration (`prisma migrate deploy`) and,
 * by default, the installation seed — i.e. a fresh installation — then
 * DROPPED afterwards, whatever the outcome.
 *
 * Safety:
 *  - refuses any non-local database host;
 *  - the database name always starts with DISPOSABLE_DB_PREFIX, and
 *    `assertDisposableDatabase()` lets a destructive suite refuse to run
 *    anywhere else (defence in depth: never rely on cleanup alone);
 *  - the connection string is never printed (child output is captured and
 *    only shown, scrubbed, on failure).
 *
 * Usage (runner): node --env-file=.env --import tsx scripts/run-in-disposable-db.ts <suite-name> [--no-seed]
 */
import { spawnSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";

export const DISPOSABLE_DB_PREFIX = "kinsen_disposable_";

function baseUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set.");
  const u = new URL(raw);
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(u.hostname)) {
    throw new Error("Disposable databases are only created on a LOCAL PostgreSQL server — refusing.");
  }
  return u;
}

/** Scrubs anything that looks like a connection string / password from child output before it is ever shown. */
export function scrub(text: string): string {
  const raw = process.env.DATABASE_URL ?? "";
  let out = text.replace(/postgres(ql)?:\/\/[^\s"'`]+/gi, "postgresql://***");
  try {
    const pw = new URL(raw).password;
    if (pw) out = out.split(pw).join("***");
  } catch {
    /* ignore */
  }
  return out;
}

export function disposableUrl(name: string): string {
  const u = baseUrl();
  u.pathname = `/${name}`;
  return u.toString();
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, label: string) {
  const r = spawnSync(cmd, args, { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`${label} failed (exit ${r.status}):\n${scrub(`${r.stdout ?? ""}\n${r.stderr ?? ""}`).slice(-4000)}`);
  }
}

/** Creates, migrates (and by default seeds) a fresh database; returns its name and URL. */
export async function createDisposableDatabase(label: string, opts: { seed?: boolean } = {}): Promise<{ name: string; url: string }> {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 30);
  const name = `${DISPOSABLE_DB_PREFIX}${safeLabel}_${process.pid}_${Date.now()}`;
  const admin = new PrismaClient({ datasources: { db: { url: baseUrl().toString() } } });
  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.$disconnect();
  }
  const url = disposableUrl(name);
  const env = { ...process.env, DATABASE_URL: url, DIRECT_URL: url };
  try {
    run("npx", ["prisma", "migrate", "deploy"], env, "prisma migrate deploy (disposable)");
    if (opts.seed !== false) run("npx", ["tsx", "prisma/seed.ts"], { ...env, NODE_ENV: "production", ALLOW_MOCK_SEED: "false" }, "seed (disposable)");
  } catch (err) {
    await dropDisposableDatabase(name); // never leak a half-built database
    throw err;
  }
  return { name, url };
}

export async function dropDisposableDatabase(name: string): Promise<void> {
  if (!name.startsWith(DISPOSABLE_DB_PREFIX)) throw new Error("Refusing to drop a non-disposable database.");
  const admin = new PrismaClient({ datasources: { db: { url: baseUrl().toString() } } });
  try {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.$disconnect();
  }
}

/**
 * Guard for destructive suites: aborts unless the CURRENT connection is a
 * disposable database. Call before touching anything.
 */
export async function assertDisposableDatabase(prisma: { $queryRawUnsafe: <T = unknown>(q: string) => Promise<T> }): Promise<void> {
  const rows = await prisma.$queryRawUnsafe<{ db: string }[]>(`SELECT current_database() AS db`);
  const db = rows[0]?.db ?? "";
  if (!db.startsWith(DISPOSABLE_DB_PREFIX)) {
    console.error(
      "REFUSING TO RUN: this suite deletes/recreates authorization or configuration records and must run in an isolated disposable database.\n" +
        "Run it with: node --env-file=.env --import tsx scripts/run-in-disposable-db.ts <suite-name>"
    );
    process.exit(2);
  }
}
