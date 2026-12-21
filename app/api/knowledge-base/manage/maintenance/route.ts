import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { hasKbGlobal, KB_PERMISSION } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";
import { listStoredKbFiles, statKbFile } from "@/lib/knowledge-base/storage";
import { indexVersion } from "@/lib/knowledge-base/search-service";

/**
 * Reconciliation (global knowledgeBase.import): files on disk without a row
 * (left by an interrupted write), rows whose file is missing, and a full
 * search re-index. Nothing is ever deleted automatically.
 */
export async function GET() {
  return withKb(async (actor) => {
    if (!(await hasKbGlobal(actor, KB_PERMISSION.import))) throw new KbError("forbidden", "You do not have permission for Knowledge Base maintenance.", 403);
    const [onDisk, rows] = await Promise.all([listStoredKbFiles(), prisma.knowledgeBaseFile.findMany({ select: { id: true, storedPath: true, originalFilename: true, itemId: true } })]);
    const known = new Set(rows.map((r) => r.storedPath));
    const missing: typeof rows = [];
    for (const r of rows) if (!(await statKbFile(r.storedPath))) missing.push(r);
    return json({ orphanFiles: onDisk.filter((p) => !known.has(p)), missingFiles: missing, fileRows: rows.length, filesOnDisk: onDisk.length });
  });
}

const schema = z.object({ action: z.literal("reindex") });

export async function POST(req: NextRequest) {
  return withKb(async (actor) => {
    if (!(await hasKbGlobal(actor, KB_PERMISSION.import))) throw new KbError("forbidden", "You do not have permission for Knowledge Base maintenance.", 403);
    schema.parse(await req.json());
    const versions = await prisma.knowledgeBaseItemVersion.findMany({ where: { status: { in: ["DRAFT", "IN_REVIEW", "PUBLISHED"] } }, select: { id: true } });
    for (const v of versions) await indexVersion(prisma, v.id);
    return json({ reindexed: versions.length });
  });
}
