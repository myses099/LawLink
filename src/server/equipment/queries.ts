import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { equipmentListInput, equipmentTag, equipmentToday } from "@/lib/equipment/workflow";
import { equipmentActor, unavailableEquipmentAccount } from "./access";

const person = { id: true, name: true, active: true } satisfies Prisma.UserSelect;
const pendingSelection = {
  id: true, kind: true, dueOn: true, accessories: true, createdAt: true,
  initiatedById: true, fromUser: { select: person }, toUser: { select: person },
} satisfies Prisma.EquipmentHandoverSelect;
const assetSummary = {
  id: true, tag: true, name: true, category: true, state: true, holderId: true,
  holder: { select: person }, dueOn: true, issueNote: true, location: true, lastCheckedAt: true,
} satisfies Prisma.EquipmentAssetSelect;

function byViewer(actor: { id: string; manager: boolean }): Prisma.EquipmentAssetWhereInput {
  if (actor.manager) return {};
  return { OR: [
    { holderId: actor.id },
    { handovers: { some: { state: "PENDING", toUserId: actor.id } } },
  ] };
}

function viewFilter(view: z.output<typeof equipmentListInput>["view"]): Prisma.EquipmentAssetWhereInput {
  if (view === "pending") return { handovers: { some: { state: "PENDING" } } };
  if (view === "overdue") return { holderId: { not: null }, dueOn: { lt: equipmentToday() } };
  if (view === "exceptions") return { OR: [
    { state: { in: ["UNVERIFIED", "MISSING"] } }, { issueNote: { not: null } },
  ] };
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
  const view = !actor.manager && (params.view === "offboarding" || params.view === "overdue" || params.view === "exceptions") ? "all" : params.view;
  const searchOr: Prisma.EquipmentAssetWhereInput[] = params.query ? [
    { tag: { contains: params.query, mode: "insensitive" } },
    { name: { contains: params.query, mode: "insensitive" } },
    ...(actor.manager ? [{ holder: { name: { contains: params.query, mode: "insensitive" as const } } }] : []),
  ] : [];
  const where = { AND: [byViewer(actor), viewFilter(view), ...(searchOr.length ? [{ OR: searchOr }] : [])] };
  const pageSize = 25;
  const selection = {
    ...assetSummary,
    handovers: { where: { state: "PENDING" }, take: 1, select: pendingSelection },
  } satisfies Prisma.EquipmentAssetSelect;
  const [total, rows] = await Promise.all([
    db.equipmentAsset.count({ where }),
    db.equipmentAsset.findMany({
      where, select: selection, orderBy: [{ updatedAt: "desc" }, { tag: "asc" }],
      skip: (params.page - 1) * pageSize, take: pageSize,
    }),
  ]);
  return {
    actor, view, total, page: params.page, pageSize, today: equipmentToday(), query: params.query ?? "",
    items: rows.map(({ handovers, ...asset }) => ({ ...asset, pending: handovers[0] ?? null })),
  };
}

export async function getEquipment(db: Prisma.TransactionClient, id: string, value: string, historyPage = 1) {
  const tag = equipmentTag.safeParse(value);
  if (!tag.success) return null;
  const actor = await equipmentActor(db, id);
  const asset = await db.equipmentAsset.findFirst({
    where: { AND: [{ tag: tag.data }, byViewer(actor)] },
    select: {
      ...assetSummary, model: true, serial: actor.manager, accessories: true, version: true,
      handovers: { where: { state: "PENDING" }, select: pendingSelection, take: 1 },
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
  const { handovers, events, ...fields } = asset;
  const pending = handovers[0] ?? null;
  const canPickRecipient = !pending && !asset.issueNote &&
    ((actor.manager && asset.state === "IN_STOCK") || (asset.holderId === actor.id && asset.state === "IN_USE"));
  const recipients = canPickRecipient ? await db.user.findMany({
    where: { active: true, NOT: unavailableEquipmentAccount, ...(asset.holderId ? { id: { not: asset.holderId } } : {}) },
    select: { id: true, name: true, role: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  }) : [];
  const needsRecovery = actor.manager && asset.holderId ? Boolean(await db.user.findFirst({
    where: { id: asset.holderId, ...unavailableEquipmentAccount }, select: { id: true },
  })) : false;
  return { ...fields, actor, pending, recipients, needsRecovery, events: events.slice(0, 25), moreEvents: events.length > 25 };
}

export type EquipmentDetail = NonNullable<Awaited<ReturnType<typeof getEquipment>>>;
