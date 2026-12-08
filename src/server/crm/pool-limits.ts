import type { Prisma } from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { shDayKey } from "@/lib/ui/sh-time";

const DAY_MS = 86_400_000;

export type PoolAllocationPolicy = {
  version: number;
  firstFollowUpHours: number;
  maxActiveLeads: number | null;
  dailySelfClaimLimit: number | null;
  claimCooldownHours: number;
  maxFutureFollowUpDays: number;
};

export async function loadPoolAllocationPolicyTx(
  tx: Prisma.TransactionClient,
): Promise<PoolAllocationPolicy> {
  const rule = await tx.leadPoolRule.findUnique({
    where: { id: "default" },
    select: {
      version: true,
      firstFollowUpHours: true,
      maxActiveLeads: true,
      dailySelfClaimLimit: true,
      claimCooldownHours: true,
      maxFutureFollowUpDays: true,
    },
  });
  if (!rule) throw new ActionError("公海规则尚未初始化");
  return rule;
}

export async function lockLeadAllocationUserTx(
  tx: Prisma.TransactionClient,
  userId: string,
) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "User"
    WHERE "id" = ${userId}
    FOR UPDATE
  `;
  if (rows.length !== 1) throw new ActionError("领取人不存在");
}

export async function checkOwnerLeadCapacityTx(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    maxActiveLeads: number | null;
    additionalCount?: number;
  },
) {
  const additionalCount = input.additionalCount ?? 1;
  if (input.maxActiveLeads === null || additionalCount <= 0) {
    return { allowed: true, activeCount: 0 };
  }
  const activeCount = await tx.salesLead.count({
    where: { ownerId: input.ownerId, closedAt: null },
  });
  return {
    allowed:
      activeCount + additionalCount <= input.maxActiveLeads,
    activeCount,
  };
}

export async function assertOwnerLeadCapacityTx(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    maxActiveLeads: number | null;
    additionalCount?: number;
  },
) {
  const capacity = await checkOwnerLeadCapacityTx(tx, input);
  if (!capacity.allowed && input.maxActiveLeads !== null) {
    throw new ActionError(
      `当前在跟 ${capacity.activeCount} 个客户，单人在跟上限为 ${input.maxActiveLeads} 个，剩余可领取 ${Math.max(0, input.maxActiveLeads - capacity.activeCount)} 条`,
    );
  }
}

export async function assertSelfClaimAllowedTx(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    salesLeadId: string;
    lastOwnerId: string | null;
    policy: PoolAllocationPolicy;
    now: Date;
  },
) {
  if (input.policy.dailySelfClaimLimit !== null) {
    const todayStart = new Date(
      `${shDayKey(input.now)}T00:00:00+08:00`,
    );
    const claimedToday =
      await tx.salesLeadOwnershipEvent.count({
        where: {
          action: "CLAIM",
          toOwnerId: input.userId,
          reason: "自行领取公海客户",
          createdAt: { gte: todayStart },
        },
      });
    if (claimedToday >= input.policy.dailySelfClaimLimit) {
      throw new ActionError(
        `今日已自行领取 ${claimedToday} 个客户，每日上限为 ${input.policy.dailySelfClaimLimit} 个`,
      );
    }
  }

  if (
    input.lastOwnerId !== input.userId ||
    input.policy.claimCooldownHours <= 0
  ) {
    return;
  }
  const cooldownStart = new Date(
    input.now.getTime() -
      input.policy.claimCooldownHours * 3_600_000,
  );
  const recentReturn =
    await tx.salesLeadOwnershipEvent.findFirst({
      where: {
        salesLeadId: input.salesLeadId,
        action: { in: ["RECLAIM", "MANUAL_RETURN"] },
        fromOwnerId: input.userId,
        createdAt: { gt: cooldownStart },
      },
      select: { id: true },
    });
  if (recentReturn) {
    throw new ActionError(
      `该客户由你释放未满 ${input.policy.claimCooldownHours} 小时，暂不能再次领取`,
    );
  }
}

export async function assertFutureFollowUpWithinPolicyTx(
  tx: Prisma.TransactionClient,
  input: {
    dueAt: Date | null | undefined;
    now: Date;
  },
) {
  if (!input.dueAt) return;
  const rule = await tx.leadPoolRule.findUnique({
    where: { id: "default" },
    select: { maxFutureFollowUpDays: true },
  });
  if (!rule) throw new ActionError("公海规则尚未初始化");
  const latest = new Date(
    input.now.getTime() + rule.maxFutureFollowUpDays * DAY_MS,
  );
  if (input.dueAt.getTime() > latest.getTime()) {
    throw new ActionError(
      `未来跟进时间最多可安排 ${rule.maxFutureFollowUpDays} 天，请调整后再保存`,
    );
  }
}
