/**
 * Historical Project Request + Project import — EXECUTOR for a "Project
 * List" export. Uses the SAME mapping as the reviewed dry run
 * (project-list-mapping.ts) and the ONE privileged write path
 * (createHistoricalProjectRequest) — never a parallel import mechanism.
 *
 * Modes:
 *   PLAN (default)  read-only; evaluates every gate, classifies every source
 *                   row and prints the PLAN FINGERPRINT. No database writes.
 *   --execute       requires --approved-plan-fingerprint=<the PLAN's value>;
 *                   re-evaluates every gate immediately before writing, then
 *                   one atomic Project+Request transaction per row, then
 *                   read-back verification of the WHOLE batch.
 *
 * Row classification (every source row gets exactly one):
 *   SKIPPED_NO_OWNER   listed in --skip-no-owner-rows AND Project Owner blank
 *   SKIPPED_EXISTING   listed in --skip-existing-rows AND a different existing
 *                      Project/Request has the same title (left unchanged)
 *   ALREADY_IMPORTED   its manifest id already exists with the IDENTICAL
 *                      payload fingerprint (partial-run recovery)
 *   READY              will be created
 * Anything else (unlisted blank owner, unlisted collision, unresolved owner,
 * missing/inactive status definition, missing manifest id, a listed row that
 * does not actually qualify, a fingerprint conflict, an orphan request…) is a
 * GATE FAILURE: nothing is written.
 *
 * The batch = READY + ALREADY_IMPORTED and must equal --expected-count (the
 * APPROVED batch size, e.g. 90) — so a re-run after a partial failure still
 * validates the whole approved batch and creates only the remainder.
 *
 * Plan fingerprint = sha256 of: workbook sha256, expected count, both skip
 * lists, and every batch row's (excel row, externalSourceId, payload
 * fingerprint). It does not depend on which rows already exist, so the SAME
 * approved fingerprint authorises the initial run and any recovery re-run,
 * and ANY change of mapping/resolution/manifest/workbook invalidates it.
 *
 * Concurrency: one database connection (connection_limit=1) holding a
 * session advisory lock for the whole run, re-confirmed before every row; a
 * second importer (PLAN or EXECUTE) fails immediately. The production
 * wrapper adds a host lock and a unique container name.
 *
 * Exit codes: 0 ok · 2 gates failed (nothing written) · 3 verification
 * problems · 4 a row failed (earlier rows committed — re-run with the SAME
 * fingerprint) · 5 another import holds the lock · 1 unexpected error.
 *
 * Usage (local):
 *   node --env-file=.env --require ./scripts/test-support-server-only-stub.cjs --import tsx \
 *     scripts/historical-import/project-list-import.ts --source="<xlsx>" --manifest="<json>" \
 *     --confirm-database=<db> --skip-existing-rows=15,89 --skip-no-owner-rows=48,74,75,79,85 \
 *     --expected-count=90 --output=<json OUTSIDE the repo> \
 *     [--execute --approved-plan-fingerprint=<hex> [--imported-by-email=<active ADMIN>]]
 */
import fs from "fs/promises";
import { existsSync } from "fs";
import crypto from "crypto";
import os from "os";
import path from "path";
import { readProjectListRows } from "./read-source-rows";
import { loadManifest, findManifestEntries } from "./manifest";
import { queryActiveHolidayDates } from "@/lib/working-calendar-query";
import { buildIndexes, mapProjectListRow, buildImportPayload, type MappedRow, type ReferenceData } from "./project-list-mapping";

const REQUIRED_MIGRATION = "20261211090000_historical_import_optional_assignments";
const LOCK_KEY = "kinsen-helpdesk:historical-import";

class ExitError extends Error {
  constructor(public readonly exitCode: number, message: string) { super(message); }
}

function arg(name: string): string | undefined {
  return process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}
function rowList(name: string): number[] {
  const v = arg(name);
  if (v === undefined) throw new ExitError(2, `--${name}=<n,n,...> is required (pass --${name}= for none)`);
  const ns = v.split(",").map((t) => t.trim()).filter(Boolean).map(Number);
  if (ns.some((n) => !Number.isInteger(n) || n < 2)) throw new ExitError(2, `--${name} must list Excel data row numbers`);
  return Array.from(new Set(ns)).sort((a, b) => a - b);
}

/** Never let a connection string or its password reach stdout/stderr or the report. */
function redactSecrets(text: string): string {
  let out = text;
  for (const url of [process.env.DATABASE_URL, process.env.HI_ORIGINAL_DATABASE_URL]) {
    if (!url) continue;
    out = out.split(url).join("[REDACTED_DATABASE_URL]");
    try {
      const pw = new URL(url).password;
      if (pw && pw.length >= 3) for (const v of new Set([pw, decodeURIComponent(pw)])) out = out.split(v).join("[REDACTED]");
    } catch { /* generic pattern below still applies */ }
  }
  return out.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]");
}

async function main() {
  const execute = process.argv.includes("--execute");
  const source = arg("source");
  const manifestPath = arg("manifest");
  if (!source || !manifestPath) throw new ExitError(2, "--source=<xlsx> and --manifest=<json> are required");
  const skipExisting = rowList("skip-existing-rows");
  const skipNoOwner = rowList("skip-no-owner-rows");
  const expectedCount = Number(arg("expected-count"));
  if (!Number.isInteger(expectedCount) || expectedCount < 1) throw new ExitError(2, "--expected-count=<approved batch size> is required");
  const approvedFingerprint = arg("approved-plan-fingerprint");
  if (execute && !/^[0-9a-f]{64}$/.test(approvedFingerprint ?? "")) throw new ExitError(2, "--execute requires --approved-plan-fingerprint=<64 hex> from the reviewed PLAN run");
  const output = path.resolve(arg("output") ?? path.join(os.tmpdir(), `historical-import-${execute ? "execution" : "plan"}.json`));
  const repoRoot = path.resolve(__dirname, "..", "..");
  if (existsSync(path.join(repoRoot, "package.json")) && existsSync(path.join(repoRoot, "prisma", "schema.prisma")) && (output === repoRoot || output.startsWith(repoRoot + path.sep))) {
    throw new ExitError(2, `Refusing to write a business-data report inside the repository: ${output}`);
  }
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new ExitError(2, "DATABASE_URL is not set.");
  const target = new URL(dbUrl);
  const dbName = target.pathname.replace(/^\//, "");
  if (arg("confirm-database") !== dbName) throw new ExitError(2, `--confirm-database must equal the target database name ("${dbName}" on ${target.hostname}).`);
  // ONE connection for the whole run: the session advisory lock below lives
  // on it, and every query (including each import transaction) uses it.
  process.env.HI_ORIGINAL_DATABASE_URL = dbUrl;
  target.searchParams.set("connection_limit", "1");
  process.env.DATABASE_URL = target.toString();
  console.log(`Target database: ${dbName} on ${target.hostname}:${target.port || "5432"} (credentials not shown) — mode: ${execute ? "EXECUTE (writes)" : "PLAN (read-only)"}.`);

  const sourceSha256 = crypto.createHash("sha256").update(await fs.readFile(source)).digest("hex");
  const manifestSha256 = crypto.createHash("sha256").update(await fs.readFile(manifestPath)).digest("hex");
  const { prisma } = await import("@/lib/prisma");
  const { computeImportPayloadFingerprint, createHistoricalProjectRequest } = await import("@/lib/services/project-request-historical-import-service");
  const rows = await readProjectListRows(source);
  const manifest = await loadManifest(manifestPath);

  // ── Concurrency guard ──
  const holdLock = async () => {
    const r = await prisma.$queryRawUnsafe<{ ok: boolean }[]>(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, LOCK_KEY);
    return r[0]?.ok === true;
  };
  if (!(await holdLock())) throw new ExitError(5, "Another historical import holds the database lock — nothing done. Wait for it to finish.");

  const report: Record<string, unknown> = {
    generatedAt: new Date().toISOString(),
    mode: execute ? "EXECUTE" : "PLAN",
    database: `${dbName} on ${target.hostname} (credentials never recorded)`,
    sourceFile: path.basename(source),
    sourceSha256,
    manifestFile: path.basename(manifestPath),
    manifestSha256,
    expectedCount,
  };
  const writeReport = () => fs.writeFile(output, JSON.stringify(report, null, 2), "utf8");

  // ── Gates, evaluated on a READ ONLY snapshot ──
  const evaluate = async () => {
    const snap = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const schema: string[] = [];
        const mig = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "_prisma_migrations" WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL`, REQUIRED_MIGRATION);
        if (mig[0]?.n !== 1) schema.push(`migration ${REQUIRED_MIGRATION} is not applied`);
        const col = await tx.$queryRawUnsafe<{ is_nullable: string }[]>(`SELECT is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'ProjectRequest' AND column_name = 'departmentId'`);
        if (col[0]?.is_nullable !== "YES") schema.push("ProjectRequest.departmentId is not nullable");
        const chk = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'ProjectRequest_departmentId_required_unless_historical' AND convalidated`);
        if (chk[0]?.n !== 1) schema.push("CHECK ProjectRequest_departmentId_required_unless_historical is missing");
        const fn = await tx.$queryRawUnsafe<{ src: string }[]>(`SELECT prosrc AS src FROM pg_proc WHERE proname = 'mw_assert_project_workspaces'`);
        if (!fn[0]?.src.includes("HISTORICAL_IMPORT")) schema.push("workspace integrity trigger does not allow historical Workspace-less Projects");
        const [users, departments, statusDefs, projects, requests, holidays] = await Promise.all([
          tx.user.findMany({ select: { id: true, name: true, email: true, isActive: true } }),
          tx.department.findMany({ select: { id: true, name: true, isActive: true } }),
          tx.projectStatusDefinition.findMany({ select: { id: true, key: true, label: true, canonicalStatus: true, isActive: true } }),
          tx.project.findMany({ select: { id: true, title: true, projectRequestId: true } }),
          tx.projectRequest.findMany({ select: { id: true, title: true, externalSourceId: true, source: true, status: true, historicalImportFingerprint: true, project: { select: { id: true } } } }),
          queryActiveHolidayDates(tx),
        ]);
        // Non-historical Projects without Department Belongs to: must be none
        // (guaranteed by the multi-workspace migration); they would lose the
        // legacy-department fallback.
        const nonHistoricalWithoutDepartment = await tx.project.count({ where: { departmentId: null, OR: [{ projectRequestId: null }, { projectRequest: { source: { not: "HISTORICAL_IMPORT" } } }] } });
        return { schema, ref: { users, departments, statusDefs, projects, requests, holidays } as ReferenceData, nonHistoricalWithoutDepartment };
      },
      { timeout: 120000, maxWait: 30000 }
    );
    const ix = buildIndexes(snap.ref);
    const failures: string[] = [...snap.schema.map((s) => `Schema: ${s} — deploy the release and apply its migration first.`)];
    const acknowledged = Number(arg("acknowledge-nonhistorical-without-department") ?? "0");
    if (snap.nonHistoricalWithoutDepartment > 0 && snap.nonHistoricalWithoutDepartment !== acknowledged) failures.push(`${snap.nonHistoricalWithoutDepartment} non-historical Project(s) have no Department Belongs to — resolve them first (they would lose the legacy-department fallback).`);
    const both = skipExisting.filter((n) => skipNoOwner.includes(n));
    if (both.length) failures.push(`Row(s) ${both.join(", ")} are in both skip lists.`);
    for (const n of [...skipExisting, ...skipNoOwner]) if (!rows.some((r) => r.excelRow === n)) failures.push(`Skip list names row ${n}, which is not in the source.`);

    const classified: { excelRow: number; title: string; classification: string; reason?: string }[] = [];
    const planned: { m: MappedRow; externalSourceId: string; fingerprint: string; payload: ReturnType<typeof buildImportPayload>; alreadyImported: boolean }[] = [];
    for (const row of rows) {
      const m = mapProjectListRow(row, ix, manifest);
      const manifestEntries = findManifestEntries(manifest, row);
      const fail = (reason: string) => { failures.push(`Row ${m.excelRow} "${m.title}": ${reason}`); classified.push({ excelRow: m.excelRow, title: m.title, classification: "GATE_FAILURE", reason }); };
      if (skipNoOwner.includes(row.excelRow)) {
        if (m.owner.resolution.outcome !== "BLANK") { fail("listed as SKIPPED_NO_OWNER but its Project Owner is not blank"); continue; }
        if (manifestEntries.length) { fail("SKIPPED_NO_OWNER row has a manifest entry — skipped rows must never receive an id"); continue; }
        classified.push({ excelRow: m.excelRow, title: m.title, classification: "SKIPPED_NO_OWNER" });
        continue;
      }
      if (skipExisting.includes(row.excelRow)) {
        if (!m.identity.collision) { fail("listed as SKIPPED_EXISTING but no other Project/Request has this title"); continue; }
        if (manifestEntries.length) { fail("SKIPPED_EXISTING row has a manifest entry — skipped rows must never receive an id"); continue; }
        classified.push({ excelRow: m.excelRow, title: m.title, classification: "SKIPPED_EXISTING", reason: [...m.identity.existingProjectsWithTitle, ...m.identity.existingRequestsWithTitle].join(", ") });
        continue;
      }
      const c = m.classification.afterProposedChanges;
      if (c === "SKIPPED_NO_OWNER") { fail("Project Owner is blank but the row is not in --skip-no-owner-rows"); continue; }
      if (c !== "READY" && c !== "ALREADY_IMPORTED") { fail(`${c} — ${[m.ownerReason, ...m.blockersData].filter(Boolean).join(" | ")}`); continue; }
      const externalSourceId = m.identity.manifestExternalSourceId;
      if (!externalSourceId) { fail("no manifest entry — run generate-manifest.ts --approve-new --exclude-rows=<both skip lists> first"); continue; }
      const existing = ix.requestByExternalId.get(externalSourceId);
      if (existing && !existing.project) { fail(`a Project Request ${existing.id} with this id exists WITHOUT a Project (integrity anomaly) — investigate, never auto-resolved`); continue; }
      if (existing && existing.source !== "HISTORICAL_IMPORT") { fail(`id is used by a ${existing.source} request`); continue; }
      let payload: ReturnType<typeof buildImportPayload>;
      try { payload = buildImportPayload(m, externalSourceId, null); } catch (e) { fail(`payload cannot be rebuilt (${(e as Error).message})`); continue; }
      const fingerprint = computeImportPayloadFingerprint(payload);
      if (c === "ALREADY_IMPORTED" && existing?.historicalImportFingerprint !== fingerprint) { fail("already imported with a DIFFERENT payload (fingerprint conflict) — never overwritten"); continue; }
      planned.push({ m, externalSourceId, fingerprint, payload, alreadyImported: c === "ALREADY_IMPORTED" });
      classified.push({ excelRow: m.excelRow, title: m.title, classification: c });
    }
    const ids = planned.map((p) => p.externalSourceId);
    if (new Set(ids).size !== ids.length) failures.push("Two rows map to the same externalSourceId.");
    if (planned.length !== expectedCount) failures.push(`Approved batch is ${planned.length} rows (READY + ALREADY_IMPORTED), expected ${expectedCount}.`);
    const planFingerprint = crypto.createHash("sha256").update(JSON.stringify({
      sourceSha256,
      expectedCount,
      skipExisting,
      skipNoOwner,
      rows: planned.map((p) => [p.m.excelRow, p.externalSourceId, p.fingerprint]).sort((a, b) => (a[0] as number) - (b[0] as number)),
    })).digest("hex");
    return { planned, classified, failures, planFingerprint };
  };

  const describe = (p: Awaited<ReturnType<typeof evaluate>>["planned"][number]) => ({
    excelRow: p.m.excelRow,
    title: p.m.title,
    externalSourceId: p.externalSourceId,
    fingerprint: p.fingerprint,
    state: p.alreadyImported ? "ALREADY_IMPORTED" : "READY",
    statusDefinition: p.m.status.definition?.label,
    canonicalStatus: p.m.status.canonicalStatus,
    owner: p.m.owner.resolution.outcome === "RESOLVED" ? p.m.owner.resolution.name : null,
    departmentBelongsTo: p.m.departmentBelongsTo.resolution.outcome === "RESOLVED" ? p.m.departmentBelongsTo.resolution.name : null,
    implementedBy: p.m.implementedBy.resolution.outcome === "RESOLVED" ? [p.m.implementedBy.resolution.name] : [],
    audienceDepartments: p.m.audiences.matched.map((a) => a.name),
    responsiblePeople: p.m.responsiblePeople.matched.map((r) => r.name),
    dates: p.m.dates,
    expectedTotalInitialDays: p.m.expectedTotalInitialDays,
    actualTotalDays: p.m.actualTotalDays,
  });
  const summarize = (e: Awaited<ReturnType<typeof evaluate>>) => {
    const count = (k: string) => e.classified.filter((c) => c.classification === k).length;
    return {
      READY: count("READY"), ALREADY_IMPORTED: count("ALREADY_IMPORTED"), SKIPPED_EXISTING: count("SKIPPED_EXISTING"), SKIPPED_NO_OWNER: count("SKIPPED_NO_OWNER"), GATE_FAILURE: count("GATE_FAILURE"),
      batch: e.planned.length,
      withoutDepartmentBelongsTo: e.planned.filter((p) => p.payload.departmentId === null).length,
      withoutImplementationWorkspace: e.planned.filter((p) => "noImplementationWorkspaces" in p.payload).length,
      expectedTotalInitialDaysBlank: e.planned.filter((p) => p.payload.expectedTotalInitialDays === null).length,
    };
  };

  const first = await evaluate();
  Object.assign(report, { planFingerprint: first.planFingerprint, totals: summarize(first), gateFailures: first.failures, classification: first.classified, rows: first.planned.map(describe) });
  if (first.failures.length) {
    await writeReport();
    throw new ExitError(2, `GATES FAILED (${first.failures.length}) — nothing written:\n - ${first.failures.join("\n - ")}\nReport: ${output}`);
  }
  console.log(`Totals: ${JSON.stringify(report.totals)}`);
  console.log(`PLAN FINGERPRINT: ${first.planFingerprint}`);
  if (!execute) {
    await writeReport();
    console.log(`PLAN ONLY — no database writes. Review ${output}; to execute, pass --execute --approved-plan-fingerprint=${first.planFingerprint}`);
    return;
  }

  // ── EXECUTE ──
  if (approvedFingerprint !== first.planFingerprint) {
    await writeReport();
    throw new ExitError(2, `The current plan fingerprint ${first.planFingerprint} differs from the approved ${approvedFingerprint} — the data, mapping, manifest or workbook changed since review. Nothing written; run PLAN again and re-approve.`);
  }
  let importedById: string | null = null;
  const email = arg("imported-by-email");
  if (email) {
    const u = await prisma.user.findMany({ where: { email: { equals: email, mode: "insensitive" }, isActive: true, role: "ADMIN" }, select: { id: true } });
    if (u.length !== 1) throw new ExitError(2, "--imported-by-email does not match exactly one active ADMIN user — nothing written.");
    importedById = u[0].id;
  }
  // Revalidate everything immediately before writing.
  const gate = await evaluate();
  if (gate.failures.length || gate.planFingerprint !== approvedFingerprint) {
    report.gateFailures = gate.failures;
    await writeReport();
    throw new ExitError(2, `Re-validation immediately before writing failed — nothing written: ${gate.failures.join(" | ") || "plan fingerprint changed"}`);
  }

  const results: Record<string, unknown>[] = [];
  report.results = results;
  for (const p of gate.planned) {
    if (!(await holdLock())) { await writeReport(); throw new ExitError(5, `Lost the import lock before row ${p.m.excelRow} — stopped. Earlier rows are committed; re-run with the same fingerprint.`); }
    let r: Awaited<ReturnType<typeof createHistoricalProjectRequest>>;
    try {
      r = await createHistoricalProjectRequest({ ...p.payload, importedById });
    } catch (e) {
      // The row's transaction rolled back as a whole (database error, lost connection…).
      r = { ok: false, error: { code: `exception: ${redactSecrets(String((e as Error)?.message ?? e)).split("\n").filter(Boolean).slice(-1)[0]}` as any } };
    }
    if (!r.ok) {
      results.push({ excelRow: p.m.excelRow, title: p.m.title, outcome: "FAILED", error: r.error.code });
      await writeReport();
      throw new ExitError(4, `Row ${p.m.excelRow} failed (${r.error.code}). ${results.filter((x) => x.outcome === "CREATED").length} rows were created before it, each atomically; nothing of row ${p.m.excelRow} was written. Fix the cause, run PLAN (same fingerprint expected) and re-run EXECUTE — existing rows resolve as ALREADY_IMPORTED.`);
    }
    results.push({ excelRow: p.m.excelRow, title: p.m.title, outcome: r.alreadyExisted ? "ALREADY_EXISTED" : "CREATED", projectRequestId: r.projectRequestId, projectId: r.projectId });
    console.log(`  row ${p.m.excelRow}: ${r.alreadyExisted ? "already existed" : "created"}`);
  }

  // ── Read-back verification of the WHOLE approved batch ──
  const problems: string[] = [];
  for (const p of gate.planned) {
    const res = results.find((x) => x.excelRow === p.m.excelRow)!;
    const pr = await prisma.projectRequest.findUniqueOrThrow({
      where: { id: res.projectRequestId as string },
      select: {
        source: true, status: true, departmentId: true, requesterId: true, submittedAt: true, approverId: true, approvedAt: true, historicalSourceMetadata: true, historicalImportFingerprint: true, externalSourceId: true,
        setupReminder: { select: { id: true } }, intermediateApprovers: { select: { id: true } },
        project: {
          select: {
            id: true, title: true, statusDefinitionId: true, status: true, ownerId: true, departmentId: true, startDate: true, endDate: true, expectedStartDate: true, expectedFinishDate: true,
            expectedTotalInitialDays: true, expectedTotalInitialDaysOverridden: true, actualTotalDays: true, parentId: true, feedbackRequestedAt: true,
            owners: { select: { id: true } }, audienceDepartments: { select: { id: true } }, responsiblePeople: { select: { id: true } },
            implementationWorkspaces: { select: { departmentId: true } }, feedbackRequests: { select: { id: true } },
          },
        },
      },
    });
    const pj = pr.project!;
    const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    // Fields a user may legitimately edit after import are only compared for
    // rows created in THIS run; identity (fingerprint) is checked for all.
    const createdNow = res.outcome === "CREATED";
    const checks: [string, boolean][] = [
      ["request source/status", pr.source === "HISTORICAL_IMPORT" && pr.status === "IMPORTED"],
      ["fingerprint + external id", pr.historicalImportFingerprint === p.fingerprint && pr.externalSourceId === p.externalSourceId],
      ["no requester/submission/approval data", pr.requesterId === null && pr.submittedAt === null && pr.approverId === null && pr.approvedAt === null && pr.intermediateApprovers.length === 0 && !pr.setupReminder],
      ["metadata null", pr.historicalSourceMetadata === null],
      ["no feedback obligation", pj.feedbackRequests.length === 0 && (!createdNow || pj.feedbackRequestedAt === null)],
    ];
    if (createdNow) checks.push(
      ["title", pj.title === p.m.title],
      ["status definition", pj.statusDefinitionId === p.payload.projectStatusDefinitionId && pj.status === p.m.status.canonicalStatus],
      ["owner", pj.ownerId === p.payload.ownerIds[0] && same(pj.owners.map((o) => o.id), p.payload.ownerIds)],
      ["department belongs to", pj.departmentId === p.payload.departmentId && pr.departmentId === p.payload.departmentId],
      ["implemented by", same(pj.implementationWorkspaces.map((w) => w.departmentId), p.m.implementedBy.workspaceIds)],
      ["dates", iso(pj.expectedStartDate) === p.m.dates.expectedStart && iso(pj.expectedFinishDate) === p.m.dates.expectedFinish && iso(pj.startDate) === p.m.dates.actualStart && iso(pj.endDate) === p.m.dates.actualFinish],
      ["expected total initial days (manual)", pj.expectedTotalInitialDays === p.m.expectedTotalInitialDays && pj.expectedTotalInitialDaysOverridden === true],
      ["actual total days", pj.actualTotalDays === p.m.actualTotalDays],
      ["audiences", same(pj.audienceDepartments.map((a) => a.id), p.payload.audienceDepartmentIds)],
      ["responsible people", same(pj.responsiblePeople.map((r) => r.id), p.payload.responsiblePeopleIds)],
      ["no parent", pj.parentId === null],
    );
    const notifications = await prisma.notification.count({ where: { OR: [{ link: { contains: pj.id } }, { link: { contains: res.projectRequestId as string } }] } });
    if (createdNow) checks.push(["no notifications", notifications === 0]);
    for (const [name, ok] of checks) if (!ok) problems.push(`Row ${p.m.excelRow}: ${name}`);
  }
  const batchInDb = await prisma.projectRequest.count({ where: { source: "HISTORICAL_IMPORT", externalSourceId: { in: gate.planned.map((p) => p.externalSourceId) }, project: { isNot: null } } });
  if (batchInDb !== expectedCount) problems.push(`Batch completeness: ${batchInDb} of ${expectedCount} batch records exist`);
  report.verification = { checkedRows: gate.planned.length, batchRecordsInDatabase: batchInDb, problems };
  await writeReport();
  const created = results.filter((x) => x.outcome === "CREATED").length;
  console.log(`Created ${created}, already existed ${results.length - created}; batch records in database ${batchInDb}/${expectedCount}. Verification problems: ${problems.length}.`);
  if (problems.length) throw new ExitError(3, `VERIFICATION PROBLEMS:\n${problems.join("\n")}\nReport: ${output}`);
  console.log(`IMPORT COMPLETE AND VERIFIED. Report: ${output}`);
}

main()
  .then(async () => { await (await import("@/lib/prisma")).prisma.$disconnect().catch(() => {}); process.exit(0); })
  .catch(async (e) => {
    console.error(redactSecrets(e instanceof ExitError ? e.message : String(e?.stack ?? e?.message ?? e)));
    await (await import("@/lib/prisma")).prisma.$disconnect().catch(() => {});
    process.exit(e instanceof ExitError ? e.exitCode : 1);
  });
