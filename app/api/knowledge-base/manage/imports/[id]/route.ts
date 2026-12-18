import { NextRequest, after } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { previewImportRun, requestApply, retryFailed, cancelImportRun, processImportRun } from "@/lib/knowledge-base/import-service";
import { hasKbGlobal, KB_PERMISSION, type KbActor } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

async function requireImporter(actor: KbActor) {
  if (!(await hasKbGlobal(actor, KB_PERMISSION.import))) throw new KbError("forbidden", "You do not have permission to import Knowledge Base content.", 403);
}

/** Run + entries. While APPLYING, each poll (re)starts bounded background processing if no live lease exists (self-healing resume). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    await requireImporter(actor);
    const { id } = await params;
    const run = await prisma.knowledgeBaseImportRun.findUnique({ where: { id }, include: { createdBy: { select: { name: true, email: true } } } });
    if (!run) throw new KbError("not_found", "Import not found.", 404);
    const entries = await prisma.knowledgeBaseImportEntry.findMany({ where: { runId: id }, orderBy: { entryIndex: "asc" } });
    if (run.status === "APPLYING" && (!run.leaseUntil || run.leaseUntil < new Date())) {
      after(async () => {
        await processImportRun(id, { maxMs: 45_000 }).catch((e) => console.error("[knowledge-base] import processing", e));
      });
    }
    const { archivePath: _hidden, ...safeRun } = run;
    return json({ run: { ...safeRun, hasArchive: !!run.archivePath }, entries });
  });
}

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview") }),
  z.object({ action: z.literal("apply"), publish: z.boolean(), confirmNewVersionEntryIds: z.array(z.string().max(40)).max(5000).optional() }),
  z.object({ action: z.literal("retry") }),
  z.object({ action: z.literal("cancel") }),
]);

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  return withKb(async (actor) => {
    const { id } = await params;
    const body = schema.parse(await req.json());
    if (body.action === "preview") {
      await previewImportRun(actor, id);
    } else if (body.action === "apply" || body.action === "retry") {
      if (body.action === "apply") await requestApply(actor, id, { publish: body.publish, confirmNewVersionEntryIds: body.confirmNewVersionEntryIds });
      else await retryFailed(actor, id);
      after(async () => {
        await processImportRun(id, { maxMs: 45_000 }).catch((e) => console.error("[knowledge-base] import processing", e));
      });
    } else {
      await cancelImportRun(actor, id);
    }
    return json({ ok: true });
  });
}
