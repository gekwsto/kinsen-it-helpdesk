import { readFile } from "node:fs/promises";
import path from "node:path";
import { withKb } from "@/lib/knowledge-base/api";

/**
 * Serves the self-hosted pdf.js worker (library code from node_modules, not
 * document content) for the Knowledge Base PDF viewer — no CDN involved.
 */
let cached: Buffer | null = null;

export async function GET() {
  return withKb(async () => {
    cached ??= await readFile(path.join(process.cwd(), "node_modules", "pdfjs-dist", "build", "pdf.worker.min.mjs"));
    return new Response(new Uint8Array(cached), {
      headers: { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "private, max-age=86400", "X-Content-Type-Options": "nosniff" },
    });
  });
}
