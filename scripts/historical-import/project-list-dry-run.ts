/**
 * Historical Project Request + Project import — READ-ONLY dry run for a
 * "Project List" export, using the AUTHORITATIVE mapping agreed for the
 * 2026-12-03 batch. Reuses the shared reader (read-source-rows.ts) and the
 * persistent manifest (manifest.ts); never calls
 * createHistoricalProjectRequest, never writes the manifest, and only ever
 * issues Prisma reads (findMany).
 *
 * Mapping (authoritative; implemented once in project-list-mapping.ts):
 *   Τίτλος               -> Request + Project title (verbatim)
 *   Status               -> the EXACT Project Status Definition by name (label);
 *                           its canonicalStatus follows. Never a different
 *                           definition that merely shares the canonical status.
 *   Team                 -> Implemented by (Implementation Workspace). Unresolved
 *                           -> EMPTY assignment, never Department Belongs to.
 *   Team's Owner         -> Project Owner (never substituted)
 *   Project Owner        -> Department Belongs to
 *   Expected/Actual Start/Finish -> the four Project dates (calendar date only)
 *   Total Days           -> expectedTotalInitialDays, MANUAL override, verbatim
 *                           (blank stays null — never calculated)
 *   (derived)            -> actualTotalDays: existing working-day rule
 *                           (lib/project-duration.ts) when BOTH actual dates
 *                           exist, otherwise null
 *   Department Belongs to missing/unmatched/ambiguous -> null (historical only)
 *   Audiences            -> Audience Departments only ("Group" ignored; a
 *                           missing Department is omitted)
 *   Responsible People   -> Responsible People (active, uniquely resolved only)
 *   Group/Parent, Ticket ID, Zoho Link, Feedback(s) User(s), Ενεργό -> ignored
 *
 * Matching: deterministic, case-insensitive EXACT match after whitespace
 * normalization, system-wide. No fuzzy matching; >1 candidate = AMBIGUOUS.
 *
 * Owner rule (mandatory, owner decision 2026-12-03): Project Owner stays
 * REQUIRED for historical imports too — no nullable owner, no fallback,
 * no placeholder, no importing administrator.
 *   - Team's Owner blank            -> SKIPPED_NO_OWNER (excluded entirely:
 *     no Project, Request, import record or manifest entry)
 *   - populated but not uniquely matched to ONE ACTIVE user
 *                                   -> BLOCKED_OWNER_UNRESOLVED
 *
 * Classifications (precedence top-down):
 *   SKIPPED_NO_OWNER > ALREADY_IMPORTED > BLOCKED_OWNER_UNRESOLVED > BLOCKED > READY
 * Each row is classified twice:
 *   - currentBranch: what the CURRENT import service would actually do
 *     with the mapped payload (its known restrictions applied);
 *   - afterProposedChanges: the same row once the proposed historical-only
 *     changes (see the review report) are approved and implemented.
 *
 * ─── Production safety (read-only by construction) ───
 *   - EVERY query runs inside one Postgres transaction opened with
 *     SET TRANSACTION READ ONLY — the database itself rejects any write.
 *   - --confirm-database=<name> must equal the database name in
 *     DATABASE_URL, so the run can never silently target the wrong DB.
 *   - Report files are refused inside the repository (business data).
 *   - The manifest is only read, never written.
 *   - Preflight (always first, same read-only transaction): required
 *     tables/columns/enum values present, applied migrations compared with
 *     --expected-migrations. Any missing requirement stops the run before a
 *     single data row is read. --preflight-only stops after it.
 *
 * Production (Docker) build — bundled like the existing ops CLIs, run with
 * the deployed app image's own node_modules (@prisma/client + exceljs):
 *   npx esbuild scripts/historical-import/project-list-dry-run.ts --bundle \
 *     --platform=node --target=node22 --format=cjs --tsconfig=tsconfig.json \
 *     --external:@prisma/client --external:.prisma/client --external:exceljs \
 *     --outfile=<dir>/project-list-dry-run.cjs
 *
 * Usage:
 *   DATABASE_URL="<target>" node --import tsx \
 *     scripts/historical-import/project-list-dry-run.ts --source="<xlsx>" \
 *     --confirm-database=<db name> --output=<json path OUTSIDE the repo> \
 *     [--manifest=<json>] [--markdown=<md path>]
 */
import fs from "fs/promises";
import { existsSync, readFileSync } from "fs";
import os from "os";
import path from "path";
import { readProjectListRows, type SourceRow } from "./read-source-rows";
import { loadManifest } from "./manifest";
import { queryActiveHolidayDates } from "@/lib/working-calendar-query";
import { buildIndexes, mapProjectListRow, label, norm, type Resolution } from "./project-list-mapping";

const DEFAULT_MANIFEST_JSON = path.join(__dirname, "manifests", "project-list-2026-11-23.json");
function arg(name: string): string | undefined {
  return process.argv.slice(2).find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function main() {
  const source = arg("source");
  if (!source && !process.argv.includes("--preflight-only")) throw new Error("--source=<xlsx> is required");
  const manifestPath = arg("manifest") ?? DEFAULT_MANIFEST_JSON;
  const output = path.resolve(arg("output") ?? path.join(os.tmpdir(), "historical-import-dry-run.json"));
  const markdown = path.resolve(arg("markdown") ?? output.replace(/\.json$/, ".md"));
  // Running from a repository checkout -> never write business data into it.
  // (A bundled copy in a container has no checkout around it.)
  const repoRoot = path.resolve(__dirname, "..", "..");
  if (existsSync(path.join(repoRoot, "package.json")) && existsSync(path.join(repoRoot, "prisma", "schema.prisma"))) {
    for (const f of [output, markdown]) {
      if (f === repoRoot || f.startsWith(repoRoot + path.sep)) throw new Error(`Refusing to write a business-data report inside the repository: ${f}`);
    }
  }
  const preflightOnly = process.argv.includes("--preflight-only");
  const expectedMigrationsPath = arg("expected-migrations");
  const expectedMigrations = expectedMigrationsPath ? readFileSync(expectedMigrationsPath, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : null;
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error("DATABASE_URL is not set.");
  const target = new URL(dbUrl);
  const dbName = target.pathname.replace(/^\//, "");
  const confirm = arg("confirm-database");
  if (confirm !== dbName) throw new Error(`--confirm-database must equal the target database name ("${dbName}" on ${target.hostname}). Got: ${confirm ?? "(none)"}`);
  console.log(`Target database: ${dbName} on ${target.hostname}:${target.port || "5432"} (credentials not shown) — READ ONLY transaction.`);

  const { prisma } = await import("@/lib/prisma");
  const rows = preflightOnly ? [] : await readProjectListRows(source!);
  const manifest = await loadManifest(manifestPath);

  // ── Reference data — loaded once inside a READ ONLY transaction (the
  // database rejects any write), then matched in memory so the whitespace
  // normalization is exact and identical for every lookup ──
  const loaded = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const readOnly = await tx.$queryRawUnsafe<{ transaction_read_only: string }[]>("SHOW transaction_read_only");
      if (readOnly[0]?.transaction_read_only !== "on") throw new Error("Transaction is not read-only — aborting.");

      // ── Preflight (information_schema / pg_catalog only) ──
      // BLOCKING: exactly the structures THIS read-only tool reads — nothing
      // else. Everything only the later import needs, and any unapplied
      // repository migration, is reported separately and never blocks.
      const DRY_RUN_REQUIRED: Record<string, string[]> = {
        User: ["id", "name", "email", "isActive"],
        Department: ["id", "name", "isActive"],
        ProjectStatusDefinition: ["id", "key", "label", "canonicalStatus", "isActive"],
        Project: ["id", "title", "projectRequestId"],
        ProjectRequest: ["id", "title", "externalSourceId", "source", "status", "historicalImportFingerprint"],
        WorkingCalendar: ["id", "isDefault"],
        WorkingCalendarHoliday: ["calendarId", "date", "isActive"],
      };
      const IMPORT_READINESS: Record<string, string[]> = {
        Project: ["statusDefinitionId", "expectedTotalInitialDays", "expectedTotalInitialDaysOverridden", "actualTotalDays", "actualTotalDaysOverridden", "parentId", "ownerId", "departmentId"],
        ProjectRequest: ["historicalSourceMetadata", "departmentId", "requesterId", "submittedAt"],
        ProjectImplementationWorkspace: ["projectId", "departmentId"],
      };
      const tables = Array.from(new Set([...Object.keys(DRY_RUN_REQUIRED), ...Object.keys(IMPORT_READINESS)]));
      const cols = await tx.$queryRawUnsafe<{ table_name: string; column_name: string; is_nullable: string }[]>(
        `SELECT table_name, column_name, is_nullable FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ANY($1)`,
        tables
      );
      const has = (t: string, c: string) => cols.some((x) => x.table_name === t && x.column_name === c);
      const missingRequired: string[] = [];
      for (const [t, cs] of Object.entries(DRY_RUN_REQUIRED)) for (const c of cs) if (!has(t, c)) missingRequired.push(`${t}.${c}`);
      const missingForImport: string[] = [];
      for (const [t, cs] of Object.entries(IMPORT_READINESS)) for (const c of cs) if (!has(t, c)) missingForImport.push(`${t}.${c}`);
      const enums = await tx.$queryRawUnsafe<{ typname: string; enumlabel: string }[]>(
        `SELECT t.typname, e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname IN ('ProjectRequestSource','ProjectRequestStatus')`
      );
      for (const [t, v] of [["ProjectRequestSource", "HISTORICAL_IMPORT"], ["ProjectRequestStatus", "IMPORTED"]]) if (!enums.some((e) => e.typname === t && e.enumlabel === v)) missingForImport.push(`enum ${t}.${v}`);
      const migrationsTable = (await tx.$queryRawUnsafe<{ t: string | null }[]>(`SELECT to_regclass('"_prisma_migrations"')::text AS t`))[0]?.t;
      const applied = migrationsTable
        ? (await tx.$queryRawUnsafe<{ migration_name: string }[]>(`SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`)).map((m) => m.migration_name)
        : [];
      const nullable = (t: string, c: string) => cols.find((x) => x.table_name === t && x.column_name === c)?.is_nullable ?? "missing";
      const preflight = {
        postgres: (await tx.$queryRawUnsafe<{ v: string }[]>("SELECT current_setting('server_version') AS v"))[0]?.v,
        dryRun: { requiredStructuresMissing: missingRequired, status: missingRequired.length ? "FAIL" : "PASS" },
        // Informational only — never blocks this read-only run.
        importReadiness: {
          missingStructures: missingForImport,
          nullability: { "Project.ownerId": nullable("Project", "ownerId"), "ProjectRequest.departmentId": nullable("ProjectRequest", "departmentId") },
        },
        migrations: {
          table: migrationsTable ? "present" : "absent",
          appliedCount: applied.length,
          latestApplied: applied[applied.length - 1] ?? null,
          // Informational only: repository migrations not (yet) applied in this database.
          repositoryMigrationsNotApplied: expectedMigrations ? expectedMigrations.filter((m) => !applied.includes(m)) : null,
          appliedButNotInRepository: expectedMigrations ? applied.filter((m) => !expectedMigrations.includes(m)) : null,
        },
      };
      console.log("Preflight:", JSON.stringify(preflight, null, 2));
      if (missingRequired.length) throw new Error(`PREFLIGHT FAILED — database lacks structures this dry run reads: ${missingRequired.join(", ")}. Stopped before reading any data.`);
      if (preflightOnly) return null;

      return Promise.all([
        tx.user.findMany({ select: { id: true, name: true, email: true, isActive: true } }),
        tx.department.findMany({ select: { id: true, name: true, isActive: true } }),
        tx.projectStatusDefinition.findMany({ select: { id: true, key: true, label: true, canonicalStatus: true, isActive: true } }),
        tx.project.findMany({ select: { id: true, title: true, projectRequestId: true } }),
        tx.projectRequest.findMany({ select: { id: true, title: true, externalSourceId: true, source: true, status: true, historicalImportFingerprint: true, project: { select: { id: true } } } }),
        queryActiveHolidayDates(tx),
      ]);
    },
    { timeout: 120000, maxWait: 30000 }
  );
  if (!loaded) {
    console.log("PREFLIGHT PASSED (--preflight-only): no data rows read, no report written.");
    await prisma.$disconnect();
    return;
  }
  const [users, departments, statusDefs, projects, requests, holidays] = loaded;
  // The ONE shared mapping (project-list-mapping.ts) — identical to what the importer executes.
  const ix = buildIndexes({ users, departments, statusDefs, projects, requests, holidays });
  const results = rows.map((row: SourceRow) => mapProjectListRow(row, ix, manifest));

  const count = (k: "currentBranch" | "afterProposedChanges") =>
    results.reduce<Record<string, number>>((acc, r) => ((acc[r.classification[k]] = (acc[r.classification[k]] ?? 0) + 1), acc), {});

  // Unique unresolved values (each listed once, with the rows using it).
  const unresolved = new Map<string, { kind: string; value: string; outcome: string; rows: number[]; candidates?: unknown }>();
  const note = (kind: string, r: Resolution, row: number) => {
    if (r.outcome === "RESOLVED" || r.outcome === "BLANK") return;
    const key = `${kind}|${norm(r.source)}`;
    const e = unresolved.get(key) ?? { kind, value: r.source, outcome: r.outcome, rows: [], candidates: r.outcome === "AMBIGUOUS" ? r.candidates : undefined };
    e.rows.push(row);
    unresolved.set(key, e);
  };
  for (const r of results) {
    if (r.classification.currentBranch === "SKIPPED_NO_OWNER") continue; // excluded entirely — never part of the import scope
    note("Implemented by (Team)", r.implementedBy.resolution, r.excelRow);
    note("Department Belongs to (Project Owner)", r.departmentBelongsTo.resolution, r.excelRow);
    note("Project Owner (Team's Owner)", r.owner.resolution, r.excelRow);
    for (const a of r.audiences.skipped) note("Audience Department", a, r.excelRow);
    for (const p of r.responsiblePeople.unmatched) note("Responsible Person", p, r.excelRow);
    if (!r.status.definition) {
      const key = `Status|${norm(r.status.source)}`;
      const e = unresolved.get(key) ?? { kind: "Status Definition", value: r.status.source ?? "(blank)", outcome: "NOT_FOUND", rows: [] };
      e.rows.push(r.excelRow);
      unresolved.set(key, e);
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    sourceFile: path.basename(source!),
    manifestFile: path.basename(manifestPath),
    database: `${dbName} on ${target.hostname} (read-only transaction; credentials never recorded)`,
    totals: {
      rows: rows.length,
      uniqueTitles: new Set(rows.map((r) => r.title)).size,
      skippedNoOwner: results.filter((r) => r.classification.currentBranch === "SKIPPED_NO_OWNER").map((r) => r.excelRow),
      maximumImportScope: results.filter((r) => r.classification.currentBranch !== "SKIPPED_NO_OWNER").length,
      newExternalSourceIdsNeeded: results.filter((r) => r.identity.newExternalSourceIdNeeded).length,
      currentBranch: count("currentBranch"),
      afterProposedChanges: count("afterProposedChanges"),
    },
    statusDefinitions: statusDefs,
    unresolved: Array.from(unresolved.values()).sort((a, b) => a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value)),
    results,
  };
  await fs.writeFile(output, JSON.stringify(report, null, 2), "utf8");

  // ── Human-readable report ──
  const md: string[] = [];
  md.push(`# Historical import dry run — ${report.sourceFile}`, "", `Generated ${report.generatedAt}. READ-ONLY (no database writes, no import, manifest untouched).`, "");
  md.push(`Rows: ${report.totals.rows} (unique titles: ${report.totals.uniqueTitles}); SKIPPED_NO_OWNER: ${report.totals.skippedNoOwner.length} (rows ${report.totals.skippedNoOwner.join(", ")}); maximum import scope: ${report.totals.maximumImportScope}; new external source ids needed: ${report.totals.newExternalSourceIdsNeeded}`, "");
  md.push(`Current branch: ${JSON.stringify(report.totals.currentBranch)}`, "", `After proposed historical-only changes: ${JSON.stringify(report.totals.afterProposedChanges)}`, "");
  md.push("## Unresolved / ambiguous mappings (unique values)", "", "| Kind | Source value | Outcome | Rows |", "|---|---|---|---|");
  for (const u of report.unresolved) md.push(`| ${u.kind} | ${u.value} | ${u.outcome} | ${u.rows.length}: ${u.rows.join(", ")} |`);
  md.push("", "## Rows", "");
  for (const r of results) {
    md.push(`### Row ${r.excelRow} — ${r.title}`, "");
    md.push(`- **Classification:** current branch **${r.classification.currentBranch}**, after proposed changes **${r.classification.afterProposedChanges}**`);
    md.push(`- **Status:** "${r.status.source ?? ""}" → ${r.status.definition ? `${r.status.definition.label} (${r.status.canonicalStatus})` : "NO EXACT DEFINITION"}`);
    md.push(`- **Implemented by:** "${r.implementedBy.source ?? ""}" → ${label(r.implementedBy.resolution)}${r.implementedBy.workspaceIds.length ? "" : " → empty workspaces"}`);
    md.push(`- **Department Belongs to:** "${r.departmentBelongsTo.source ?? ""}" → ${label(r.departmentBelongsTo.resolution)}`);
    md.push(`- **Owner:** "${r.owner.source ?? ""}" → ${label(r.owner.resolution)}${r.ownerReason ? ` — ${r.ownerReason}` : ""}`);
    md.push(`- **Audiences:** matched [${r.audiences.matched.map((a) => a.name).join(", ")}]; skipped [${r.audiences.skipped.map(label).join(", ")}]; ignored [${r.audiences.ignored.join(", ")}]`);
    md.push(`- **Responsible People:** matched [${r.responsiblePeople.matched.map((a) => a.name).join(", ")}]; unmatched [${r.responsiblePeople.unmatched.map(label).join(", ")}]`);
    md.push(`- **Dates:** Expected ${r.dates.expectedStart ?? "—"} → ${r.dates.expectedFinish ?? "—"}; Actual ${r.dates.actualStart ?? "—"} → ${r.dates.actualFinish ?? "—"}`);
    md.push(`- **Expected Total Initial Days (override):** ${r.expectedTotalInitialDays ?? "— (blank, stays null)"}; **Actual Total Days (working days):** ${r.actualTotalDays ?? "— (null)"}`);
    md.push(`- **Identity:** ${r.identity.manifestExternalSourceId ? `previous manifest id ${r.identity.manifestExternalSourceId}` : "new external source id needed"}${r.identity.existingRequestByExternalId ? `; already in DB (request ${r.identity.existingRequestByExternalId.id})` : ""}${r.identity.existingProjectsWithTitle.length ? `; existing Project(s) with same title: ${r.identity.existingProjectsWithTitle.join(", ")}` : ""}`);
    if (r.blockersData.length) md.push(`- **Blocked (data):** ${r.blockersData.join(" | ")}`);
    if (r.blockersCurrent.length) md.push(`- **Blocked (current branch only):** ${r.blockersCurrent.join(" | ")}`);
    if (r.warnings.length) md.push(`- **Notes:** ${r.warnings.join(" | ")}`);
    md.push("");
  }
  await fs.writeFile(markdown, md.join("\n"), "utf8");

  console.log(`Rows: ${rows.length}; skipped (no owner): ${report.totals.skippedNoOwner.join(", ") || "none"}; max scope ${report.totals.maximumImportScope}; current branch ${JSON.stringify(report.totals.currentBranch)}; after proposed changes ${JSON.stringify(report.totals.afterProposedChanges)}`);
  console.log(`JSON: ${output}\nMarkdown: ${markdown}`);
  await prisma.$disconnect();
}

/** Never let a connection string or its password reach stdout/stderr, logs or reports. */
export function redactSecrets(text: string): string {
  let out = text;
  const url = process.env.DATABASE_URL;
  if (url) {
    out = out.split(url).join("[REDACTED_DATABASE_URL]");
    try {
      const pw = new URL(url).password;
      if (pw && pw.length >= 3) for (const v of new Set([pw, decodeURIComponent(pw)])) out = out.split(v).join("[REDACTED]");
    } catch { /* unparsable URL — the generic pattern below still applies */ }
  }
  return out.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]");
}

main().catch((e) => {
  console.error(redactSecrets(String(e?.stack ?? e?.message ?? e)));
  process.exit(1);
});
