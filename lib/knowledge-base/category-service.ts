/**
 * Knowledge Base category catalogue (global — knowledgeBase.manageCategories)
 * and Ticket Category mappings (knowledgeBase.manageMappings).
 *
 * Categories: names unique per parent (accent/case-insensitive, DB index),
 * no cycles (checked under a table lock), never deleted while items or
 * sub-categories depend on them. Renaming keeps ids (URLs/mappings intact)
 * and re-indexes the affected items. Deactivating only hides the category
 * from browsing/selection — published items in it stay visible/searchable.
 *
 * Mappings: always by real TicketCategory id. Direct item mappings with a
 * Department-scoped grant are limited to items owned by, and Ticket
 * Categories of, a Department in that scope; category-level and every
 * cross-Department mapping need a GLOBAL grant. Inactive Ticket Categories
 * cannot be newly mapped. Removing/deactivating a Ticket Category never
 * touches Knowledge Base content.
 */
import "server-only";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { type KbActor, KB_PERMISSION, hasKbGlobal, hasKbAt } from "@/lib/knowledge-base/authz";
import { KbError, kbAudit } from "@/lib/knowledge-base/item-service";
import { cleanDisplayName, normalizeNameKey } from "@/lib/knowledge-base/text-normalize";
import { descendantIds, loadCategoryTree, reindexCategories } from "@/lib/knowledge-base/search-service";

async function requireCategoryManager(actor: KbActor) {
  if (!(await hasKbGlobal(actor, KB_PERMISSION.manageCategories))) throw new KbError("forbidden", "You do not have permission to manage Knowledge Base categories.", 403);
}

function dup(err: unknown) {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

export type CategoryInput = { name?: string; description?: string | null; parentId?: string | null; sortOrder?: number; isActive?: boolean; icon?: string | null };

const ICON_RE = /^[a-z0-9-]{1,40}$/;

export async function createCategory(actor: KbActor, input: CategoryInput & { name: string }) {
  await requireCategoryManager(actor);
  const name = cleanDisplayName(input.name).slice(0, 120);
  if (!name) throw new KbError("name_required", "The category name is required.", 422);
  if (input.parentId && !(await prisma.knowledgeBaseCategory.findUnique({ where: { id: input.parentId }, select: { id: true } }))) throw new KbError("invalid_parent", "The parent category does not exist.", 422);
  try {
    return await prisma.$transaction(async (tx) => {
      const c = await tx.knowledgeBaseCategory.create({
        data: { name, nameKey: normalizeNameKey(name), description: input.description?.trim() || null, parentId: input.parentId ?? null, sortOrder: input.sortOrder ?? 0, isActive: input.isActive ?? true, icon: input.icon && ICON_RE.test(input.icon) ? input.icon : null },
      });
      await kbAudit(tx, { entityType: "category", entityId: c.id, action: "category_created", actorId: actor.id, metadata: { name, parentId: c.parentId } });
      return c;
    });
  } catch (err) {
    if (dup(err)) throw new KbError("duplicate_category", "A category with this name already exists at this level.", 409);
    throw err;
  }
}

export async function updateCategory(actor: KbActor, id: string, input: CategoryInput) {
  await requireCategoryManager(actor);
  const existing = await prisma.knowledgeBaseCategory.findUnique({ where: { id } });
  if (!existing) throw new KbError("not_found", "Category not found.", 404);
  const name = input.name !== undefined ? cleanDisplayName(input.name).slice(0, 120) : existing.name;
  if (!name) throw new KbError("name_required", "The category name is required.", 422);
  try {
    const updated = await prisma.$transaction(async (tx) => {
      // Serialize tree changes so two concurrent moves cannot create a cycle.
      await tx.$executeRaw`LOCK TABLE "KnowledgeBaseCategory" IN SHARE ROW EXCLUSIVE MODE`;
      if (input.parentId !== undefined && input.parentId !== existing.parentId && input.parentId !== null) {
        const nodes = await loadCategoryTree(tx);
        if (!nodes.some((n) => n.id === input.parentId)) throw new KbError("invalid_parent", "The parent category does not exist.", 422);
        if (descendantIds(nodes, id).includes(input.parentId)) throw new KbError("category_cycle", "A category cannot be moved under itself or one of its sub-categories.", 422);
      }
      const c = await tx.knowledgeBaseCategory.update({
        where: { id },
        data: {
          name,
          nameKey: normalizeNameKey(name),
          ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
          ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
          ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.icon !== undefined ? { icon: input.icon && ICON_RE.test(input.icon) ? input.icon : null } : {}),
        },
      });
      await kbAudit(tx, { entityType: "category", entityId: id, action: "category_updated", actorId: actor.id, metadata: { before: { name: existing.name, parentId: existing.parentId, isActive: existing.isActive }, after: { name: c.name, parentId: c.parentId, isActive: c.isActive } } });
      return c;
    });
    if (updated.name !== existing.name || updated.parentId !== existing.parentId) {
      await reindexCategories(descendantIds(await loadCategoryTree(), id));
    }
    return updated;
  } catch (err) {
    if (dup(err)) throw new KbError("duplicate_category", "A category with this name already exists at this level.", 409);
    throw err;
  }
}

export async function deleteCategory(actor: KbActor, id: string) {
  await requireCategoryManager(actor);
  const c = await prisma.knowledgeBaseCategory.findUnique({ where: { id }, select: { name: true, _count: { select: { items: true, children: true } } } });
  if (!c) throw new KbError("not_found", "Category not found.", 404);
  if (c._count.items > 0 || c._count.children > 0) {
    throw new KbError("category_in_use", `This category still has ${c._count.items} item(s) and ${c._count.children} sub-categor${c._count.children === 1 ? "y" : "ies"}. Move them or deactivate the category instead.`, 409);
  }
  await prisma.$transaction(async (tx) => {
    await tx.knowledgeBaseCategory.delete({ where: { id } });
    await kbAudit(tx, { entityType: "category", entityId: id, action: "category_deleted", actorId: actor.id, metadata: { name: c.name } });
  });
}

// ─── Ticket Category mappings ────────────────────────────────────────────────

async function activeTicketCategories(ids: string[]) {
  const cats = await prisma.ticketCategory.findMany({ where: { id: { in: ids } }, select: { id: true, isActive: true, departmentId: true, department: { select: { isActive: true } } } });
  if (cats.length !== new Set(ids).size) throw new KbError("invalid_ticket_category", "One or more Ticket Categories do not exist.", 422);
  const inactive = cats.filter((c) => !c.isActive || !c.department.isActive);
  if (inactive.length) throw new KbError("inactive_ticket_category", "Inactive Ticket Categories cannot be selected for new mappings.", 422);
  return cats;
}

/** May the actor manage the DIRECT mapping between this item and this ticket category? */
async function canMapPair(actor: KbActor, global: boolean, item: { owningDepartmentId: string | null }, ticketCategoryDepartmentId: string): Promise<boolean> {
  if (global) return true;
  // Department-scoped: same Department on both sides, and a grant there.
  return item.owningDepartmentId === ticketCategoryDepartmentId && (await hasKbAt(actor, KB_PERMISSION.manageMappings, item.owningDepartmentId));
}

export async function addItemMappings(actor: KbActor, itemIds: string[], ticketCategoryIds: string[]): Promise<{ created: number }> {
  const global = await hasKbGlobal(actor, KB_PERMISSION.manageMappings);
  const items = await prisma.knowledgeBaseItem.findMany({ where: { id: { in: [...new Set(itemIds)] } }, select: { id: true, owningDepartmentId: true } });
  if (items.length !== new Set(itemIds).size) throw new KbError("invalid_item", "One or more Knowledge Base items do not exist.", 422);
  const cats = await activeTicketCategories([...new Set(ticketCategoryIds)]);
  const pairs: Array<{ itemId: string; ticketCategoryId: string }> = [];
  for (const it of items) for (const c of cats) {
    if (!(await canMapPair(actor, global, it, c.departmentId))) throw new KbError("forbidden", "You do not have permission to create one or more of these mappings (cross-Department mappings require a global permission).", 403);
    pairs.push({ itemId: it.id, ticketCategoryId: c.id });
  }
  return prisma.$transaction(async (tx) => {
    const res = await tx.knowledgeBaseItemTicketCategory.createMany({ data: pairs.map((p) => ({ ...p, createdById: actor.id })), skipDuplicates: true });
    await kbAudit(tx, { entityType: "mapping", entityId: "item", action: "item_mappings_added", actorId: actor.id, metadata: { pairs, created: res.count } });
    return { created: res.count };
  });
}

export async function removeItemMappings(actor: KbActor, pairs: Array<{ itemId: string; ticketCategoryId: string }>): Promise<{ removed: number }> {
  const global = await hasKbGlobal(actor, KB_PERMISSION.manageMappings);
  const rows = await prisma.knowledgeBaseItemTicketCategory.findMany({
    where: { OR: pairs.map((p) => ({ itemId: p.itemId, ticketCategoryId: p.ticketCategoryId })) },
    select: { itemId: true, ticketCategoryId: true, item: { select: { owningDepartmentId: true } }, ticketCategory: { select: { departmentId: true } } },
  });
  for (const r of rows) if (!(await canMapPair(actor, global, r.item, r.ticketCategory.departmentId))) throw new KbError("forbidden", "You do not have permission to remove one or more of these mappings.", 403);
  return prisma.$transaction(async (tx) => {
    let removed = 0;
    for (const r of rows) removed += (await tx.knowledgeBaseItemTicketCategory.deleteMany({ where: { itemId: r.itemId, ticketCategoryId: r.ticketCategoryId } })).count;
    await kbAudit(tx, { entityType: "mapping", entityId: "item", action: "item_mappings_removed", actorId: actor.id, metadata: { pairs: rows.map((r) => ({ itemId: r.itemId, ticketCategoryId: r.ticketCategoryId })), removed } });
    return { removed };
  });
}

export async function addCategoryMappings(actor: KbActor, categoryIds: string[], ticketCategoryIds: string[], includeSubcategories: boolean): Promise<{ upserted: number }> {
  if (!(await hasKbGlobal(actor, KB_PERMISSION.manageMappings))) throw new KbError("forbidden", "Category-level mappings require a global Knowledge Base mapping permission.", 403);
  const kbCats = await prisma.knowledgeBaseCategory.findMany({ where: { id: { in: [...new Set(categoryIds)] } }, select: { id: true } });
  if (kbCats.length !== new Set(categoryIds).size) throw new KbError("invalid_category", "One or more Knowledge Base categories do not exist.", 422);
  const cats = await activeTicketCategories([...new Set(ticketCategoryIds)]);
  return prisma.$transaction(async (tx) => {
    let n = 0;
    for (const k of kbCats) for (const c of cats) {
      await tx.knowledgeBaseCategoryTicketCategory.upsert({
        where: { categoryId_ticketCategoryId: { categoryId: k.id, ticketCategoryId: c.id } },
        create: { categoryId: k.id, ticketCategoryId: c.id, includeSubcategories, createdById: actor.id },
        update: { includeSubcategories },
      });
      n++;
    }
    await kbAudit(tx, { entityType: "mapping", entityId: "category", action: "category_mappings_set", actorId: actor.id, metadata: { categoryIds, ticketCategoryIds, includeSubcategories } });
    return { upserted: n };
  });
}

export async function removeCategoryMappings(actor: KbActor, pairs: Array<{ categoryId: string; ticketCategoryId: string }>): Promise<{ removed: number }> {
  if (!(await hasKbGlobal(actor, KB_PERMISSION.manageMappings))) throw new KbError("forbidden", "Category-level mappings require a global Knowledge Base mapping permission.", 403);
  return prisma.$transaction(async (tx) => {
    let removed = 0;
    for (const p of pairs) removed += (await tx.knowledgeBaseCategoryTicketCategory.deleteMany({ where: { categoryId: p.categoryId, ticketCategoryId: p.ticketCategoryId } })).count;
    await kbAudit(tx, { entityType: "mapping", entityId: "category", action: "category_mappings_removed", actorId: actor.id, metadata: { pairs, removed } });
    return { removed };
  });
}

/** Ticket Category label: "Category · Department · Company". */
export function ticketCategoryLabel(c: { name: string; department: { name: string; company?: { name: string } | null } }): string {
  return [c.name, c.department.name, c.department.company?.name].filter(Boolean).join(" · ");
}

export async function listTicketCategoryOptions(opts: { includeInactive?: boolean } = {}) {
  const rows = await prisma.ticketCategory.findMany({
    where: opts.includeInactive ? {} : { isActive: true, department: { isActive: true } },
    select: { id: true, name: true, isActive: true, departmentId: true, department: { select: { name: true, companyId: true, company: { select: { name: true } } } } },
    orderBy: [{ department: { name: "asc" } }, { name: "asc" }],
  });
  return rows.map((r) => ({ id: r.id, name: r.name, isActive: r.isActive, departmentId: r.departmentId, departmentName: r.department.name, companyId: r.department.companyId, companyName: r.department.company?.name ?? null, label: ticketCategoryLabel(r) }));
}

/** Every mapping with direct vs inherited (category-level) provenance, for the mapping UI. */
export async function listMappings(filter: { ticketCategoryId?: string | null; categoryId?: string | null; departmentId?: string | null; companyId?: string | null }) {
  const tcWhere: Prisma.TicketCategoryWhereInput = {
    ...(filter.ticketCategoryId ? { id: filter.ticketCategoryId } : {}),
    ...(filter.departmentId ? { departmentId: filter.departmentId } : {}),
    ...(filter.companyId ? { department: { companyId: filter.companyId } } : {}),
  };
  const nodes = await loadCategoryTree();
  const kbCatIds = filter.categoryId ? descendantIds(nodes, filter.categoryId) : null;
  const [direct, categoryLevel] = await Promise.all([
    prisma.knowledgeBaseItemTicketCategory.findMany({
      where: { ticketCategory: tcWhere, ...(kbCatIds ? { item: { categoryId: { in: kbCatIds } } } : {}) },
      select: {
        itemId: true, ticketCategoryId: true, createdAt: true,
        item: { select: { type: true, status: true, categoryId: true, publishedVersion: { select: { title: true } }, versions: { select: { title: true }, orderBy: { versionNumber: "desc" }, take: 1 } } },
        ticketCategory: { select: { name: true, isActive: true, department: { select: { name: true, company: { select: { name: true } } } } } },
      },
      take: 2000,
    }),
    prisma.knowledgeBaseCategoryTicketCategory.findMany({
      where: { ticketCategory: tcWhere, ...(kbCatIds ? { categoryId: { in: kbCatIds } } : {}) },
      select: {
        categoryId: true, ticketCategoryId: true, includeSubcategories: true, createdAt: true,
        category: { select: { name: true } },
        ticketCategory: { select: { name: true, isActive: true, department: { select: { name: true, company: { select: { name: true } } } } } },
      },
    }),
  ]);
  // Inherited item counts per category mapping (published items reached).
  const inherited = await Promise.all(
    categoryLevel.map(async (m) => {
      const ids = m.includeSubcategories ? descendantIds(nodes, m.categoryId) : [m.categoryId];
      return prisma.knowledgeBaseItem.count({ where: { status: "PUBLISHED", categoryId: { in: ids } } });
    })
  );
  return {
    direct: direct.map((d) => ({
      itemId: d.itemId,
      ticketCategoryId: d.ticketCategoryId,
      itemTitle: d.item.publishedVersion?.title ?? d.item.versions[0]?.title ?? "",
      itemType: d.item.type,
      itemStatus: d.item.status,
      ticketCategoryLabel: ticketCategoryLabel(d.ticketCategory),
      ticketCategoryActive: d.ticketCategory.isActive,
      createdAt: d.createdAt.toISOString(),
    })),
    categoryLevel: categoryLevel.map((m, i) => ({
      categoryId: m.categoryId,
      categoryName: m.category.name,
      ticketCategoryId: m.ticketCategoryId,
      ticketCategoryLabel: ticketCategoryLabel(m.ticketCategory),
      ticketCategoryActive: m.ticketCategory.isActive,
      includeSubcategories: m.includeSubcategories,
      inheritedPublishedItems: inherited[i],
      createdAt: m.createdAt.toISOString(),
    })),
  };
}

// ─── Synonyms (global, manageCategories) ─────────────────────────────────────

export async function upsertSynonym(actor: KbActor, input: { id?: string; term: string; synonyms: string[] }) {
  await requireCategoryManager(actor);
  const term = cleanDisplayName(input.term).slice(0, 80);
  if (!term) throw new KbError("term_required", "The term is required.", 422);
  const synonyms = [...new Set(input.synonyms.map((s) => cleanDisplayName(s).slice(0, 80)).filter(Boolean))].slice(0, 30);
  const { invalidateSynonymCache } = await import("@/lib/knowledge-base/search-service");
  try {
    const row = input.id
      ? await prisma.knowledgeBaseSynonym.update({ where: { id: input.id }, data: { term, termKey: normalizeNameKey(term), synonyms } })
      : await prisma.knowledgeBaseSynonym.create({ data: { term, termKey: normalizeNameKey(term), synonyms } });
    await kbAudit(prisma, { entityType: "synonym", entityId: row.id, action: input.id ? "synonym_updated" : "synonym_created", actorId: actor.id, metadata: { term, synonyms } });
    invalidateSynonymCache();
    return row;
  } catch (err) {
    if (dup(err)) throw new KbError("duplicate_synonym", "A synonym group for this term already exists.", 409);
    throw err;
  }
}

export async function deleteSynonym(actor: KbActor, id: string) {
  await requireCategoryManager(actor);
  const { invalidateSynonymCache } = await import("@/lib/knowledge-base/search-service");
  await prisma.knowledgeBaseSynonym.delete({ where: { id } }).catch(() => {
    throw new KbError("not_found", "Synonym not found.", 404);
  });
  await kbAudit(prisma, { entityType: "synonym", entityId: id, action: "synonym_deleted", actorId: actor.id });
  invalidateSynonymCache();
}
