"use server";

import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import { assertAssignableOwner } from "@/lib/crm/access";
import { requireCrmSession } from "@/lib/crm/session";
import { prisma } from "@/lib/prisma";
import { resolveRoleUser } from "@/lib/roles/service";
import { auditTx } from "@/server/audit";
import {
  finishOperation,
  replayOrReserveOperation,
} from "./operation-receipt";

const assignSchema = z.object({
  salesLeadId: z.string().cuid(),
  ownerId: z.string().cuid(),
  reason: z.string().trim().min(1).max(500),
  operationId: z.string().uuid(),
});

const bulkAssignSchema = z.object({
  salesLeadIds: z
    .array(z.string().cuid())
    .min(1)
    .max(100)
    .transform((ids) => [...new Set(ids)])
    .pipe(z.array(z.string().cuid()).min(1).max(50)),
  ownerId: z.string().cuid(),
  reason: z.string().trim().min(1).max(500),
});

const protectSchema = z.object({
  salesLeadId: z.string().cuid(),
  until: z.coerce.date(),
  reason: z.string().trim().min(1).max(500),
});

const unprotectSchema = z.object({
  salesLeadId: z.string().cuid(),
  reason: z.string().trim().min(1).max(500),
});

const returnSchema = z.object({
  salesLeadId: z.string().cuid(),
  reason: z.string().trim().min(1).max(500),
  operationId: z.string().uuid(),
});

const quantityFiltersSchema = z
  .object({
    region: z.string().trim().max(100).optional(),
    industry: z.string().trim().max(100).optional(),
    registrationStatus: z.string().trim().max(100).optional(),
    intentLevel: z.enum(["A", "B", "C", "D"]).optional(),
    source: z.string().trim().max(100).optional(),
  })
  .strict();

const quantityAssignmentBaseSchema = z
  .object({
    ownerId: z.string().cuid(),
    quantity: z.number().int().min(1).max(1000),
    sort: z.enum(["OLDEST", "NEWEST"]),
    filters: quantityFiltersSchema.default({}),
  })
  .strict();

const quantityAssignmentSchema = quantityAssignmentBaseSchema
  .extend({
    operationId: z.string().uuid(),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

type QuantityFilters = z.infer<typeof quantityFiltersSchema>;

export type PoolQuantityAssignmentInput = z.infer<
  typeof quantityAssignmentBaseSchema
>;

type OperationResult = { id: string; ownerId?: string; count?: number };

function parseReplayResult(value: unknown): OperationResult {
  if (
    value &&
    typeof value === "object" &&
    "id" in value &&
    typeof value.id === "string"
  ) {
    return {
      id: value.id,
      ...("ownerId" in value && typeof value.ownerId === "string"
        ? { ownerId: value.ownerId }
        : {}),
      ...("count" in value && typeof value.count === "number"
        ? { count: value.count }
        : {}),
    };
  }
  throw new ActionError("操作结果异常，请刷新后重试");
}

async function validateTargetOwner(ownerId: string) {
  const target = await prisma.user.findUnique({
    where: { id: ownerId },
    select: { active: true, role: true },
  });
  if (!target) throw new ActionError("负责人不存在");
  const resolved = await resolveRoleUser(ownerId, target.role);
  if (!resolved.enabled) throw new ActionError("销售账号已停用");
  assertAssignableOwner({ active: target.active, ...resolved });
}

async function assignmentPolicy(
  tx: Prisma.TransactionClient,
  now: Date,
): Promise<{ dueAt: Date; maxActiveLeads: number | null }> {
  const rule = await tx.leadPoolRule.findUnique({
    where: { id: "default" },
    select: { firstFollowUpHours: true, maxActiveLeads: true },
  });
  if (!rule) throw new ActionError("公海规则尚未初始化");
  return {
    dueAt: new Date(now.getTime() + rule.firstFollowUpHours * 3_600_000),
    maxActiveLeads: rule.maxActiveLeads ?? null,
  };
}

async function assertOwnerCapacity(
  tx: Prisma.TransactionClient,
  ownerId: string,
  additionalCount: number,
  maxActiveLeads: number | null,
) {
  if (maxActiveLeads === null || additionalCount <= 0) return;
  const activeCount = await tx.salesLead.count({
    where: { ownerId, closedAt: null },
  });
  if (activeCount + additionalCount > maxActiveLeads) {
    throw new ActionError(
      `目标销售当前在跟 ${activeCount} 个客户，单人在跟上限为 ${maxActiveLeads} 个，剩余可分配 ${maxActiveLeads - activeCount} 条，本次请求 ${additionalCount} 条`,
    );
  }
}

async function notifyAssignedOwner(
  tx: Prisma.TransactionClient,
  ownerId: string,
  count: number,
) {
  if (count <= 0) return;
  await tx.notification.create({
    data: {
      userId: ownerId,
      type: "TASK_ASSIGNED",
      priority: "HIGH",
      title: "公海客户已分配",
      content: `主管为您分配了 ${count} 个公海客户，请及时完成首次有效跟进。`,
      href: "/crm/leads",
      refType: "CrmPoolAssignment",
    },
  });
}

function quantityWhere(
  filters: QuantityFilters,
): Prisma.SalesLeadWhereInput {
  const enterpriseWhere: Prisma.EnterpriseArchiveWhereInput = {};
  if (filters.region) {
    enterpriseWhere.OR = [
      { province: { contains: filters.region, mode: "insensitive" } },
      { city: { contains: filters.region, mode: "insensitive" } },
      { district: { contains: filters.region, mode: "insensitive" } },
    ];
  }
  if (filters.industry) {
    enterpriseWhere.industry = {
      contains: filters.industry,
      mode: "insensitive",
    };
  }
  if (filters.registrationStatus) {
    enterpriseWhere.registrationStatus = {
      contains: filters.registrationStatus,
      mode: "insensitive",
    };
  }

  return {
    poolStatus: "POOL",
    ownerId: null,
    closedAt: null,
    ...(filters.intentLevel ? { intentLevel: filters.intentLevel } : {}),
    ...(filters.source
      ? {
          source: {
            name: { contains: filters.source, mode: "insensitive" },
          },
        }
      : {}),
    ...(Object.keys(enterpriseWhere).length > 0
      ? {
          client: {
            enterpriseArchive: {
              is: enterpriseWhere,
            },
          },
        }
      : {}),
  };
}

export async function previewPoolQuantityAssignment(
  input: PoolQuantityAssignmentInput,
) {
  await requireCrmSession("crm.pool.assign");
  const data = quantityAssignmentBaseSchema.parse(input);
  await validateTargetOwner(data.ownerId);

  return prisma.$transaction(async (tx) => {
    const rule = await tx.leadPoolRule.findUnique({
      where: { id: "default" },
      select: { maxActiveLeads: true },
    });
    if (!rule) throw new ActionError("公海规则尚未初始化");

    const [matchedCount, activeCount] = await Promise.all([
      tx.salesLead.count({
        where: quantityWhere(data.filters),
      }),
      tx.salesLead.count({
        where: {
          ownerId: data.ownerId,
          closedAt: null,
        },
      }),
    ]);
    const capacity = rule.maxActiveLeads ?? null;
    const remainingCapacity =
      capacity === null ? null : Math.max(0, capacity - activeCount);

    return {
      ok: true as const,
      matchedCount,
      activeCount,
      capacity,
      remainingCapacity,
      assignableCount:
        remainingCapacity === null
          ? matchedCount
          : Math.min(matchedCount, remainingCapacity),
    };
  });
}

export async function assignPoolLeadsByQuantity(
  input: PoolQuantityAssignmentInput & {
    operationId: string;
    reason: string;
  },
) {
  const { session } = await requireCrmSession("crm.pool.assign");
  const data = quantityAssignmentSchema.parse(input);
  await validateTargetOwner(data.ownerId);
  const now = new Date();
  const orderBy: Prisma.SalesLeadOrderByWithRelationInput[] =
    data.sort === "OLDEST"
      ? [
          { poolEnteredAt: "asc" },
          { createdAt: "asc" },
          { id: "asc" },
        ]
      : [
          { poolEnteredAt: "desc" },
          { createdAt: "desc" },
          { id: "desc" },
        ];

  const result = await prisma.$transaction(async (tx) => {
    const operation = await replayOrReserveOperation(tx, {
      operationId: data.operationId,
      actorId: session.user.id,
      action: "lead.assign.quantity",
      targetId: data.ownerId,
      payload: data,
    });
    if (operation.replay) {
      const replay = parseReplayResult(operation.result);
      if (!replay.ownerId || replay.count === undefined) {
        throw new ActionError("操作结果异常，请刷新后重试");
      }
      return { ownerId: replay.ownerId, count: replay.count };
    }

    await tx.$queryRaw`
      SELECT "id"
      FROM "User"
      WHERE "id" = ${data.ownerId}
      FOR UPDATE
    `;
    const { dueAt, maxActiveLeads } = await assignmentPolicy(tx, now);
    await assertOwnerCapacity(
      tx,
      data.ownerId,
      data.quantity,
      maxActiveLeads,
    );

    const leads = await tx.salesLead.findMany({
      where: quantityWhere(data.filters),
      orderBy,
      take: data.quantity,
      select: { id: true, revision: true },
    });
    if (leads.length < data.quantity) {
      throw new ActionError(
        `符合条件且可分配的公海客户仅找到 ${leads.length} 条，少于本次请求的 ${data.quantity} 条`,
      );
    }

    const ids = leads.map((lead) => lead.id);
    const changed = await tx.salesLead.updateMany({
      where: {
        id: { in: ids },
        ownerId: null,
        poolStatus: "POOL",
        closedAt: null,
      },
      data: {
        ownerId: data.ownerId,
        ownerAssignedAt: now,
        firstFollowUpDueAt: dueAt,
        poolStatus: "OWNED",
        poolEnteredAt: null,
        revision: { increment: 1 },
      },
    });
    if (changed.count !== ids.length) {
      throw new ActionError(
        "部分销售机会已被其他人领取或更新，请刷新后重试",
      );
    }

    await tx.salesLeadOwnershipEvent.createMany({
      data: leads.map((lead) => ({
        salesLeadId: lead.id,
        action: "ASSIGN" as const,
        fromOwnerId: null,
        toOwnerId: data.ownerId,
        actorId: session.user.id,
        reason: data.reason,
      })),
    });
    await auditTx(tx, {
      userId: session.user.id,
      action: "CRM_SALES_LEAD_ASSIGN_QUANTITY",
      targetType: "User",
      targetId: data.ownerId,
      detail: {
        ownerId: data.ownerId,
        quantity: data.quantity,
        sort: data.sort,
        filters: data.filters,
        salesLeadIds: ids,
        firstFollowUpDueAt: dueAt.toISOString(),
      },
    });
    await notifyAssignedOwner(tx, data.ownerId, ids.length);
    await finishOperation(tx, session.user.id, data.operationId, {
      id: data.ownerId,
      ownerId: data.ownerId,
      count: ids.length,
    });
    return { ownerId: data.ownerId, count: ids.length };
  });

  revalidatePath("/crm");
  revalidatePath("/crm/pool");
  return { ok: true as const, ...result };
}

export async function assignSalesLead(input: {
  salesLeadId: string;
  ownerId: string;
  reason: string;
  operationId: string;
}) {
  const { session } = await requireCrmSession("crm.pool.assign");
  const data = assignSchema.parse(input);
  await validateTargetOwner(data.ownerId);
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const operation = await replayOrReserveOperation(tx, {
      operationId: data.operationId,
      actorId: session.user.id,
      action: "lead.assign",
      targetId: data.salesLeadId,
      payload: data,
    });
    if (operation.replay) return parseReplayResult(operation.result);

    const lead = await tx.salesLead.findFirst({
      where: { id: data.salesLeadId },
      select: {
        id: true,
        revision: true,
        ownerId: true,
        closedAt: true,
      },
    });
    if (!lead) throw new ActionError("销售机会不存在");
    if (lead.closedAt) throw new ActionError("销售机会已关闭");
    if (lead.ownerId === data.ownerId) {
      throw new ActionError("该销售机会已分配给目标负责人");
    }

    const { dueAt, maxActiveLeads } = await assignmentPolicy(tx, now);
    await assertOwnerCapacity(tx, data.ownerId, 1, maxActiveLeads);
    const changed = await tx.salesLead.updateMany({
      where: { id: data.salesLeadId, revision: lead.revision, closedAt: null },
      data: {
        ownerId: data.ownerId,
        ownerAssignedAt: now,
        firstFollowUpDueAt: dueAt,
        poolStatus: "OWNED",
        poolEnteredAt: null,
        revision: { increment: 1 },
      },
    });
    if (changed.count !== 1) {
      throw new ActionError("销售机会已被其他人更新，请刷新后重试");
    }

    const ownershipAction = lead.ownerId ? "TRANSFER" : "ASSIGN";
    await tx.salesLeadOwnershipEvent.create({
      data: {
        salesLeadId: data.salesLeadId,
        action: ownershipAction,
        fromOwnerId: lead.ownerId,
        toOwnerId: data.ownerId,
        actorId: session.user.id,
        reason: data.reason,
      },
    });
    await auditTx(tx, {
      userId: session.user.id,
      action: "CRM_SALES_LEAD_ASSIGN",
      targetType: "SalesLead",
      targetId: data.salesLeadId,
      detail: {
        ownershipAction,
        fromOwnerId: lead.ownerId,
        toOwnerId: data.ownerId,
        reason: data.reason,
        firstFollowUpDueAt: dueAt.toISOString(),
      },
    });
    await notifyAssignedOwner(tx, data.ownerId, 1);
    await finishOperation(tx, session.user.id, data.operationId, {
      id: data.salesLeadId,
      ownerId: data.ownerId,
    });
    return { id: data.salesLeadId, ownerId: data.ownerId };
  });

  revalidatePath("/crm");
  revalidatePath("/crm/pool");
  revalidatePath(`/crm/leads/${data.salesLeadId}`);
  return { ok: true as const, ...result };
}

export async function bulkAssignSalesLeads(input: {
  salesLeadIds: string[];
  ownerId: string;
  reason: string;
}) {
  const { session } = await requireCrmSession("crm.pool.assign");
  const data = bulkAssignSchema.parse(input);
  await validateTargetOwner(data.ownerId);
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const leads = await tx.salesLead.findMany({
      where: { id: { in: data.salesLeadIds } },
      select: {
        id: true,
        revision: true,
        ownerId: true,
        closedAt: true,
      },
    });
    if (leads.length !== data.salesLeadIds.length) {
      throw new ActionError("部分销售机会不存在");
    }
    for (const lead of leads) {
      if (lead.closedAt) {
        throw new ActionError(`销售机会 ${lead.id} 已关闭`);
      }
      if (lead.ownerId && lead.ownerId !== data.ownerId) {
        throw new ActionError(`销售机会 ${lead.id} 已由其他负责人管理`);
      }
    }

    const { dueAt, maxActiveLeads } = await assignmentPolicy(tx, now);
    const assignableLeads = leads.filter(
      (row) => row.ownerId !== data.ownerId,
    );
    await assertOwnerCapacity(
      tx,
      data.ownerId,
      assignableLeads.length,
      maxActiveLeads,
    );
    let changedCount = 0;
    for (const lead of assignableLeads) {
      const changed = await tx.salesLead.updateMany({
        where: { id: lead.id, revision: lead.revision, closedAt: null },
        data: {
          ownerId: data.ownerId,
          ownerAssignedAt: now,
          firstFollowUpDueAt: dueAt,
          poolStatus: "OWNED",
          poolEnteredAt: null,
          revision: { increment: 1 },
        },
      });
      if (changed.count !== 1) {
        throw new ActionError("销售机会已被其他人更新，请刷新后重试");
      }
      await tx.salesLeadOwnershipEvent.create({
        data: {
          salesLeadId: lead.id,
          action: lead.ownerId ? "TRANSFER" : "ASSIGN",
          fromOwnerId: lead.ownerId,
          toOwnerId: data.ownerId,
          actorId: session.user.id,
          reason: data.reason,
        },
      });
      changedCount += 1;
    }

    await auditTx(tx, {
      userId: session.user.id,
      action: "CRM_SALES_LEAD_ASSIGN_BULK",
      targetType: "SalesLead",
      targetId: data.ownerId,
      detail: {
        salesLeadIds: data.salesLeadIds,
        ownerId: data.ownerId,
        reason: data.reason,
        changedCount,
      },
    });
    await notifyAssignedOwner(tx, data.ownerId, changedCount);
    return { count: changedCount };
  });

  revalidatePath("/crm");
  revalidatePath("/crm/pool");
  return { ok: true as const, ...result };
}

export async function protectSalesLead(input: {
  salesLeadId: string;
  until: Date | string;
  reason: string;
}) {
  const { session } = await requireCrmSession("crm.pool.assign");
  const data = protectSchema.parse(input);
  if (data.until <= new Date()) {
    throw new ActionError("保护截止时间必须晚于当前时间");
  }

  const result = await prisma.$transaction(async (tx) => {
    const lead = await tx.salesLead.findFirst({
      where: { id: data.salesLeadId },
      select: {
        id: true,
        revision: true,
        ownerId: true,
        closedAt: true,
      },
    });
    if (!lead) throw new ActionError("销售机会不存在");
    if (lead.closedAt) throw new ActionError("销售机会已关闭");
    if (!lead.ownerId) throw new ActionError("公海销售机会无需设置保护期");

    const changed = await tx.salesLead.updateMany({
      where: { id: data.salesLeadId, revision: lead.revision, closedAt: null },
      data: {
        protectionUntil: data.until,
        protectionReason: data.reason,
        protectedById: session.user.id,
        revision: { increment: 1 },
      },
    });
    if (changed.count !== 1) {
      throw new ActionError("销售机会已被其他人更新，请刷新后重试");
    }
    await tx.salesLeadOwnershipEvent.create({
      data: {
        salesLeadId: data.salesLeadId,
        action: "PROTECT",
        fromOwnerId: lead.ownerId,
        toOwnerId: lead.ownerId,
        actorId: session.user.id,
        protectedUntil: data.until,
        reason: data.reason,
      },
    });
    await auditTx(tx, {
      userId: session.user.id,
      action: "CRM_SALES_LEAD_PROTECT",
      targetType: "SalesLead",
      targetId: data.salesLeadId,
      detail: {
        ownerId: lead.ownerId,
        until: data.until.toISOString(),
        reason: data.reason,
      },
    });
    return { id: data.salesLeadId };
  });

  revalidatePath("/crm");
  revalidatePath(`/crm/leads/${data.salesLeadId}`);
  return { ok: true as const, ...result };
}

export async function unprotectSalesLead(input: {
  salesLeadId: string;
  reason: string;
}) {
  const { session } = await requireCrmSession("crm.pool.assign");
  const data = unprotectSchema.parse(input);

  const result = await prisma.$transaction(async (tx) => {
    const lead = await tx.salesLead.findFirst({
      where: { id: data.salesLeadId },
      select: {
        id: true,
        revision: true,
        ownerId: true,
        closedAt: true,
      },
    });
    if (!lead) throw new ActionError("销售机会不存在");
    if (lead.closedAt) throw new ActionError("销售机会已关闭");

    const changed = await tx.salesLead.updateMany({
      where: { id: data.salesLeadId, revision: lead.revision, closedAt: null },
      data: {
        protectionUntil: null,
        protectionReason: null,
        protectedById: null,
        revision: { increment: 1 },
      },
    });
    if (changed.count !== 1) {
      throw new ActionError("销售机会已被其他人更新，请刷新后重试");
    }
    await tx.salesLeadOwnershipEvent.create({
      data: {
        salesLeadId: data.salesLeadId,
        action: "UNPROTECT",
        fromOwnerId: lead.ownerId,
        toOwnerId: lead.ownerId,
        actorId: session.user.id,
        reason: data.reason,
      },
    });
    await auditTx(tx, {
      userId: session.user.id,
      action: "CRM_SALES_LEAD_UNPROTECT",
      targetType: "SalesLead",
      targetId: data.salesLeadId,
      detail: { ownerId: lead.ownerId, reason: data.reason },
    });
    return { id: data.salesLeadId };
  });

  revalidatePath("/crm");
  revalidatePath(`/crm/leads/${data.salesLeadId}`);
  return { ok: true as const, ...result };
}

export async function returnSalesLeadToPool(input: {
  salesLeadId: string;
  reason: string;
  operationId: string;
}) {
  const { session } = await requireCrmSession("crm.write");
  const data = returnSchema.parse(input);
  const now = new Date();

  const result = await prisma.$transaction(async (tx) => {
    const operation = await replayOrReserveOperation(tx, {
      operationId: data.operationId,
      actorId: session.user.id,
      action: "lead.return",
      targetId: data.salesLeadId,
      payload: data,
    });
    if (operation.replay) return parseReplayResult(operation.result);

    const lead = await tx.salesLead.findFirst({
      where: { id: data.salesLeadId },
      select: {
        id: true,
        revision: true,
        ownerId: true,
        closedAt: true,
      },
    });
    if (!lead) throw new ActionError("销售机会不存在");
    if (lead.closedAt) throw new ActionError("销售机会已关闭");
    if (lead.ownerId !== session.user.id) {
      throw new ActionError("只能退回本人负责的销售机会");
    }

    await tx.clientFollowUp.updateMany({
      where: { salesLeadId: data.salesLeadId, status: "PENDING" },
      data: { status: "CANCELED" },
    });
    const changed = await tx.salesLead.updateMany({
      where: {
        id: data.salesLeadId,
        revision: lead.revision,
        ownerId: session.user.id,
        closedAt: null,
      },
      data: {
        ownerId: null,
        lastOwnerId: session.user.id,
        poolStatus: "POOL",
        poolEnteredAt: now,
        returnReason: data.reason,
        nextFollowUpAt: null,
        firstFollowUpDueAt: null,
        protectionUntil: null,
        protectionReason: null,
        protectedById: null,
        revision: { increment: 1 },
      },
    });
    if (changed.count !== 1) {
      throw new ActionError("销售机会已被其他人更新，请刷新后重试");
    }
    await tx.salesLeadOwnershipEvent.create({
      data: {
        salesLeadId: data.salesLeadId,
        action: "MANUAL_RETURN",
        fromOwnerId: session.user.id,
        toOwnerId: null,
        actorId: session.user.id,
        reason: data.reason,
      },
    });
    await auditTx(tx, {
      userId: session.user.id,
      action: "CRM_SALES_LEAD_RETURN",
      targetType: "SalesLead",
      targetId: data.salesLeadId,
      detail: { reason: data.reason, previousRevision: lead.revision },
    });
    await finishOperation(tx, session.user.id, data.operationId, {
      id: data.salesLeadId,
    });
    return { id: data.salesLeadId };
  });

  revalidatePath("/crm");
  revalidatePath("/crm/pool");
  revalidatePath(`/crm/leads/${data.salesLeadId}`);
  return { ok: true as const, ...result };
}
