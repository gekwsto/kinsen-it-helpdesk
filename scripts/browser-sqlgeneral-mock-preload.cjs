/**
 * Test-only preload for browser verification of the SQLGeneral Department
 * Mappings UI: answers the SQLGeneral token + /api/Departments requests
 * from a local fixture file so a `next start` test server never talks to
 * the real SQLGeneral service.
 *
 *   NODE_OPTIONS="--require ./scripts/browser-sqlgeneral-mock-preload.cjs"
 *   SQLGENERAL_MOCK_DEPARTMENTS_FILE=<json file: [{Id, Description, ...}] or {"fail": true}>
 *   SQLGENERAL_API_BASE_URL=https://sqlgeneral-mock.invalid
 *   SQLGENERAL_TENANT_ID / CLIENT_ID / CLIENT_SECRET / SCOPE = fake values
 *
 * Refuses to load unless SQLGENERAL_API_BASE_URL points at the .invalid
 * mock host, so real credentials can never be combined with it. Every other
 * request passes through to the original fetch unchanged. Never used by the
 * application itself.
 */
const fs = require("node:fs");

const file = process.env.SQLGENERAL_MOCK_DEPARTMENTS_FILE;
const base = (process.env.SQLGENERAL_API_BASE_URL || "").replace(/\/+$/, "");
const tenant = process.env.SQLGENERAL_TENANT_ID || "";
if (!file) throw new Error("browser-sqlgeneral-mock-preload: SQLGENERAL_MOCK_DEPARTMENTS_FILE is not set.");
if (!/^https:\/\/[a-z0-9-]+\.invalid$/i.test(base)) throw new Error("browser-sqlgeneral-mock-preload: SQLGENERAL_API_BASE_URL must be a https://<name>.invalid mock host.");

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const originalFetch = globalThis.fetch;

globalThis.fetch = async function mockedFetch(input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url === `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`) {
    return json({ access_token: "mock-sqlgeneral-token", token_type: "Bearer", expires_in: 3600 });
  }
  if (url.startsWith(`${base}/`)) {
    const fixture = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(fixture)) return json({ error: "mock outage" }, 503);
    const decoded = decodeURIComponent(url);
    if (decoded.includes("/api/Departments")) {
      const m = decoded.match(/\$filter=Id eq '?([^'&]+)'?/);
      const rows = m ? fixture.filter((d) => String(d.Id) === m[1]) : fixture;
      return json({ value: rows });
    }
    return json({ value: [] });
  }
  return originalFetch(input, init);
};
