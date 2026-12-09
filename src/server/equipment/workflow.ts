import { Prisma, type EquipmentAsset, type EquipmentEventKind, type EquipmentHandover } from "@prisma/client";
import type { z } from "zod";
import { ActionError } from "@/lib/action-error";
import {
  dateOnly, equipmentCheck, equipmentRegistration, equipmentToday,
  HANDOVER_LABELS, handoverDecision, handoverRequest,
} from "@/lib/equipment/workflow";
import { auditTx } from "@/server/audit";
import { equipmentActor, equipmentPerson, lockEquipmentRecipient, requireEquipmentManager, usableEquipmentAccount } from "./access";
import { equipmentManagers, notifyEquipment } from "./notifications";

type Database = Pick<typeof import("@/lib/prisma").prisma, "$transaction">;
type Tx = Prisma.TransactionClient;

async function lockAsset(db: Tx, id: string, version?: number) {
  const rows = await db.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "EquipmentAsset" WHERE "id" = ${id} FOR UPDATE`;
  if (!rows.length) throw new ActionError("找不到这件设备");
  const asset = await db.equipmentAsset.findUniqueOrThrow({ where: { id } });
  if (version !== undefined && asset.version !== version) throw new ActionError("设备状态已变化，请刷新后重试");
  return asset;
}

async function appendEvent(
  db: Tx, actorId: string, assetId: string, kind: EquipmentEventKind,
  options: { order?: EquipmentHandover; note?: string | null; result?: string } = {},
) {
  const { order, note, result } = options;
  await db.equipmentEvent.create({ data: { assetId, actorId, kind, handoverId: order?.id, note } });
  const action = order ? `EQUIPMENT_${order.kind}_${result}` : `EQUIPMENT_${kind}`;
  await auditTx(db, {
    userId: actorId, action, targetType: "EquipmentAsset", targetId: assetId,
    detail: order ? { handoverId: order.id, fromUserId: order.fromUserId, toUserId: order.toUserId } : undefined,
  });
}

export async function registerEquipment(database: Database, userId: string, input: z.input<typeof equipmentRegistration>) {
  const data = equipmentRegistration.parse(input);
  try {
    return await database.$transaction(async db => {
      const actor = await equipmentActor(db, userId, true);
      requireEquipmentManager(actor);
      const asset = await db.equipmentAsset.create({ data: {
        tag: data.tag, name: data.name, category: data.category, location: data.location,
        model: data.model || null, serial: data.serial || null, accessories: data.accessories,
        state: data.verified ? "IN_STOCK" : "UNVERIFIED",
        lastCheckedAt: data.verified ? new Date() : null,
      } });
      await appendEvent(db, actor.id, asset.id, "REGISTERED");
      return asset;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" &&
        Array.isArray(error.meta?.target) && error.meta.target.includes("tag")) {
      throw new ActionError("该资产编号已存在，请核对现有台账");
    }
    throw error;
  }
}

export async function beginHandover(database: Database, userId: string, input: z.input<typeof handoverRequest>) {
  const data = handoverRequest.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    if (data.kind === "ISSUE") requireEquipmentManager(actor);
    const asset = await lockAsset(db, data.assetId, data.version);
    if (data.kind !== "ISSUE" && asset.holderId !== actor.id && (!actor.manager || data.kind !== "RETURN")) {
      throw new ActionError("只有该设备的保管人可以发起此操作");
    }
    if (await db.equipmentHandover.findFirst({ where: { assetId: asset.id, state: "PENDING" }, select: { id: true } })) {
      throw new ActionError("该设备已有待确认的交接，请先处理");
    }
    if (data.kind === "ISSUE" && (asset.state !== "IN_STOCK" || asset.issueNote)) {
      throw new ActionError("请先核实设备已在库且没有待处理的异常");
    }
    if (data.kind !== "ISSUE" && (asset.state !== "IN_USE" || !asset.holderId)) {
      throw new ActionError("设备不在正常使用状态，请先核实设备");
    }
    if (data.kind === "TRANSFER" && asset.issueNote) throw new ActionError("设备存在盘点差异，请先核实再转交");
    if (data.kind === "RETURN" && asset.holderId !== actor.id) {
      const holder = await db.user.findUnique({ where: { id: asset.holderId! }, select: equipmentPerson });
      if (usableEquipmentAccount(holder)) throw new ActionError("请由在用的保管人发起归还");
    }
    const toUserId = data.kind === "RETURN" ? null : data.recipientId;
    if (toUserId && toUserId === asset.holderId) throw new ActionError("接收人不能和当前保管人相同");
    if (toUserId) await lockEquipmentRecipient(db, toUserId);
    const proposedDue = data.kind === "RETURN" || !data.dueOn ? null : dateOnly(data.dueOn);
    if (proposedDue && proposedDue < equipmentToday()) throw new ActionError("预计归还日期不能早于今天");
    const order = await db.equipmentHandover.create({ data: {
      assetId: asset.id, kind: data.kind, initiatedById: actor.id, fromUserId: asset.holderId, toUserId,
      accessories: asset.accessories, dueOn: data.kind === "RETURN" ? null : proposedDue ?? asset.dueOn,
    } });
    await db.equipmentAsset.update({ where: { id: asset.id }, data: { version: { increment: 1 } } });
    await appendEvent(db, actor.id, asset.id, "HANDOVER_REQUESTED", { order, result: "REQUESTED" });
    const recipients = toUserId ? [toUserId] : (await equipmentManagers(db)).map(user => user.id);
    await notifyEquipment(db, recipients, actor.id, asset, data.kind === "RETURN" ? "有设备归还待验收" : "有设备交接待你签收");
    return { ...order, assetTag: asset.tag };
  });
}

async function finishHandover(
  db: Tx, actor: { id: string }, order: EquipmentHandover, asset: EquipmentAsset,
  outcome: "CONFIRMED" | "REJECTED" | "CANCELLED", note?: string,
) {
  const decidedAt = new Date();
  await db.equipmentHandover.update({ where: { id: order.id }, data: {
    state: outcome, decidedAt, decidedById: actor.id, decisionNote: note || null,
  } });
  const returned = order.kind === "RETURN";
  const result = await db.equipmentAsset.update({ where: { id: asset.id }, data: {
    version: { increment: 1 },
    ...(outcome === "CONFIRMED" ? {
      state: returned ? "IN_STOCK" : "IN_USE",
      holderId: order.toUserId, dueOn: order.dueOn,
      issueNote: null, lastCheckedAt: decidedAt,
    } : {}),
    ...(returned && outcome === "REJECTED" ? { issueNote: note } : {}),
  } });
  await appendEvent(db, actor.id, asset.id, `HANDOVER_${outcome}`, { order, note, result: outcome });
  const resultLabel = { CONFIRMED: "已确认", REJECTED: "已退回", CANCELLED: "已取消" }[outcome];
  const resultParticipants = new Set([order.initiatedById, order.fromUserId, order.toUserId]);
  // An incoming employee loses visibility after rejection/cancellation; never send a dead link.
  const notified = [...resultParticipants].filter(id => id && (
    id === result.holderId ||
    (order.kind === "ISSUE" && id === order.initiatedById)
  ));
  await notifyEquipment(db, notified, actor.id, result, `${HANDOVER_LABELS[order.kind]}${resultLabel}`);
  return result;
}

export async function decideHandover(database: Database, userId: string, input: z.input<typeof handoverDecision>) {
  const data = handoverDecision.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    const reference = await db.equipmentHandover.findUnique({ where: { id: data.handoverId }, select: { assetId: true } });
    if (!reference) throw new ActionError("找不到待处理的交接");
    const asset = await lockAsset(db, reference.assetId);
    const order = await db.equipmentHandover.findUniqueOrThrow({ where: { id: data.handoverId } });
    if (data.outcome === "CANCELLED") {
      if (actor.id !== order.initiatedById && !actor.manager) throw new ActionError("只有发起人或资产管理员可以取消");
    } else if (order.kind === "RETURN") {
      requireEquipmentManager(actor);
    } else if (actor.id !== order.toUserId) {
      throw new ActionError("只有交接单上的接收人可以签收或退回");
    }
    if (order.state !== "PENDING") throw new ActionError("这笔交接已处理，请刷新查看结果");
    if (data.outcome === "CONFIRMED") {
      if (data.checked !== true) throw new ActionError("请先核对设备和配件");
      if ((order.kind === "ISSUE" ? asset.state !== "IN_STOCK" : asset.state !== "IN_USE") ||
          asset.holderId !== order.fromUserId) throw new ActionError("设备状态已变化，无法确认本次交接");
    } else if (!data.note) {
      throw new ActionError("请填写退回或取消原因");
    }
    return finishHandover(db, actor, order, asset, data.outcome, data.note);
  });
}

export async function recordEquipmentCheck(database: Database, userId: string, input: z.input<typeof equipmentCheck>) {
  const data = equipmentCheck.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    if (data.kind !== "MISSING") requireEquipmentManager(actor);
    const asset = await lockAsset(db, data.assetId, data.version);
    if (!actor.manager && asset.holderId !== actor.id) throw new ActionError("只能报告本人正在保管的设备");
    if (data.kind !== "SEEN" && !data.note) throw new ActionError("请填写异常说明");
    if (data.kind === "MISSING" && asset.state === "MISSING") throw new ActionError("该设备已经记录为待查找");
    if (data.kind !== "SEEN") {
      const pending = await db.equipmentHandover.findFirst({ where: { assetId: asset.id, state: "PENDING" } });
      if (pending) {
        await finishHandover(db, actor, pending, asset, "CANCELLED", "实物有异常，先核实再交接");
        // 仓储异常可能移除接收人的访问权；标题提醒即可，不扩大读权限。
        if (pending.toUserId && pending.toUserId !== actor.id) {
          await db.notification.create({ data: {
            userId: pending.toUserId, type: "SYSTEM", title: "一笔待签收的设备交接已取消",
            href: "/assets", refType: "EquipmentHandover", refId: pending.id,
          } });
        }
      }
    }
    const result = await db.equipmentAsset.update({ where: { id: asset.id }, data: {
      version: { increment: 1 },
      state: data.kind === "MISSING" ? "MISSING" : data.kind === "SEEN" ? (asset.holderId ? "IN_USE" : "IN_STOCK") : asset.state,
      issueNote: data.kind === "SEEN" ? null : data.note,
      lastCheckedAt: new Date(),
    } });
    await appendEvent(db, actor.id, asset.id, `CHECK_${data.kind}`, { note: data.note });
    if (data.kind === "MISSING") {
      await notifyEquipment(db, (await equipmentManagers(db)).map(user => user.id), actor.id, result, "有设备待查找");
    }
    return result;
  });
}
