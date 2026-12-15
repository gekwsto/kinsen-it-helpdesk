/**
 * Runs one integration suite inside a fresh, isolated, disposable database
 * (see scripts/test-support-disposable-db.ts): create → migrate → seed →
 * run the suite with DATABASE_URL pointing at it → DROP, always.
 *
 * Usage: node --env-file=.env --import tsx scripts/run-in-disposable-db.ts <suite-name> [--no-seed]
 * Exit code = the suite's exit code (or 1 on harness failure).
 */
import { spawnSync } from "node:child_process";
import { createDisposableDatabase, dropDisposableDatabase, scrub } from "./test-support-disposable-db";

async function main() {
  const suite = process.argv[2];
  if (!suite || !/^[a-z0-9-]+$/.test(suite)) {
    console.error("Usage: run-in-disposable-db.ts <suite-name> [--no-seed]");
    process.exit(1);
  }
  const seed = !process.argv.includes("--no-seed");
  const { name, url } = await createDisposableDatabase(suite, { seed });
  console.log(`[disposable-db] created + migrated${seed ? " + seeded" : ""}: ${name}`);
  let code = 1;
  try {
    const r = spawnSync(
      process.execPath,
      ["--require", "./scripts/test-support-server-only-stub.cjs", "--experimental-test-module-mocks", "--import", "tsx", `scripts/${suite}.ts`],
      // DATABASE_URL in the child's environment: the suite (and lib/prisma)
      // only ever sees the disposable database. --env-file is deliberately
      // NOT passed to the child, so .env can never override it.
      { env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
    );
    process.stdout.write(scrub(r.stdout ?? ""));
    process.stderr.write(scrub(r.stderr ?? ""));
    code = r.status ?? 1;
  } finally {
    await dropDisposableDatabase(name);
    console.log(`[disposable-db] dropped: ${name}`);
  }
  process.exit(code);
}

main().catch((err) => {
  console.error(scrub(String(err instanceof Error ? err.stack ?? err.message : err)));
  process.exit(1);
});
