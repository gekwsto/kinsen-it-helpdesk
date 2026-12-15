/**
 * Owner authorization / configuration snapshot — captured before and after
 * a regression gate and compared RECORD BY RECORD (every column, not row
 * counts). Any change to a pre-existing record, any deleted record, and any
 * record left behind by a test is reported, and the compare exits non-zero.
 *
 * Read-only. Never prints secrets (no password/token columns are captured).
 *
 * Usage:
 *   node --env-file=.env --import tsx scripts/authz-snapshot.ts capture <file.json>
 *   node --env-file=.env --import tsx scripts/authz-snapshot.ts compare <before.json> <after.json>
 * Snapshot files contain user e-mails: keep them outside the repository.
 */
import fs from "node:fs";
import { prisma } from "@/lib/prisma";

type Table = { name: string; key: string[]; columns?: string[] };
const TABLES: Table[] = [
  { name: "Permission", key: ["id"] },
  { name: "CustomRole", key: ["id"] },
  { name: "RolePermission", key: ["roleKey", "permissionId"] },
  { name: "DefaultRoleConfig", key: ["id"] },
  { name: "DepartmentMembership", key: ["id"] },
  { name: "SubDepartmentMembership", key: ["id"] },
  { name: "DepartmentAccessGrant", key: ["id"] },
  { name: "DepartmentAccessSuppression", key: ["id"] },
  { name: "ProjectManagementDepartmentGrant", key: ["id"] },
  { name: "MicrosoftDepartmentMapping", key: ["id"] },
  { name: "SqlGeneralCompanyMapping", key: ["id"] },
  { name: "SqlGeneralDepartmentMapping", key: ["id"] },
  // Only the authorization-relevant User columns (login timestamps etc. change legitimately).
  { name: "User", key: ["id"], columns: ["id", "email", "role", "customRoleId", "isActive"] },
];

const norm = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : typeof v === "bigint" ? v.toString() : v && typeof v === "object" && "toFixed" in (v as object) ? String(v) : v);

async function capture(file: string) {
  const out: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const t of TABLES) {
    const cols = t.columns ? t.columns.map((c) => `"${c}"`).join(", ") : "*";
    const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT ${cols} FROM "${t.name}"`);
    const m: Record<string, Record<string, unknown>> = {};
    for (const r of rows) {
      const rec: Record<string, unknown> = {};
      for (const k of Object.keys(r).sort()) rec[k] = norm(r[k]);
      m[t.key.map((k) => String(r[k])).join("|")] = rec;
    }
    out[t.name] = m;
  }
  fs.writeFileSync(file, JSON.stringify({ capturedAt: new Date().toISOString(), tables: out }));
  console.log(`captured ${file}: ` + TABLES.map((t) => `${t.name}=${Object.keys(out[t.name]).length}`).join(" "));
}

function compare(beforeFile: string, afterFile: string) {
  const before = JSON.parse(fs.readFileSync(beforeFile, "utf8")).tables;
  const after = JSON.parse(fs.readFileSync(afterFile, "utf8")).tables;
  let problems = 0;
  for (const t of TABLES) {
    const b = before[t.name] ?? {};
    const a = after[t.name] ?? {};
    for (const k of Object.keys(b)) {
      if (!(k in a)) { problems++; console.log(`DELETED   ${t.name} ${k} ${JSON.stringify(b[k]).slice(0, 300)}`); continue; }
      const changed = Object.keys({ ...b[k], ...a[k] }).filter((c) => JSON.stringify(b[k][c]) !== JSON.stringify(a[k][c]));
      if (changed.length) { problems++; console.log(`MODIFIED  ${t.name} ${k} ${changed.map((c) => `${c}: ${JSON.stringify(b[k][c])} -> ${JSON.stringify(a[k][c])}`).join("; ").slice(0, 400)}`); }
    }
    for (const k of Object.keys(a)) if (!(k in b)) { problems++; console.log(`LEFTOVER  ${t.name} ${k} ${JSON.stringify(a[k]).slice(0, 300)}`); }
  }
  console.log(problems === 0 ? "AUTHZ SNAPSHOT: IDENTICAL (no owner authorization/configuration record changed, deleted or left behind)" : `AUTHZ SNAPSHOT: ${problems} difference(s)`);
  return problems;
}

async function main() {
  const [cmd, f1, f2] = process.argv.slice(2);
  if (cmd === "capture" && f1) { await capture(f1); await prisma.$disconnect(); return; }
  if (cmd === "compare" && f1 && f2) { const n = compare(f1, f2); await prisma.$disconnect(); process.exit(n === 0 ? 0 : 1); }
  console.error("Usage: authz-snapshot.ts capture <file> | compare <before> <after>");
  process.exit(1);
}
main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
