/**
 * SQLGeneral "Synchronize Users" — integration test against the real local
 * database, with mocked SQLGeneral API (listAllSqlGeneralUsers /
 * listAllSqlGeneralDepartments / findSqlGeneralUserByUsername), mocked Entra
 * tenant listing (fetchAllTenantUsers) and mocked auth. Real route handlers,
 * real service, real worker seam, real Prisma adapter.
 *
 *  A. Permissions (403 / 401) and read-only Preview (no writes).
 *  B. Classification: provision / queue / unchanged / skipped / conflict incl.
 *     cloud-only (no on-prem username) accepted, populated mismatch = conflict,
 *     every identity / duplicate conflict.
 *  C. Apply disabled flag (409, nothing written) and lock held at start (409).
 *  D. Apply: provisioning (shared builder, default role, no company), queueing,
 *     run history; roles / memberships / inactive users / bindings preserved.
 *  E. Placement via the existing worker: Company + Department auto-created;
 *     queued != placed; failure never shown as placed.
 *  F. Worker lock contention never consumes retry budget (incl. revalidation).
 *  G. Repeat Apply idempotent; concurrent Apply never duplicates.
 *  H. First Microsoft login links the provisioned user (adapter level).
 *  I. Entra sync status never shows SQLGeneral runs.
 *
 * Usage: node --require ./scripts/test-support-server-only-stub.cjs --experimental-test-module-mocks --import tsx scripts/test-sqlgeneral-user-directory-sync.ts
 */
import { membershipFixture } from "./membership-test-fixture";
export {};
process.env.ALLOWED_EMAIL_DOMAIN = "kinsen.gr,saracakis.gr";
delete process.env.SQLGENERAL_SYNC_ENABLED;
delete process.env.SQLGENERAL_PRIMARY_PLACEMENT_ENABLED;

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); failed++; }
}

async function main() {
  const { mock } = await import("node:test");
  const RUN = Date.now();
  const T = `sgu${RUN}`;

  const realClient = await import("@/lib/sqlgeneral-api-client");
  let sgUsers: any[] = [];
  let sgDepartments: any[] = [];
  let findImpl: (u: string) => Promise<any> = async () => ({ outcome: "not_found" });
  mock.module("@/lib/sqlgeneral-api-client", {
    namedExports: {
      ...realClient,
      listAllSqlGeneralUsers: async () => ({ ok: true, users: sgUsers }),
      listAllSqlGeneralDepartments: async () => ({ ok: true, departments: sgDepartments }),
      findSqlGeneralUserByUsername: (u: string) => findImpl(u),
    },
  });
  const realDir = await import("@/lib/services/organization-directory-sync-service");
  let graphUsers: any[] = [];
  let graphOk = true;
  mock.module("@/lib/services/organization-directory-sync-service", {
    namedExports: { ...realDir, fetchAllTenantUsers: async () => (graphOk ? { ok: true, users: graphUsers } : { ok: false, reason: "network_error" }) },
  });
  let currentSession: any = null;
  const realPerms = await import("@/lib/permissions");
  mock.module("@/lib/permissions", { namedExports: { ...realPerms, requireAuth: async () => { if (!currentSession) throw new Error("Unauthorized"); return currentSession; } } });

  const { prisma } = await import("@/lib/prisma");
  const { NextRequest } = await import("next/server");
  const { Role, AuthProvider, DepartmentRole, MembershipSource, SqlGeneralUserSyncStatus, OrganizationSyncType } = await import("@prisma/client");
  const previewRoute = await import("@/app/api/admin/sqlgeneral-user-sync/synchronize/preview/route");
  const applyRoute = await import("@/app/api/admin/sqlgeneral-user-sync/synchronize/apply/route");
  const runsRoute = await import("@/app/api/admin/sqlgeneral-user-sync/synchronize/runs/route");
  const runRoute = await import("@/app/api/admin/sqlgeneral-user-sync/synchronize/runs/[id]/route");
  const worker = await import("@/lib/services/sqlgeneral-user-sync-service");
  const { acquireOrganizationSyncLock, releaseOrganizationSyncLock, renewOrganizationSyncLock, getLatestOrganizationSyncRun } = await import("@/lib/services/organization-sync-orchestrator");
  const { resolveDefaultGlobalRoleAssignment } = await import("@/lib/services/default-role-service");
  const { createDepartment } = await import("@/lib/services/department-service");

  const preview = async () => previewRoute.POST();
  const apply = async (confirm = true) => applyRoute.POST(new NextRequest("http://localhost/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm }) }));
  const job = await import("@/lib/services/sqlgeneral-user-directory-sync-service");
  const runOf = (id: string) => prisma.organizationSyncRun.findUniqueOrThrow({ where: { id } });
  /** Drives worker ticks until the job leaves RUNNING (bounded). */
  const drain = async (runId: string, maxTicks = 50) => {
    for (let i = 0; i < maxTicks; i++) {
      const r = await runOf(runId);
      if (r.status !== "RUNNING") return r;
      await job.processSqlGeneralUserSyncJob();
    }
    return runOf(runId);
  };
  /** Apply (expects 202) + drain; returns the finished run. */
  const applyAndRun = async () => {
    const r = await apply();
    const b: any = await r.json();
    if (r.status !== 202) throw new Error(`apply -> ${r.status} ${JSON.stringify(b)}`);
    runIds.push(b.runId);
    return drain(b.runId);
  };
  const as = (u: any) => { currentSession = u ? { user: { id: u.id, role: u.role, customRoleId: u.customRoleId ?? null } } : null; };

  const userIds: string[] = [];
  const deptIds: string[] = [];
  const runIds: string[] = [];
  const sgCompanyName = `SGU Co ${RUN}`;
  const mail = (k: string, d = "kinsen.gr") => `${k}-${T}@${d}`;
  const sg = (k: string, o: Partial<any> = {}) => ({ username: `${k.toUpperCase()}_${T}`, mail: mail(k), hrDepartmentId: "sgu-d1", department: "SGU Dept", companyId: "sgu-c1", company: sgCompanyName, active: true, managerAMAccountName: null, manager2AMAccountName: null, manager3AMAccountName: null, ...o });
  const gu = (k: string, o: Partial<any> = {}) => ({ id: `oid-${k}-${T}`, displayName: `SGU ${k}`, givenName: "SGU", surname: k, userPrincipalName: mail(k), mail: mail(k), accountEnabled: true, userType: "Member", department: "Entra Dept", jobTitle: "Engineer", companyName: "Entra Co", onPremisesSamAccountName: null, ...o });
  const mkUser = async (data: any) => { const u = await prisma.user.create({ data: { authProvider: AuthProvider.MICROSOFT, ...data } }); userIds.push(u.id); return u; };
  const userByEmail = (e: string) => prisma.user.findUnique({ where: { email: e } });
  const attemptOf = (userId: string) => prisma.sqlGeneralUserSyncAttempt.findUnique({ where: { userId } });

  try {
    // ── fixtures ──
    const admin = await mkUser({ email: `admin-${T}@kinsen.gr`, role: Role.ADMIN, authProvider: AuthProvider.CREDENTIALS, passwordHash: "x" });
    const plain = await mkUser({ email: `plain-${T}@kinsen.gr`, role: Role.USER });
    const dept = await createDepartment({ name: `SGU Existing ${RUN}`, slug: `sgu-existing-${RUN}` });
    deptIds.push(dept.id);

    // Existing users
    const exQueue = await mkUser({ email: mail("exqueue"), microsoftUserId: `oid-exqueue-${T}`, role: Role.IT_AGENT });
    await membershipFixture.create({ data: { userId: exQueue.id, departmentId: dept.id, role: DepartmentRole.AGENT_ASSIGNEE, source: MembershipSource.MANUAL, isActive: true, isPrimary: true } });
    const exSucceeded = await mkUser({ email: mail("exsucc", "saracakis.gr"), role: Role.USER });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: exSucceeded.id, status: SqlGeneralUserSyncStatus.SUCCEEDED, sqlGeneralUsername: `EXSUCC_${T}`, lastSyncCompletedAt: new Date(Date.now() - 3600e3), attemptCount: 0 } });
    const exPending = await mkUser({ email: mail("expend") });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: exPending.id, status: SqlGeneralUserSyncStatus.PENDING, sqlGeneralUsername: `EXPEND_${T}` } });
    const exPendDiff = await mkUser({ email: mail("expdiff") });
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: exPendDiff.id, status: SqlGeneralUserSyncStatus.PENDING, sqlGeneralUsername: `SOMEONEELSE_${T}` } });
    const exInactive = await mkUser({ email: mail("exinact"), isActive: false });
    const exRenamed = await mkUser({ email: `renamed-old-${T}@kinsen.gr`, microsoftUserId: `oid-exrenamed-${T}` }); // found by oid, email differs
    const linkedOther = await mkUser({ email: mail("linkoth"), microsoftUserId: `oid-SOMEONE-ELSE-${T}` });
    const splitA = await mkUser({ email: mail("split") });
    const splitB = await mkUser({ email: `split-b-${T}@kinsen.gr`, microsoftUserId: `oid-split-${T}` });

    sgUsers = [
      sg("newk"),
      sg("news", { mail: mail("news", "saracakis.gr") }),
      sg("exqueue"),
      sg("exsucc", { mail: mail("exsucc", "saracakis.gr"), username: `EXSUCC_${T}` }),
      sg("expend", { username: `EXPEND_${T}` }),
      sg("expdiff"),
      sg("exinact"),
      sg("exrenamed"),
      sg("inactive", { active: false }),
      sg("nomail", { mail: null }),
      sg("gmail", { mail: `gmail-${T}@gmail.com` }),
      sg("noentra"),
      sg("disabled"),
      sg("dupmail1", { mail: mail("dupmail") }),
      sg("dupmail2", { mail: mail("dupmail") }),
      sg("dupuser", { username: `DUPUSER_${T}`, mail: mail("dupuser-a") }),
      sg("dupuser", { username: `dupuser_${T}`, mail: mail("dupuser-b") }),
      sg("multi"),
      sg("sammis"),
      sg("linkoth"),
      sg("split"),
      sg("guest"),
    ];
    graphUsers = [
      gu("newk"), // cloud-only: no on-prem username — must NOT disqualify
      gu("news", { mail: mail("news", "saracakis.gr"), userPrincipalName: mail("news", "saracakis.gr"), onPremisesSamAccountName: `news_${T}` }), // case-insensitive match
      gu("exqueue"),
      gu("exrenamed", { mail: mail("exrenamed"), userPrincipalName: mail("exrenamed") }),
      gu("disabled", { accountEnabled: false }),
      gu("multi"),
      gu("multi2", { mail: null, userPrincipalName: mail("multi") }),
      gu("sammis", { onPremisesSamAccountName: "someone.else" }),
      gu("linkoth"),
      gu("split"),
      gu("guest", { userType: "Guest" }),
    ];
    const usersBefore = await prisma.user.count();
    const attemptsBefore = await prisma.sqlGeneralUserSyncAttempt.count();

    // ── A. permissions + preview ──
    console.log("\n=== A. Permissions and read-only Preview ===\n");
    as(null);
    check("A1. unauthenticated -> 401", (await preview()).status === 401);
    as(plain);
    const denied = await Promise.all([preview(), apply(), runsRoute.GET(), runRoute.GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ id: "x" }) })]);
    check("A2. user without organization.sqlgeneralSync -> 403 on preview/apply/runs/run", denied.every((r) => r.status === 403), denied.map((r) => r.status));
    as(admin);
    let res: Response = await preview();
    let body: any = await res.json();
    check("A3. Preview -> 200", res.status === 200, body);
    const byUser = (u: string) => body.rows.filter((r: any) => r.username.toLowerCase() === u.toLowerCase());
    const one = (k: string) => byUser(`${k.toUpperCase()}_${T}`)[0];
    check("A4. Preview wrote nothing (users, queue rows)", (await prisma.user.count()) === usersBefore && (await prisma.sqlGeneralUserSyncAttempt.count()) === attemptsBefore);
    check("A5. Preview reports flags: sync disabled, primary off", body.syncEnabled === false && body.primaryPlacementEnabled === false);

    console.log("\n=== B. Classification ===\n");
    const expect: [string, string, string][] = [
      ["newk", "provision", "new_user"],
      ["news", "provision", "new_user"],
      ["exqueue", "queue", "queue_new"],
      ["exrenamed", "queue", "queue_new"],
      ["expdiff", "conflict", "queued_username_conflict"],
      ["exinact", "skipped", "local_user_inactive"],
      ["inactive", "skipped", "sqlgeneral_inactive"],
      ["nomail", "skipped", "missing_mail"],
      ["gmail", "skipped", "domain_not_eligible"],
      ["noentra", "skipped", "not_in_entra"],
      ["disabled", "skipped", "entra_account_disabled"],
      ["dupmail1", "conflict", "duplicate_mail_in_sqlgeneral"],
      ["dupmail2", "conflict", "duplicate_mail_in_sqlgeneral"],
      ["multi", "conflict", "multiple_entra_accounts"],
      ["sammis", "conflict", "entra_username_mismatch"],
      ["linkoth", "conflict", "email_linked_to_different_microsoft_user"],
      ["split", "conflict", "identity_split"],
      ["guest", "skipped", "not_in_entra"],
    ];
    for (const [k, action, reason] of expect) {
      const r = one(k);
      check(`B. ${k}: ${action} (${reason})`, r?.action === action && r?.reason === reason, r);
    }
    const exsucc = byUser(`EXSUCC_${T}`)[0];
    check("B. existing SUCCEEDED user: re-queued (queue_refresh)", exsucc?.action === "queue" && exsucc?.reason === "queue_refresh", exsucc);
    const expend = byUser(`EXPEND_${T}`)[0];
    check("B. existing PENDING same username: unchanged (already_queued)", expend?.action === "unchanged" && expend?.reason === "already_queued", expend);
    check("B. duplicate username (case-insensitive) in SQLGeneral: both conflict", byUser(`DUPUSER_${T}`).length === 2 && byUser(`DUPUSER_${T}`).every((r: any) => r.reason === "duplicate_username_in_sqlgeneral"));
    check("B. preview never exposes the internal Entra record", body.rows.every((r: any) => !("graphUser" in r) && !("email" in r)));
    const pc = body.counts;
    check("B. counts add up", pc.total === sgUsers.length && pc.provision + pc.queue + pc.unchanged + pc.skipped + pc.conflict === pc.total, pc);

    // ── C. disabled flag / lock at start / unavailable sources ──
    console.log("\n=== C. Apply guards ===\n");
    res = await apply();
    body = await res.json();
    check("C1. Apply with SQLGENERAL_SYNC_ENABLED off -> 409 sqlgeneral_sync_disabled", res.status === 409 && body.code === "sqlgeneral_sync_disabled", body);
    check("C1. ...nothing written, no run row", (await prisma.user.count()) === usersBefore && (await prisma.sqlGeneralUserSyncAttempt.count()) === attemptsBefore && (await prisma.organizationSyncRun.count({ where: { type: OrganizationSyncType.SQLGENERAL_USER_SYNC, triggeredById: admin.id } })) === 0);
    process.env.SQLGENERAL_SYNC_ENABLED = "true";
    check("C2. Apply without confirm -> 400", (await apply(false)).status === 400);
    const holder = `test-holder-${RUN}`;
    graphOk = false;
    res = await apply();
    body = await res.json();
    check("C4. Apply -> 202 immediately (job persisted, no bulk work in the request)", res.status === 202 && !!body.runId && body.phase === "queued", body);
    runIds.push(body.runId);
    check("C4. ...nothing written by the request itself", (await prisma.user.count()) === usersBefore && (await prisma.sqlGeneralUserSyncAttempt.count()) === attemptsBefore);
    let tick = await job.processSqlGeneralUserSyncJob();
    let run = await runOf(body.runId);
    check("C4. Entra unavailable during planning -> run FAILED with a clear reason, nothing written", tick.outcome === "failed" && run.status === "FAILED" && /Microsoft Entra could not be read/.test(run.lastError ?? "") && (await prisma.user.count()) === usersBefore, { tick, status: run.status, err: run.lastError });
    graphOk = true;
    check("C3. (test holds the organization lock — another valid owner)", await acquireOrganizationSyncLock(holder));
    res = await apply();
    body = await res.json();
    const mainRunId: string = body.runId;
    runIds.push(mainRunId);
    check("C3. Apply still returns 202 while the lock is held (never blocks the request)", res.status === 202);
    tick = await job.processSqlGeneralUserSyncJob();
    run = await runOf(mainRunId);
    check("C3. worker tick: plans (no lock needed), then lock busy -> nothing written, run still RUNNING (applying, 0 applied)", tick.outcome === "lock_busy" && run.status === "RUNNING" && (run.summary as any).phase === "applying" && (run.summary as any).cursor === 0 && (await prisma.user.count()) === usersBefore, { tick, phase: (run.summary as any).phase });
    check("C3. the other owner's lock was not touched", (await prisma.organizationSyncLock.findUnique({ where: { id: "singleton" } }))?.runId === holder);
    res = await apply();
    body = await res.json();
    check("C5. a second Apply while one is running -> 409 sync_already_running with the running runId", res.status === 409 && body.code === "sync_already_running" && body.runId === mainRunId, body);
    await releaseOrganizationSyncLock(holder);

    // ── D. apply ──
    console.log("\n=== D. Apply ===\n");
    const membershipsBefore = JSON.stringify(await prisma.departmentMembership.findMany({ where: { userId: { in: [exQueue.id, exSucceeded.id] } }, orderBy: { id: "asc" } }));
    const rolesBefore = JSON.stringify(await prisma.user.findMany({ where: { id: { in: [exQueue.id, exSucceeded.id, exPending.id, linkedOther.id, splitA.id, splitB.id] } }, select: { id: true, role: true, customRoleId: true, microsoftUserId: true, email: true, isActive: true }, orderBy: { id: "asc" } }));
    const finished = await drain(mainRunId);
    body = { runId: mainRunId };
    check("D1. worker ticks complete the run -> SUCCEEDED, plan cleared, ownership released", finished.status === "SUCCEEDED" && finished.plan === null && finished.claimToken === null, { status: finished.status });
    const s = finished.summary as any;
    check("D1. progress checkpoint reached the end (cursor == planned)", s.phase === "completed" && s.cursor === s.planned && s.planned === 5, { phase: s.phase, cursor: s.cursor, planned: s.planned });
    check("D2. summary: 2 provisioned, 3 queued (exqueue, exsucc, exrenamed), 1 unchanged", s.counts.provisioned === 2 && s.counts.queued === 3 && s.counts.unchanged === 1, s.counts);
    check("D2. summary: skipped + conflicts recorded with reasons", s.counts.skipped === pc.skipped && s.counts.conflict === pc.conflict && s.issues.length === pc.skipped + pc.conflict, s.counts);
    const newK = await userByEmail(mail("newk"));
    const newS = await userByEmail(mail("news", "saracakis.gr"));
    const def = await resolveDefaultGlobalRoleAssignment();
    check("D3. new users created with the Entra identity: microsoftUserId = Entra id, MICROSOFT provider, no password", !!newK && newK.microsoftUserId === `oid-newk-${T}` && newK.authProvider === AuthProvider.MICROSOFT && newK.passwordHash === null && newS?.microsoftUserId === `oid-news-${T}`);
    check("D3. ...Default Global Role, active, no Entra-derived company (SQLGeneral is the placement authority)", newK?.role === def.role && newK?.customRoleId === (def.customRoleId ?? null) && newK?.isActive === true && newK?.companyId === null && newK?.departmentId === null);
    if (newK) userIds.push(newK.id);
    if (newS) userIds.push(newS.id);
    const aNewK = newK ? await attemptOf(newK.id) : null;
    check("D4. new user queued PENDING with the SQLGeneral username", aNewK?.status === "PENDING" && aNewK?.sqlGeneralUsername === `NEWK_${T}`, aNewK);
    const aExQ = await attemptOf(exQueue.id);
    const aExS = await attemptOf(exSucceeded.id);
    const aRen = await attemptOf(exRenamed.id);
    check("D5. existing users queued: new row / SUCCEEDED -> PENDING (attempts reset) / found by Microsoft id", aExQ?.status === "PENDING" && aExQ?.sqlGeneralUsername === `EXQUEUE_${T}` && aExS?.status === "PENDING" && aExS?.attemptCount === 0 && aRen?.status === "PENDING");
    check("D6. PENDING-with-different-username row untouched (conflict)", (await attemptOf(exPendDiff.id))?.sqlGeneralUsername === `SOMEONEELSE_${T}`);
    check("D7. inactive local user untouched (not reactivated, not queued)", (await prisma.user.findUniqueOrThrow({ where: { id: exInactive.id } })).isActive === false && !(await attemptOf(exInactive.id)));
    check("D8. roles, Microsoft bindings, emails and active flags of existing users unchanged", JSON.stringify(await prisma.user.findMany({ where: { id: { in: [exQueue.id, exSucceeded.id, exPending.id, linkedOther.id, splitA.id, splitB.id] } }, select: { id: true, role: true, customRoleId: true, microsoftUserId: true, email: true, isActive: true }, orderBy: { id: "asc" } })) === rolesBefore);
    check("D9. memberships of existing users unchanged by Apply", JSON.stringify(await prisma.departmentMembership.findMany({ where: { userId: { in: [exQueue.id, exSucceeded.id] } }, orderBy: { id: "asc" } })) === membershipsBefore);
    check("D10. no user created for skipped/conflict records", !(await userByEmail(mail("noentra"))) && !(await userByEmail(mail("disabled"))) && !(await userByEmail(mail("dupmail"))) && !(await userByEmail(mail("multi"))) && !(await userByEmail(mail("sammis"))) && !(await userByEmail(mail("guest"))));
    res = await runRoute.GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ id: body.runId }) });
    let detail: any = await res.json();
    check("D11. run detail: 5 users queued for placement, 0 placed (queued is NOT reported as synchronized)", detail.placement.queued === 5 && detail.placement.placed === 0 && detail.users.filter((u: any) => u.provisioned).length === 2, detail.placement);
    const runRow = await prisma.organizationSyncRun.findUniqueOrThrow({ where: { id: body.runId } });
    check("D12. run history row: type SQLGENERAL_USER_SYNC, SUCCEEDED, counters + summary JSON", runRow.type === "SQLGENERAL_USER_SYNC" && runRow.status === "SUCCEEDED" && runRow.usersUpdated === 5 && (runRow.summary as any)?.version === 2);
    const lock = await prisma.organizationSyncLock.findUnique({ where: { id: "singleton" } });
    check("D13. organization lock released after Apply", lock?.isLocked === false);

    // ── I. Entra status isolation ──
    console.log("\n=== I. Entra sync status isolation ===\n");
    const latest = await getLatestOrganizationSyncRun();
    check("I1. Entra 'last synchronized' never reads a SQLGeneral run", !latest || latest.type !== "SQLGENERAL_USER_SYNC");

    // ── E. placement by the existing worker ──
    console.log("\n=== E. Placement via the existing worker ===\n");
    sgDepartments = [{ id: "sgu-d1", description: `SGU Dept ${RUN}`, isActive: true, parentDepartmentId: null, country: null, company: sgCompanyName, companyShortname: null, creationDate: null, updateTimestamp: null }];
    findImpl = async (u: string) => {
      if (u === `NEWK_${T}`) return { outcome: "found", user: sg("newk", { hrDepartmentId: "sgu-d1" }) };
      return { outcome: "not_found" };
    };
    const drive = async (userId: string) => {
      const row = (await attemptOf(userId))!;
      const token = `tok-${userId}-${Date.now()}`;
      await prisma.sqlGeneralUserSyncAttempt.update({ where: { userId }, data: { status: "PROCESSING", claimedAt: new Date(), claimToken: token } });
      return worker.processClaimedSqlGeneralUserSync(row.id, token, new Date(), sgDepartments);
    };
    let outcome = await drive(newK!.id);
    const co = await prisma.company.findFirst({ where: { name: sgCompanyName } });
    const dp = co ? await prisma.department.findFirst({ where: { companyId: co.id, name: `SGU Dept ${RUN}` } }) : null;
    if (dp) deptIds.push(dp.id);
    check("E1. worker places the provisioned user -> SUCCEEDED", outcome === "succeeded", outcome);
    check("E2. missing Company and Department auto-created by the worker (importSource SQLGENERAL)", co?.importSource === "SQLGENERAL" && dp?.importSource === "SQLGENERAL");
    check("E3. user got the SQLGeneral membership in that Department", !!dp && !!(await prisma.departmentMembership.findFirst({ where: { userId: newK!.id, departmentId: dp.id, isActive: true } })));
    outcome = await drive(newS!.id); // not_found -> retrying
    check("E4. a failing placement -> retrying (attempt 1), never 'placed'", outcome === "retrying" && (await attemptOf(newS!.id))?.attemptCount === 1);
    detail = await (await runRoute.GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ id: mainRunId }) })).json();
    check("E5. run detail now: 1 placed, 4 still queued, 0 failed", detail.placement.placed === 1 && detail.placement.queued === 4 && detail.placement.failed === 0, detail.placement);
    const runsList = await (await runsRoute.GET()).json();
    check("E6. run history list shows the same live placement counts", runsList.find((r: any) => r.id === mainRunId)?.placement?.placed === 1);

    // ── F. worker lock contention ──
    console.log("\n=== F. Worker lock contention never consumes retry budget ===\n");
    findImpl = async (u: string) => (u === `EXQUEUE_${T}` ? { outcome: "found", user: sg("exqueue") } : { outcome: "not_found" });
    check("F0. (test holds the organization lock)", await acquireOrganizationSyncLock(holder));
    let allDeferred = true;
    for (let i = 0; i < 7; i++) if ((await drive(exQueue.id)) !== "lock_deferred") allDeferred = false;
    const aq = await attemptOf(exQueue.id);
    check("F1. 7 consecutive lock-busy runs: every one lock_deferred", allDeferred);
    check("F2. ...attemptCount unchanged (0), status PENDING — never FAILED_PERMANENT", aq?.attemptCount === 0 && aq?.status === "PENDING" && aq?.lastError === worker.LOCK_CONTENTION_NOTE, aq);
    // revalidation (SUCCEEDED with a prior success) defers back to SUCCEEDED, lastSyncCompletedAt untouched
    const reval = await mkUser({ email: `reval-${T}@kinsen.gr` });
    const oldDone = new Date(Date.now() - 3 * 86400e3);
    await prisma.sqlGeneralUserSyncAttempt.create({ data: { userId: reval.id, status: "SUCCEEDED", sqlGeneralUsername: `EXQUEUE_${T}`, lastSyncCompletedAt: oldDone } });
    outcome = await drive(reval.id);
    const ar = await attemptOf(reval.id);
    check("F3. revalidation under contention -> back to SUCCEEDED, lastSyncCompletedAt unchanged, no attempt consumed", outcome === "lock_deferred" && ar?.status === "SUCCEEDED" && ar?.lastSyncCompletedAt?.getTime() === oldDone.getTime() && ar?.attemptCount === 0, ar);
    await releaseOrganizationSyncLock(holder);
    outcome = await drive(exQueue.id);
    check("F4. once the lock is free, the same row is placed normally", outcome === "succeeded", outcome);
    check("F5. existing user's manual primary membership/role preserved after placement", (await prisma.departmentMembership.findFirst({ where: { userId: exQueue.id, departmentId: dept.id } }))?.isPrimary === true && (await prisma.user.findUniqueOrThrow({ where: { id: exQueue.id } })).role === Role.IT_AGENT);
    const otherDue = await prisma.sqlGeneralUserSyncAttempt.count({ where: { status: { in: ["PENDING", "PROCESSING"] }, userId: { notIn: userIds } } });
    if (otherDue === 0) {
      // Every fixture username resolves, so each claimed row really reaches the (busy) lock.
      findImpl = async (u: string) => ({ outcome: "found", user: sg("any", { username: u, hrDepartmentId: "sgu-d1" }) });
      await acquireOrganizationSyncLock(holder);
      const before = await prisma.sqlGeneralUserSyncAttempt.findMany({ where: { userId: { in: userIds }, status: "PENDING" }, select: { userId: true, attemptCount: true } });
      const r = await worker.processDueSqlGeneralUserSyncs({ batchSize: 2 });
      const after = await prisma.sqlGeneralUserSyncAttempt.findMany({ where: { userId: { in: before.map((b) => b.userId) } }, select: { userId: true, attemptCount: true, status: true } });
      await releaseOrganizationSyncLock(holder);
      check("F6. batch worker under contention: first row defers, the rest of the batch is handed back, claiming stops; nothing consumed", r.claimed <= 2 && r.lockDeferred === r.claimed && r.retrying === 0 && r.failedPermanent === 0 && after.every((a) => a.status !== "FAILED_PERMANENT" && a.attemptCount === before.find((b) => b.userId === a.userId)!.attemptCount), r);
    } else {
      console.log(`  (F6 skipped: ${otherDue} non-fixture queue rows exist locally — not processing them)`);
    }

    // ── G. repeat + concurrency ──
    console.log("\n=== G. Repeat and concurrent Apply ===\n");
    const usersMid = await prisma.user.count();
    const rep2 = await applyAndRun();
    const rs = rep2.summary as any;
    check("G1. repeat Apply: nothing provisioned again, no new users", rep2.status === "SUCCEEDED" && rs.counts.provisioned === 0 && (await prisma.user.count()) === usersMid, rs.counts);
    check("G2. repeat Apply: already-queued users unchanged; succeeded ones re-queued; conflicts still conflicts", rs.counts.conflict === pc.conflict && rs.counts.unchanged >= 2, rs.counts);
    sgUsers.push(sg("race"));
    graphUsers.push(gu("race"));
    const [r1, r2] = await Promise.all([apply(), apply()]);
    const b1: any = await r1.json(); const b2: any = await r2.json();
    for (const b of [b1, b2]) if (b.runId) runIds.push(b.runId);
    check("G3. two concurrent Applies: exactly one accepted (202), the other 409 — DB-enforced single running job", [r1.status, r2.status].sort().join(",") === "202,409", { s1: r1.status, s2: r2.status });
    const raceRunId = (r1.status === 202 ? b1 : b2).runId;
    // Two workers ticking the same job concurrently: ownership is exclusive.
    const [t1, t2] = await Promise.all([job.processSqlGeneralUserSyncJob(), job.processSqlGeneralUserSyncJob()]);
    check("G3. two concurrent worker ticks: one works, the other sees a busy owner", [t1.outcome, t2.outcome].includes("busy_owner"), [t1.outcome, t2.outcome]);
    await drain(raceRunId);
    const raceUsers = await prisma.user.findMany({ where: { email: mail("race") } });
    raceUsers.forEach((u) => userIds.push(u.id));
    check("G3. exactly one user created for the new identity", raceUsers.length === 1, raceUsers.length);
    check("G4. exactly one queue row for the new user", raceUsers.length === 1 && (await prisma.sqlGeneralUserSyncAttempt.count({ where: { userId: raceUsers[0].id } })) === 1);

    // ── J. durability: interruption, takeover, lock recovery, coexistence, expiry ──
    console.log("\n=== J. Durable execution ===\n");
    const fast = { chunkSize: 10, lockLeaseMs: 1500, applyingLeaseMs: 1500, planningLeaseMs: 1500 };
    const durKeys = Array.from({ length: 12 }, (_, i) => `dur${i}`);
    for (const k of durKeys) { sgUsers.push(sg(k)); graphUsers.push(gu(k)); }
    res = await apply();
    body = await res.json();
    const durRun: string = body.runId;
    runIds.push(durRun);
    check("J1. Apply returned 202 before any bulk processing (no users yet)", res.status === 202 && (await prisma.user.count({ where: { email: { in: durKeys.map((k) => mail(k)) } } })) === 0);
    // Tick 1: crash (hang forever, holding the lock and the job) after row index 3 of a 10-row chunk.
    let crashedAt = -1;
    const hung = job.processSqlGeneralUserSyncJob({ tuning: fast, hooks: { afterRowCommitted: async (i) => { if (i === 3) { crashedAt = i; await new Promise(() => {}); } } } });
    void hung;
    for (let i = 0; i < 100 && crashedAt < 0; i++) await new Promise((r) => setTimeout(r, 50));
    let dr = await runOf(durRun);
    const lockNow = await prisma.organizationSyncLock.findUnique({ where: { id: "singleton" } });
    check("J2. interrupted mid-batch: 4 rows committed with their checkpoint (cursor 4), job still RUNNING and owned", crashedAt === 3 && (dr.summary as any).cursor === 4 && dr.status === "RUNNING" && !!dr.claimToken, { cursor: (dr.summary as any).cursor });
    check("J2. ...the dead worker still holds the organization lock (short lease)", !!lockNow?.isLocked && (lockNow?.runId ?? "").startsWith(`sqlgeneral-users:${durRun}:`) && !!lockNow?.expiresAt && lockNow.expiresAt.getTime() - Date.now() <= 1600);
    let detailNow: any = await (await runRoute.GET(new NextRequest("http://localhost/x"), { params: Promise.resolve({ id: durRun }) })).json();
    check("J3. run history during the interruption: RUNNING, applying 4 of 12, 4 created so far", detailNow.status === "RUNNING" && detailNow.progress.phase === "applying" && detailNow.progress.applied === 4 && detailNow.progress.planned === 12 && detailNow.counts.provisioned === 4, detailNow.progress);
    let t = await job.processSqlGeneralUserSyncJob({ tuning: fast });
    check("J4. within the lease the (presumed live) owner is NOT displaced", t.outcome === "busy_owner");
    check("J4. ...and an Entra sync cannot take the still-valid lock", !(await acquireOrganizationSyncLock(`entra-test-${RUN}`)));
    await new Promise((r) => setTimeout(r, 1800));
    check("J5. after the short lease lapses an Entra sync acquires the lock (not blocked for 30 minutes)", await acquireOrganizationSyncLock(`entra-test-${RUN}`));
    t = await job.processSqlGeneralUserSyncJob({ tuning: fast });
    check("J6. while Entra holds the lock: job tick takes over ownership but defers (lock_busy), no rows, no failure", t.outcome === "lock_busy" && (await runOf(durRun)).status === "RUNNING" && ((await runOf(durRun)).summary as any).cursor === 4, t);
    // Placement worker coexistence under the same Entra hold: deferred, no retry budget spent.
    const durFirst = await userByEmail(mail("dur0"));
    if (durFirst) userIds.push(durFirst.id);
    findImpl = async (u: string) => ({ outcome: "found", user: sg("x", { username: u, hrDepartmentId: "sgu-d1" }) });
    const coexist = durFirst ? await (async () => { const row = (await attemptOf(durFirst.id))!; const token = `coex-${Date.now()}`; await prisma.sqlGeneralUserSyncAttempt.update({ where: { userId: durFirst.id }, data: { status: "PROCESSING", claimedAt: new Date(), claimToken: token } }); return worker.processClaimedSqlGeneralUserSync(row.id, token, new Date(), sgDepartments); })() : "missing";
    check("J7. placement worker during the Entra hold -> lock_deferred, attempt not consumed", coexist === "lock_deferred" && (await attemptOf(durFirst!.id))?.attemptCount === 0, coexist);
    await releaseOrganizationSyncLock(`entra-test-${RUN}`);
    dr = await drain(durRun);
    const durUsers = await prisma.user.findMany({ where: { email: { in: durKeys.map((k) => mail(k)) } }, select: { id: true } });
    durUsers.forEach((u) => userIds.push(u.id));
    const ds = dr.summary as any;
    check("J8. resumed after takeover and completed: SUCCEEDED, cursor 12/12, takeovers recorded", dr.status === "SUCCEEDED" && ds.cursor === 12 && ds.planned === 12 && ds.takeovers >= 1, { status: dr.status, cursor: ds.cursor, takeovers: ds.takeovers });
    check("J9. no duplicates after recovery: 12 users, 12 queue rows, 12 unique ids, provisioned count 12", durUsers.length === 12 && (await prisma.sqlGeneralUserSyncAttempt.count({ where: { userId: { in: durUsers.map((u) => u.id) } } })) === 12 && new Set(ds.provisionedUserIds).size === 12 && ds.counts.provisioned === 12, { users: durUsers.length, provisioned: ds.counts.provisioned });
    check("J10. lock free after completion", !(await prisma.organizationSyncLock.findUnique({ where: { id: "singleton" } }))?.isLocked);
    // Ownership-safe lock expiry, in isolation.
    check("J11. valid owner keeps the lock: another holder cannot take, renew or release it", (await acquireOrganizationSyncLock("valid-owner", { leaseMs: 60_000 })) && !(await acquireOrganizationSyncLock("intruder")) && !(await renewOrganizationSyncLock("intruder", 60_000)) && (await releaseOrganizationSyncLock("intruder"), (await prisma.organizationSyncLock.findUnique({ where: { id: "singleton" } }))?.runId === "valid-owner"));
    await releaseOrganizationSyncLock("valid-owner");
    await acquireOrganizationSyncLock("expired-owner", { leaseMs: 1 });
    await new Promise((r) => setTimeout(r, 20));
    check("J12. an expired lease is taken over; the old owner can no longer renew it", (await acquireOrganizationSyncLock("new-owner")) && !(await renewOrganizationSyncLock("expired-owner", 60_000)));
    await releaseOrganizationSyncLock("new-owner");
    // Never RUNNING indefinitely.
    const abandoned = await prisma.organizationSyncRun.create({ data: { type: "SQLGENERAL_USER_SYNC", status: "RUNNING", startedAt: new Date(Date.now() - 3 * 3600e3), heartbeatAt: new Date(Date.now() - 3 * 3600e3), claimToken: "dead", summary: { version: 2, phase: "applying", counts: { total: 0, provisioned: 0, queued: 0, unchanged: 0, skipped: 0, conflict: 0, failed: 0 }, cursor: 0, planned: 1, takeovers: 0, provisionedUserIds: [], queuedUserIds: [], unchangedUserIds: [], issues: [], issuesTruncated: false, primaryPlacementEnabled: false } } });
    runIds.push(abandoned.id);
    await job.expireAbandonedSqlGeneralUserSyncJobs();
    const ab = await runOf(abandoned.id);
    check("J13. abandoned RUNNING job (no heartbeat for hours) -> FAILED with reason, ownership cleared", ab.status === "FAILED" && /Abandoned/.test(ab.lastError ?? "") && ab.claimToken === null && ab.plan === null);
    const loopRun = await prisma.organizationSyncRun.create({ data: { type: "SQLGENERAL_USER_SYNC", status: "RUNNING", heartbeatAt: new Date(Date.now() - 60_000), claimToken: "crashing", plan: [], summary: { ...(ab.summary as any), phase: "applying", takeovers: 5 } } });
    runIds.push(loopRun.id);
    t = await job.processSqlGeneralUserSyncJob({ tuning: fast });
    check("J14. a job interrupted more than maxTakeovers times -> FAILED (never loops forever)", t.outcome === "failed" && (await runOf(loopRun.id)).status === "FAILED", t);
    const offRun = await prisma.organizationSyncRun.create({ data: { type: "SQLGENERAL_USER_SYNC", status: "RUNNING", summary: { ...(ab.summary as any), phase: "queued", takeovers: 0 } } });
    runIds.push(offRun.id);
    delete process.env.SQLGENERAL_SYNC_ENABLED;
    t = await job.processSqlGeneralUserSyncJob();
    process.env.SQLGENERAL_SYNC_ENABLED = "true";
    check("J15. sync flag turned off while a job is RUNNING -> FAILED with reason", t.outcome === "failed" && /disabled/.test((await runOf(offRun.id)).lastError ?? ""));

    // ── H. first Microsoft login linking ──
    console.log("\n=== H. First Microsoft login links the provisioned user (adapter level) ===\n");
    const { PrismaAdapter } = await import("@auth/prisma-adapter");
    const { withNormalizedEmail } = await import("@/lib/auth");
    const adapter = withNormalizedEmail(PrismaAdapter(prisma) as any);
    const provider = "microsoft-entra-id";
    const oid = `oid-newk-${T}`;
    const byAccount = await adapter.getUserByAccount!({ provider, providerAccountId: oid });
    const byEmail = await adapter.getUserByEmail!(mail("newk").toUpperCase());
    check("H1. no Account yet; email lookup (any case) finds the provisioned user", byAccount === null && byEmail?.id === newK!.id);
    await adapter.linkAccount!({ userId: newK!.id, type: "oidc", provider, providerAccountId: oid } as any);
    const linked = await adapter.getUserByAccount!({ provider, providerAccountId: oid });
    check("H2. after linking, the Microsoft account resolves to the SAME user — no duplicate", linked?.id === newK!.id && (await prisma.user.count({ where: { email: mail("newk") } })) === 1);
    const cfg = await import("fs").then((fs) => fs.readFileSync("lib/auth.config.ts", "utf8"));
    check("H3. single-tenant email account linking is enabled for Microsoft (existing configuration)", /allowDangerousEmailAccountLinking:\s*Boolean\(TENANT_ID\)/.test(cfg));
    check("H4. provisioned microsoftUserId already equals the Entra oid, so login's profile backfill is a no-op", (await prisma.user.findUniqueOrThrow({ where: { id: newK!.id } })).microsoftUserId === oid);
  } finally {
    delete process.env.SQLGENERAL_SYNC_ENABLED;
    const all = Array.from(new Set(userIds));
    await prisma.account.deleteMany({ where: { userId: { in: all } } }).catch(() => {});
    await prisma.sqlGeneralUserSyncAttempt.deleteMany({ where: { userId: { in: all } } }).catch(() => {});
    await prisma.departmentMembership.deleteMany({ where: { userId: { in: all } } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: all } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: all } } }).catch((e) => console.warn("cleanup users", e.message));
    await prisma.organizationSyncRun.deleteMany({ where: { id: { in: runIds } } }).catch(() => {});
    await prisma.organizationSyncRun.deleteMany({ where: { type: "SQLGENERAL_USER_SYNC", triggeredById: { in: all } } }).catch(() => {});
    const co = await prisma.company.findFirst({ where: { name: sgCompanyName } });
    if (co) {
      const ds = await prisma.department.findMany({ where: { companyId: co.id }, select: { id: true } });
      deptIds.push(...ds.map((d) => d.id));
    }
    for (const t of ["ticketStatus", "ticketPriority", "ticketCategory"]) await (prisma as any)[t].deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await (prisma as any).activityStatusConfig?.deleteMany({ where: { departmentId: { in: deptIds } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { id: { in: deptIds } } }).catch((e) => console.warn("cleanup depts", e.message.split("\n")[0]));
    if (co) await prisma.company.delete({ where: { id: co.id } }).catch((e) => console.warn("cleanup company", e.message.split("\n")[0]));
    await prisma.organizationSyncLock.updateMany({ where: { id: "singleton", OR: [{ runId: { startsWith: "test-holder-" } }, { runId: { startsWith: "entra-test-" } }, { runId: { startsWith: "sqlgeneral-users:" } }, { runId: { in: ["valid-owner", "new-owner", "expired-owner"] } }] }, data: { isLocked: false, lockedAt: null, runId: null, expiresAt: null } }).catch(() => {});
    await prisma.$disconnect();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error("crashed:", e); process.exit(1); });
