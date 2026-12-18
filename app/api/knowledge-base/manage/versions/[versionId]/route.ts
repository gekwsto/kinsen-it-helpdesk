import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json, readUploadedFile } from "@/lib/knowledge-base/api";
import { updateDraft, MAX_DOCUMENT_BYTES } from "@/lib/knowledge-base/item-service";

const schema = z.object({
  title: z.string().min(1).max(300).optional(),
  summary: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string().max(60)).max(30).optional(),
  keywords: z.array(z.string().max(60)).max(50).optional(),
  bodyHtml: z.string().max(500_000).nullable().optional(),
  articleKind: z.enum(["HOW_TO", "TROUBLESHOOTING", "KNOWN_ISSUE", "WORKAROUND", "PROCEDURE", "GENERAL"]).nullable().optional(),
  changeSummary: z.string().max(2000).nullable().optional(),
});

/** Edit a DRAFT version (JSON, or multipart with a replacement "file" + "data" JSON for Documents). */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ versionId: string }> }) {
  return withKb(async (actor) => {
    const { versionId } = await params;
    if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
      const up = await readUploadedFile(req, "file", MAX_DOCUMENT_BYTES);
      const data = schema.parse(JSON.parse(String(up.form.get("data") ?? "{}")));
      await updateDraft(actor, versionId, { ...data, pdf: { buffer: up.buffer, filename: up.filename } });
    } else {
      await updateDraft(actor, versionId, schema.parse(await req.json()));
    }
    return json({ ok: true });
  });
}
