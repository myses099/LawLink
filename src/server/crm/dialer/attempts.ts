import {
  Prisma,
  type CrmDialTechnicalResult,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { auditTx } from "@/server/audit";
import { lockDialClientsTx, lockDialerStateTx } from "./locks";

const completionCommandSelect = {
  id: true,
  sessionId: true,
  requestedById: true,
  clientId: true,
  salesLeadId: true,
  phoneNumberId: true,
  companyKey: true,
  phoneKey: true,
  phoneLast4: true,
  operationId: true,
  session: {
    select: {
      id: true,
      status: true,
    },
  },
  salesLead: {
    select: {
      id: true,
      revision: true,
      poolStatus: true,
      ownerId: true,
      closedAt: true,
      stage: true,
    },
  },
} satisfies Prisma.CrmDialCommandSelect;

type CompletionCommand = Prisma.CrmDialCommandGetPayload<{
  select: typeof completionCommandSelect;
}>;

export type DialCompletionResult = {
  attemptId: string;
  technicalResult: CrmDialTechnicalResult;
  claimed: boolean;
  followUpAt: Date | null;
};

export function isConnectedDialResult(
  result: CrmDialTechnicalResult,
) {
  return result === "CONNECTED";
}

export function isUnansweredDialResult(
  result: CrmDialTechnicalResult,
) {
  return result === "NO_ANSWER" || result === "SHORT_CALL";
}

async function loadCompletionCommandTx(
  tx: Prisma.TransactionClient,
  commandId: string,
) {
  const command = await tx.crmDialCommand.findUnique({
    where: { id: commandId },
    select: completionCommandSelect,
  });
  if (!command) throw new ActionError("外呼指令不存在");
  return command;
}

async function claimConnectedLeadTx(
  tx: Prisma.TransactionClient,
  input: {
    command: CompletionCommand;
    now: Date;
    defaultFollowUpDays: number;
  },
) {
  await lockDialerStateTx(tx);
  await lockDialClientsTx(tx, [input.command.clientId]);
  const lead = input.command.salesLead;
  if (
    lead.poolStatus !== "POOL" ||
    lead.ownerId !== null ||
    lead.closedAt !== null
  ) {
    if (
      lead.ownerId === input.command.requestedById &&
      lead.closedAt === null
    ) {
      return {
        claimed: false,
        followUpAt: null as Date | null,
      };
    }
    throw new ActionError("客户刚刚已被其他销售领取，请刷新后重试");
  }

  const followUpAt = new Date(
    input.now.getTime() +
      input.defaultFollowUpDays * 86_400_000,
  );
  const changed = await tx.salesLead.updateMany({
    where: {
      id: input.command.salesLeadId,
      revision: lead.revision,
      poolStatus: "POOL",
      ownerId: null,
      closedAt: null,
    },
    data: {
      ownerId: input.command.requestedById,
      ownerAssignedAt: input.now,
      poolStatus: "OWNED",
      poolEnteredAt: null,
      nextFollowUpAt: followUpAt,
      lastEffectiveFollowUpAt: input.now,
      revision: { increment: 1 },
      ...(lead.stage === "NEW"
        ? { stage: "CONTACTED" as const }
        : {}),
    },
  });
  if (changed.count !== 1) {
    throw new ActionError("客户刚刚已被其他销售领取，请刷新后重试");
  }

  await tx.salesLeadOwnershipEvent.create({
    data: {
      salesLeadId: input.command.salesLeadId,
      action: "CLAIM",
      fromOwnerId: null,
      toOwnerId: input.command.requestedById,
      actorId: input.command.requestedById,
      reason: "自动外呼接通后归当前销售",
    },
  });
  const followUp = await tx.clientFollowUp.create({
    data: {
      salesLeadId: input.command.salesLeadId,
      assigneeId: input.command.requestedById,
      type: "CALL",
      title: "外呼接通后跟进",
      dueAt: followUpAt,
      priority: 1,
      createdById: input.command.requestedById,
    },
    select: { id: true },
  });
  await tx.clientActivity.create({
    data: {
      salesLeadId: input.command.salesLeadId,
      clientId: input.command.clientId,
      channel: "PHONE",
      direction: "OUTBOUND",
      outcome: "CONNECTED",
      summary: `自动外呼接通（尾号 ${input.command.phoneLast4}）`,
      intentLevel: null,
      occurredAt: input.now,
      nextAction: "电话跟进",
      nextFollowUpAt: followUpAt,
      operationId: `dial-connected:${input.command.id}`,
      createdById: input.command.requestedById,
    },
  });
  await auditTx(tx, {
    userId: input.command.requestedById,
    action: "CRM_DIAL_LEAD_CLAIMED",
    targetType: "SalesLead",
    targetId: input.command.salesLeadId,
    detail: {
      commandId: input.command.id,
      followUpId: followUp.id,
      followUpAt: followUpAt.toISOString(),
    },
  });
  return {
    claimed: true,
    followUpAt,
  };
}

export async function applyDialCompletionTx(
  tx: Prisma.TransactionClient,
  input: {
    commandId: string;
    technicalResult: CrmDialTechnicalResult;
    startedAt?: Date | null;
    endedAt?: Date | null;
    durationSeconds?: number;
    failureCode?: string | null;
    now?: Date;
  },
): Promise<DialCompletionResult> {
  const now = input.now ?? new Date();
  const command = await loadCompletionCommandTx(
    tx,
    input.commandId,
  );
  const existing = await tx.crmDialAttempt.findUnique({
    where: { commandId: command.id },
    select: {
      id: true,
      resultRecordedAt: true,
      technicalResult: true,
    },
  });
  if (existing?.resultRecordedAt) {
    return {
      attemptId: existing.id,
      technicalResult:
        existing.technicalResult ?? input.technicalResult,
      claimed: false,
      followUpAt: null,
    };
  }

  const durationSeconds = Math.max(
    0,
    input.durationSeconds ?? 0,
  );
  const attempt = existing
    ? await tx.crmDialAttempt.update({
        where: { id: existing.id },
        data: {
          technicalResult: input.technicalResult,
          startedAt: input.startedAt ?? null,
          endedAt: input.endedAt ?? input.now ?? now,
          durationSeconds,
          resultRecordedAt: now,
        },
        select: { id: true },
      })
    : await tx.crmDialAttempt.create({
        data: {
          commandId: command.id,
          companyKey: command.companyKey,
          phoneKey: command.phoneKey,
          technicalResult: input.technicalResult,
          startedAt: input.startedAt ?? null,
          endedAt: input.endedAt ?? now,
          durationSeconds,
          operatorId: command.requestedById,
          eventOperationId: `complete:${command.operationId}`,
          resultRecordedAt: now,
        },
        select: { id: true },
      });

  await tx.crmPhoneNumber.update({
    where: { id: command.phoneNumberId },
    data: {
      lastAttemptAt: now,
      ...(isConnectedDialResult(input.technicalResult)
        ? { lastConnectedAt: now }
        : {}),
    },
  });

  const settings = await tx.crmDialSettings.findUnique({
    where: { id: "default" },
    select: {
      defaultFollowUpDays: true,
      wechatPauseSeconds: true,
    },
  });
  if (!settings) {
    throw new ActionError("外呼规则尚未初始化");
  }

  const claimed = isConnectedDialResult(input.technicalResult)
    ? await claimConnectedLeadTx(tx, {
        command,
        now,
        defaultFollowUpDays: settings.defaultFollowUpDays,
      })
    : { claimed: false, followUpAt: null };

  const pauseForWechat =
    durationSeconds >= settings.wechatPauseSeconds;
  await tx.crmDialSession.update({
    where: { id: command.sessionId },
    data: {
      processedCount: { increment: 1 },
      ...(isConnectedDialResult(input.technicalResult)
        ? { connectedCount: { increment: 1 } }
        : {}),
      lastActivityAt: now,
      ...(pauseForWechat
        ? {
            status: "PAUSED_WECHAT",
            pauseReason: "CALL_REACHED_60_SECONDS",
            pausedAt: now,
            ...(command.session.status !== "PAUSED_WECHAT"
              ? { wechatCount: { increment: 1 } }
              : {}),
          }
        : {}),
    },
  });
  await auditTx(tx, {
    userId: command.requestedById,
    action: "CRM_DIAL_COMMAND_COMPLETED",
    targetType: "CrmDialCommand",
    targetId: command.id,
    detail: {
      technicalResult: input.technicalResult,
      durationSeconds,
      failureCode: input.failureCode ?? null,
      attemptId: attempt.id,
    },
  });
  return {
    attemptId: attempt.id,
    technicalResult: input.technicalResult,
    claimed: claimed.claimed,
    followUpAt: claimed.followUpAt,
  };
}
