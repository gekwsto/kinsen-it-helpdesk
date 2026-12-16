/**
 * Shared output location for generated browser-test artifacts (screenshots).
 *
 * Default: <repo>/reports/browser/screenshots/<suite>/ — ignored by git via
 * the narrow `/reports/browser/` rule, so artifacts never land in tracked
 * source and never clutter the repository root.
 *
 * Overrides, most specific first:
 *   1. the suite's own pre-existing override (e.g. SHOT_DIR), passed as `override`
 *   2. SCREENSHOT_DIR        — the exact folder for this run
 *   3. BROWSER_ARTIFACTS_DIR — the artifacts root; screenshots then go to
 *                              <root>/screenshots/<suite>/
 *
 * Suites whose screenshots are opt-in (written only when SCREENSHOT_DIR or an
 * argv path is given) keep that behaviour and do not need this helper.
 * See scripts/integration-gate/README.md ("Browser test artifacts").
 */
import fs from "node:fs";
import path from "node:path";

export function browserArtifactsRoot(): string {
  return path.resolve(process.env.BROWSER_ARTIFACTS_DIR || path.join(process.cwd(), "reports", "browser"));
}

/** Resolves (and creates) the screenshot folder for one browser suite. */
export function browserScreenshotDir(suite: string, override?: string | null): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(suite)) throw new Error(`browserScreenshotDir: invalid suite name "${suite}"`);
  const dir = path.resolve(override || process.env.SCREENSHOT_DIR || path.join(browserArtifactsRoot(), "screenshots", suite));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
