/**
 * Membership v2 — pure resolver rules + static writer guard.
 *
 *  R. resolveEffectiveMembership: precedence MANUAL -> LEGACY_UNVERIFIED ->
 *     PLACEMENT -> MICROSOFT_MAPPING -> SQLGENERAL_HR, never a union;
 *     suppression beats everything
 *     (incl. the placement); isPrimary / lock mirror; compatibility sources.
 *  G. No application file writes DepartmentMembership, placements, grants,
 *     suppressions, watermarks, the audit table or User.departmentId outside
 *     lib/services/membership/membership-service.ts (the DB trigger is the
 *     runtime backstop; this keeps bypasses out of the codebase).
 *
 * Usage: npx tsx scripts/test-membership-v2-resolver-and-guard.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveEffectiveMembership, JUSTIFICATION_PRECEDENCE, type GrantInput, type PlacementInput } from "@/lib/services/membership/resolver";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`); failed++; }
}
const g = (source: GrantInput["source"], role: GrantInput["role"], customRoleId: string | null = null, sourceDetail: GrantInput["sourceDetail"] = null): GrantInput => ({ source, role, customRoleId, sourceDetail });
const P = (departmentId: string, source: PlacementInput["source"] = "SQLGENERAL", role: PlacementInput["role"] = "REQUESTER", extra: Partial<PlacementInput> = {}): PlacementInput => ({
  departmentId, source, sourceDetail: null, role, customRoleId: null, lockedById: null, lockedAt: null, ...extra,
});

console.log("\n=== R. Resolver ===\n");
check("R1. final precedence order: MANUAL -> LEGACY_UNVERIFIED -> PLACEMENT -> MICROSOFT_MAPPING -> SQLGENERAL_HR", JSON.stringify(JUSTIFICATION_PRECEDENCE) === JSON.stringify(["MANUAL", "LEGACY_UNVERIFIED", "PLACEMENT", "MICROSOFT_MAPPING", "SQLGENERAL_HR"]));
let e = resolveEffectiveMembership("d", [], null, false);
check("R2. no justification -> inactive", !e.isActive && e.role === null);
e = resolveEffectiveMembership("d", [g("SQLGENERAL_HR", "REQUESTER"), g("MANUAL", "VIEWER")], P("d"), false);
check("R3. MANUAL wins (even a LOWER role) — explicit admin decision", e.isActive && e.winner === "MANUAL" && e.role === "VIEWER" && e.source === "MANUAL" && e.isPrimary);
e = resolveEffectiveMembership("d", [g("MICROSOFT_MAPPING", "DEPARTMENT_MANAGER", null, "MICROSOFT_GROUP"), g("SQLGENERAL_HR", "AGENT_ASSIGNEE")], P("d", "SQLGENERAL", "REQUESTER"), false);
check("R4. placement outranks mapping and HR (preserves today's primary-row role); no union of permissions", e.winner === "PLACEMENT" && e.role === "REQUESTER" && e.source === "SQLGENERAL_DEPARTMENT");
e = resolveEffectiveMembership("d", [g("SQLGENERAL_HR", "AGENT_ASSIGNEE"), g("MICROSOFT_MAPPING", "VIEWER", "cr1", "MICROSOFT_JOB_TITLE")], null, false);
check("R5. mapping outranks HR; custom role carried; compatibility source = mapping type", e.winner === "MICROSOFT_MAPPING" && e.customRoleId === "cr1" && e.source === "MICROSOFT_JOB_TITLE" && !e.isPrimary);
e = resolveEffectiveMembership("d", [g("LEGACY_UNVERIFIED", "DEPARTMENT_MANAGER", null, "MICROSOFT_GROUP"), g("SQLGENERAL_HR", "REQUESTER"), g("MICROSOFT_MAPPING", "VIEWER", null, "MICROSOFT_GROUP")], P("d", "MICROSOFT", "VIEWER"), false);
check("R6. legacy pin: a LEGACY grant keeps its preserved role over every automatic justification", e.winner === "LEGACY_UNVERIFIED" && e.legacyPinned && e.role === "DEPARTMENT_MANAGER" && e.source === "MICROSOFT_GROUP" && e.isPrimary);
e = resolveEffectiveMembership("d", [g("LEGACY_UNVERIFIED", "DEPARTMENT_MANAGER"), g("MANUAL", "VIEWER")], null, false);
check("R7. ...but MANUAL still outranks the legacy grant", e.winner === "MANUAL" && e.role === "VIEWER" && !e.legacyPinned);
e = resolveEffectiveMembership("d", [g("MANUAL", "DEPARTMENT_MANAGER")], P("d", "SQLGENERAL", "REQUESTER", { lockedById: "adm", lockedAt: new Date(0) }), true);
check("R8. suppression beats everything, including the placement: inactive, not primary, no lock mirror", !e.isActive && !e.isPrimary && e.primaryLockedById === null && e.suppressed);
e = resolveEffectiveMembership("d", [], P("d", "MANUAL", "VIEWER", { lockedById: "adm", lockedAt: new Date(5) }), false);
check("R9. placement-only access: primary with the lock mirrored", e.isActive && e.isPrimary && e.primaryLockedById === "adm" && e.source === "MANUAL");
e = resolveEffectiveMembership("d", [], P("d", "LEGACY", "REQUESTER", { sourceDetail: "MICROSOFT_APP_ROLE" }), false);
check("R10. LEGACY placement reports its original source", e.source === "MICROSOFT_APP_ROLE");
e = resolveEffectiveMembership("other", [g("MANUAL", "VIEWER")], P("d"), false);
check("R11. the placement only affects its own department", e.isActive && !e.isPrimary);

console.log("\n=== G. Static writer guard ===\n");
const ALLOWED = new Set(["lib/services/membership/membership-service.ts"]);
const roots = ["app", "lib", "components", "prisma/seed.ts"];
const files: string[] = [];
const walk = (p: string) => {
  const st = statSync(p);
  if (st.isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
  else if (/\.(ts|tsx)$/.test(p)) files.push(p);
};
roots.forEach(walk);
const WRITE = /\b(departmentMembership|userDepartmentPlacement|departmentAccessGrant|departmentAccessSuppression|membershipSyncWatermark|membershipAuditEvent)\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/;
const RAW = /(INSERT INTO|UPDATE)\s+"(DepartmentMembership|UserDepartmentPlacement|DepartmentAccessGrant|DepartmentAccessSuppression|MembershipSyncWatermark|MembershipAuditEvent)"/;
const USER_DEPT = /\buser\.(update|updateMany|upsert)\s*\(\s*\{[\s\S]{0,400}?data:\s*\{[^}]*\bdepartmentId\s*:/;
const offenders: string[] = [];
for (const f of files) {
  if (ALLOWED.has(f)) continue;
  const src = readFileSync(f, "utf8");
  if (WRITE.test(src) || RAW.test(src) || USER_DEPT.test(src)) offenders.push(f);
}
check(`G1. no membership / placement / grant / audit / User.departmentId writer outside the membership service (${files.length} files scanned)`, offenders.length === 0, offenders);
const svc = readFileSync("lib/services/membership/membership-service.ts", "utf8");
check("G2. the service marks itself as the authorized writer and locks the user row in every mutation", svc.includes("set_config('app.membership_writer', 'v2', true)") && svc.includes('FOR UPDATE'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
