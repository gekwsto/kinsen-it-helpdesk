import { NextRequest } from "next/server";
import { withKb, json } from "@/lib/knowledge-base/api";
import { prisma } from "@/lib/prisma";
import { getKbCapabilities } from "@/lib/knowledge-base/authz";
import { KbError } from "@/lib/knowledge-base/item-service";

/** Responsible-user and owning-Department pickers (management only; active records, bounded). */
export async function GET(req: NextRequest) {
  return withKb(async (actor) => {
    if (!(await getKbCapabilities(actor)).canManageAny) throw new KbError("forbidden", "You do not have access to Knowledge Base management.", 403);
    const q = (req.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 100);
    const [users, departments] = await Promise.all([
      prisma.user.findMany({
        where: { isActive: true, ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }] } : {}) },
        select: { id: true, name: true, email: true },
        orderBy: { name: "asc" },
        take: 25,
      }),
      prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true, company: { select: { name: true } } }, orderBy: { name: "asc" } }),
    ]);
    return json({ users, departments: departments.map((d) => ({ id: d.id, label: [d.name, d.company?.name].filter(Boolean).join(" · ") })) });
  });
}
