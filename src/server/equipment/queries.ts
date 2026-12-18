import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { equipmentListInput, equipmentTag, equipmentToday } from "@/lib/equipment/workflow";
import { equipmentActor, unavailableEquipmentAccount } from "./access";

const person = { id: true, name: true, active: true } satisfies Prisma.UserSelect;
const category = {
  id: true, groupName: true, name: true, defaultCustodyMode: true,
} satisfies Prisma.EquipmentCategoryOptionSelect;
const pendingSelection = {
  id: true, kind: true, dueOn: true, accessories: true, createdAt: true,
  initiatedById: true, fromUser: { select: person }, toUser: { select: person },
} satisfies Prisma.EquipmentHandoverSelect;
const activeRequestSelection = {
  id: true, purpose: true, dueOn: true, state: true, createdAt: true, requesterId: true,
  requester: { select: person }, decidedAt: true,
  decidedBy: { select: { name: true } }, decisionNote: true, handoverId: true,
} satisfies Prisma.EquipmentRequestSelect;
const lossCaseSelect = {
  id: true, status: true, lossType: true, description: true, lastSeenLocation: true,
  resolution: true, resolutionNote: true, compensationAmountCents: true, bookNetValueCents: true,
  snapshotPurchasePriceCents: true, snapshotPurchaseDate: true, snapshotWarrantyExpiresOn: true,
  snapshotUsefulLifeMonths: true, snapshotResidualRateBps: true, snapshotReferenceValueCents: true,
  approvedAt: true, closedAt: true, createdAt: true,
  reporter: { select: person }, approvedBy: { select: { id: true, name: true } },
} satisfies Prisma.EquipmentLossCaseSelect;
const assetSummary = {
  id: true, tag: true, name: true, categoryId: true, category: { select: category }, custodyMode: true,
  state: true, holderId: true, holder: { select: person }, dueOn: true, issueNote: true,
  location: true, lastCheckedAt: true, department: true,
  responsibleUserId: true, responsibleUser: { select: person },
} satisfies Prisma.EquipmentAssetSelect;

function byViewer(actor: { id: string; manager: boolean }): Prisma.EquipmentAssetWhereInput {
  if (actor.manager) return {};
  return { OR: [
    { holderId: actor.id },
    { handovers: { some: { state: "PENDING", toUserId: actor.id } } },
  ] };
}

function availableLoanScope(): Prisma.EquipmentAssetWhereInput {
  return {
    custodyMode: "LOAN", state: "IN_STOCK", issueNote: null,
    handovers: { none: { state: "PENDING" } },
    requests: { none: { state: { in: ["PENDING", "APPROVED"] } } },
  };
}

function readableByViewer(actor: { id: string; manager: boolean }): Prisma.EquipmentAssetWhereInput {
  if (actor.manager) return {};
  return { OR: [
    { holderId: actor.id },
    { handovers: { some: { state: "PENDING", toUserId: actor.id } } },
    { custodyMode: "FIXED" },
    availableLoanScope(),
    { requests: { some: {
      requesterId: actor.id, state: { in: ["PENDING", "APPROVED"] },
    } } },
  ] };
}

function viewFilter(view: z.output<typeof equipmentListInput>["view"]): Prisma.EquipmentAssetWhereInput {
  if (view === "pending") return { handovers: { some: { state: "PENDING" } } };
  if (view === "overdue") return { holderId: { not: null }, dueOn: { lt: equipmentToday() } };
  if (view === "exceptions") return { OR: [
    { state: { in: ["UNVERIFIED", "MISSING"] } }, { issueNote: { not: null } },
  ] };
  if (view === "loss") return { lossCases: { some: { status: "OPEN" } } };
  if (view === "offboarding") return { OR: [
    { holder: unavailableEquipmentAccount },
    { handovers: { some: { state: "PENDING", OR: [
      { fromUser: unavailableEquipmentAccount }, { toUser: unavailableEquipmentAccount },
      { initiatedBy: unavailableEquipmentAccount },
    ] } } },
  ] };
  return {};
}

export async function listEquipment(db: Prisma.TransactionClient, id: string, input: z.input<typeof equipmentListInput> = {}) {
  const actor = await equipmentActor(db, id);
  const params = equipmentListInput.parse(input);
  const managerOnly = new Set(["offboarding", "overdue", "exceptions", "loss"]);
  const view = !actor.manager && managerOnly.has(params.view) ? "all" : params.view;
  const searchOr: Prisma.EquipmentAssetWhereInput[] = params.query ? [
    { tag: { contains: params.query, mode: "insensitive" } },
    { name: { contains: params.query, mode: "insensitive" } },
    ...(actor.manager ? [
      { holder: { name: { contains: params.query, mode: "insensitive" as const } } },
      { responsibleUser: { name: { contains: params.query, mode: "insensitive" as const } } },
      { category: { name: { contains: params.query, mode: "insensitive" as const } } },
    ] : []),
  ] : [];
  const where = { AND: [byViewer(actor), viewFilter(view), ...(searchOr.length ? [{ OR: searchOr }] : [])] };
  const pageSize = 25;
  const [total, rows] = await Promise.all([
    db.equipmentAsset.count({ where }),
    db.equipmentAsset.findMany({
      where,
      select: {
        ...assetSummary,
        handovers: { where: { state: "PENDING" }, take: 1, select: pendingSelection },
        lossCases: { where: { status: "OPEN" }, take: 1, select: { id: true, status: true, lossType: true } },
      },
      orderBy: [{ updatedAt: "desc" }, { tag: "asc" }],
      skip: (params.page - 1) * pageSize, take: pageSize,
    }),
  ]);
  return {
    actor, view, total, page: params.page, pageSize, today: equipmentToday(), query: params.query ?? "",
    items: rows.map(({ handovers, lossCases, ...asset }) => ({
      ...asset, pending: handovers[0] ?? null, openLossCase: lossCases[0] ?? null,
    })),
  };
}

export async function getEquipment(db: Prisma.TransactionClient, id: string, value: string, historyPage = 1) {
  const tag = equipmentTag.safeParse(value);
  if (!tag.success) return null;
  const actor = await equipmentActor(db, id);
  const asset = await db.equipmentAsset.findFirst({
    where: { AND: [{ tag: tag.data }, readableByViewer(actor)] },
    select: {
      ...assetSummary, model: true, serial: true, accessories: true, version: true,
      purchaseDate: true, purchasePriceCents: true, supplier: true, purchaseReference: true,
      warrantyExpiresOn: true, usefulLifeMonths: true, residualRateBps: true,
      handovers: { where: { state: "PENDING" }, select: pendingSelection, take: 1 },
      requests: {
        where: { state: { in: ["PENDING", "APPROVED"] } },
        orderBy: { createdAt: "desc" }, select: activeRequestSelection,
      },
      lossCases: {
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 10, select: lossCaseSelect,
      },
      events: {
        where: actor.manager ? undefined : { OR: [
          { actorId: actor.id },
          { handover: { OR: [{ fromUserId: actor.id }, { toUserId: actor.id }] } },
        ] },
        skip: (historyPage - 1) * 25, take: 26, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          id: true, kind: true, note: true, createdAt: true, actor: { select: { name: true } },
          handover: { select: {
            kind: true, fromUser: { select: { name: true } }, toUser: { select: { name: true } }, accessories: true,
          } },
        },
      },
    },
  });
  if (!asset) return null;
  const {
    handovers, events, requests, lossCases, serial, purchaseDate, purchasePriceCents,
    supplier, purchaseReference, warrantyExpiresOn, usefulLifeMonths, residualRateBps, ...common
  } = asset;
  const pending = handovers[0] ?? null;
  const visibleRequests = actor.manager ? requests : requests.filter(request => request.requesterId === actor.id);
  const openLossCase = lossCases.find(loss => loss.status === "OPEN") ?? null;
  const canPickRecipient = !pending && !requests.length && !asset.issueNote && asset.custodyMode !== "FIXED" &&
    ((actor.manager && asset.state === "IN_STOCK") || (asset.holderId === actor.id && asset.state === "IN_USE"));
  const recipients = canPickRecipient ? await db.user.findMany({
    where: { active: true, NOT: unavailableEquipmentAccount, ...(asset.holderId ? { id: { not: asset.holderId } } : {}) },
    select: { id: true, name: true, role: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  }) : [];
  const needsRecovery = actor.manager && asset.holderId ? Boolean(await db.user.findFirst({
    where: { id: asset.holderId, ...unavailableEquipmentAccount }, select: { id: true },
  })) : false;
  const shared = {
    ...common, actor, pending, requests: visibleRequests, activeRequest: visibleRequests[0] ?? null,
    recipients, needsRecovery, events: events.slice(0, 25), moreEvents: events.length > 25,
  };
  if (actor.manager) {
    return {
      ...shared, serial, purchaseDate, purchasePriceCents, supplier, purchaseReference,
      warrantyExpiresOn, usefulLifeMonths, residualRateBps, openLossCase,
      lossHistory: lossCases.filter(loss => loss.status === "CLOSED"),
    };
  }
  return { ...shared, openLossCase: null, lossHistory: [] };
}

export async function listAvailableEquipment(db: Prisma.TransactionClient, id: string, query = "") {
  const actor = await equipmentActor(db, id);
  const q = query.trim().slice(0, 100);
  const where: Prisma.EquipmentAssetWhereInput = {
    ...availableLoanScope(),
    ...(q ? { OR: [
      { tag: { contains: q, mode: "insensitive" } },
      { name: { contains: q, mode: "insensitive" } },
      { category: { name: { contains: q, mode: "insensitive" } } },
    ] } : {}),
  };
  const items = await db.equipmentAsset.findMany({
    where,
    select: {
      id: true, tag: true, name: true, model: true, location: true, accessories: true,
      version: true, category: { select: category },
    },
    orderBy: [{ name: "asc" }, { tag: "asc" }], take: 100,
  });
  return { actor, items, query: q };
}

export async function listFixedEquipment(db: Prisma.TransactionClient, id: string) {
  const actor = await equipmentActor(db, id);
  const items = await db.equipmentAsset.findMany({
    where: { custodyMode: "FIXED" },
    select: {
      id: true, tag: true, name: true, state: true, location: true, department: true,
      lastCheckedAt: true, category: { select: category }, responsibleUser: { select: person },
    },
    orderBy: [{ location: "asc" }, { name: "asc" }], take: 200,
  });
  return { actor, items };
}

export async function listEquipmentRequests(db: Prisma.TransactionClient, id: string) {
  const actor = await equipmentActor(db, id);
  const items = await db.equipmentRequest.findMany({
    where: actor.manager ? {} : { requesterId: actor.id },
    orderBy: [{ state: "asc" }, { createdAt: "desc" }],
    take: 200,
    select: {
      ...activeRequestSelection,
      completedAt: true,
      asset: { select: {
        id: true, tag: true, name: true, custodyMode: true, state: true, location: true,
        category: { select: category },
      } },
      handover: { select: { id: true, state: true, decisionNote: true } },
    },
  });
  return { actor, items };
}

export type EquipmentDetail = NonNullable<Awaited<ReturnType<typeof getEquipment>>>;
