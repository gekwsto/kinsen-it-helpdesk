/**
 * Test-fixture replacement for direct `prisma.departmentMembership.create/
 * update/upsert/createMany/updateMany` calls (membership v2).
 *
 * DepartmentMembership is now the EFFECTIVE membership derived by the
 * membership service; a database trigger rejects any other writer. This
 * helper keeps the familiar Prisma call shapes for test setup, but makes
 * each requested row real by writing the equivalent placement / source-owned
 * grant through the membership service (materializeMembershipRowForTests):
 *   - active + isPrimary  -> placement (source mapped from `source`), plus a
 *                            MANUAL grant when source is MANUAL
 *   - active, not primary -> MANUAL / MICROSOFT_MAPPING / SQLGENERAL_HR grant
 *   - inactive            -> no grant; the row is stored inactive
 * Returns the resulting row (honouring `include` / `select`).
 */
import type { DepartmentRole, MembershipSource } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { materializeMembershipRowForTests, type FixtureRow } from "@/lib/services/membership/membership-service";

type AnyArgs = { data?: any; where?: any; include?: any; select?: any; create?: any; update?: any };

function toFixtureRow(d: any, base?: any): FixtureRow {
  const merged = { ...(base ?? {}), ...(d ?? {}) };
  return {
    role: (merged.role ?? "VIEWER") as DepartmentRole,
    customRoleId: merged.customRoleId ?? null,
    source: (merged.source ?? "MANUAL") as MembershipSource,
    isPrimary: merged.isPrimary ?? false,
    isActive: merged.isActive ?? true,
    primaryLockedById: merged.primaryLockedById ?? null,
    primaryLockedAt: merged.primaryLockedAt ?? null,
  };
}

function ids(d: any): { userId: string; departmentId: string } {
  const userId = d.userId ?? d.user?.connect?.id;
  const departmentId = d.departmentId ?? d.department?.connect?.id;
  if (!userId || !departmentId) throw new Error("membershipFixture: userId and departmentId are required");
  return { userId, departmentId };
}

async function reload(id: string, args: AnyArgs) {
  if (args.select) return prisma.departmentMembership.findUniqueOrThrow({ where: { id }, select: args.select });
  if (args.include) return prisma.departmentMembership.findUniqueOrThrow({ where: { id }, include: args.include });
  return prisma.departmentMembership.findUniqueOrThrow({ where: { id } });
}

async function createOne(args: AnyArgs): Promise<any> {
  const { userId, departmentId } = ids(args.data);
  const row = await materializeMembershipRowForTests(userId, departmentId, toFixtureRow(args.data));
  return reload(row.id, args);
}

async function updateOne(args: AnyArgs): Promise<any> {
  const current = await prisma.departmentMembership.findUniqueOrThrow({ where: args.where });
  const row = await materializeMembershipRowForTests(current.userId, current.departmentId, toFixtureRow(args.data, current));
  return reload(row.id, args);
}

export const membershipFixture = {
  create: (args: AnyArgs) => createOne(args),
  update: (args: AnyArgs) => updateOne(args),
  async upsert(args: AnyArgs): Promise<any> {
    const existing = await prisma.departmentMembership.findUnique({ where: args.where });
    if (existing) return updateOne({ where: { id: existing.id }, data: args.update, include: args.include, select: args.select });
    return createOne({ data: args.create, include: args.include, select: args.select });
  },
  async createMany(args: { data: any[] | any }): Promise<{ count: number }> {
    const rows = Array.isArray(args.data) ? args.data : [args.data];
    for (const d of rows) await createOne({ data: d });
    return { count: rows.length };
  },
  async updateMany(args: { where: any; data: any }): Promise<{ count: number }> {
    const rows = await prisma.departmentMembership.findMany({ where: args.where, select: { id: true } });
    for (const r of rows) await updateOne({ where: { id: r.id }, data: args.data });
    return { count: rows.length };
  },
};
