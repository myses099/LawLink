import type { Prisma } from "@prisma/client";
import { equipmentHref } from "@/lib/equipment/workflow";
import { equipmentManagerWhere } from "./access";

export async function equipmentManagers(db: Prisma.TransactionClient) {
  return db.user.findMany({ where: equipmentManagerWhere, select: { id: true } });
}

export async function notifyEquipment(
  db: Prisma.TransactionClient,
  userIds: (string | null)[],
  actorId: string,
  asset: { id: string; tag: string; name: string },
  title: string,
) {
  const recipients = [...new Set(userIds)].filter((id): id is string => Boolean(id && id !== actorId));
  if (!recipients.length) return;
  const enabled = await db.user.findMany({ where: { id: { in: recipients }, active: true }, select: { id: true } });
  if (!enabled.length) return;
  await db.notification.createMany({ data: enabled.map(({ id }) => ({
    userId: id, type: "SYSTEM", title, content: `${asset.tag} · ${asset.name}`,
    href: equipmentHref(asset.tag), refType: "EquipmentAsset", refId: asset.id,
  })) });
}
