/**
 * Production IMPORT wrapper (production-import-package.sh +
 * production-import-server.sh) — control-flow verification on a developer
 * machine. A fake `docker` (written to a temp dir) emulates the containers,
 * but runs the REAL importer bundle from the package against the LOCAL
 * database with SYNTHETIC data. Backups use the REAL PostgreSQL client binaries
 * (pg_dump / pg_restore from /Library/PostgreSQL/18/bin, against the local
 * dev database, read-only, selected tables) when available; TOC-format edge
 * cases replay the exact PostgreSQL 16 `pg_restore --list` output observed in
 * production. `flock` is a real advisory lock (fcntl on the inherited
 * fd); `shred` is a shim. Nothing here touches production.
 *
 * Usage: node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-historical-import-production-wrapper.ts
 */
import { mock } from "node:test";
import * as React from "react";
import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fixtureCreateProject } from "./workspace-test-fixture";
(globalThis as any).React = React;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}
mock.module("server-only", { namedExports: {} });
const RUN_ID = Date.now();
const REPO = path.resolve(__dirname, "..");
const HEADERS = ["Ενεργό", "Τίτλος", "Group/Parent", "Status", "Team", "Team's Owner", "Expected Start Date", "Expected Finish Date", "Actual Start Date", "Actual Finish Date", "Total Days", "Project Owner", "Ticket ID", "Zoho Link", "Audiences", "Responsible People", "Feedback(s) User(s)"];
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const FAKE_DOCKER = String.raw`#!/usr/bin/env python3
import os, sys, subprocess, json
a = sys.argv[1:]
S = os.environ["FAKE_STATE"]; REPO = os.environ["FAKE_REPO"]
open(os.path.join(S, "calls.log"), "a").write(json.dumps(a) + "\n")
def running(n): return os.path.exists(os.path.join(S, "running_" + n))
URL = os.environ["FAKE_DB_URL"].replace("@localhost:", "@kinsen-helpdesk-db:")
if a[0] == "version": print("24.0.7"); sys.exit(0)
if a[0] == "run" and "--help" in a: print("      --pull string   Pull image before running"); sys.exit(0)
if a[0] == "ps":
    f = [x for x in a if x.startswith("name=")][0][len("name=^/"):-1]
    if running(f): print("c0ffee")
    sys.exit(0)
if a[0] == "image": print("[]"); sys.exit(0)
if a[0] == "stop": n = a[-1]; p = os.path.join(S, "running_" + n); os.path.exists(p) and os.remove(p); sys.exit(0)
if a[0] == "inspect":
    fmt = a[a.index("--format") + 1]; names = a[a.index("--format") + 2:]
    if "State.Running" in fmt: print("true")
    elif fmt == "{{.Image}}": print("sha256:" + "a" * 64)
    elif "NetworkSettings.Networks" in fmt: print("kinsen_default\n")
    elif "{{.Name}} {{.Id}}" in fmt:
        for n in names: print("/%s id-%s 2026-01-01T00:00:00Z 0" % (n, n))
    elif "Config.Env" in fmt: print("PATH=/usr/bin\nNODE_ENV=production\nDATABASE_URL=" + URL)
    sys.exit(0)
if a[0] == "exec":
    rest = a[1:]
    if rest[0] == "-i": rest = rest[1:]
    cmd = rest[1:]
    if cmd[0] == "sh" and "pg_database_size" in cmd[2]: print("123456"); sys.exit(0)
    PGBIN = os.environ.get("FAKE_PG_BIN")
    if cmd[0] == "sh" and "pg_dump" in cmd[2]:
        if os.environ.get("FAKE_PG_DUMP_FAIL"): sys.stderr.write("pg_dump: error: connection to server failed\n"); sys.exit(1)
        if PGBIN:  # REAL pg_dump (custom format) of the selected tables of the local dev database
            r = subprocess.run([PGBIN + "/pg_dump", "-Fc", "--dbname=" + os.environ["FAKE_PG_DUMP_URL"]] + json.loads(os.environ.get("FAKE_PG_DUMP_ARGS", "[]")), stdout=subprocess.PIPE)
            if r.returncode: sys.exit(r.returncode)
            out = r.stdout
            if os.environ.get("FAKE_TRUNCATE"): out = out[: int(len(out) * float(os.environ["FAKE_TRUNCATE"]))]
            sys.stdout.buffer.write(out); sys.exit(0)
        sys.stdout.buffer.write(b"PGDMP" + os.urandom(64)); sys.exit(0)
    if cmd[0] == "pg_restore":
        listing = "--list" in cmd
        if listing and os.environ.get("FAKE_RESTORE_LIST_FAIL"): sys.stdin.buffer.read(); sys.stderr.write("pg_restore: error: could not read from input file\n"); sys.exit(1)
        if not listing and os.environ.get("FAKE_RESTORE_READ_FAIL"): sys.stdin.buffer.read(); sys.stderr.write("pg_restore: error: could not read from input file: end of file\n"); sys.exit(1)
        if listing and os.environ.get("FAKE_TOC_FILE"): sys.stdin.buffer.read(); sys.stdout.write(open(os.environ["FAKE_TOC_FILE"]).read()); sys.exit(0)
        if PGBIN:  # REAL pg_restore (stdin passed through; --list or --file=/dev/null, never a database)
            sys.exit(subprocess.run([PGBIN + "/pg_restore"] + cmd[1:]).returncode)
        data = sys.stdin.buffer.read()
        if not data.startswith(b"PGDMP"): sys.stderr.write("pg_restore: error: input file does not appear to be a valid archive\n"); sys.exit(1)
        if listing:  # PostgreSQL 16 format, as observed in production
            for i, t in enumerate(["Department", "Project", "ProjectImplementationWorkspace", "ProjectRequest", "User"]): print("47%02d; 0 16%03d TABLE DATA public %s kinsen_user" % (i, i, t))
        sys.exit(0)
    sys.exit(97)
if a[0] == "run":
    i = 1; env = dict(os.environ); mounts = []; name = None; entry = None; pull = None
    while a[i].startswith("-"):
        f = a[i]
        if f in ("--rm", "--read-only"): i += 1; continue
        v = a[i + 1]; i += 2
        if f == "--pull": pull = v
        elif f == "--name": name = v
        elif f == "--entrypoint": entry = v
        elif f == "-v": src, dst = v.split(":")[0:2]; mounts.append((dst, src))
        elif f == "-e": k, _, val = v.partition("="); env[k] = val
        elif f == "--env-file":
            for line in open(v):
                k, _, val = line.strip().partition("=")
                if k: env[k] = val.replace("@kinsen-helpdesk-db:", "@localhost:")
    if pull != "never": sys.stderr.write("FAKE DOCKER: --pull never missing\n"); sys.exit(98)
    image = a[i]; args = a[i + 1:]
    mounts.sort(key=lambda m: -len(m[0]))
    def tr(s):
        for dst, src in mounts: s = s.replace(dst, src)
        return s.replace("/app/node_modules", REPO + "/node_modules").replace('process.version', '"v22.11.0"')
    args = [tr(x) for x in args]
    env["NODE_PATH"] = REPO + "/node_modules"; env["HOME"] = S
    env.pop("NODE_OPTIONS", None)
    if name: open(os.path.join(S, "running_" + name), "w").write("1")
    try:
        r = subprocess.run([entry] + args, env=env)
    finally:
        if name and os.path.exists(os.path.join(S, "running_" + name)): os.remove(os.path.join(S, "running_" + name))
    sys.exit(r.returncode)
sys.exit(96)
`;
const FAKE_FLOCK = `#!/usr/bin/env python3
import fcntl, sys
fd = int(sys.argv[-1])
try:
    fcntl.flock(fd, fcntl.LOCK_EX | (fcntl.LOCK_NB if "-n" in sys.argv else 0))
except BlockingIOError:
    sys.exit(1)
`;
const FAKE_SHRED = `#!/bin/sh
[ "$1" = "-u" ] && shift
echo "$1" >> "$FAKE_STATE/shredded.log"
rm -f "$1"
`;

async function main() {
  const ExcelJS = (await import("exceljs")).default;
  const { prisma } = await import("@/lib/prisma");
  const { Role, AuthProvider, ProjectStatus } = await import("@prisma/client");
  const { createDepartment } = await import("@/lib/services/department-service");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "hi-wrapper-test-"));
  const ids = { depts: [] as string[], users: [] as string[], projects: [] as string[], defs: [] as string[] };
  const T = `HIW${RUN_ID}`;
  let batchIds: string[] = [];
  try {
    // ── Synthetic data (same shapes as the batch test) ──
    const user = async (tag: string, name: string, role: any = Role.USER) => { const u = await prisma.user.create({ data: { email: `hiw-${tag}-${RUN_ID}@kinsen.gr`, name, role, authProvider: AuthProvider.CREDENTIALS, isActive: true } }); ids.users.push(u.id); return u; };
    const dept = async (name: string, slug: string) => { const x = await createDepartment({ name, slug: `${slug}-${RUN_ID}` }); ids.depts.push(x.id); return x; };
    const admin = await user("admin", `${T} Admin`, Role.ADMIN);
    const belongs = await dept(`${T} ICT`, "hiw-ict");
    const team = await dept(`${T} Team`, "hiw-team");
    const owner = await user("owner", `${T} Owner`);
    const def = await prisma.projectStatusDefinition.create({ data: { key: `HIW_IP_${RUN_ID}`, label: `${T} In Progress`, canonicalStatus: ProjectStatus.IN_PROGRESS } });
    ids.defs.push(def.id);
    const coll = await fixtureCreateProject(prisma, { data: { title: `${T} Existing`, departmentId: belongs.id, ownerId: admin.id, status: ProjectStatus.IN_PROGRESS } }, { workspaces: [belongs.id] });
    ids.projects.push(coll.id);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Project List");
    ws.addRow(HEADERS);
    const row = (o: Record<string, unknown>) => ws.addRow(HEADERS.map((h) => (o[h] === undefined ? null : o[h])));
    for (let i = 2; i <= 13; i++) {
      if (i === 5) row({ "Τίτλος": `${T} Blank Owner`, Status: `${T} In Progress`, Team: team.name, "Project Owner": belongs.name });
      else if (i === 6) row({ "Τίτλος": `${T} Existing`, Status: `${T} In Progress`, Team: team.name, "Team's Owner": owner.name, "Project Owner": belongs.name });
      else row({ "Τίτλος": `${T} Row ${i}`, Status: `${T} In Progress`, Team: i % 2 ? `${T} Erp` : team.name, "Team's Owner": owner.name, "Project Owner": i % 3 ? belongs.name : `${T} Nowhere`, "Expected Start Date": d("2026-02-02"), "Total Days": i === 3 ? null : i });
    }
    const xlsx = path.join(tmp, "synthetic.xlsx");
    await wb.xlsx.writeFile(xlsx);
    const sha = crypto.createHash("sha256").update(await fs.readFile(xlsx)).digest("hex");
    const manifest = path.join(tmp, "manifest.json");
    await fs.copyFile(path.join(REPO, "scripts/historical-import/manifests/project-list-2026-11-23.json"), manifest);
    const baseEntries = JSON.parse(await fs.readFile(manifest, "utf8")).entries.length; // committed manifest size (grows with each approved batch)
    let r = spawnSync(process.execPath, ["--import", "tsx", "scripts/historical-import/generate-manifest.ts", `--source=${xlsx}`, `--manifest=${manifest}`, "--approve-new", "--exclude-rows=5,6"], { cwd: REPO, encoding: "utf8" });
    batchIds = JSON.parse(await fs.readFile(manifest, "utf8")).entries.slice(baseEntries).map((e: any) => e.externalSourceId);
    check("Synthetic manifest: 10 batch ids, skipped rows excluded", r.status === 0 && batchIds.length === 10, r.stderr);
    const batchInDb = () => prisma.projectRequest.count({ where: { externalSourceId: { in: batchIds } } });

    // ── Fakes ──
    const bin = path.join(tmp, "bin"); const state = path.join(tmp, "state");
    await fs.mkdir(bin); await fs.mkdir(state);
    await fs.writeFile(path.join(bin, "docker"), FAKE_DOCKER, { mode: 0o755 });
    await fs.writeFile(path.join(bin, "flock"), FAKE_FLOCK, { mode: 0o755 });
    await fs.writeFile(path.join(bin, "shred"), FAKE_SHRED, { mode: 0o755 });
    const localUrl = process.env.DATABASE_URL!;
    const localPw = (() => { try { return decodeURIComponent(new URL(localUrl).password); } catch { return ""; } })();
    // The target database's real name (never printed) — the wrapper refuses any
    // other; isolated-database runs use a throwaway name, not kinsen_helpdesk.
    const DB_NAME = new URL(localUrl).pathname.slice(1);

    // ═══ Package ═══
    // The package script only builds from COMMITTED sources. A throwaway local
    // clone gets the current working tree committed (never pushed; .env and
    // build output excluded), so packaging is exercised exactly as in production.
    console.log("\n=== Package provenance (throwaway clone) ===\n");
    const clone = path.join(tmp, "clone");
    const sh = (cmd: string, cwd = clone) => spawnSync("sh", ["-c", cmd], { cwd, encoding: "utf8" });
    const git = (cmd: string) => sh(`git -c user.name=hi-test -c user.email=hi-test@invalid -c commit.gpgsign=false ${cmd}`);
    spawnSync("git", ["clone", "-q", REPO, clone], { encoding: "utf8" });
    sh(`rsync -a --exclude .git --exclude node_modules --exclude .next --exclude '.env*' "${REPO}/" "${clone}/"`, tmp);
    git("add -A"); git("commit -qm 'test: working tree snapshot'");
    await fs.symlink(path.join(REPO, "node_modules"), path.join(clone, "node_modules"));
    const cloneHead = git("rev-parse HEAD").stdout.trim();
    const pkgScript = path.join(clone, "scripts/historical-import/production-import-package.sh");
    const pkgArgs = ["--skip-existing-rows=6", "--skip-no-owner-rows=5", "--expected-count=10"];
    let n = 0;
    const build = (extra: string[] = [], withManifest = true) => { const out = path.join(tmp, `pkg-${++n}`); const x = spawnSync("bash", [pkgScript, xlsx, sha, out, ...pkgArgs, ...(withManifest ? [`--manifest=${manifest}`, "--allow-uncommitted-manifest"] : []), ...extra], { cwd: clone, encoding: "utf8" }); return { code: x.status, out: x.stdout + x.stderr, dir: out }; };
    const refused = async (label: string, mutate: string, expect: RegExp, undo: string) => {
      sh(mutate);
      const x = build();
      sh(undo);
      check(label, x.code !== 0 && expect.test(x.out) && !(await fs.stat(`${x.dir}.tgz`).then(() => true).catch(() => false)), x.out.slice(-300));
    };
    await refused("Modified TRANSITIVE bundled source (import service) → refused, names the file", `echo '// x' >> lib/services/project-request-historical-import-service.ts`, /modified:lib\/services\/project-request-historical-import-service\.ts/, "git checkout -q -- .");
    await refused("Staged (not committed) change to a bundled source → refused", `echo '// x' >> lib/date-only.ts && git add lib/date-only.ts`, /modified:lib\/date-only\.ts/, "git reset -q --hard");
    sh(`printf 'export const HI_EXTRA = 1;\n' > scripts/historical-import/hi-extra.ts && printf 'import { HI_EXTRA } from "./hi-extra";\nvoid HI_EXTRA;\n' >> scripts/historical-import/project-list-mapping.ts`);
    git("commit -qam 'test: import an untracked helper'");
    let x = build();
    check("UNTRACKED bundled dependency (imported by a committed file) → refused", x.code !== 0 && /untracked:scripts\/historical-import\/hi-extra\.ts/.test(x.out), x.out.slice(-300));
    git("reset -q --hard HEAD~1"); sh("rm -f scripts/historical-import/hi-extra.ts");
    await refused("Modified server script → refused", `echo '# x' >> scripts/historical-import/production-import-server.sh`, /modified:scripts\/historical-import\/production-import-server\.sh/, "git checkout -q -- .");
    await refused("Modified package script → refused", `echo '# x' >> scripts/historical-import/production-import-package.sh`, /modified:scripts\/historical-import\/production-import-package\.sh/, "git checkout -q -- .");
    await refused("Modified tsconfig.json (affects bundling) → refused", `printf '\\n' >> tsconfig.json`, /modified:tsconfig\.json/, "git checkout -q -- .");
    sh(`printf ' ' >> scripts/historical-import/manifests/project-list-2026-11-23.json`);
    x = build([], false);
    sh("git checkout -q -- .");
    check("Committed-manifest requirement preserved (uncommitted manifest → refused)", x.code !== 0 && /manifest has uncommitted changes/.test(x.out), x.out.slice(-300));
    check("Clone is clean again after the refusal scenarios", git("status --porcelain").stdout.trim() === "");

    console.log("\n=== Package (Mac side) ===\n");
    const pkg = path.join(tmp, "kinsen-hi-import-test");
    let r2 = spawnSync("bash", [pkgScript, xlsx, sha, path.join(tmp, "pkg-committed"), ...pkgArgs], { cwd: clone, encoding: "utf8" });
    check("Packaging with the committed manifest fails closed when it does not cover the batch (offline manifest check)", r2.status !== 0 && /MANIFEST CHECK FAILED|manifest does not match/.test(r2.stdout + r2.stderr), (r2.stdout + r2.stderr).slice(-300));
    r2 = spawnSync("bash", [pkgScript, xlsx, sha, pkg, ...pkgArgs, `--manifest=${manifest}`], { cwd: clone, encoding: "utf8" });
    check("A manifest override without --allow-uncommitted-manifest is refused", r2.status !== 0 && /requires --allow-uncommitted-manifest/.test(r2.stderr));
    r2 = spawnSync("bash", [pkgScript, xlsx, sha, pkg, ...pkgArgs, `--manifest=${manifest}`, "--allow-uncommitted-manifest"], { cwd: clone, encoding: "utf8" });
    check("Clean committed tree → package builds (sources == HEAD, reproducible, manifest check passed)", r2.status === 0 && /MANIFEST CHECK PASSED: 10 batch rows/.test(r2.stdout) && /bundle reproducible from HEAD/.test(r2.stdout), (r2.stdout + r2.stderr).slice(-400));
    check("Package records the importer source commit (= clone HEAD)", (await fs.readFile(path.join(pkg, "in/source-commit.txt"), "utf8")).trim() === cloneHead);
    const srcList = (await fs.readFile(path.join(pkg, "in/bundle-sources.txt"), "utf8")).trim().split("\n").map((l) => l.split(/\s+/));
    check("bundle-sources.txt lists every bundled repository source with its HEAD blob (incl. mapping + import service)", srcList.length >= 8 && srcList.every(([blob, f]) => git(`rev-parse HEAD:${f}`).stdout.trim() === blob) && ["scripts/historical-import/project-list-mapping.ts", "lib/services/project-request-historical-import-service.ts"].every((f) => srcList.some(([, g]) => g === f)), String(srcList.length));
    const sums = await fs.readFile(path.join(pkg, "SHA256SUMS"), "utf8");
    check("source-commit.txt and bundle-sources.txt are covered by SHA256SUMS", / in\/source-commit\.txt$/m.test(sums) && / in\/bundle-sources\.txt$/m.test(sums));
    const headDir = path.join(tmp, "head-export"); await fs.mkdir(headDir);
    sh(`git -C "${clone}" archive ${cloneHead} | tar -x -C "${headDir}" && ln -s "${REPO}/node_modules" "${headDir}/node_modules" && npx --no-install esbuild scripts/historical-import/project-list-import.ts --bundle --platform=node --target=node22 --format=cjs --tsconfig=tsconfig.json --external:@prisma/client --external:.prisma/client --external:exceljs --log-level=warning --outfile="${tmp}/independent.cjs"`, headDir);
    check("Independent rebuild from the recorded commit is byte-identical to the packaged bundle", Buffer.compare(await fs.readFile(path.join(tmp, "independent.cjs")), await fs.readFile(path.join(pkg, "tool/project-list-import.cjs"))) === 0);
    r = { status: r2.status, stdout: r2.stdout, stderr: r2.stderr } as any;
    const tv = spawnSync("tar", ["-tvzf", `${pkg}.tgz`], { encoding: "utf8" }).stdout.trim().split("\n");
    check("Archive records owner 0:0 for every entry (no macOS uid 501)", tv.length > 5 && tv.every((l) => { const c = l.split(/\s+/); return c[2] === "0" && c[3] === "0"; }), tv.slice(0, 3).join(" | "));
    const srv = path.join(tmp, "server"); await fs.mkdir(srv);
    r = spawnSync("tar", ["--no-same-owner", "-xzf", `${pkg}.tgz`, "-C", srv], { encoding: "utf8" });
    const W = path.join(srv, "kinsen-hi-import-test");
    const owners = spawnSync("find", [W, "!", "-user", String(process.getuid!())], { encoding: "utf8" }).stdout.trim();
    check("Extracted with --no-same-owner: every file owned by the extracting user", r.status === 0 && owners === "", owners);
    check("batch.env carries the approved batch definition", (await fs.readFile(path.join(W, "in/batch.env"), "utf8")) === "SKIP_EXISTING_ROWS=6\nSKIP_NO_OWNER_ROWS=5\nEXPECTED_COUNT=10\n");

    const env = (extra: Record<string, string> = {}) => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_STATE: state, FAKE_REPO: REPO, FAKE_DB_URL: localUrl, HI_LOCK_FILE: path.join(tmp, "import.lock"), HI_ALLOW_TEST_PACKAGE: "1", ...extra });
    const legacy = await prisma.project.count({ where: { departmentId: null, OR: [{ projectRequestId: null }, { projectRequest: { source: { not: "HISTORICAL_IMPORT" } } }] } });
    // The dev database holds `legacy` leftover fixtures; production must hold 0. Acknowledge only here, via the bundle's flag.
    if (legacy > 0) {
      const srvScript = path.join(W, "production-import-server.sh");
      const s = await fs.readFile(srvScript, "utf8");
      await fs.writeFile(srvScript, s.replace('--expected-count="$EXPECTED_COUNT" "$@"', `--expected-count="$EXPECTED_COUNT" --acknowledge-nonhistorical-without-department=${legacy} "$@"`));
      spawnSync("sh", ["-c", "awk '{print $2}' SHA256SUMS | xargs shasum -a 256 > SHA256SUMS.new && mv SHA256SUMS.new SHA256SUMS"], { cwd: W });
    }
    const wrap = (args: string[], extra: Record<string, string> = {}) => {
      const x = spawnSync("bash", [path.join(W, "production-import-server.sh"), ...args], { cwd: W, env: env(extra), encoding: "utf8" });
      return { code: x.status, out: `${x.stdout}\n${x.stderr}` };
    };
    const secretsGone = async () => !(await fs.stat(path.join(W, "secrets")).then(() => true).catch(() => false));
    const outputsClean = async () => {
      const files = await fs.readdir(path.join(W, "out"));
      for (const f of files) { const c = await fs.readFile(path.join(W, "out", f), "utf8"); if (/postgres(ql)?:\/\/[^\s:\/@]+:[^\s@]+@/i.test(c) || (localPw.length >= 3 && c.includes(localPw))) return false; }
      return true;
    };

    // ═══ Integrity / usage ═══
    console.log("\n=== Usage, integrity, wrong database ===\n");
    let w = wrap([DB_NAME, "execute", "abc"]);
    check("execute without a 64-hex fingerprint → refused before any check", w.code !== 0 && /requires the 64-hex plan fingerprint/.test(w.out));
    w = wrap(["wrong_db"]);
    check("Wrong database name → abort at step 6, nothing run", w.code !== 0 && w.out.includes(`database name is '${DB_NAME}', expected 'wrong_db'`) && /NOTHING was imported/.test(w.out) && (await secretsGone()), w.out.slice(-300));
    const be = path.join(W, "in/batch.env");
    const beOrig = await fs.readFile(be, "utf8");
    await fs.writeFile(be, beOrig.replace("EXPECTED_COUNT=10", "EXPECTED_COUNT=9"));
    w = wrap([DB_NAME]);
    await fs.writeFile(be, beOrig);
    check("Altered batch definition → checksum abort", w.code !== 0 && /checksum mismatch/.test(w.out), w.out.slice(-200));

    // ═══ PLAN ═══
    console.log("\n=== PLAN (default, read-only) ===\n");
    w = wrap([DB_NAME]);
    const FP = (w.out.match(/PLAN FINGERPRINT: ([0-9a-f]{64})/) ?? [])[1];
    check("PLAN: exit 0, prints the fingerprint and the exact execute command", w.code === 0 && !!FP && w.out.includes(`execute ${FP}`), w.out.slice(-600));
    const plan = JSON.parse(await fs.readFile(path.join(W, "out/plan.json"), "utf8"));
    check("PLAN classifies rows 6 SKIPPED_EXISTING / 5 SKIPPED_NO_OWNER and the batch of 10 READY", plan.totals.batch === 10 && plan.totals.READY === 10 && plan.totals.SKIPPED_EXISTING === 1 && plan.totals.SKIPPED_NO_OWNER === 1, JSON.stringify(plan.totals));
    check("PLAN wrote nothing, credentials removed, outputs free of credentials", (await batchInDb()) === 0 && (await secretsGone()) && (await outputsClean()));
    const calls = (await fs.readFile(path.join(state, "calls.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const runs = calls.filter((c: string[]) => c[0] === "run" && !c.includes("--help"));
    check("Every docker run uses --pull never; no pull / build / exec-install; no pg_dump in PLAN", runs.length > 0 && runs.every((c: string[]) => c[c.indexOf("--pull") + 1] === "never") && !calls.some((c: string[]) => ["pull", "build", "compose"].includes(c[0]) || (c[0] === "exec" && JSON.stringify(c).includes("pg_dump"))));

    // ═══ EXECUTE refusals ═══
    console.log("\n=== EXECUTE refusals (nothing imported, no backup) ===\n");
    w = wrap([DB_NAME, "execute", "0".repeat(64)]);
    check("Fingerprint not matching the reviewed plan → abort before backup", w.code !== 0 && /does not match the reviewed plan/.test(w.out) && /NOTHING was imported/.test(w.out) && !(await fs.stat(path.join(W, "backup")).then(() => true).catch(() => false)), w.out.slice(-300));
    w = wrap([DB_NAME, "execute", FP], { FAKE_PG_DUMP_FAIL: "1" });
    check("Backup failure → abort, NOTHING imported, incomplete backup deleted", w.code !== 0 && /pg_dump failed/.test(w.out) && /during backup .*NOTHING was imported/.test(w.out) && (await batchInDb()) === 0 && (await fs.readdir(path.join(W, "backup"))).length === 0, w.out.slice(-300));
    const holder = spawn("python3", ["-c", `import fcntl,time,sys; f=open(sys.argv[1],"a"); fcntl.flock(f, fcntl.LOCK_EX); print("locked", flush=True); time.sleep(60)`, path.join(tmp, "import.lock")]);
    await new Promise((res) => holder.stdout.once("data", res));
    w = wrap([DB_NAME, "execute", FP]);
    holder.kill();
    check("Concurrent wrapper (host lock held) → abort, nothing imported", w.code !== 0 && /another import wrapper is running/.test(w.out) && (await batchInDb()) === 0, w.out.slice(-300));
    await fs.writeFile(path.join(state, "running_kinsen-hi-import"), "1");
    w = wrap([DB_NAME, "plan"]);
    const foreignStillRunning = await fs.stat(path.join(state, "running_kinsen-hi-import")).then(() => true).catch(() => false);
    await fs.rm(path.join(state, "running_kinsen-hi-import"), { force: true });
    check("A container named kinsen-hi-import already exists → abort, and that foreign container is NOT stopped", w.code !== 0 && /already exists — another import may be running/.test(w.out) && foreignStillRunning);

    // ═══ Backup verification (TOC + full readability) ═══
    console.log("\n=== Backup verification — rejected before any import ===\n");
    const REAL_PG = "/Library/PostgreSQL/18/bin";
    const hasRealPg = await fs.stat(path.join(REAL_PG, "pg_restore")).then(() => true).catch(() => false);
    const dumpUrl = (() => { const u = new URL(localUrl); u.search = ""; return u.toString(); })();
    const ALL5 = ["Project", "ProjectRequest", "ProjectImplementationWorkspace", "User", "Department"];
    const realPg = (tables: string[] = ALL5, extra: Record<string, string> = {}): Record<string, string> =>
      hasRealPg ? { FAKE_PG_BIN: REAL_PG, FAKE_PG_DUMP_URL: dumpUrl, FAKE_PG_DUMP_ARGS: JSON.stringify(tables.flatMap((t) => ["-t", `public."${t}"`])), ...extra } : extra;
    if (!hasRealPg) console.log("  ! LIMITATION: no local PostgreSQL client binaries — real-archive scenarios are skipped");
    const PG16 = ["4721; 0 16485 TABLE DATA public Department kinsen_user", "4736; 0 16607 TABLE DATA public Project kinsen_user", "4809; 0 35077 TABLE DATA public ProjectImplementationWorkspace kinsen_user", "4781; 0 27286 TABLE DATA public ProjectRequest kinsen_user", "4723; 0 16501 TABLE DATA public User kinsen_user"];
    const tocFile = async (name: string, lines: string[]) => { const f = path.join(tmp, `toc-${name}.txt`); await fs.writeFile(f, `;\n; Archive created at 2026-12-03\n;\n${lines.join("\n")}\n`); return f; };
    const backupRejected = async (label: string, extra: Record<string, string>, expect: RegExp) => {
      const x = wrap([DB_NAME, "execute", FP], extra);
      const left = await fs.readdir(path.join(W, "backup")).catch(() => [] as string[]);
      check(label, x.code !== 0 && expect.test(x.out) && /during backup .*NOTHING was imported/.test(x.out) && !/== 10\. IMPORT/.test(x.out) && (await batchInDb()) === 0 && left.length === 0, x.out.slice(-400));
    };
    check("Old matcher (quoted names) fails on the real PostgreSQL 16 TOC — the production root cause", PG16.every((l) => !l.includes('TABLE DATA public "')));
    if (hasRealPg) {
      const f = path.join(tmp, "real.dump");
      const d = spawnSync(path.join(REAL_PG, "pg_dump"), ["-Fc", `--dbname=${dumpUrl}`, "-f", f, ...ALL5.flatMap((t) => ["-t", `public."${t}"`])], { encoding: "utf8" });
      const list = spawnSync(path.join(REAL_PG, "pg_restore"), ["--list", f], { encoding: "utf8" }).stdout;
      const ver = spawnSync(path.join(REAL_PG, "pg_restore"), ["--version"], { encoding: "utf8" }).stdout.trim();
      check(`Real archive (${ver}): TOC lists all 5 tables in the same UNQUOTED format as PostgreSQL 16`, d.status === 0 && ALL5.every((t) => new RegExp(`^\\d+; \\d+ \\d+ TABLE DATA public ${t} \\S+$`, "m").test(list)) && !/TABLE DATA public "/.test(list), (d.stderr + list).slice(0, 300));
      await backupRejected("REAL archive WITHOUT Project (ProjectRequest + ProjectImplementationWorkspace present — prefix collision) → rejected", realPg(ALL5.filter((t) => t !== "Project")), /table data for public\."Project"/);
      await backupRejected("REAL archive truncated to 60% → rejected (TOC intact, full read fails)", realPg(ALL5, { FAKE_TRUNCATE: "0.6" }), /cannot read the complete backup archive|pg_restore --list cannot read/);
      await backupRejected("REAL archive missing User → rejected", realPg(ALL5.filter((t) => t !== "User")), /table data for public\."User"/);
    }
    await backupRejected("PG16 TOC with Project only in another schema (audit) → rejected", { FAKE_TOC_FILE: await tocFile("schema", PG16.map((l) => l.replace("public Project kinsen", "audit Project kinsen"))) }, /table data for public\."Project"/);
    await backupRejected("PG16 TOC without Project but with ProjectRequest / ProjectImplementationWorkspace → rejected (no prefix match)", { FAKE_TOC_FILE: await tocFile("prefix", PG16.filter((l) => !/ Project kinsen/.test(l))) }, /table data for public\."Project"/);
    await backupRejected("PG16 TOC missing Department → rejected", { FAKE_TOC_FILE: await tocFile("dept", PG16.filter((l) => !/ Department /.test(l))) }, /table data for public\."Department"/);
    await backupRejected("PG16 TOC with Project only as a commented-out entry → rejected", { FAKE_TOC_FILE: await tocFile("comment", PG16.map((l) => (/ Project kinsen/.test(l) ? `;${l}` : l))) }, /table data for public\."Project"/);
    await backupRejected("pg_restore --list fails → rejected", { FAKE_RESTORE_LIST_FAIL: "1" }, /pg_restore --list cannot read/);
    await backupRejected("TOC complete but full archive read fails (pg_restore --file=/dev/null) → rejected", { FAKE_TOC_FILE: await tocFile("ok", PG16), FAKE_RESTORE_READ_FAIL: "1" }, /cannot read the complete backup archive/);

    // ═══ EXECUTE with a row failure → recovery ═══
    console.log("\n=== EXECUTE — row failure, then recovery ===\n");
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION hiw_fail_${RUN_ID}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure'; END $f$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER hiw_fail_${RUN_ID} BEFORE INSERT ON "ProjectRequest" FOR EACH ROW WHEN (NEW.title = '${T} Row 10') EXECUTE FUNCTION hiw_fail_${RUN_ID}()`);
    w = wrap([DB_NAME, "execute", FP], realPg());
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS hiw_fail_${RUN_ID} ON "ProjectRequest"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS hiw_fail_${RUN_ID}()`);
    const partial = await batchInDb();
    const backups = await fs.readdir(path.join(W, "backup")).catch(() => [] as string[]);
    check(`Verified backup taken before writing (${hasRealPg ? "REAL pg_dump archive; " : ""}TOC + complete-archive read)`, backups.length === 1 && /OK: backup .* table data for all 5 required tables present .*complete archive readable/.test(w.out), backups.join() + w.out.slice(-300));
    check("Row 10 fails → wrapper fails closed with RECOVERY instructions naming the fingerprint and the backup", w.code !== 0 && /a row failed \(exit 4\)/.test(w.out) && /RECOVERY/.test(w.out) && w.out.includes(`execute ${FP}`) && w.out.includes(backups[0] ?? "#"), w.out.slice(-900));
    check("Partial state: rows before row 10 committed (6), row 10 nothing", partial === 6 && (await prisma.projectRequest.count({ where: { title: `${T} Row 10` } })) === 0, String(partial));
    w = wrap([DB_NAME, "plan"]);
    const plan2 = JSON.parse(await fs.readFile(path.join(W, "out/plan.json"), "utf8"));
    check("Recovery PLAN: same fingerprint; ALREADY_IMPORTED 6 + READY 4 = approved 10", w.code === 0 && plan2.planFingerprint === FP && plan2.totals.ALREADY_IMPORTED === 6 && plan2.totals.READY === 4 && plan2.totals.batch === 10, JSON.stringify(plan2.totals));
    w = wrap([DB_NAME, "execute", FP], { IMPORTED_BY_EMAIL: admin.email, ...realPg() });
    check("Recovery EXECUTE: new backup, imports only the 4 remaining, IMPORT COMPLETE AND VERIFIED", w.code === 0 && /IMPORT COMPLETE AND VERIFIED/.test(w.out) && /Created 4, already existed 6; batch records in database 10\/10/.test(w.out) && (await fs.readdir(path.join(W, "backup"))).length === 2, w.out.slice(-600));
    check("Batch complete exactly once (10 requests, 10 projects)", (await batchInDb()) === 10 && (await prisma.project.count({ where: { projectRequest: { externalSourceId: { in: batchIds } } } })) === 10);
    w = wrap([DB_NAME, "execute", FP]);
    check("Re-run EXECUTE: nothing new (10 already existed), still verified", w.code === 0 && /Created 0, already existed 10/.test(w.out), w.out.slice(-300));
    check("Credentials removed and outputs clean after every run", (await secretsGone()) && (await outputsClean()));
    check("Skipped rows created nothing; existing record untouched", (await prisma.projectRequest.count({ where: { title: { in: [`${T} Existing`, `${T} Blank Owner`] } } })) === 0 && (await prisma.project.count({ where: { title: `${T} Existing` } })) === 1);

    // ═══ Interruption ═══
    console.log("\n=== Interruption (SIGTERM) ===\n");
    const child = spawn("bash", [path.join(W, "production-import-server.sh"), DB_NAME], { cwd: W, env: env() });
    let seen = "";
    const code = await new Promise<number | null>((res) => {
      child.stdout.on("data", (b) => { seen += String(b); if (/== 7\. PLAN/.test(seen) && !child.killed) child.kill("SIGTERM"); });
      child.on("exit", (c) => res(c));
    });
    check("SIGTERM → exit 143, credentials file removed", code === 143 && (await secretsGone()), `${code}`);
  } catch (e) {
    console.error(e);
    failed++;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["batch projects", () => prisma.project.deleteMany({ where: { OR: [{ projectRequest: { externalSourceId: { in: batchIds } } }, { id: { in: ids.projects } }] } })],
      ["batch requests", () => prisma.projectRequest.deleteMany({ where: { externalSourceId: { in: batchIds } } })],
      ["audit", () => prisma.workspaceAssignmentAuditEvent.deleteMany({ where: { entityLabel: { contains: String(RUN_ID) } } })],
      ["defs", () => prisma.projectStatusDefinition.deleteMany({ where: { id: { in: ids.defs } } })],
      ["users", () => prisma.user.deleteMany({ where: { id: { in: ids.users } } })],
      ...["ticketCategory", "ticketPriority", "ticketStatus", "activityStatusConfig", "activityProgressConfig", "activityPriorityConfig", "projectStatusConfig", "subDepartment"].map((t) => [t, () => (prisma as any)[t].deleteMany({ where: { departmentId: { in: ids.depts } } })] as [string, () => Promise<unknown>]),
      ["departments", () => prisma.department.deleteMany({ where: { id: { in: ids.depts } } })],
      ["tmp", () => fs.rm(tmp, { recursive: true, force: true })],
    ];
    for (const [label, fn] of steps) { try { await fn(); } catch (err) { console.warn(`Cleanup step failed (non-fatal): ${label}`, err instanceof Error ? err.message.split("\n").slice(-1)[0] : err); } }
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
