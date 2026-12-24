/**
 * Runs one or more browser suites signed in as a TEMPORARY synthetic
 * administrator, never as a real person's account.
 *
 *   create synthetic ADMIN (random email + random password, local DB only)
 *   → run each suite with VERIFY_EMAIL / VERIFY_PASSWORD set to it
 *   → delete the synthetic account, always (deactivate it if records still
 *     reference it, so it can never be used to sign in again).
 *
 * The password is generated per run, kept only in this process's memory and
 * the child environment, and never printed.
 *
 * Usage:
 *   node --env-file=.env --import tsx scripts/run-browser-suite-with-test-admin.ts <browser-verify-suite> [more suites...]
 * Environment: BASE_URL (default http://localhost:3000; must be local),
 *   BROWSER_SUITE_LOG_DIR (optional: one <suite>.log per suite, else inherited stdout).
 * Exit code: 0 when every suite exited 0, else 1.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function assertLocal(label: string, url: string | undefined) {
  if (!url) return;
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    /* fall through */
  }
  if (!LOCAL_HOSTS.has(host)) throw new Error(`Refusing to run: ${label} is not local.`);
}

async function main() {
  const suites = process.argv.slice(2);
  if (suites.length === 0 || suites.some((s) => !/^browser-verify(-[a-z0-9-]+)?$/.test(s))) {
    console.error("Usage: run-browser-suite-with-test-admin.ts <browser-verify-suite> [more suites...]");
    process.exit(1);
  }
  const baseUrl = process.env.BASE_URL || "http://localhost:3000";
  assertLocal("BASE_URL", baseUrl);
  assertLocal("DATABASE_URL", process.env.DATABASE_URL);

  const tag = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const email = `bvs-test-admin-${tag}@kinsen.gr`;
  const password = `Bvs-${randomBytes(18).toString("base64url")}-9a!`;
  const user = await prisma.user.create({
    data: {
      email,
      name: `Browser Test Admin ${tag}`,
      role: "ADMIN",
      authProvider: "CREDENTIALS",
      isActive: true,
      passwordHash: await bcrypt.hash(password, 10),
    },
    select: { id: true },
  });
  console.log(`[test-admin] created temporary synthetic admin ${email}`);

  const logDir = process.env.BROWSER_SUITE_LOG_DIR;
  if (logDir) fs.mkdirSync(logDir, { recursive: true });
  const results: { suite: string; code: number }[] = [];
  try {
    for (const suite of suites) {
      const file = path.join("scripts", `${suite}.ts`);
      if (!fs.existsSync(file)) {
        console.error(`[test-admin] ${suite}: no such suite`);
        results.push({ suite, code: 1 });
        continue;
      }
      const out = logDir ? fs.openSync(path.join(logDir, `${suite}.log`), "w") : "inherit";
      const r = spawnSync(
        process.execPath,
        ["--env-file=.env", "--experimental-test-module-mocks", "--require", "./scripts/test-support-server-only-stub.cjs", "--import", "tsx", file],
        { env: { ...process.env, BASE_URL: baseUrl, VERIFY_EMAIL: email, VERIFY_PASSWORD: password }, stdio: ["ignore", out, out] },
      );
      if (typeof out === "number") fs.closeSync(out);
      const code = r.status ?? 1;
      results.push({ suite, code });
      console.log(`[test-admin] ${suite}: exit ${code}`);
    }
  } finally {
    // Remove only what belongs to the temporary account.
    await prisma.departmentMembership.deleteMany({ where: { userId: user.id } }).catch(() => undefined);
    await prisma.session.deleteMany({ where: { userId: user.id } }).catch(() => undefined);
    await prisma.account.deleteMany({ where: { userId: user.id } }).catch(() => undefined);
    const deleted = await prisma.user.delete({ where: { id: user.id } }).then(() => true, () => false);
    if (!deleted) {
      await prisma.user.update({ where: { id: user.id }, data: { isActive: false, passwordHash: null } }).catch(() => undefined);
      console.log("[test-admin] temporary admin still referenced by test records: deactivated and password removed");
    } else {
      console.log("[test-admin] temporary admin deleted");
    }
    await prisma.$disconnect();
  }
  process.exit(results.every((r) => r.code === 0) ? 0 : 1);
}

main().catch(async (e) => {
  console.error("[test-admin] harness failure:", e instanceof Error ? e.message : String(e));
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
