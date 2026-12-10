/**
 * Rehearses prisma/migrations/20261222090000_ticket_merge and
 * 20261222100000_ticket_merge_integrity_hardening on FRESH, DISPOSABLE
 * PostgreSQL databases (never the active development database, never
 * production). A pre-migration template is built from every earlier
 * migration; each scenario clones it, seeds representative pre-migration
 * data with raw SQL (the generated Prisma client already targets the new
 * schema), applies the REAL migrations with `prisma migrate deploy`,
 * verifies, and is dropped.
 *
 * Scenarios
 *  A. Representative data: a normal department, a department with an
 *     existing CUSTOM "Merged" status (open, custom colour/order, tickets and
 *     history on it), a department with only a custom "Merged (System)", an
 *     inactive department without statuses, a pre-existing custom role.
 *     → every Ticket / TicketStatus / TicketHistory / RolePermission row is
 *     byte-identical apart from the new NULL columns; exactly one system
 *     MERGED status per department with the correct name; custom "Merged"
 *     keeps its semantics and remains freely editable/usable; ADMIN-only
 *     grants; hardened triggers installed.
 *  B. A department with BOTH custom "Merged" and "Merged (System)" →
 *     the migration aborts atomically (no column, enum value, status,
 *     permission or trigger left behind).
 *  C. Operator recovery for B: rename one status, mark the failed migration
 *     rolled back, deploy again → succeeds.
 *  D. Re-running `migrate deploy` is a no-op; re-executing the hardening SQL
 *     on a migrated database changes nothing.
 *
 * The database URL is never printed.
 *
 * Usage: npx tsx --env-file=.env scripts/rehearse-ticket-merge-migration-disposable.ts
 */
import { execFileSync } from "node:child_process";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const MERGE = "20261222090000_ticket_merge";
const HARDEN = "20261222100000_ticket_merge_integrity_hardening";
const RUN = Date.now();
let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}

const baseUrl = new URL(process.env.DATABASE_URL!);
const urlFor = (db: string) => { const u = new URL(baseUrl.toString()); u.pathname = `/${db}`; return u.toString(); };
const created: string[] = [];

async function sql(db: string | null, text: string, params: unknown[] = []) {
  const c = new Client({ connectionString: urlFor(db ?? "postgres") });
  await c.connect();
  try { return await c.query(text, params); } finally { await c.end(); }
}
async function createDb(name: string, template?: string) {
  await sql(null, `CREATE DATABASE "${name}"${template ? ` TEMPLATE "${template}"` : ""}`);
  created.push(name);
}
function prisma(db: string, args: string[]): { ok: boolean; output: string } {
  try {
    const out = execFileSync("npx", ["prisma", ...args], { env: { ...process.env, DATABASE_URL: urlFor(db) }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, output: out };
  } catch (e: any) {
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}
/** Never echo anything that could contain the connection string. */
const scrub = (s: string) => s.split(baseUrl.toString()).join("<url>").split(baseUrl.password || "\u0000").join("<redacted>");

// ── Seeding (raw SQL against the PRE-migration schema) ──────────────────────
async function insertDept(db: string, name: string, active = true) {
  const id = randomUUID();
  await sql(db, `INSERT INTO "Department" (id, name, slug, "isActive", "updatedAt") VALUES ($1,$2,$3,$4,now())`, [id, name, `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${RUN}`, active]);
  return id;
}
async function insertStatus(db: string, departmentId: string, s: { name: string; color?: string; isDefault?: boolean; isClosed?: boolean; isActive?: boolean; order?: number }) {
  const id = randomUUID();
  await sql(db, `INSERT INTO "TicketStatus" (id, name, color, "isDefault", "isClosed", "isActive", "order", "departmentId", "updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())`,
    [id, s.name, s.color ?? "#64748B", s.isDefault ?? false, s.isClosed ?? false, s.isActive ?? true, s.order ?? 0, departmentId]);
  return id;
}
async function insertTicket(db: string, t: { title: string; requesterId: string; statusId: string; departmentId: string; closedAt?: boolean }) {
  const id = randomUUID();
  await sql(db, `INSERT INTO "Ticket" (id, title, description, "requesterId", "statusId", "departmentId", "closedAt", "updatedAt") VALUES ($1,$2,'pre-migration ticket',$3,$4,$5,$6,now() - interval '3 days')`,
    [id, t.title, t.requesterId, t.statusId, t.departmentId, t.closedAt ? new Date(Date.now() - 86_400_000) : null]);
  await sql(db, `INSERT INTO "TicketHistory" (id, "ticketId", type, "changedById") VALUES ($1,$2,'CREATED',$3)`, [randomUUID(), id, t.requesterId]);
  return id;
}

const snapshot = async (db: string, table: string, cols = "*") =>
  (await sql(db, `SELECT ${cols} FROM "${table}"`)).rows.map((r) => JSON.stringify(r)).sort();
const columnExists = async (db: string, table: string, col: string) =>
  (await sql(db, `SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`, [table, col])).rowCount === 1;
const enumHas = async (db: string, type: string, value: string) =>
  (await sql(db, `SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid=e.enumtypid WHERE t.typname=$1 AND e.enumlabel=$2`, [type, value])).rowCount === 1;
const triggers = async (db: string) =>
  (await sql(db, `SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('Ticket_merge_integrity','TicketStatus_system_guard') ORDER BY 1`)).rows.map((r) => r.tgname);
const migrationRow = async (db: string, name: string) =>
  (await sql(db, `SELECT finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back FROM "_prisma_migrations" WHERE migration_name=$1 ORDER BY started_at DESC LIMIT 1`, [name])).rows[0] ?? null;

async function main() {
  const repo = process.cwd();
  const tmp = mkdtempSync(path.join(tmpdir(), "tmrg-reh-"));
  const mkSchemaDir = (dir: string, include: (m: string) => boolean) => {
    mkdirSync(path.join(dir, "migrations"), { recursive: true });
    copyFileSync(path.join(repo, "prisma/schema.prisma"), path.join(dir, "schema.prisma"));
    for (const e of readdirSync(path.join(repo, "prisma/migrations"))) {
      if (e !== "migration_lock.toml" && !include(e)) continue;
      cpSync(path.join(repo, "prisma/migrations", e), path.join(dir, "migrations", e), { recursive: true });
    }
    return path.join(dir, "schema.prisma");
  };
  const preSchema = mkSchemaDir(path.join(tmp, "pre"), (m) => m < MERGE);
  const fullSchema = mkSchemaDir(path.join(tmp, "full"), () => true);
  const template = `tmrg_reh_tpl_${RUN}`;

  try {
    console.log("Building pre-migration template (all migrations before ticket_merge)…");
    await createDb(template);
    const pre = prisma(template, ["migrate", "deploy", "--schema", preSchema]);
    if (!pre.ok) throw new Error(`template build failed: ${scrub(pre.output).slice(-2000)}`);
    check("template: pre-migration schema has no Ticket.mergedIntoId", !(await columnExists(template, "Ticket", "mergedIntoId")));
    check("template: pre-migration schema has no TicketStatus.systemKey", !(await columnExists(template, "TicketStatus", "systemKey")));

    // ── A ───────────────────────────────────────────────────────────────────
    console.log("\nA. Representative pre-migration data incl. a custom \"Merged\" status");
    const A = `tmrg_reh_a_${RUN}`;
    await createDb(A, template);
    const user = randomUUID();
    await sql(A, `INSERT INTO "User" (id, email, name, "updatedAt") VALUES ($1,$2,'Reh Requester',now())`, [user, `reh-${RUN}@example.com`]);
    const dPlain = await insertDept(A, "Reh Plain");
    const dCustom = await insertDept(A, "Reh CustomMerged");
    const dSysOnly = await insertDept(A, "Reh SysNameOnly");
    const dInactive = await insertDept(A, "Reh Inactive", false);
    const pOpen = await insertStatus(A, dPlain, { name: "Open", isDefault: true, order: 1 });
    const pClosed = await insertStatus(A, dPlain, { name: "Closed", isClosed: true, order: 9 });
    const cOpen = await insertStatus(A, dCustom, { name: "Open", isDefault: true, order: 1 });
    // The owner-defined "Merged": OPEN (isClosed=false), own colour and order.
    const cMerged = await insertStatus(A, dCustom, { name: "Merged", color: "#123456", isClosed: false, order: 5 });
    const sOpen = await insertStatus(A, dSysOnly, { name: "Open", isDefault: true, order: 1 });
    const sSysName = await insertStatus(A, dSysOnly, { name: "Merged (System)", color: "#abcdef", isClosed: true, order: 7 });
    const tickets = {
      plainOpen: await insertTicket(A, { title: "plain open", requesterId: user, statusId: pOpen, departmentId: dPlain }),
      plainClosed: await insertTicket(A, { title: "plain closed", requesterId: user, statusId: pClosed, departmentId: dPlain, closedAt: true }),
      customMerged1: await insertTicket(A, { title: "on custom Merged 1", requesterId: user, statusId: cMerged, departmentId: dCustom }),
      customMerged2: await insertTicket(A, { title: "on custom Merged 2", requesterId: user, statusId: cMerged, departmentId: dCustom }),
      customOpen: await insertTicket(A, { title: "custom dept open", requesterId: user, statusId: cOpen, departmentId: dCustom }),
      sysNamed: await insertTicket(A, { title: "on custom Merged (System)", requesterId: user, statusId: sSysName, departmentId: dSysOnly }),
    };
    void sOpen;
    // A pre-existing custom role with ticket permissions must not gain the new keys.
    const customRoleKey = `reh_custom_${RUN}`;
    await sql(A, `INSERT INTO "CustomRole" (id, key, name, "updatedAt") VALUES ($1,$2,'Reh Custom Role',now())`, [randomUUID(), customRoleKey]);
    const seededGrants = await sql(A, `INSERT INTO "RolePermission" ("roleKey", "permissionId") SELECT $1, id FROM "Permission" WHERE key LIKE 'ticket.%' RETURNING 1`, [customRoleKey]);
    check("A: seeded a custom role holding every pre-existing ticket.* permission", (seededGrants.rowCount ?? 0) > 0, seededGrants.rowCount);

    const before = {
      ticket: await snapshot(A, "Ticket"),
      status: await snapshot(A, "TicketStatus"),
      history: await snapshot(A, "TicketHistory"),
      rolePerm: await snapshot(A, "RolePermission"),
      permCount: Number((await sql(A, `SELECT count(*) n FROM "Permission"`)).rows[0].n),
    };

    const depA = prisma(A, ["migrate", "deploy", "--schema", fullSchema]);
    check("A: migrate deploy succeeds", depA.ok, depA.ok ? undefined : scrub(depA.output).slice(-1500));
    check("A: ticket_merge recorded finished", (await migrationRow(A, MERGE))?.finished === true);
    check("A: hardening recorded finished", (await migrationRow(A, HARDEN))?.finished === true);

    const newCols = new Set(["mergedIntoId", "mergedAt", "mergedById", "systemKey"]);
    const strip = (rows: string[]) => rows.map((r) => { const o = JSON.parse(r); const nulls = [...newCols].every((c) => !(c in o) || o[c] === null); for (const c of newCols) delete o[c]; return JSON.stringify(o) + (nulls ? "" : "  <non-null new column>"); }).sort();
    const afterTicket = await snapshot(A, "Ticket");
    check("A: every existing Ticket row unchanged (new merge columns NULL)", JSON.stringify(strip(afterTicket)) === JSON.stringify(before.ticket), { before: before.ticket.length, after: afterTicket.length });
    const afterStatusExisting = (await sql(A, `SELECT * FROM "TicketStatus" WHERE "systemKey" IS NULL`)).rows.map((r) => JSON.stringify(r));
    check("A: every existing TicketStatus row unchanged (systemKey NULL, same name/colour/flags/order)", JSON.stringify(strip(afterStatusExisting)) === JSON.stringify(before.status));
    check("A: TicketHistory unchanged", JSON.stringify(await snapshot(A, "TicketHistory")) === JSON.stringify(before.history));

    const sys = (await sql(A, `SELECT "departmentId" d, name, color, "isClosed", "isActive", "isDefault", "order" FROM "TicketStatus" WHERE "systemKey"='MERGED'`)).rows;
    const byDept = new Map(sys.map((r) => [r.d, r]));
    const deptCount = Number((await sql(A, `SELECT count(*) n FROM "Department"`)).rows[0].n);
    check("A: exactly one system MERGED status per department (incl. inactive)", sys.length === deptCount && byDept.size === deptCount && byDept.has(dInactive), { sys: sys.length, deptCount });
    check("A: custom-\"Merged\" department gets \"Merged (System)\"", byDept.get(dCustom)?.name === "Merged (System)");
    check("A: plain / inactive / \"Merged (System)\"-only departments get \"Merged\"",
      byDept.get(dPlain)?.name === "Merged" && byDept.get(dInactive)?.name === "Merged" && byDept.get(dSysOnly)?.name === "Merged");
    check("A: system statuses are closed, active, non-default, order 1000",
      sys.every((r) => r.isClosed === true && r.isActive === true && r.isDefault === false && r.order === 1000));
    check("A: custom \"Merged\" keeps its semantics (open, #123456, order 5, not system)",
      (await sql(A, `SELECT 1 FROM "TicketStatus" WHERE id=$1 AND name='Merged' AND "isClosed"=false AND color='#123456' AND "order"=5 AND "systemKey" IS NULL`, [cMerged])).rowCount === 1);
    check("A: tickets on custom \"Merged\" still reference it and are not merged",
      (await sql(A, `SELECT count(*)::int n FROM "Ticket" WHERE "statusId"=$1 AND "mergedIntoId" IS NULL`, [cMerged])).rows[0].n === 2);

    // Custom "Merged" stays an ordinary, editable status after the migration.
    await sql(A, `UPDATE "TicketStatus" SET color='#654321', "isClosed"=true WHERE id=$1`, [cMerged]);
    await sql(A, `UPDATE "TicketStatus" SET color='#123456', "isClosed"=false WHERE id=$1`, [cMerged]);
    check("A: custom \"Merged\" can still be edited (system guard does not apply)", true);
    await sql(A, `UPDATE "Ticket" SET "statusId"=$1 WHERE id=$2`, [cMerged, tickets.customOpen]);
    await sql(A, `UPDATE "Ticket" SET "statusId"=$1 WHERE id=$2`, [cOpen, tickets.customOpen]);
    check("A: tickets can still be moved onto / off the custom \"Merged\" status", true);
    let sysRefused = false;
    try { await sql(A, `UPDATE "Ticket" SET "statusId"=(SELECT id FROM "TicketStatus" WHERE "departmentId"=$1 AND "systemKey"='MERGED') WHERE id=$2`, [dCustom, tickets.customOpen]); } catch { sysRefused = true; }
    check("A: the SYSTEM Merged status cannot be applied outside a merge", sysRefused);

    const perms = (await sql(A, `SELECT key FROM "Permission" WHERE key IN ('ticket.createOwnDepartment','ticket.merge') ORDER BY key`)).rows.map((r) => r.key);
    check("A: both permissions catalogued", JSON.stringify(perms) === JSON.stringify(["ticket.createOwnDepartment", "ticket.merge"]));
    check("A: Permission catalogue grew by exactly 2", Number((await sql(A, `SELECT count(*) n FROM "Permission"`)).rows[0].n) === before.permCount + 2);
    const grants = (await sql(A, `SELECT rp."roleKey" FROM "RolePermission" rp JOIN "Permission" p ON p.id=rp."permissionId" WHERE p.key IN ('ticket.createOwnDepartment','ticket.merge')`)).rows.map((r) => r.roleKey);
    check("A: new keys granted to the ADMIN role row only", grants.length === 2 && grants.every((k) => k === "ADMIN"), grants);
    const newPermIds = (await sql(A, `SELECT id FROM "Permission" WHERE key IN ('ticket.createOwnDepartment','ticket.merge')`)).rows.map((r) => r.id);
    const rolePermAfter = (await snapshot(A, "RolePermission")).filter((r) => !newPermIds.includes(JSON.parse(r).permissionId)).sort();
    check("A: pre-existing RolePermission rows (built-in + custom role) exactly unchanged", JSON.stringify(rolePermAfter) === JSON.stringify(before.rolePerm), { before: before.rolePerm.length, after: rolePermAfter.length });
    check("A: the pre-existing custom role did not gain the new keys",
      (await sql(A, `SELECT 1 FROM "RolePermission" WHERE "roleKey"=$1 AND "permissionId" = ANY($2)`, [customRoleKey, newPermIds])).rowCount === 0);

    check("A: both integrity triggers installed", JSON.stringify(await triggers(A)) === JSON.stringify(["TicketStatus_system_guard", "Ticket_merge_integrity"]));
    const fnSrc = (await sql(A, `SELECT prosrc FROM pg_proc WHERE proname='ticket_merge_integrity'`)).rows[0]?.prosrc ?? "";
    check("A: ticket_merge_integrity reads the parent FOR SHARE (hardened)", /FOR SHARE/.test(fnSrc));
    const guardEvents = (await sql(A, `SELECT (tgtype & 4) > 0 AS ins, (tgtype & 16) > 0 AS upd FROM pg_trigger WHERE tgname='TicketStatus_system_guard'`)).rows[0];
    check("A: system-status guard fires on INSERT and UPDATE", guardEvents?.ins === true && guardEvents?.upd === true);
    for (const v of [["EmailNotificationType", "MERGE_UPDATE"], ["PushNotificationType", "MERGE_UPDATE"], ["TicketHistoryType", "TICKET_MERGED"], ["TicketHistoryType", "TICKETS_MERGED_IN"], ["TicketHistoryType", "PARENT_LIFECYCLE_UPDATE"]] as const) {
      check(`A: enum ${v[0]}.${v[1]} present`, await enumHas(A, v[0], v[1]));
    }

    // ── D (on A's database) ────────────────────────────────────────────────
    console.log("\nD. Re-runs are no-ops");
    const snapD = { t: await snapshot(A, "Ticket"), s: await snapshot(A, "TicketStatus"), p: await snapshot(A, "Permission"), rp: await snapshot(A, "RolePermission") };
    const dep2 = prisma(A, ["migrate", "deploy", "--schema", fullSchema]);
    check("D: second migrate deploy succeeds", dep2.ok && /No pending migrations/i.test(dep2.output), dep2.ok ? undefined : scrub(dep2.output).slice(-800));
    await sql(A, readFileSync(path.join(repo, "prisma/migrations", HARDEN, "migration.sql"), "utf8"));
    check("D: re-executing the hardening SQL succeeds and changes no data",
      JSON.stringify(snapD) === JSON.stringify({ t: await snapshot(A, "Ticket"), s: await snapshot(A, "TicketStatus"), p: await snapshot(A, "Permission"), rp: await snapshot(A, "RolePermission") }));
    check("D: triggers still installed exactly once", JSON.stringify(await triggers(A)) === JSON.stringify(["TicketStatus_system_guard", "Ticket_merge_integrity"]));

    // ── B ───────────────────────────────────────────────────────────────────
    console.log("\nB. Department with BOTH \"Merged\" and \"Merged (System)\" → atomic abort");
    const B = `tmrg_reh_b_${RUN}`;
    await createDb(B, template);
    const bUser = randomUUID();
    await sql(B, `INSERT INTO "User" (id, email, "updatedAt") VALUES ($1,$2,now())`, [bUser, `reh-b-${RUN}@example.com`]);
    const bOk = await insertDept(B, "Reh B Ok");
    const bBad = await insertDept(B, "Reh B Conflict");
    const bOkOpen = await insertStatus(B, bOk, { name: "Open", isDefault: true });
    await insertStatus(B, bBad, { name: "Merged" });
    const bSysName = await insertStatus(B, bBad, { name: "Merged (System)" });
    await insertTicket(B, { title: "b ok", requesterId: bUser, statusId: bOkOpen, departmentId: bOk });
    const bBefore = { t: await snapshot(B, "Ticket"), s: await snapshot(B, "TicketStatus"), p: await snapshot(B, "Permission"), rp: await snapshot(B, "RolePermission") };
    const depB = prisma(B, ["migrate", "deploy", "--schema", fullSchema]);
    check("B: migrate deploy fails", !depB.ok);
    check("B: failure names the conflicting statuses", /Merged" and "Merged \(System\)"/.test(depB.output), scrub(depB.output).slice(-600));
    check("B: no merge columns left behind", !(await columnExists(B, "Ticket", "mergedIntoId")) && !(await columnExists(B, "TicketStatus", "systemKey")));
    check("B: no enum values left behind", !(await enumHas(B, "TicketHistoryType", "TICKET_MERGED")) && !(await enumHas(B, "EmailNotificationType", "MERGE_UPDATE")));
    check("B: no triggers left behind", (await triggers(B)).length === 0);
    check("B: tickets, statuses, permissions and grants unchanged",
      JSON.stringify(bBefore) === JSON.stringify({ t: await snapshot(B, "Ticket"), s: await snapshot(B, "TicketStatus"), p: await snapshot(B, "Permission"), rp: await snapshot(B, "RolePermission") }));
    const bRow = await migrationRow(B, MERGE);
    check("B: migration recorded as failed (not finished), hardening never started", bRow?.finished === false && (await migrationRow(B, HARDEN)) === null, bRow);

    // ── C ───────────────────────────────────────────────────────────────────
    console.log("\nC. Operator recovery for B");
    await sql(B, `UPDATE "TicketStatus" SET name='Merged (Legacy)' WHERE id=$1`, [bSysName]);
    const resolved = prisma(B, ["migrate", "resolve", "--rolled-back", MERGE, "--schema", fullSchema]);
    check("C: migrate resolve --rolled-back succeeds", resolved.ok, resolved.ok ? undefined : scrub(resolved.output).slice(-600));
    const depC = prisma(B, ["migrate", "deploy", "--schema", fullSchema]);
    check("C: migrate deploy succeeds after renaming", depC.ok, depC.ok ? undefined : scrub(depC.output).slice(-800));
    const cSys = (await sql(B, `SELECT "departmentId" d, name FROM "TicketStatus" WHERE "systemKey"='MERGED'`)).rows;
    check("C: one system status per department; conflict department gets \"Merged (System)\"",
      cSys.length === 2 && cSys.find((r) => r.d === bBad)?.name === "Merged (System)" && cSys.find((r) => r.d === bOk)?.name === "Merged");
    check("C: renamed custom status kept (\"Merged (Legacy)\", not system)",
      (await sql(B, `SELECT 1 FROM "TicketStatus" WHERE id=$1 AND name='Merged (Legacy)' AND "systemKey" IS NULL`, [bSysName])).rowCount === 1);
  } finally {
    for (const db of created.reverse()) await sql(null, `DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => undefined);
    const left = (await sql(null, `SELECT datname FROM pg_database WHERE datname LIKE $1`, [`tmrg_reh_%_${RUN}`])).rows.length;
    check("cleanup: all disposable databases dropped", left === 0, left);
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => { console.error(scrub(String(e?.stack ?? e))); process.exit(1); });
