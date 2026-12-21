import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { searchWithinVersion } from "@/lib/knowledge-base/search-service";
import { KbError } from "@/lib/knowledge-base/item-service";

/** Search inside the PUBLISHED version of one document → matching page numbers + snippets. */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async () => {
    const { id } = await params;
    const q = (req.nextUrl.searchParams.get("q") ?? "").slice(0, 200);
    const item = await prisma.knowledgeBaseItem.findUnique({ where: { id }, select: { status: true, archivedAt: true, publishedVersionId: true } });
    if (!item || item.status !== "PUBLISHED" || item.archivedAt || !item.publishedVersionId) throw new KbError("not_found", "Knowledge Base item not found.", 404);
    return json({ hits: q.trim() ? await searchWithinVersion(item.publishedVersionId, q) : [] });
  });
}
