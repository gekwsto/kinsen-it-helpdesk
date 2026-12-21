/**
 * Runs one BROWSER suite against a fresh, isolated, disposable database and
 * its own app server — for suites that mutate installation-wide
 * configuration (e.g. browser-verify-activity-progress-sla edits the
 * organization-wide Activity Progress percentages and On Hold flag), which
 * must never run against the shared local database.
 *
 *   create → migrate → seed (throwaway admin password) → `next start` on its
 *   own port with DATABASE_URL = the disposable database → run the suite →
 *   stop that server → DROP the database, always.
 *
 * Uses the current production build (.next) — run `npx next build` first.
 * SQLGeneral is the test mock (never a real service) and sync is disabled.
 *
 * --sqlgeneral-sync: for suites that exercise SQLGeneral synchronization
 * (browser-verify-sqlgeneral-users-tab). Enables SQLGENERAL_SYNC_ENABLED on
 * the disposable server only, with a random test CRON_SECRET. Still never
 * reaches an external system: SQLGeneral is the `.invalid` mock host (the
 * preload refuses anything else), and Microsoft Graph / Entra settings are
 * forced to the placeholder "dummy", which the Graph client rejects before
 * making any request.
 *
 * Usage: node --env-file=.env --import tsx scripts/run-browser-suite-in-disposable-db.ts <suite-name> [port] [--sqlgeneral-sync]
 * Exit code = the suite's exit code (or 1 on harness failure).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDisposableDatabase, dropDisposableDatabase, scrub } from "./test-support-disposable-db";

async function main() {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const suite = args[0];
  const port = Number(args[1] ?? 3200);
  const sqlgeneralSync = process.argv.includes("--sqlgeneral-sync");
  if (!suite || !/^browser-verify-[a-z0-9-]+$/.test(suite) || !Number.isInteger(port)) {
    console.error("Usage: run-browser-suite-in-disposable-db.ts <browser-verify-suite-name> [port] [--sqlgeneral-sync]");
    process.exit(1);
  }
  const password = `Disposable-${Date.now()}-Pw!`;
  process.env.ADMIN_PASSWORD = password; // the disposable admin's throwaway password (seed reads it)
  const db = await createDisposableDatabase(suite);
  console.log(`[disposable-db] created + migrated + seeded: ${db.name}`);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "disposable-browser-"));
  const base = `http://localhost:${port}`;
  // The SQLGeneral mock's department list: the caller's file if given, else empty.
  const mockDepartmentsFile = process.env.SQLGENERAL_MOCK_DEPARTMENTS_FILE || path.join(workDir, "sg-mock-departments.json");
  if (!process.env.SQLGENERAL_MOCK_DEPARTMENTS_FILE) fs.writeFileSync(mockDepartmentsFile, "[]");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: db.url,
    DIRECT_URL: db.url,
    NEXTAUTH_URL: base,
    APP_URL: base,
    UPLOAD_DIR: path.join(workDir, "uploads"),
    SQLGENERAL_API_BASE_URL: "https://sqlgeneral-mock.invalid",
    SQLGENERAL_TENANT_ID: "mock-tenant",
    SQLGENERAL_CLIENT_ID: "mock-client",
    SQLGENERAL_CLIENT_SECRET: "mock-secret-value",
    SQLGENERAL_SCOPE: "api://sqlgeneral-mock/.default",
    SQLGENERAL_SYNC_ENABLED: sqlgeneralSync ? "true" : "false",
    SQLGENERAL_MOCK_DEPARTMENTS_FILE: mockDepartmentsFile,
    ...(sqlgeneralSync && {
      CRON_SECRET: `disposable-cron-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      GRAPH_TENANT_ID: "dummy",
      GRAPH_CLIENT_ID: "dummy",
      GRAPH_CLIENT_SECRET: "dummy",
      AZURE_AD_TENANT_ID: "dummy",
      AUTH_MICROSOFT_ENTRA_ID_TENANT_ID: "dummy",
      AUTH_MICROSOFT_ENTRA_ID_SECRET: "dummy",
    }),
  };
  const serverLog = path.join(workDir, "server.log");
  const server = spawn(path.resolve("node_modules/.bin/next"), ["start", "-p", String(port)], {
    env: { ...env, NODE_OPTIONS: `--require ${path.resolve("scripts/browser-sqlgeneral-mock-preload.cjs")}` },
    stdio: ["ignore", fs.openSync(serverLog, "w"), fs.openSync(serverLog, "a")],
    detached: true,
  });
  let code = 1;
  try {
    let up = false;
    for (let i = 0; i < 90 && !up; i++) {
      up = await fetch(`${base}/login`).then((r) => r.status === 200, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!up) throw new Error(`server on port ${port} did not start (log: ${serverLog})`);
    const r = spawnSync(
      process.execPath,
      ["--experimental-test-module-mocks", "--require", "./scripts/test-support-server-only-stub.cjs", "--import", "tsx", `scripts/${suite}.ts`],
      // --env-file is deliberately NOT passed: .env can never override the disposable DATABASE_URL.
      { env: { ...env, BASE_URL: base, VERIFY_EMAIL: "admin@kinsen.gr", VERIFY_PASSWORD: password }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
    );
    process.stdout.write(scrub(r.stdout ?? ""));
    process.stderr.write(scrub(r.stderr ?? ""));
    code = r.status ?? 1;
  } catch (err) {
    console.error(scrub(err instanceof Error ? err.message : String(err)));
  } finally {
    try { process.kill(-server.pid!, "SIGTERM"); } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 1500));
    await dropDisposableDatabase(db.name);
    fs.rmSync(workDir, { recursive: true, force: true });
    console.log(`[disposable-db] server stopped; dropped: ${db.name}`);
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(scrub(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
