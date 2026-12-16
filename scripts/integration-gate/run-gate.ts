/**
 * Official integration gate runner — see scripts/integration-gate/README.md.
 *
 *   node --env-file=.env --import tsx scripts/integration-gate/run-gate.ts [options]
 *
 * Options:
 *   --base-url <url>     app for live-http suites (default http://localhost:3000)
 *   --concurrency <n>    parallel isolated-database suites (default 4)
 *   --timeout <sec>      per-suite timeout (default 900)
 *   --out <dir>          logs + summary directory (default: a new temp dir)
 *   --only <a,b,…>       targeted run of named suites (never reported as the full gate)
 *   --skip-live-http     do not run live-http suites (the run is then INCOMPLETE, exit 3)
 *   --list               print the manifest classification and exit
 *
 * Exit: 0 PASS · 1 FAIL · 2 configuration / manifest error · 3 INCOMPLETE.
 *
 * Guarantees: every scripts/test-*.ts suite must be in manifest.json (an
 * unlisted or missing suite is a configuration error — nothing is silently
 * skipped); destructive suites only ever run in a throwaway database; the
 * database must be local; outbound network is blocked and external
 * credentials blanked; a suite passes only with exit 0 AND its own
 * "N passed, 0 failed" summary; owner authorization data, synthetic records,
 * temporary databases and test uploads are verified after the run.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Mode = "standard" | "isolated" | "live-http" | "excluded";
interface Entry { mode: Mode; destructive?: boolean; reason?: string; notes?: string }
interface Result { suite: string; mode: Mode; status: "PASS" | "FAIL" | "SKIPPED"; detail: string; seconds: number }

const REPO = process.cwd();
const GATE_DIR = path.join(REPO, "scripts/integration-gate");
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const SUMMARY_RE = /(\d+) (?:checks )?passed, (\d+) (?:checks )?failed/g;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

function die(msg: string, code = 2): never {
  console.error(`\nINTEGRATION GATE: CONFIGURATION ERROR — ${msg}`);
  process.exit(code);
}

function loadManifest(): Record<string, Entry> {
  const m = JSON.parse(fs.readFileSync(path.join(GATE_DIR, "manifest.json"), "utf8"));
  return m.suites as Record<string, Entry>;
}

function discover(): string[] {
  return fs
    .readdirSync(path.join(REPO, "scripts"))
    .filter((f) => /^test-.*\.ts$/.test(f) && !f.startsWith("test-support-"))
    .map((f) => f.slice(0, -3))
    .sort();
}

function validate(manifest: Record<string, Entry>, discovered: string[]) {
  const problems: string[] = [];
  for (const s of discovered) if (!manifest[s]) problems.push(`suite not in manifest (add it with a mode): ${s}`);
  for (const [s, e] of Object.entries(manifest)) {
    if (!discovered.includes(s)) problems.push(`manifest lists a suite that does not exist: ${s}`);
    if (!["standard", "isolated", "live-http", "excluded"].includes(e.mode)) problems.push(`invalid mode for ${s}: ${e.mode}`);
    if (e.destructive && e.mode !== "isolated" && e.mode !== "excluded") problems.push(`destructive suite must be isolated: ${s}`);
    if (e.mode === "excluded" && !e.reason) problems.push(`excluded suite needs a documented reason: ${s}`);
  }
  if (problems.length) die(`\n  - ${problems.join("\n  - ")}`);
}

function assertLocalDatabase() {
  const raw = process.env.DATABASE_URL;
  if (!raw) die("DATABASE_URL is not set (run with --env-file=.env).");
  let host = "";
  try { host = new URL(raw).hostname; } catch { die("DATABASE_URL is not a valid URL."); }
  if (!LOCAL_HOSTS.has(host)) die("refusing to run: the database host is not local (the gate never runs against a remote database).");
}

function childEnv(uploadDir: string, mode: Mode): NodeJS.ProcessEnv {
  const blockNet = path.join(GATE_DIR, "block-outbound-network.cjs");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // External systems: credentials blanked, endpoints pointed at nothing.
    GRAPH_CLIENT_ID: "", GRAPH_CLIENT_SECRET: "", GRAPH_TENANT_ID: "", GRAPH_USER_EMAIL: "",
    AUTH_MICROSOFT_ENTRA_ID_ID: "", AUTH_MICROSOFT_ENTRA_ID_SECRET: "",
    SQLGENERAL_API_BASE_URL: "https://sqlgeneral-mock.invalid", SQLGENERAL_CLIENT_SECRET: "gate-mock-secret", SQLGENERAL_SYNC_ENABLED: "false",
    WEB_PUSH_VAPID_PRIVATE_KEY: "",
    UPLOAD_DIR: uploadDir,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${blockNet}`.trim(),
  };
  if (mode !== "live-http") {
    // In-process suites validate against these offline, never against Microsoft:
    // a fixed non-real tenant id, and a per-run cron secret (both sides read it).
    env.AUTH_MICROSOFT_ENTRA_ID_TENANT_ID = "00000000-0000-4000-8000-000000000000";
    env.CRON_SECRET = process.env.CRON_SECRET || randomBytes(24).toString("hex");
  }
  return env;
}

function runSuite(suite: string, entry: Entry, outDir: string, uploadDir: string, timeoutSec: number, baseUrl: string): Promise<Result> {
  const started = Date.now();
  const log = fs.createWriteStream(path.join(outDir, "logs", `${suite}.log`));
  const env = childEnv(uploadDir, entry.mode);
  if (entry.mode === "live-http") { env.TEST_BASE_URL = baseUrl; env.BASE_URL = baseUrl; }
  const args =
    entry.mode === "isolated"
      ? ["--env-file=.env", "--import", "tsx", "scripts/run-in-disposable-db.ts", suite]
      : ["--env-file=.env", "--require", "./scripts/test-support-server-only-stub.cjs", "--experimental-test-module-mocks", "--import", "tsx", `scripts/${suite}.ts`];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: REPO, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const onData = (b: Buffer) => { log.write(b); tail = (tail + b.toString()).slice(-200_000); };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, timeoutSec * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      log.end();
      const seconds = Math.round((Date.now() - started) / 1000);
      const matches = [...tail.matchAll(SUMMARY_RE)];
      const last = matches[matches.length - 1];
      const passedN = last ? Number(last[1]) : 0;
      const failedN = last ? Number(last[2]) : -1;
      let status: Result["status"] = "PASS";
      let detail = last ? `${passedN} passed, ${failedN} failed` : "no summary line";
      if (timedOut) { status = "FAIL"; detail = `timed out after ${timeoutSec}s`; }
      else if (code !== 0) { status = "FAIL"; detail = `exit ${code}; ${detail}`; }
      else if (!last) { status = "FAIL"; detail = "exit 0 but no 'N passed, 0 failed' summary (suite skipped or did not run its checks)"; }
      else if (failedN !== 0 || passedN === 0) { status = "FAIL"; }
      resolve({ suite, mode: entry.mode, status, detail, seconds });
    });
  });
}

async function runQueue(items: string[], concurrency: number, fn: (s: string) => Promise<Result>, onDone: (r: Result) => void) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) onDone(await fn(s));
  }));
}

function node(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, args, { cwd: REPO, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (b) => (out += b));
    c.stderr.on("data", (b) => (out += b));
    c.on("close", (code) => resolve({ code: code ?? 1, out: out.split("\n").filter((l) => !l.startsWith("prisma:")).join("\n").trim() }));
  });
}

function listFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? listFiles(path.join(dir, d.name)) : [path.join(dir, d.name)]));
}

async function main() {
  const manifest = loadManifest();
  const discovered = discover();
  validate(manifest, discovered);

  if (flag("--list")) {
    for (const [s, e] of Object.entries(manifest)) console.log(`${e.mode.padEnd(9)} ${e.destructive ? "destructive " : ""}${s}${e.reason ? ` — ${e.reason}` : ""}`);
    return;
  }

  assertLocalDatabase();
  const only = arg("--only")?.split(",").map((s) => s.trim()).filter(Boolean);
  if (only && only.length === 0) die("--only: no suite names given (an empty selection would run nothing and must not report PASS)");
  if (only) for (const s of only) { if (!manifest[s]) die(`--only: unknown suite ${s}`); if (manifest[s].mode === "excluded") die(`--only: ${s} is excluded (${manifest[s].reason})`); }
  const baseUrl = (arg("--base-url") ?? "http://localhost:3000").replace(/\/$/, "");
  const concurrency = Number(arg("--concurrency") ?? 4);
  const timeoutSec = Number(arg("--timeout") ?? 900);
  const skipLive = flag("--skip-live-http");
  const outDir = arg("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "integration-gate-"));
  fs.mkdirSync(path.join(outDir, "logs"), { recursive: true });
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "integration-gate-uploads-"));

  const included = Object.entries(manifest).filter(([s, e]) => e.mode !== "excluded" && (!only || only.includes(s)));
  const byMode = (m: Mode) => included.filter(([, e]) => e.mode === m).map(([s]) => s);
  const excluded = Object.entries(manifest).filter(([, e]) => e.mode === "excluded");
  console.log(`Integration gate — ${only ? "TARGETED run" : "FULL gate"}: ${included.length} suite(s) (standard ${byMode("standard").length}, isolated ${byMode("isolated").length}, live-http ${byMode("live-http").length}); excluded ${excluded.length}.`);
  console.log(`Logs: ${outDir}`);

  // ── Pre-run state ──
  const startedAt = new Date();
  const { prisma } = await import("@/lib/prisma");
  const disposableBefore = (await prisma.$queryRawUnsafe<{ datname: string }[]>(`SELECT datname FROM pg_database WHERE datname LIKE 'kinsen_disposable_%'`)).map((r) => r.datname);
  const snapBefore = path.join(outDir, "authz-before.json");
  const cap = await node(["--env-file=.env", "--import", "tsx", "scripts/authz-snapshot.ts", "capture", snapBefore]);
  if (cap.code !== 0) die(`authz snapshot capture failed: ${cap.out.slice(-300)}`);

  const results: Result[] = [];
  const done = (r: Result) => { results.push(r); console.log(`${r.status === "PASS" ? "  ✓" : r.status === "SKIPPED" ? "  -" : "  ✗"} [${r.mode}] ${r.suite} — ${r.detail} (${r.seconds}s)`); };
  const run = (s: string) => runSuite(s, manifest[s], outDir, uploadDir, timeoutSec, baseUrl);

  // standard (live database, fixture-only) sequentially, isolated in parallel.
  await Promise.all([runQueue(byMode("standard"), 1, run, done), runQueue(byMode("isolated"), concurrency, run, done)]);

  // live-http last, against the running app.
  const live = byMode("live-http");
  if (live.length) {
    if (skipLive) for (const s of live) done({ suite: s, mode: "live-http", status: "SKIPPED", detail: "--skip-live-http", seconds: 0 });
    else {
      let reachable = false;
      try { reachable = (await fetch(`${baseUrl}/login`, { redirect: "manual" })).status === 200; } catch { reachable = false; }
      if (!reachable) for (const s of live) done({ suite: s, mode: "live-http", status: "FAIL", detail: `app not reachable at ${baseUrl}/login`, seconds: 0 });
      else await runQueue(live, 1, run, done);
    }
  }

  // ── Post-run verification ──
  const post: string[] = [];
  const snapAfter = path.join(outDir, "authz-after.json");
  await node(["--env-file=.env", "--import", "tsx", "scripts/authz-snapshot.ts", "capture", snapAfter]);
  const cmp = await node(["--env-file=.env", "--import", "tsx", "scripts/authz-snapshot.ts", "compare", snapBefore, snapAfter]);
  const authzOk = cmp.code === 0;
  if (!authzOk) post.push(`owner authorization data changed during the run:\n${cmp.out.slice(-1500)}`);
  const disposableAfter = (await prisma.$queryRawUnsafe<{ datname: string }[]>(`SELECT datname FROM pg_database WHERE datname LIKE 'kinsen_disposable_%'`)).map((r) => r.datname);
  const newDisposable = disposableAfter.filter((d) => !disposableBefore.includes(d));
  if (newDisposable.length) post.push(`temporary databases left behind: ${newDisposable.join(", ")}`);
  const since = { createdAt: { gte: startedAt } };
  const leftovers = {
    users: await prisma.user.count({ where: since }),
    departments: await prisma.department.count({ where: since }),
    customRoles: await prisma.customRole.count({ where: since }),
    projects: await prisma.project.count({ where: since }),
    companies: await prisma.company.count({ where: since }),
  };
  if (Object.values(leftovers).some((n) => n > 0)) post.push(`synthetic records created during the run were left behind: ${JSON.stringify(leftovers)}`);
  const uploads = listFiles(uploadDir);
  if (uploads.length) post.push(`test upload files left behind (${uploads.length}): ${uploads.slice(0, 5).map((f) => path.relative(uploadDir, f)).join(", ")}`);
  else fs.rmSync(uploadDir, { recursive: true, force: true });
  await prisma.$disconnect();

  // ── Report ──
  const failedR = results.filter((r) => r.status === "FAIL");
  const skippedR = results.filter((r) => r.status === "SKIPPED");
  const passedR = results.filter((r) => r.status === "PASS");
  const verdict = failedR.length || post.length ? "FAIL" : skippedR.length || passedR.length === 0 ? "INCOMPLETE" : "PASS";
  const summary = {
    verdict, scope: only ? "targeted" : "full", startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    counts: { included: included.length, passed: passedR.length, failed: failedR.length, skipped: skippedR.length, excluded: excluded.length },
    excluded: Object.fromEntries(excluded.map(([s, e]) => [s, e.reason])),
    postRun: { authzIdentical: authzOk, temporaryDatabasesLeft: newDisposable, leftovers, testUploadsLeft: uploads.length, problems: post },
    results: results.sort((a, b) => a.suite.localeCompare(b.suite)),
  };
  fs.writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(`\n${"=".repeat(60)}`);
  for (const r of failedR) console.log(`FAILED  [${r.mode}] ${r.suite} — ${r.detail}`);
  for (const p of post) console.log(`POST-RUN  ${p}`);
  console.log(`Excluded (${excluded.length}): ${excluded.map(([s]) => s).join(", ") || "none"}`);
  console.log(`Owner authorization snapshot: ${authzOk ? "IDENTICAL" : "CHANGED"}`);
  console.log(`INTEGRATION GATE (${only ? "targeted" : "full"}): ${verdict} — ${passedR.length}/${included.length} passed, ${failedR.length} failed, ${skippedR.length} skipped`);
  process.exit(verdict === "PASS" ? 0 : verdict === "INCOMPLETE" ? 3 : 1);
}

main().catch((e) => { console.error("INTEGRATION GATE: runner crashed:", e); process.exit(1); });
