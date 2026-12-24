/**
 * Login credentials for the browser verification suites (scripts/browser-verify-*).
 *
 * The suites must never sign in as a real person's account. They read a
 * temporary synthetic test account from VERIFY_EMAIL / VERIFY_PASSWORD, which
 * `scripts/run-browser-suite-with-test-admin.ts` creates before the run and
 * deletes afterwards. There is no hardcoded fallback account or password.
 *
 * Safety checks, applied the first time credentials are read:
 *  - VERIFY_EMAIL and VERIFY_PASSWORD must both be set.
 *  - The real seeded administrator (admin@kinsen.gr) is refused, except inside
 *    a disposable database (name starts with kinsen_disposable_), where
 *    run-browser-suite-in-disposable-db.ts seeds it with a throwaway password.
 *  - BASE_URL (when set) and DATABASE_URL must point at this machine
 *    (localhost / 127.0.0.1 / ::1), so a suite can never act on a remote or
 *    production deployment.
 * Nothing here prints the password or the database URL.
 */

const PROTECTED_EMAILS = new Set(["admin@kinsen.gr"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const DISPOSABLE_DB_PREFIX = "kinsen_disposable_";

let checked: { email: string; password: string } | null = null;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function databaseName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

function resolve(): { email: string; password: string } {
  if (checked) return checked;
  const email = process.env.VERIFY_EMAIL?.trim();
  const password = process.env.VERIFY_PASSWORD;
  if (!email || !password) {
    throw new Error(
      "Browser suites need a temporary synthetic test account. Run them through " +
        "scripts/run-browser-suite-with-test-admin.ts, or set VERIFY_EMAIL / VERIFY_PASSWORD to such an account.",
    );
  }

  const baseUrl = process.env.BASE_URL;
  if (baseUrl) {
    const host = hostOf(baseUrl);
    if (!host || !LOCAL_HOSTS.has(host)) throw new Error("Refusing to run a browser suite against a non-local BASE_URL.");
  }
  const dbUrl = process.env.DATABASE_URL;
  if (dbUrl) {
    const host = hostOf(dbUrl);
    if (!host || !LOCAL_HOSTS.has(host)) throw new Error("Refusing to run a browser suite with a non-local DATABASE_URL.");
  }

  if (PROTECTED_EMAILS.has(email.toLowerCase())) {
    const disposable = !!dbUrl && databaseName(dbUrl).startsWith(DISPOSABLE_DB_PREFIX);
    if (!disposable) {
      throw new Error(
        "Refusing to sign in as the real administrator account. Use a temporary synthetic test account " +
          "(scripts/run-browser-suite-with-test-admin.ts).",
      );
    }
  }

  checked = { email, password };
  return checked;
}

/** Email of the synthetic test account the suite signs in with. */
export function browserTestEmail(): string {
  return resolve().email;
}

/** Password of the synthetic test account the suite signs in with. */
export function browserTestPassword(): string {
  return resolve().password;
}
