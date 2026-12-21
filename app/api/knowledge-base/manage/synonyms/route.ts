import { NextRequest } from "next/server";
import { z } from "zod";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { upsertSynonym } from "@/lib/knowledge-base/category-service";
import { getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

export async function GET() {
  return withKb(async (actor) => {
    if (!(await getKbCapabilities(actor)).canManageAny) throw new KbError("forbidden", "You do not have access to Knowledge Base management.", 403);
    return json({ synonyms: await prisma.knowledgeBaseSynonym.findMany({ orderBy: { term: "asc" } }) });
  });
}

const schema = z.object({ term: z.string().min(1).max(80), synonyms: z.array(z.string().max(80)).max(30) });

export async function POST(req: NextRequest) {
  return withKb(async (actor) => json(await upsertSynonym(actor, schema.parse(await req.json())), 201));
}
