/**
 * Knowledge Base import size limits. Client-safe (no server imports) so the
 * upload form and the API route share the same numbers.
 *
 * Browser uploads pass through Next.js middleware, which buffers at most
 * `experimental.middlewareClientMaxBodySize` bytes and SILENTLY TRUNCATES the
 * rest. Keep MIDDLEWARE_CLIENT_MAX_BODY_BYTES equal to that setting in
 * next.config.ts ("100mb" = 100 × 1024 × 1024 bytes).
 *
 * The browser limit sits a safety margin below it. Because truncation only
 * ever happens above the middleware limit, any truncated body is necessarily
 * larger than the browser limit and is rejected with 413. A truncated archive
 * can therefore never reach the ZIP parser and be reported as "corrupt".
 *
 * The CLI (scripts/kb-import.ts) reads the file from disk, does not pass
 * through middleware and keeps the larger limit.
 */
const MiB = 1024 * 1024;

export const MIDDLEWARE_CLIENT_MAX_BODY_BYTES = 100 * MiB;
export const BROWSER_IMPORT_SAFETY_MARGIN_BYTES = 5 * MiB;
export const MAX_BROWSER_IMPORT_ARCHIVE_BYTES = MIDDLEWARE_CLIENT_MAX_BODY_BYTES - BROWSER_IMPORT_SAFETY_MARGIN_BYTES; // 95 MB
export const MAX_CLI_IMPORT_ARCHIVE_BYTES = 300 * MiB;

export const formatImportMb = (bytes: number) => `${Math.round((bytes / MiB) * 10) / 10} MB`;

export function browserImportTooLargeMessage(sizeBytes?: number | null): string {
  const size = sizeBytes && sizeBytes > 0 ? `The archive is ${formatImportMb(sizeBytes)}. ` : "";
  return `${size}Archives uploaded through the browser can be at most ${formatImportMb(MAX_BROWSER_IMPORT_ARCHIVE_BYTES)}. Import larger archives (up to ${formatImportMb(MAX_CLI_IMPORT_ARCHIVE_BYTES)}) with the command-line import (kb-import).`;
}
