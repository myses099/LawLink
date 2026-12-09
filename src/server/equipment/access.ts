import type { Prisma } from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { canManageEquipment } from "@/lib/equipment/workflow";
import { validGrants } from "@/lib/roles/catalog";

export const equipmentPerson = {
  id: true,
  name: true,
  active: true,
  role: true,
  systemRole: true,
  roleDefinition: { select: { active: true } },
} satisfies Prisma.UserSelect;

type EquipmentPerson = Prisma.UserGetPayload<{ select: typeof equipmentPerson }>;

export function usableEquipmentAccount(person: Pick<EquipmentPerson, "active" | "role" | "roleDefinition"> | null) {
  return Boolean(person?.active && (person.role !== "CUSTOM" || person.roleDefinition?.active));
}

export const unavailableEquipmentAccount = {
  OR: [
    { active: false },
    { role: "CUSTOM", OR: [{ roleDefinitionId: null }, { roleDefinition: { active: false } }] },
  ],
} satisfies Prisma.UserWhereInput;

export const equipmentManagerWhere = {
  active: true,
  OR: [
    { systemRole: "SUPER_ADMIN" },
    {
      role: "CUSTOM",
      roleDefinition: { active: true, permissions: { some: { permissionKey: "equipment.manage", scope: "ALL" } } },
    },
  ],
} satisfies Prisma.UserWhereInput;

/** Compatible with the existing role edit lock; account disable uses the row lock. */
export async function equipmentActor(db: Prisma.TransactionClient, id: string, write = false) {
  if (write) {
    await db.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock_shared(72606101)`;
    await db.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR SHARE`;
  }
  const actor = await db.user.findUnique({
    where: { id },
    select: { ...equipmentPerson, roleDefinition: { select: {
      active: true, permissions: { select: { permissionKey: true, scope: true } },
    } } },
  });
  if (!actor || !usableEquipmentAccount(actor)) throw new ActionError("当前账号已停用或岗位不可用");
  return {
    id: actor.id,
    manager: canManageEquipment({
      role: actor.role,
      systemRole: actor.systemRole,
      rolePermissions: validGrants(actor.roleDefinition?.permissions ?? []),
    }),
  };
}

export async function lockEquipmentRecipient(db: Prisma.TransactionClient, id: string) {
  await db.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR SHARE`;
  const user = await db.user.findUnique({ where: { id }, select: equipmentPerson });
  if (!user || !usableEquipmentAccount(user)) throw new ActionError("接收账号不可用，请选择在用的人员");
  return user;
}

export function requireEquipmentManager(actor: { manager: boolean }) {
  if (!actor.manager) throw new ActionError("需要资产管理权限，请联系已授权的行政人员");
}
