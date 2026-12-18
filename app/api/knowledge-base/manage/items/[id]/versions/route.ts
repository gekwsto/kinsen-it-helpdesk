import { NextRequest } from "next/server";
import { withKb, json, readUploadedFile } from "@/lib/knowledge-base/api";
import { createNewVersion, MAX_DOCUMENT_BYTES } from "@/lib/knowledge-base/item-service";

/** New draft version (optionally with a replacement PDF: multipart "file" + "changeSummary"). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
      const up = await readUploadedFile(req, "file", MAX_DOCUMENT_BYTES);
      const changeSummary = String(up.form.get("changeSummary") ?? "").slice(0, 2000) || null;
      return json(await createNewVersion(actor, id, { pdf: { buffer: up.buffer, filename: up.filename }, changeSummary }), 201);
    }
    const body = (await req.json().catch(() => ({}))) as { changeSummary?: string };
    return json(await createNewVersion(actor, id, { changeSummary: typeof body.changeSummary === "string" ? body.changeSummary.slice(0, 2000) : null }), 201);
  });
}
