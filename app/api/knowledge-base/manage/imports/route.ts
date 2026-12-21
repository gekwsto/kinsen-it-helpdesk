import { NextRequest } from "next/server";
import { Readable } from "stream";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { createImportRunFromStream, MAX_IMPORT_ARCHIVE_BYTES } from "@/lib/knowledge-base/import-service";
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
 */
export async function POST(req: NextRequest) {
  return withKb(async (actor) => {
    if (!req.body) throw new KbError("file_required", "The archive is required.", 422);
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX_IMPORT_ARCHIVE_BYTES) throw new KbError("too_large", `The archive is larger than ${MAX_IMPORT_ARCHIVE_BYTES / 1024 / 1024} MB.`, 413);
    const filename = (req.nextUrl.searchParams.get("filename") ?? "archive.zip").slice(0, 255);
    if (!/\.zip$/i.test(filename)) throw new KbError("unsupported_type", "Only .zip archives can be imported.", 422);
    const nodeStream = Readable.fromWeb(req.body as import("stream/web").ReadableStream<Uint8Array>);
    const run = await createImportRunFromStream(actor, nodeStream, filename);
    return json({ id: run.id }, 201);
  });
}
