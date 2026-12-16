/**
 * Expired-session detection reads the SAME session cookie Auth.js issues.
 *
 * Auth.js chooses `__Secure-authjs.session-token` (Secure, HttpOnly,
 * SameSite=Lax) when the configured URL is https and `authjs.session-token`
 * when it is plain http (@auth/core defaultCookies / init.js). The raw,
 * read-only expiry decode (lib/session-expiry.ts readRawSessionExpiryState —
 * used by middleware, requireAuth, sso-entry and session renewal) must look up
 * exactly that cookie:
 *   - https config: detects the __Secure- cookie, ignores an unprefixed one
 *     (production HTTPS behaviour unchanged, no downgrade);
 *   - http config: detects the unprefixed cookie;
 *   - no configured URL: previous behaviour (NODE_ENV-based) kept;
 *   - expired vs valid classification correct in each case;
 *   - Auth.js's own cookie attributes are untouched (Secure only on https,
 *     always HttpOnly + SameSite=Lax).
 * Pure / offline: no database, no network, no server.
 * Usage: node --env-file=.env --import tsx scripts/test-session-cookie-name-alignment.ts
 */
let passed = 0;
let failed = 0;
function check(label: string, condition: boolean, detail?: string) {
  if (condition) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function main() {
  const { encode } = await import("next-auth/jwt");
  // Not an exported subpath — load Auth.js's own defaultCookies by file path.
  const { pathToFileURL } = await import("node:url");
  const { createRequire } = await import("node:module");
  const authCoreDir = (await import("node:path")).dirname(createRequire(import.meta.url).resolve("@auth/core/jwt"));
  const { defaultCookies } = await import(pathToFileURL(`${authCoreDir}/lib/utils/cookie.js`).href);
  const se = await import("@/lib/session-expiry");
  const secret = process.env.AUTH_SECRET || "test-only-secret-for-cookie-alignment-0123456789";
  process.env.AUTH_SECRET = secret;
  const saved = { AUTH_URL: process.env.AUTH_URL, NEXTAUTH_URL: process.env.NEXTAUTH_URL, NODE_ENV: process.env.NODE_ENV };
  const setEnv = (authUrl: string | undefined, nextauthUrl: string | undefined, nodeEnv: string) => {
    if (authUrl === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = authUrl;
    if (nextauthUrl === undefined) delete process.env.NEXTAUTH_URL; else process.env.NEXTAUTH_URL = nextauthUrl;
    (process.env as any).NODE_ENV = nodeEnv;
  };
  const now = Date.now();
  const cookie = async (name: string, expired: boolean) => {
    const loginAt = expired ? now - 9 * 3600_000 : now - 30 * 60_000;
    const jwt = await encode({ token: { sub: "u1", loginAt, absoluteSessionExpiresAt: se.computeAbsoluteSessionExpiry(loginAt) }, secret, salt: name, maxAge: 8 * 3600 });
    return `${name}=${jwt}`;
  };
  const state = async (c: string) => se.readRawSessionExpiryState({ headers: new Headers({ cookie: c }) });
  const SECURE = "__Secure-authjs.session-token";
  const PLAIN = "authjs.session-token";

  try {
    console.log("\nA — Auth.js cookie configuration (unchanged)...\n");
    const sec = defaultCookies(true).sessionToken, pl = defaultCookies(false).sessionToken;
    check("A1 https: Auth.js issues __Secure-authjs.session-token with Secure + HttpOnly + SameSite=Lax", sec.name === SECURE && sec.options.secure === true && sec.options.httpOnly === true && sec.options.sameSite === "lax");
    check("A2 http: Auth.js issues authjs.session-token, HttpOnly + SameSite=Lax (Secure impossible on http)", pl.name === PLAIN && pl.options.httpOnly === true && pl.options.sameSite === "lax");

    console.log("\nH — HTTPS deployment (production)...\n");
    setEnv("https://helpdesk.example.invalid", undefined, "production");
    check("H1 lookup uses the secure cookie", se.sessionCookieIsSecure() === true);
    let s = await state(await cookie(SECURE, true));
    check("H2 expired __Secure- cookie -> detected as expired", s.hasToken && s.isExpired);
    s = await state(await cookie(SECURE, false));
    check("H3 valid __Secure- cookie -> not expired", s.hasToken && !s.isExpired);
    s = await state(await cookie(PLAIN, true));
    check("H4 an unprefixed cookie is IGNORED on https (no downgrade)", !s.hasToken);
    setEnv(undefined, "https://helpdesk.example.invalid", "production");
    check("H5 NEXTAUTH_URL https is honoured the same way (next-auth fallback)", se.sessionCookieIsSecure() === true);

    console.log("\nP — plain-HTTP production build (local)...\n");
    setEnv(undefined, "http://localhost:3000", "production");
    check("P1 lookup uses the unprefixed cookie Auth.js issues on http", se.sessionCookieIsSecure() === false);
    s = await state(await cookie(PLAIN, true));
    check("P2 expired unprefixed cookie -> detected as expired (previously missed)", s.hasToken && s.isExpired);
    s = await state(await cookie(PLAIN, false));
    check("P3 valid unprefixed cookie -> not expired", s.hasToken && !s.isExpired);
    s = await state(await cookie(SECURE, true));
    check("P4 a __Secure- cookie is not read on an http configuration", !s.hasToken);
    setEnv("https://helpdesk.example.invalid", "http://localhost:3000", "production");
    check("P5 AUTH_URL takes precedence over NEXTAUTH_URL (same order as next-auth)", se.sessionCookieIsSecure() === true);

    console.log("\nF — no configured URL: previous behaviour...\n");
    setEnv(undefined, undefined, "production");
    check("F1 production without a URL -> secure (previous behaviour)", se.sessionCookieIsSecure() === true);
    setEnv(undefined, undefined, "development");
    check("F2 development without a URL -> unprefixed (previous behaviour)", se.sessionCookieIsSecure() === false);
    setEnv("not a url", undefined, "production");
    check("F3 an unparsable URL falls back to the previous behaviour", se.sessionCookieIsSecure() === true);
    check("F4 no cookie at all -> no token (never expired)", !(await state("")).hasToken);
  } finally {
    setEnv(saved.AUTH_URL, saved.NEXTAUTH_URL, saved.NODE_ENV ?? "development");
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
