/**
 * THE authoritative row mapping for a "Project List" historical import — one
 * implementation shared by the read-only dry run (project-list-dry-run.ts)
 * and the import executor (project-list-import.ts), so what was reviewed is
 * exactly what gets imported. Pure: works on reference data already loaded
 * by the caller; never touches the database itself.
 *
 * Mapping (authoritative, owner-approved):
 *   Τίτλος               -> Request + Project title (verbatim)
 *   Status               -> the EXACT Project Status Definition by name (label);
 *                           its canonicalStatus follows
 *   Team                 -> Implemented by; unresolved -> EMPTY (never defaulted)
 *   Team's Owner         -> Project Owner (MANDATORY, never substituted)
 *   Project Owner        -> Department Belongs to; unresolved -> null
 *   Expected/Actual Start/Finish -> the four Project dates (calendar date, UTC midnight)
 *   Total Days           -> Expected Total Initial Days, MANUAL, verbatim (blank -> null)
 *   (derived)            -> Actual Total Days: working days when BOTH actual dates exist
 *   Audiences            -> Audience Departments only ("Group" ignored, missing omitted)
 *   Responsible People   -> uniquely resolved ACTIVE users only
 *   Group/Parent, Ticket ID, Zoho Link, Feedback(s) User(s), Ενεργό -> ignored
 *
 * Matching: case-insensitive EXACT match after whitespace normalization; no
 * fuzzy matching; more than one candidate is AMBIGUOUS and never chosen.
 */
import type { ProjectStatus } from "@prisma/client";
import type { SourceRow } from "./read-source-rows";
import { findManifestEntries, type Manifest } from "./manifest";
import { calculateProjectDurationDays } from "@/lib/project-duration";
import { buildWorkingCalendar } from "@/lib/date-only";

const IGNORED_AUDIENCE_TOKENS = new Set(["group"]);
const MAX_PROJECT_DURATION_DAYS = 100000; // mirrors lib/project-duration.ts

/** Case-insensitive, whitespace-normalized EXACT key. */
export function norm(s: string | null | undefined): string {
  return (s ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

function split(v: string | null | undefined): string[] {
  return (v ?? "").split(",").map((t) => t.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** Calendar date exactly as recorded in the cell (exceljs reads serials as UTC — no timezone shift). */
export function dateOnly(iso: string | null | undefined): string | null {
  return iso ? iso.slice(0, 10) : null;
}

/** A calendar date as the app stores date-only values: UTC midnight. */
export function dateOnlyToDate(d: string | null): Date | null {
  return d ? new Date(`${d}T00:00:00.000Z`) : null;
}

export type Resolution =
  | { outcome: "RESOLVED"; source: string; id: string; name: string }
  | { outcome: "INACTIVE"; source: string; id: string; name: string }
  | { outcome: "AMBIGUOUS"; source: string; candidates: { id: string; name: string; isActive: boolean }[] }
  | { outcome: "NOT_FOUND"; source: string }
  | { outcome: "BLANK"; source: null };

export function resolveIn<T extends { id: string; name: string | null; isActive: boolean }>(index: Map<string, T[]>, source: string | null): Resolution {
  if (!source || !norm(source)) return { outcome: "BLANK", source: null };
  const c = index.get(norm(source)) ?? [];
  if (c.length === 0) return { outcome: "NOT_FOUND", source };
  if (c.length > 1) return { outcome: "AMBIGUOUS", source, candidates: c.map((x) => ({ id: x.id, name: x.name ?? "", isActive: x.isActive })) };
  const [x] = c;
  return x.isActive ? { outcome: "RESOLVED", source, id: x.id, name: x.name ?? "" } : { outcome: "INACTIVE", source, id: x.id, name: x.name ?? "" };
}

export function label(r: Resolution): string {
  switch (r.outcome) {
    case "RESOLVED": return `✓ ${r.name}`;
    case "INACTIVE": return `INACTIVE "${r.source}"`;
    case "AMBIGUOUS": return `AMBIGUOUS "${r.source}" (${r.candidates.length} candidates)`;
    case "NOT_FOUND": return `NOT FOUND "${r.source}"`;
    case "BLANK": return "(blank)";
  }
}

export interface ReferenceData {
  users: { id: string; name: string | null; email: string; isActive: boolean }[];
  departments: { id: string; name: string; isActive: boolean }[];
  statusDefs: { id: string; key: string; label: string; canonicalStatus: string; isActive: boolean }[];
  projects: { id: string; title: string; projectRequestId: string | null }[];
  requests: { id: string; title: string; externalSourceId: string | null; source: string; status: string; historicalImportFingerprint: string | null; project: { id: string } | null }[];
  /** ACTIVE holiday dates ("YYYY-MM-DD") of the default Working Days Calendar — read in the same snapshot. */
  holidays: string[];
}

export function buildIndexes(ref: ReferenceData) {
  const index = <T extends { name: string | null }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) { const k = norm(x.name); if (!k) continue; m.set(k, [...(m.get(k) ?? []), x]); }
    return m;
  };
  const statusIdx = new Map<string, ReferenceData["statusDefs"]>();
  for (const d of ref.statusDefs) { const k = norm(d.label); statusIdx.set(k, [...(statusIdx.get(k) ?? []), d]); }
  const projectsByTitle = new Map<string, ReferenceData["projects"]>();
  for (const p of ref.projects) projectsByTitle.set(norm(p.title), [...(projectsByTitle.get(norm(p.title)) ?? []), p]);
  const requestsByTitle = new Map<string, ReferenceData["requests"]>();
  for (const r of ref.requests) requestsByTitle.set(norm(r.title), [...(requestsByTitle.get(norm(r.title)) ?? []), r]);
  return {
    ref,
    workingCalendar: buildWorkingCalendar(ref.holidays),
    userIdx: index(ref.users),
    deptIdx: index(ref.departments),
    statusIdx,
    projectsByTitle,
    requestsByTitle,
    requestByExternalId: new Map(ref.requests.filter((r) => r.externalSourceId).map((r) => [r.externalSourceId!, r])),
  };
}

export type Indexes = ReturnType<typeof buildIndexes>;

export function mapProjectListRow(row: SourceRow, ix: Indexes, manifest: Manifest) {
  const { statusDefs } = ix.ref;
  const blockersData: string[] = []; // block in EVERY scenario
  const blockersCurrent: string[] = []; // blocked only by the pre-2026-12 service restrictions (informational)
  const warnings: string[] = [];

  // Status — exact definition by label.
  const statusCands = ix.statusIdx.get(norm(row.status)) ?? [];
  const statusDef = statusCands.length === 1 ? statusCands[0] : null;
  if (!row.status) blockersData.push("Status is blank.");
  else if (statusCands.length === 0) blockersData.push(`Status "${row.status}" has no Project Status Definition with that exact name (existing: ${statusDefs.map((d) => d.label).join(", ")}).`);
  else if (statusCands.length > 1) blockersData.push(`Status "${row.status}" matches ${statusCands.length} definitions — ambiguous.`);
  else if (!statusDef!.isActive) blockersData.push(`Status definition "${statusDef!.label}" is inactive.`);
  if (statusDef) {
    const siblings = statusDefs.filter((d) => d.isActive && d.canonicalStatus === statusDef.canonicalStatus && d.id !== statusDef.id);
    if (siblings.length) blockersCurrent.push(`Status: the previous service resolved by canonical status ${statusDef.canonicalStatus} and could pick "${siblings[0].label}" instead of the exact "${statusDef.label}".`);
  }

  // Implemented by.
  const team = resolveIn(ix.deptIdx, row.team);
  const workspaceIds = team.outcome === "RESOLVED" ? [team.id] : [];
  if (team.outcome !== "RESOLVED") {
    warnings.push(`Implemented by "${row.team ?? ""}" ${team.outcome === "BLANK" ? "is blank" : `→ ${label(team)}`} — intended result: EMPTY implementation workspaces.`);
    blockersCurrent.push("Implementation Workspace unresolved: the previous service would DEFAULT it to Department Belongs to (forbidden) and the workspace service required at least one.");
  }

  // Department Belongs to — never chooses between candidates; ambiguous /
  // inactive / missing are all left null (historical imports only).
  const belongs = resolveIn(ix.deptIdx, row.projectOwner);
  if (belongs.outcome !== "RESOLVED") {
    warnings.push(`Department Belongs to ${label(belongs)} — left empty (null).`);
    blockersCurrent.push("Department Belongs to unresolved: ProjectRequest.departmentId was NOT NULL and the service required an active Department.");
  }

  // Owner — REQUIRED, never substituted.
  const owner = resolveIn(ix.userIdx, row.teamsOwner);
  const skippedNoOwner = owner.outcome === "BLANK";
  const ownerUnresolved = !skippedNoOwner && owner.outcome !== "RESOLVED";
  const ownerReason = skippedNoOwner
    ? "Team's Owner is blank — row excluded entirely (owner is mandatory; no Project/Request/import record/manifest entry)."
    : ownerUnresolved
      ? `Project Owner ${label(owner)} — not uniquely matched to one ACTIVE user; never substituted.`
      : null;

  // Audiences — Department only; "Group" ignored; missing omitted.
  const audienceTokens = split(row.audiences);
  const audienceIgnored = audienceTokens.filter((t) => IGNORED_AUDIENCE_TOKENS.has(norm(t)));
  const audienceRes = audienceTokens.filter((t) => !IGNORED_AUDIENCE_TOKENS.has(norm(t))).map((t) => resolveIn(ix.deptIdx, t));
  const audienceMatched = audienceRes.filter((r): r is Extract<Resolution, { outcome: "RESOLVED" }> => r.outcome === "RESOLVED");
  const audienceSkipped = audienceRes.filter((r) => r.outcome !== "RESOLVED");

  // Responsible People — only uniquely resolved ACTIVE users.
  const rpRes = split(row.responsiblePeople).map((t) => resolveIn(ix.userIdx, t));
  const rpMatched = rpRes.filter((r): r is Extract<Resolution, { outcome: "RESOLVED" }> => r.outcome === "RESOLVED");
  const rpUnmatched = rpRes.filter((r) => r.outcome !== "RESOLVED");

  // Dates.
  const dates = {
    expectedStart: dateOnly(row.expectedStartDate),
    expectedFinish: dateOnly(row.expectedFinishDate),
    actualStart: dateOnly(row.actualStartDate),
    actualFinish: dateOnly(row.actualFinishDate),
  };
  if (dates.expectedStart && dates.expectedFinish && dates.expectedFinish < dates.expectedStart) warnings.push("Expected Finish is before Expected Start (imported as given).");
  if (dates.actualStart && dates.actualFinish && dates.actualFinish < dates.actualStart) warnings.push("Actual Finish is before Actual Start (imported as given).");

  // Actual Total Days — the canonical working-day rule (Working Days Calendar), both actual dates required.
  const actualTotalDays = dates.actualStart && dates.actualFinish ? calculateProjectDurationDays(dates.actualStart, dates.actualFinish, ix.workingCalendar) : null;

  // Total Days — verbatim manual value.
  const td = row.totalDays;
  if (td === null || td === undefined) warnings.push("Total Days is blank — Expected Total Initial Days stays empty (never invented).");
  else if (typeof td !== "number" || !Number.isInteger(td) || td < 0 || td > MAX_PROJECT_DURATION_DAYS) blockersData.push(`Total Days "${td}" is not a valid non-negative whole number.`);
  else blockersCurrent.push("Total Days: the previous service always auto-computed Expected Total Initial Days from the dates (no manual input).");

  // Identity / duplicates.
  const manifestMatches = findManifestEntries(manifest, row);
  const manifestTitleOnly = manifest.entries.filter((e) => norm(e.naturalKey.title) === norm(row.title) && !manifestMatches.includes(e));
  const externalSourceId = manifestMatches.length === 1 ? manifestMatches[0].externalSourceId : null;
  const existingByExternalId = externalSourceId ? ix.requestByExternalId.get(externalSourceId) ?? null : null;
  const existingProjects = ix.projectsByTitle.get(norm(row.title)) ?? [];
  const existingRequests = ix.requestsByTitle.get(norm(row.title)) ?? [];
  if (manifestMatches.length > 1) blockersData.push(`Matches ${manifestMatches.length} manifest entries — ambiguous identity.`);
  if (manifestTitleOnly.length) blockersData.push(`Title exists in the manifest with a DIFFERENT Team/Expected Start (${manifestTitleOnly.map((e) => `${e.naturalKey.team} / ${e.naturalKey.expectedStartDate}`).join("; ")}) — requires an explicit identity decision.`);
  const unrelatedProjects = existingProjects.filter((p) => !existingByExternalId || p.id !== existingByExternalId.project?.id);
  const unrelatedRequests = existingRequests.filter((r) => !existingByExternalId || r.id !== existingByExternalId.id);
  if (unrelatedProjects.length) blockersData.push(`An existing Project already has this title (${unrelatedProjects.map((p) => p.id).join(", ")}) — never overwritten.`);
  if (unrelatedRequests.length) blockersData.push(`An existing Project Request already has this title (${unrelatedRequests.map((r) => `${r.id} [${r.source}/${r.status}]`).join(", ")}).`);

  const alreadyImported = !!existingByExternalId?.project;
  const classify = (extra: string[]) =>
    skippedNoOwner ? "SKIPPED_NO_OWNER"
      : alreadyImported ? "ALREADY_IMPORTED"
      : ownerUnresolved ? "BLOCKED_OWNER_UNRESOLVED"
      : blockersData.length + extra.length ? "BLOCKED"
      : "READY";

  return {
    excelRow: row.excelRow,
    title: row.title,
    status: { source: row.status, definition: statusDef ? { id: statusDef.id, label: statusDef.label, key: statusDef.key } : null, canonicalStatus: statusDef?.canonicalStatus ?? null },
    implementedBy: { source: row.team, resolution: team, workspaceIds },
    departmentBelongsTo: { source: row.projectOwner, resolution: belongs },
    owner: { source: row.teamsOwner, resolution: owner },
    audiences: { source: row.audiences, ignored: audienceIgnored, matched: audienceMatched, skipped: audienceSkipped },
    responsiblePeople: { source: row.responsiblePeople, matched: rpMatched, unmatched: rpUnmatched },
    dates,
    expectedTotalInitialDays: typeof td === "number" ? td : null,
    actualTotalDays,
    identity: {
      manifestExternalSourceId: externalSourceId,
      manifestMatches: manifestMatches.length,
      manifestTitleOnlyMatches: manifestTitleOnly.map((e) => e.externalSourceId),
      existingRequestByExternalId: existingByExternalId ? { id: existingByExternalId.id, projectId: existingByExternalId.project?.id ?? null } : null,
      existingProjectsWithTitle: existingProjects.map((p) => p.id),
      existingRequestsWithTitle: existingRequests.map((r) => r.id),
      // A DIFFERENT existing Project / Request has this title (never the one this row already created).
      collision: unrelatedProjects.length > 0 || unrelatedRequests.length > 0,
      // A skipped row never receives an id (no manifest entry at all).
      newExternalSourceIdNeeded: !skippedNoOwner && !externalSourceId && manifestMatches.length === 0,
    },
    ignoredColumns: { groupParent: row.groupParent, active: row.active },
    ownerReason,
    warnings,
    blockersData,
    blockersCurrent,
    classification: { currentBranch: classify(blockersCurrent), afterProposedChanges: classify([]) },
  };
}

export type MappedRow = ReturnType<typeof mapProjectListRow>;

/**
 * The exact createHistoricalProjectRequest input for a READY row. Only
 * mapped columns; ignored columns are never persisted (metadata stays null).
 * No requester, submission, approval or business-assessment data — none is
 * fabricated.
 *
 * projectStatus = the definition's canonical status AS RESOLVED FOR THIS PLAN.
 * Passing it explicitly binds it into the existing payload fingerprint (so the
 * plan fingerprint changes whenever a definition's canonical status changes)
 * and lets the existing service rule reject a write when the definition no
 * longer maps to it ("invalid_status_definition"); the database trigger
 * project_status_definition_sync re-checks it under FOR SHARE at insert time.
 */
export function buildImportPayload(m: MappedRow, externalSourceId: string, importedById: string | null) {
  if (m.owner.resolution.outcome !== "RESOLVED") throw new Error(`Row ${m.excelRow}: owner not resolved`);
  if (!m.status.definition) throw new Error(`Row ${m.excelRow}: no exact status definition`);
  const unique = (ids: string[]) => Array.from(new Set(ids));
  return {
    title: m.title,
    externalSourceId,
    importedById,
    departmentId: m.departmentBelongsTo.resolution.outcome === "RESOLVED" ? m.departmentBelongsTo.resolution.id : null,
    ...(m.implementedBy.workspaceIds.length ? { implementationDepartmentIds: m.implementedBy.workspaceIds } : { noImplementationWorkspaces: true as const }),
    projectStatusDefinitionId: m.status.definition.id,
    projectStatus: m.status.canonicalStatus as ProjectStatus,
    expectedTotalInitialDays: m.expectedTotalInitialDays,
    startDate: dateOnlyToDate(m.dates.actualStart),
    endDate: dateOnlyToDate(m.dates.actualFinish),
    expectedStartDate: dateOnlyToDate(m.dates.expectedStart),
    expectedFinishDate: dateOnlyToDate(m.dates.expectedFinish),
    historicalSourceMetadata: null,
    ownerIds: [m.owner.resolution.id],
    audienceDepartmentIds: unique(m.audiences.matched.map((a) => a.id)),
    responsiblePeopleIds: unique(m.responsiblePeople.matched.map((r) => r.id)),
  };
}
