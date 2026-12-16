/**
 * Browser-test artifact locations (static, offline).
 *
 * Every scripts/browser-*.ts suite that takes screenshots must write them
 * either through scripts/browser-artifacts.ts (default
 * reports/browser/screenshots/<suite>/) or, for opt-in suites, only to an
 * explicitly supplied folder (SCREENSHOT_DIR or an argv path). Hard-coded
 * repository-root `tmp-screenshots-*` folders, machine-specific scratch paths,
 * bare /tmp paths and os.tmpdir() screenshot folders are rejected.
 *
 * Also checks the helper's override order and that .gitignore ignores only
 * /reports/browser/ (tracked reference files under reports/ stay visible).
 *
 * Usage: node --import tsx scripts/test-browser-artifact-paths.ts
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  ✓ ${label}`); passed++; } else { console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`); failed++; }
}

async function main() {
  const suites = fs.readdirSync("scripts").filter((f) => /^browser-.*\.ts$/.test(f)).sort();
  const screenshotting = suites.filter((f) => /\.screenshot\(/.test(fs.readFileSync(path.join("scripts", f), "utf8")));
  check(`found browser suites that take screenshots (${screenshotting.length})`, screenshotting.length > 20);

  console.log("\nS — no hard-coded artifact locations...\n");
  const forbidden: [RegExp, string][] = [
    [/tmp-screenshots-/, "repository-root tmp-screenshots-* folder"],
    [/\/private\/tmp\/claude-/, "machine-specific scratch path"],
    [/["'`]\/tmp\//, "bare /tmp path"],
    [/(SHOT|SCREENSHOT)[A-Z_]*\s*=[^;\n]*os\.tmpdir\(\)/, "os.tmpdir() screenshot folder"],
    [/["'`]reports\/browser-verify-/, "legacy reports/browser-verify-* default"],
  ];
  const offenders: string[] = [];
  for (const f of suites) {
    const src = fs.readFileSync(path.join("scripts", f), "utf8");
    for (const [re, what] of forbidden) if (re.test(src)) offenders.push(`${f}: ${what}`);
  }
  check("S1 no browser suite hard-codes a forbidden artifact location", offenders.length === 0, offenders.join("; "));

  const unrouted: string[] = [];
  for (const f of screenshotting) {
    const src = fs.readFileSync(path.join("scripts", f), "utf8");
    const usesHelper = src.includes('from "./browser-artifacts"') && /browserScreenshotDir\("[a-z0-9-]+"/.test(src);
    const optIn = /const SHOTS = process\.env\.SCREENSHOT_DIR \|\| "";/.test(src) || /const SHOTS = process\.argv\[2\];/.test(src);
    if (!usesHelper && !optIn) unrouted.push(f);
  }
  check("S2 every screenshotting suite uses browserScreenshotDir() or is explicitly opt-in", unrouted.length === 0, unrouted.join(", "));

  console.log("\nH — helper override order...\n");
  const { browserScreenshotDir, browserArtifactsRoot } = await import("./browser-artifacts");
  const saved = { s: process.env.SCREENSHOT_DIR, r: process.env.BROWSER_ARTIFACTS_DIR };
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "bap-"));
  try {
    delete process.env.SCREENSHOT_DIR; delete process.env.BROWSER_ARTIFACTS_DIR;
    check("H1 default root is <repo>/reports/browser", browserArtifactsRoot() === path.resolve("reports", "browser"));
    process.env.BROWSER_ARTIFACTS_DIR = path.join(tmp, "root");
    check("H2 BROWSER_ARTIFACTS_DIR -> <root>/screenshots/<suite>", browserScreenshotDir("demo-suite") === path.join(tmp, "root", "screenshots", "demo-suite") && fs.existsSync(path.join(tmp, "root", "screenshots", "demo-suite")));
    process.env.SCREENSHOT_DIR = path.join(tmp, "exact");
    check("H3 SCREENSHOT_DIR beats BROWSER_ARTIFACTS_DIR", browserScreenshotDir("demo-suite") === path.join(tmp, "exact"));
    check("H4 the suite's own override beats both", browserScreenshotDir("demo-suite", path.join(tmp, "own")) === path.join(tmp, "own"));
    let threw = false; try { browserScreenshotDir("../escape"); } catch { threw = true; }
    check("H5 suite names cannot escape the screenshots folder", threw);
  } finally {
    if (saved.s === undefined) delete process.env.SCREENSHOT_DIR; else process.env.SCREENSHOT_DIR = saved.s;
    if (saved.r === undefined) delete process.env.BROWSER_ARTIFACTS_DIR; else process.env.BROWSER_ARTIFACTS_DIR = saved.r;
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log("\nG — .gitignore is narrow...\n");
  const ignored = (p: string) => { try { execFileSync("git", ["check-ignore", "-q", p]); return true; } catch { return false; } };
  check("G1 reports/browser/screenshots/** is ignored", ignored("reports/browser/screenshots/any-suite/a.png"));
  check("G2 other reports/ files (tracked reference material) are NOT ignored", !ignored("reports/browser-verify-durations/01-request-form.png") && !ignored("reports/some-report.json"));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => { console.error("Crashed:", e); process.exit(1); });
