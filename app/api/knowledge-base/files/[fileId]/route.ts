import { NextRequest } from "next/server";
import { createReadStream } from "fs";
import { Readable } from "stream";
import { withKb } from "@/lib/knowledge-base/api";
import { canReadKbFile } from "@/lib/knowledge-base/read-service";
import { statKbFile, kbContentDisposition } from "@/lib/knowledge-base/storage";
import { KbError } from "@/lib/knowledge-base/item-service";
import { recordUsage } from "@/lib/knowledge-base/analytics-service";

/**
 * Authenticated, authorized file delivery (PDFs, article images and
 * attachments). Never served from public/. A file of the item's PUBLISHED
 * version is readable by every signed-in user; any other file (drafts,
 * superseded versions, archived items) only with management sight of the
 * item. Supports HTTP Range for the PDF viewer. `?download=1` forces
 * attachment disposition (and counts a download).
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ fileId: string }> }) {
  return withKb(async (actor) => {
    const { fileId } = await params;
    if (!/^[a-z0-9]{20,40}$/.test(fileId)) throw new KbError("not_found", "File not found.", 404);
    const access = await canReadKbFile(actor, fileId);
    if (!access) throw new KbError("not_found", "File not found.", 404);
    const stat = await statKbFile(access.file.storedPath);
    if (!stat) throw new KbError("file_missing", "The stored file is missing. An administrator has been notified in the logs.", 410);
    const download = req.nextUrl.searchParams.get("download") === "1";
    if (download && access.published && access.file.itemId && req.method === "GET" && !req.headers.get("range")) {
      recordUsage(actor.id, access.file.itemId, "download").catch(() => undefined);
    }
    const headers: Record<string, string> = {
      "Content-Type": access.file.mimeType,
      "Content-Disposition": kbContentDisposition(access.file.originalFilename, !download),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    };
    // Images get a locked-down CSP. PDFs do not: Chrome refuses to render a PDF in a sandboxed document (breaks the browser-viewer fallback).
    if (access.file.mimeType.startsWith("image/")) headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
    const range = req.headers.get("range");
    const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : stat.size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : stat.size - 1;
      if (!m[1]) end = stat.size - 1;
      start = Math.max(0, start);
      end = Math.min(end, stat.size - 1);
      if (start > end || start >= stat.size) {
        return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${stat.size}` } });
      }
      const stream = Readable.toWeb(createReadStream(stat.abs, { start, end })) as ReadableStream;
      return new Response(stream, { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": String(end - start + 1) } });
    }
    const stream = Readable.toWeb(createReadStream(stat.abs)) as ReadableStream;
    return new Response(stream, { status: 200, headers: { ...headers, "Content-Length": String(stat.size) } });
  });
}
