import { Prisma, type EquipmentAsset, type EquipmentEventKind, type EquipmentHandover } from "@prisma/client";
import type { z } from "zod";
import { ActionError } from "@/lib/action-error";
import {
  dateOnly, equipmentCategorySaveInput, equipmentCheck, equipmentMetadataUpdate,
  equipmentLoanDecisionInput, equipmentLoanRequestInput, equipmentLossDecisionInput,
  equipmentReferenceValueCents, equipmentRegistration,
  equipmentRequestCancelInput, equipmentToday, HANDOVER_LABELS, handoverDecision, handoverRequest,
  normalizeEquipmentCategoryName,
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

async function notifyRequestApplicant(
  db: Tx, request: { requesterId: string; id: string }, actorId: string, asset: EquipmentAsset, title: string,
) {
  if (request.requesterId === actorId) return;
  const active = await db.user.findFirst({
    where: { id: request.requesterId, active: true }, select: { id: true },
  });
  if (!active) return;
  await db.notification.create({ data: {
    userId: request.requesterId, type: "SYSTEM", title,
    content: `${asset.tag} · ${asset.name}`,
    href: "/assets/requests", refType: "EquipmentRequest", refId: request.id,
  } });
}

export async function registerEquipment(database: Database, userId: string, input: z.input<typeof equipmentRegistration>) {
  const data = equipmentRegistration.parse(input);
  try {
    return await database.$transaction(async db => {
      const actor = await equipmentActor(db, userId, true);
      requireEquipmentManager(actor);
      const category = await db.equipmentCategoryOption.findUnique({
        where: { id: data.categoryId }, select: { active: true },
      });
      if (!category?.active) throw new ActionError("设备类别不存在或已停用，请重新选择");
      const responsibleUserId = data.custodyMode === "FIXED" ? data.responsibleUserId! : null;
      if (responsibleUserId) await lockEquipmentRecipient(db, responsibleUserId);
      if (data.purchaseDate && dateOnly(data.purchaseDate) > equipmentToday()) {
        throw new ActionError("购置日期不能晚于今天");
      }
      const asset = await db.equipmentAsset.create({ data: {
        tag: data.tag, name: data.name, categoryId: data.categoryId, custodyMode: data.custodyMode,
        responsibleUserId, department: data.department || null, location: data.location,
        model: data.model || null, serial: data.serial || null, accessories: data.accessories,
        purchaseDate: data.purchaseDate ? dateOnly(data.purchaseDate) : null,
        purchasePriceCents: data.purchasePriceCents ?? null, supplier: data.supplier || null,
        purchaseReference: data.purchaseReference || null,
        warrantyExpiresOn: data.warrantyExpiresOn ? dateOnly(data.warrantyExpiresOn) : null,
        usefulLifeMonths: data.usefulLifeMonths ?? null, residualRateBps: data.residualRateBps ?? null,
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

export async function saveEquipmentCategory(
  database: Database, userId: string, input: z.input<typeof equipmentCategorySaveInput>,
) {
  const data = equipmentCategorySaveInput.parse(input);
  const normalizedName = normalizeEquipmentCategoryName(data.name);
  if (!normalizedName) throw new ActionError("设备类别名称不能为空");
  try {
    return await database.$transaction(async db => {
      const actor = await equipmentActor(db, userId, true);
      requireEquipmentManager(actor);
      const values = {
        groupName: data.groupName, name: data.name, normalizedName,
        defaultCustodyMode: data.defaultCustodyMode, active: data.active, sortOrder: data.sortOrder,
      };
      if (!data.id) {
        const created = await db.equipmentCategoryOption.create({ data: values });
        await auditTx(db, {
          userId: actor.id, action: "EQUIPMENT_CATEGORY_SAVED", targetType: "EquipmentCategoryOption",
          targetId: created.id, detail: { before: null, after: values },
        });
        return created;
      }
      const locked = await db.$queryRaw<{ id: string; version: number }[]>`
        SELECT "id", "version" FROM "EquipmentCategoryOption"
        WHERE "id" = ${data.id} FOR UPDATE`;
      if (!locked.length) throw new ActionError("找不到这个设备类别");
      if (locked[0].version !== data.version) throw new ActionError("设备类别已变化，请刷新后重试");
      const before = await db.equipmentCategoryOption.findUniqueOrThrow({ where: { id: data.id } });
      const updated = await db.equipmentCategoryOption.update({
        where: { id: data.id }, data: { ...values, version: { increment: 1 } },
      });
      await auditTx(db, {
        userId: actor.id, action: "EQUIPMENT_CATEGORY_SAVED", targetType: "EquipmentCategoryOption",
        targetId: updated.id, detail: {
          before: {
            groupName: before.groupName, name: before.name,
            defaultCustodyMode: before.defaultCustodyMode, active: before.active, sortOrder: before.sortOrder,
          },
          after: values,
        },
      });
      return updated;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new ActionError("设备类别名称已存在，请换一个名称");
    }
    throw error;
  }
}

export async function updateEquipmentMetadata(
  database: Database, userId: string, input: z.input<typeof equipmentMetadataUpdate>,
) {
  const data = equipmentMetadataUpdate.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    requireEquipmentManager(actor);
    const asset = await lockAsset(db, data.assetId, data.version);

    if (data.categoryId && data.categoryId !== asset.categoryId) {
      const category = await db.equipmentCategoryOption.findUnique({
        where: { id: data.categoryId }, select: { active: true },
      });
      if (!category?.active) throw new ActionError("设备类别不存在或已停用，请重新选择");
    }

    const nextMode = data.custodyMode ?? asset.custodyMode;
    if (nextMode !== asset.custodyMode) {
      if (asset.state !== "IN_STOCK" && asset.state !== "UNVERIFIED") {
        throw new ActionError("设备正在使用或待查找，不能调整保管方式");
      }
      const [pendingHandover, activeRequest] = await Promise.all([
        db.equipmentHandover.findFirst({ where: { assetId: asset.id, state: "PENDING" }, select: { id: true } }),
        db.equipmentRequest.findFirst({
          where: { assetId: asset.id, state: { in: ["PENDING", "APPROVED"] } }, select: { id: true },
        }),
      ]);
      if (pendingHandover || activeRequest) {
        throw new ActionError("设备有待交接或借用申请，暂不能调整保管方式");
      }
    }

    const nextResponsibleUserId = nextMode === "FIXED"
      ? (data.responsibleUserId !== undefined ? data.responsibleUserId : asset.responsibleUserId)
      : null;
    if (nextMode === "FIXED" && !nextResponsibleUserId) {
      throw new ActionError("固定在用设备必须选择责任管理员");
    }
    if (nextMode === "FIXED" && nextResponsibleUserId) {
      await lockEquipmentRecipient(db, nextResponsibleUserId);
    }

    const nextPurchaseDate = data.purchaseDate !== undefined
      ? (data.purchaseDate ? dateOnly(data.purchaseDate) : null)
      : asset.purchaseDate;
    const nextWarranty = data.warrantyExpiresOn !== undefined
      ? (data.warrantyExpiresOn ? dateOnly(data.warrantyExpiresOn) : null)
      : asset.warrantyExpiresOn;
    if (nextPurchaseDate && nextPurchaseDate > equipmentToday()) {
      throw new ActionError("购置日期不能晚于今天");
    }
    if (nextPurchaseDate && nextWarranty && nextWarranty < nextPurchaseDate) {
      throw new ActionError("保修截止日期不能早于购置日期");
    }

    const update: Prisma.EquipmentAssetUncheckedUpdateInput = {
      categoryId: data.categoryId ?? asset.categoryId,
      custodyMode: nextMode,
      responsibleUserId: nextResponsibleUserId,
      version: { increment: 1 },
    };
    if (data.name !== undefined) update.name = data.name;
    if (data.model !== undefined) update.model = data.model || null;
    if (data.serial !== undefined) update.serial = data.serial || null;
    if (data.location !== undefined) update.location = data.location;
    if (data.accessories !== undefined) update.accessories = data.accessories;
    if (data.department !== undefined) update.department = data.department || null;
    if (data.purchaseDate !== undefined) update.purchaseDate = nextPurchaseDate;
    if (data.purchasePriceCents !== undefined) update.purchasePriceCents = data.purchasePriceCents;
    if (data.supplier !== undefined) update.supplier = data.supplier || null;
    if (data.purchaseReference !== undefined) update.purchaseReference = data.purchaseReference || null;
    if (data.warrantyExpiresOn !== undefined) update.warrantyExpiresOn = nextWarranty;
    if (data.usefulLifeMonths !== undefined) update.usefulLifeMonths = data.usefulLifeMonths;
    if (data.residualRateBps !== undefined) update.residualRateBps = data.residualRateBps;

    const updated = await db.equipmentAsset.update({ where: { id: asset.id }, data: update });
    const snapshot = (row: EquipmentAsset) => ({
      name: row.name, categoryId: row.categoryId, custodyMode: row.custodyMode,
      model: row.model, serial: row.serial, location: row.location,
      accessories: row.accessories, department: row.department, responsibleUserId: row.responsibleUserId,
      purchaseDate: row.purchaseDate, purchasePriceCents: row.purchasePriceCents,
      supplier: row.supplier, purchaseReference: row.purchaseReference,
      warrantyExpiresOn: row.warrantyExpiresOn, usefulLifeMonths: row.usefulLifeMonths,
      residualRateBps: row.residualRateBps,
    });
    await auditTx(db, {
      userId: actor.id, action: "EQUIPMENT_METADATA_UPDATED", targetType: "EquipmentAsset",
      targetId: asset.id, detail: { before: snapshot(asset), after: snapshot(updated) },
    });
    return updated;
  });
}

export async function beginHandover(database: Database, userId: string, input: z.input<typeof handoverRequest>) {
  const data = handoverRequest.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    if (data.kind === "ISSUE") requireEquipmentManager(actor);
    const asset = await lockAsset(db, data.assetId, data.version);
    if (asset.custodyMode === "FIXED") {
      throw new ActionError("固定在用设备不办理个人领用或转交，请按公共设备管理");
    }
    if (data.kind === "ISSUE") {
      if (asset.custodyMode === "LOAN" && !data.dueOn) throw new ActionError("临时借用必须填写归还日期");
      const activeRequest = await db.equipmentRequest.findFirst({
        where: { assetId: asset.id, state: { in: ["PENDING", "APPROVED"] } }, select: { id: true },
      });
      if (activeRequest) throw new ActionError("该设备有借用申请待处理，请先处理申请");
    }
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

export async function requestEquipmentLoan(
  database: Database, userId: string, input: z.input<typeof equipmentLoanRequestInput>,
) {
  const data = equipmentLoanRequestInput.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    const asset = await lockAsset(db, data.assetId, data.version);
    if (asset.custodyMode !== "LOAN") throw new ActionError("只有临时借用设备可以申请借用");
    if (asset.state !== "IN_STOCK" || asset.issueNote) {
      throw new ActionError("设备当前不在可借用状态");
    }
    const [pending, activeRequest] = await Promise.all([
      db.equipmentHandover.findFirst({ where: { assetId: asset.id, state: "PENDING" }, select: { id: true } }),
      db.equipmentRequest.findFirst({
        where: { assetId: asset.id, state: { in: ["PENDING", "APPROVED"] } }, select: { id: true },
      }),
    ]);
    if (pending) throw new ActionError("设备有待处理的交接，暂不能申请借用");
    if (activeRequest) throw new ActionError("该设备已有待处理的借用申请");
    const request = await db.equipmentRequest.create({ data: {
      assetId: asset.id, requesterId: actor.id, purpose: data.purpose, dueOn: dateOnly(data.dueOn),
    } });
    await db.equipmentAsset.update({ where: { id: asset.id }, data: { version: { increment: 1 } } });
    await auditTx(db, {
      userId: actor.id, action: "EQUIPMENT_REQUEST_CREATE", targetType: "EquipmentAsset",
      targetId: asset.id, detail: { requestId: request.id, dueOn: data.dueOn, purpose: data.purpose },
    });
    await notifyEquipment(
      db, (await equipmentManagers(db)).map(user => user.id), actor.id, asset, "有设备借用申请待审批",
    );
    return request;
  });
}

export async function decideEquipmentRequest(
  database: Database, userId: string, input: z.input<typeof equipmentLoanDecisionInput>,
) {
  const data = equipmentLoanDecisionInput.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    requireEquipmentManager(actor);
    const reference = await db.equipmentRequest.findUnique({
      where: { id: data.requestId }, select: { assetId: true },
    });
    if (!reference) throw new ActionError("找不到这笔借用申请");
    const asset = await lockAsset(db, reference.assetId);
    await db.$queryRaw`SELECT "id" FROM "EquipmentRequest" WHERE "id" = ${data.requestId} FOR UPDATE`;
    const request = await db.equipmentRequest.findUniqueOrThrow({ where: { id: data.requestId } });
    if (request.state !== "PENDING" || request.handoverId) {
      throw new ActionError("这笔借用申请已处理，请刷新查看结果");
    }
    const decidedAt = new Date();
    if (data.outcome === "REJECTED") {
      if (!data.note) throw new ActionError("请填写不批准原因");
      const rejected = await db.equipmentRequest.update({ where: { id: request.id }, data: {
        state: "REJECTED", decidedAt, decidedById: actor.id, decisionNote: data.note,
      } });
      await auditTx(db, {
        userId: actor.id, action: "EQUIPMENT_REQUEST_REJECTED", targetType: "EquipmentAsset",
        targetId: asset.id, detail: { requestId: request.id, note: data.note },
      });
      await notifyRequestApplicant(db, request, actor.id, asset, "设备借用申请未批准");
      return rejected;
    }
    if (asset.custodyMode !== "LOAN" || asset.state !== "IN_STOCK" || asset.issueNote) {
      throw new ActionError("设备已不满足借用条件，请刷新后处理");
    }
    if (request.dueOn < equipmentToday()) {
      throw new ActionError("申请的归还日期已过，请申请人重新提交");
    }
    if (await db.equipmentHandover.findFirst({ where: { assetId: asset.id, state: "PENDING" }, select: { id: true } })) {
      throw new ActionError("设备已有待处理交接");
    }
    await lockEquipmentRecipient(db, request.requesterId);
    const order = await db.equipmentHandover.create({ data: {
      assetId: asset.id, kind: "ISSUE", initiatedById: actor.id,
      toUserId: request.requesterId, accessories: asset.accessories, dueOn: request.dueOn,
    } });
    const approved = await db.equipmentRequest.update({ where: { id: request.id }, data: {
      state: "APPROVED", decidedAt, decidedById: actor.id,
      decisionNote: data.note || null, handoverId: order.id,
    } });
    await db.equipmentAsset.update({ where: { id: asset.id }, data: { version: { increment: 1 } } });
    await appendEvent(db, actor.id, asset.id, "HANDOVER_REQUESTED", { order, result: "REQUESTED" });
    await auditTx(db, {
      userId: actor.id, action: "EQUIPMENT_REQUEST_APPROVED", targetType: "EquipmentAsset",
      targetId: asset.id, detail: { requestId: request.id, handoverId: order.id },
    });
    await notifyEquipment(db, [request.requesterId], actor.id, asset, "借用申请已通过，请核对并签收设备");
    return approved;
  });
}

export async function cancelEquipmentRequest(
  database: Database, userId: string, input: z.input<typeof equipmentRequestCancelInput>,
) {
  const data = equipmentRequestCancelInput.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    const reference = await db.equipmentRequest.findUnique({
      where: { id: data.requestId }, select: { assetId: true },
    });
    if (!reference) throw new ActionError("找不到这笔借用申请");
    const asset = await lockAsset(db, reference.assetId);
    await db.$queryRaw`SELECT "id" FROM "EquipmentRequest" WHERE "id" = ${data.requestId} FOR UPDATE`;
    const request = await db.equipmentRequest.findUniqueOrThrow({ where: { id: data.requestId } });
    if (request.state !== "PENDING" || request.handoverId) {
      throw new ActionError("只有待审批的申请可以取消");
    }
    if (actor.id !== request.requesterId && !actor.manager) {
      throw new ActionError("只有申请人或资产管理员可以取消申请");
    }
    const cancelled = await db.equipmentRequest.update({ where: { id: request.id }, data: {
      state: "CANCELLED", decidedAt: new Date(), decidedById: actor.id,
      decisionNote: actor.id === request.requesterId ? "申请人取消" : "资产管理员取消",
    } });
    await auditTx(db, {
      userId: actor.id, action: "EQUIPMENT_REQUEST_CANCELLED", targetType: "EquipmentAsset",
      targetId: asset.id, detail: { requestId: request.id },
    });
    await notifyRequestApplicant(db, request, actor.id, asset, "设备借用申请已取消");
    return cancelled;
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
  const request = await db.equipmentRequest.findUnique({ where: { handoverId: order.id } });
  if (request) {
    if (outcome === "CONFIRMED") {
      await db.equipmentRequest.update({ where: { id: request.id }, data: {
        state: "COMPLETED", completedAt: decidedAt,
      } });
    } else if (request.state === "APPROVED") {
      await db.equipmentRequest.update({ where: { id: request.id }, data: {
        state: "CANCELLED", decisionNote: note || request.decisionNote,
      } });
      await notifyRequestApplicant(db, request, actor.id, result, "设备借用已取消，可重新提交申请");
    }
  }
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
    const now = new Date();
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
      const pendingRequest = await db.equipmentRequest.findFirst({
        where: { assetId: asset.id, state: { in: ["PENDING", "APPROVED"] } },
      });
      if (pendingRequest) {
        await db.equipmentRequest.update({ where: { id: pendingRequest.id }, data: {
          state: "CANCELLED", decidedAt: now, decidedById: actor.id,
          decisionNote: "设备实物有异常，借用申请已取消",
        } });
        await notifyRequestApplicant(db, pendingRequest, actor.id, asset, "设备实物有异常，借用申请已取消");
      }
    }
    const result = await db.equipmentAsset.update({ where: { id: asset.id }, data: {
      version: { increment: 1 },
      state: data.kind === "MISSING" ? "MISSING" : data.kind === "SEEN" ? (asset.holderId ? "IN_USE" : "IN_STOCK") : asset.state,
      issueNote: data.kind === "SEEN" ? null : data.note,
      lastCheckedAt: now,
    } });
    await appendEvent(db, actor.id, asset.id, `CHECK_${data.kind}`, { note: data.note });
    if (data.kind === "MISSING") {
      if (!await db.equipmentLossCase.findFirst({
        where: { assetId: asset.id, status: "OPEN" }, select: { id: true },
      })) {
        await db.equipmentLossCase.create({ data: {
          assetId: asset.id, reporterId: actor.id, description: data.note ?? "设备丢失",
          snapshotPurchasePriceCents: asset.purchasePriceCents,
          snapshotPurchaseDate: asset.purchaseDate,
          snapshotWarrantyExpiresOn: asset.warrantyExpiresOn,
          snapshotUsefulLifeMonths: asset.usefulLifeMonths,
          snapshotResidualRateBps: asset.residualRateBps,
          snapshotReferenceValueCents: equipmentReferenceValueCents({
            purchasePriceCents: asset.purchasePriceCents,
            purchaseDate: asset.purchaseDate,
            usefulLifeMonths: asset.usefulLifeMonths,
            residualRateBps: asset.residualRateBps,
            asOf: now,
          }),
        } });
      }
      await notifyEquipment(db, (await equipmentManagers(db)).map(user => user.id), actor.id, result, "有设备待查找");
    } else if (data.kind === "SEEN") {
      await db.equipmentLossCase.updateMany({
        where: { assetId: asset.id, status: "OPEN" },
        data: {
          status: "CLOSED", resolution: "FOUND", resolutionNote: data.note || "设备已核对找回",
          approvedById: actor.id, approvedAt: now, closedAt: now,
        },
      });
    }
    return result;
  });
}

export async function resolveEquipmentLossCase(
  database: Database, userId: string, input: z.input<typeof equipmentLossDecisionInput>,
) {
  const data = equipmentLossDecisionInput.parse(input);
  return database.$transaction(async db => {
    const actor = await equipmentActor(db, userId, true);
    requireEquipmentManager(actor);
    const reference = await db.equipmentLossCase.findUnique({
      where: { id: data.caseId }, select: { assetId: true },
    });
    if (!reference) throw new ActionError("找不到这笔丢失事件");
    const asset = await lockAsset(db, reference.assetId);
    await db.$queryRaw`SELECT "id" FROM "EquipmentLossCase" WHERE "id" = ${data.caseId} FOR UPDATE`;
    const loss = await db.equipmentLossCase.findUniqueOrThrow({ where: { id: data.caseId } });
    if (loss.status !== "OPEN") throw new ActionError("这笔丢失事件已经处理");
    if (asset.state !== "MISSING") throw new ActionError("设备当前不在待查找状态");
    const now = new Date();
    const updated = await db.equipmentLossCase.update({ where: { id: loss.id }, data: {
      lossType: data.lossType,
      lastSeenLocation: data.lastSeenLocation !== undefined ? (data.lastSeenLocation || null) : loss.lastSeenLocation,
      resolution: data.resolution,
      resolutionNote: data.resolutionNote,
      compensationAmountCents: data.compensationAmountCents ?? null,
      bookNetValueCents: data.bookNetValueCents ?? loss.bookNetValueCents,
      status: "CLOSED", approvedById: actor.id, approvedAt: now, closedAt: now,
    } });
    await auditTx(db, {
      userId: actor.id, action: "EQUIPMENT_LOSS_RESOLVED", targetType: "EquipmentAsset",
      targetId: asset.id, detail: {
        caseId: loss.id, resolution: data.resolution,
        compensationAmountCents: data.compensationAmountCents ?? null,
        bookNetValueCents: data.bookNetValueCents ?? loss.bookNetValueCents,
      },
    });
    await notifyEquipment(
      db, [loss.reporterId, asset.holderId], actor.id, asset, "设备丢失处理已结案",
    );
    return updated;
  });
}
