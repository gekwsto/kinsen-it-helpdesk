import { NextRequest } from "next/server";
import { withKb, json, readUploadedFile } from "@/lib/knowledge-base/api";
import { uploadItemAsset, MAX_DOCUMENT_BYTES } from "@/lib/knowledge-base/item-service";

/** Image / PDF attachment for an Article or FAQ (type decided from the bytes). */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    const up = await readUploadedFile(req, "file", MAX_DOCUMENT_BYTES);
    return json(await uploadItemAsset(actor, id, up.buffer, up.filename), 201);
  });
}
