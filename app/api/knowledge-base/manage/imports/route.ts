import { NextRequest } from "next/server";
import { Readable } from "stream";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { createImportRunFromStream } from "@/lib/knowledge-base/import-service";
import { MAX_BROWSER_IMPORT_ARCHIVE_BYTES, browserImportTooLargeMessage } from "@/lib/knowledge-base/import-limits";
import { hasKbGlobal, KB_PERMISSION } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

export async function GET() {
  return withKb(async (actor) => {
    if (!(await hasKbGlobal(actor, KB_PERMISSION.import))) throw new KbError("forbidden", "You do not have permission to import Knowledge Base content.", 403);
    const runs = await prisma.knowledgeBaseImportRun.findMany({
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, status: true, sourceFilename: true, sourceSize: true, sourceSha256: true, publishOnImport: true, createdAt: true, previewedAt: true, finishedAt: true, error: true, summary: true, createdBy: { select: { name: true, email: true } } },
    });
    return json({ runs });
  });
}

/**
 * Upload a ZIP as the raw request body (Content-Type: application/zip,
 * ?filename=...). Streamed to disk with a hard cap — independent of, and
 * not raising, the 10 MB Ticket attachment limit.
 *
 * Size checks (see lib/knowledge-base/import-limits.ts):
 *  1. Content-Length above the browser limit → 413 before reading the body.
 *     This is the header the client sent, so it still shows the real size
 *     even when middleware has truncated the body.
 *  2. The received body is capped at the browser limit while streaming → 413.
 *     The limit is below the middleware limit, so a truncated body always
 *     trips this too, even without a Content-Length.
 *  3. Received bytes must equal the declared Content-Length → 400.
 */
export async function POST(req: NextRequest) {
  return withKb(async (actor) => {
    if (!req.body) throw new KbError("file_required", "The archive is required.", 422);
    const rawLength = req.headers.get("content-length");
    const declared = rawLength !== null && /^\d+$/.test(rawLength.trim()) ? Number(rawLength.trim()) : null;
    if (declared !== null && declared > MAX_BROWSER_IMPORT_ARCHIVE_BYTES) throw new KbError("too_large", browserImportTooLargeMessage(declared), 413);
    const filename = (req.nextUrl.searchParams.get("filename") ?? "archive.zip").slice(0, 255);
    if (!/\.zip$/i.test(filename)) throw new KbError("unsupported_type", "Only .zip archives can be imported.", 422);
    const nodeStream = Readable.fromWeb(req.body as import("stream/web").ReadableStream<Uint8Array>);
    const run = await createImportRunFromStream(actor, nodeStream, filename, { declaredBytes: declared });
    return json({ id: run.id }, 201);
  });
}
