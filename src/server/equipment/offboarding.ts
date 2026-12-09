import type { Prisma } from "@prisma/client";
import { auditTx } from "@/server/audit";
import { equipmentManagers } from "./notifications";

export async function recordEquipmentOffboardingRisk(db: Prisma.TransactionClient, actorId: string, userId: string) {
  const [held, pending] = await Promise.all([
    db.equipmentAsset.count({ where: { holderId: userId } }),
    db.equipmentHandover.count({ where: { state: "PENDING", OR: [
      { fromUserId: userId }, { toUserId: userId }, { initiatedById: userId },
    ] } }),
  ]);
  if (!held && !pending) return;
  const managers = (await equipmentManagers(db)).filter(user => user.id !== userId);
  await auditTx(db, {
    userId: actorId, action: "EQUIPMENT_OFFBOARDING_REQUIRED", targetType: "User", targetId: userId,
    detail: { held, pending, managers: managers.length },
  });
  const recipients = managers.length ? managers : await db.user.findMany({
    where: { id: { not: userId }, active: true, systemRole: "SUPER_ADMIN" }, select: { id: true },
  });
  if (!recipients.length) return;
  await db.notification.createMany({ data: recipients.map(({ id }) => ({
    userId: id, type: "SYSTEM", priority: "URGENT",
    title: managers.length ? "停用人员有设备待处理" : "有设备待交接，请设置资产管理员",
    content: `尚有 ${held} 件设备未归还，涉及 ${pending} 笔待交接。`,
    href: managers.length ? "/assets?view=offboarding" : "/admin/roles",
    refType: "EquipmentOffboarding", refId: userId,
  })) });
}
