import {
  Prisma,
  type CrmDialTechnicalResult,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { auditTx } from "@/server/audit";
import {
  checkOwnerLeadCapacityTx,
  loadPoolAllocationPolicyTx,
  lockLeadAllocationUserTx,
} from "@/server/crm/pool-limits";
import {
  DEVICE_CALL_SETUP_FAILED_PAUSE_REASON,
  isDialSetupFailureCode,
} from "@/lib/crm/dialer/setup-failure";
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
  phoneRoleSnapshot: true,
  operationId: true,
  dialingAt: true,
  callEndedAt: true,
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
  conflict: "CAPACITY" | "CLOSED" | "OTHER_OWNER" | null;
};

export function isConnectedDialResult(
  result: CrmDialTechnicalResult,
) {
  return result === "CONNECTED";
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
  const followUpAt = new Date(
    input.now.getTime() +
      input.defaultFollowUpDays * 86_400_000,
  );
  let lead = input.command.salesLead;
  let claimed = false;
  if (
    lead.poolStatus === "POOL" &&
    lead.ownerId === null &&
    lead.closedAt === null
  ) {
    await lockLeadAllocationUserTx(
      tx,
      input.command.requestedById,
    );
    const policy = await loadPoolAllocationPolicyTx(tx);
    const capacity = await checkOwnerLeadCapacityTx(tx, {
      ownerId: input.command.requestedById,
      maxActiveLeads: policy.maxActiveLeads,
    });
    if (!capacity.allowed) {
      return {
        claimed: false,
        followUpAt: null,
        conflict: "CAPACITY" as const,
      };
    }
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
    if (changed.count === 1) {
      claimed = true;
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
    }
    lead =
      (await tx.salesLead.findUnique({
        where: { id: input.command.salesLeadId },
        select: {
          id: true,
          revision: true,
          poolStatus: true,
          ownerId: true,
          closedAt: true,
          stage: true,
        },
      })) ?? lead;
  }
  if (
    lead.closedAt !== null ||
    lead.ownerId !== input.command.requestedById
  ) {
    return {
      claimed,
      followUpAt: null as Date | null,
      conflict:
        lead.closedAt !== null
          ? ("CLOSED" as const)
          : ("OTHER_OWNER" as const),
    };
  }

  const linked = await tx.salesLead.updateMany({
    where: {
      id: input.command.salesLeadId,
      ownerId: input.command.requestedById,
      closedAt: null,
    },
    data: {
      nextFollowUpAt: followUpAt,
      lastEffectiveFollowUpAt: input.now,
    },
  });
  if (linked.count !== 1) {
    const current = await tx.salesLead.findUnique({
      where: { id: input.command.salesLeadId },
      select: { closedAt: true, ownerId: true },
    });
    return {
      claimed,
      followUpAt: null,
      conflict:
        current?.closedAt !== null &&
        current?.closedAt !== undefined
          ? ("CLOSED" as const)
          : ("OTHER_OWNER" as const),
    };
  }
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
  const activityOperationId = `dial-connected:${input.command.id}`;
  const activity =
    await tx.clientActivity.findFirst({
      where: {
        salesLeadId: input.command.salesLeadId,
        operationId: activityOperationId,
      },
      select: { id: true },
    });
  if (!activity) {
    await tx.clientActivity.create({
      data: {
        salesLeadId: input.command.salesLeadId,
        clientId: input.command.clientId,
        channel: "PHONE",
        direction: "OUTBOUND",
        outcome: "CONNECTED",
        summary:
          input.command.phoneRoleSnapshot === "DECISION_MAKER"
            ? `已联系负责人号码（尾号 ${input.command.phoneLast4}）`
            : `自动外呼接通（尾号 ${input.command.phoneLast4}）`,
        intentLevel: null,
        occurredAt: input.now,
        nextAction: "电话跟进",
        nextFollowUpAt: followUpAt,
        operationId: activityOperationId,
        createdById: input.command.requestedById,
      },
    });
  }
  if (claimed) {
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
  }
  return {
    claimed,
    followUpAt,
    conflict: null,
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
      businessResult: true,
      endedAt: true,
      reachedDecisionMaker: true,
    },
  });
  if (existing?.endedAt) {
    return {
      attemptId: existing.id,
      technicalResult:
        existing.technicalResult ?? input.technicalResult,
      claimed: false,
      followUpAt: null,
      conflict: null,
    };
  }

  const startedAt = command.dialingAt;
  const maxTrustedEndedAt =
    now.getTime() + 5_000;
  const requestedEndedAt = input.endedAt?.getTime();
  const trustedClientEnd =
    requestedEndedAt !== undefined &&
    requestedEndedAt <= maxTrustedEndedAt &&
    (
      !startedAt ||
      requestedEndedAt >= startedAt.getTime() - 5_000
    )
      ? new Date(requestedEndedAt)
      : null;
  const endedAt =
    trustedClientEnd ?? command.callEndedAt ?? now;
  const completionTimingReliable =
    trustedClientEnd !== null;
  const wallDurationSeconds =
    startedAt && endedAt.getTime() >= startedAt.getTime()
      ? Math.floor((endedAt.getTime() - startedAt.getTime()) / 1_000)
      : 0;
  const requestedDurationSeconds = input.durationSeconds;
  const durationSeconds =
    requestedDurationSeconds !== undefined &&
    requestedDurationSeconds >= 0 &&
    requestedDurationSeconds <= wallDurationSeconds + 5
      ? Math.min(86_400, requestedDurationSeconds)
      : Math.min(86_400, wallDurationSeconds);
  const reachedDecisionMaker =
    Boolean(existing?.reachedDecisionMaker) ||
    (isConnectedDialResult(input.technicalResult) &&
      command.phoneRoleSnapshot === "DECISION_MAKER");
  const attempt = existing
    ? await tx.crmDialAttempt.update({
        where: { id: existing.id },
        data: {
          technicalResult: input.technicalResult,
          startedAt,
          endedAt,
          durationSeconds,
          reachedDecisionMaker,
          eventOperationId: `complete:${command.operationId}`,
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
          startedAt,
          endedAt,
          durationSeconds,
          reachedDecisionMaker,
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

  if (input.technicalResult !== "FAILED") {
    await tx.salesLead.updateMany({
      where: {
        id: command.salesLeadId,
        intentLevel: null,
        closedAt: null,
      },
      data: {
        intentLevel: "D",
        revision: { increment: 1 },
      },
    });
  }

  const claimed = isConnectedDialResult(input.technicalResult)
    ? await claimConnectedLeadTx(tx, {
        command,
        now,
        defaultFollowUpDays: settings.defaultFollowUpDays,
      })
    : { claimed: false, followUpAt: null, conflict: null };

  const pauseForWechat =
    command.session.status === "ACTIVE" &&
    isConnectedDialResult(input.technicalResult) &&
    completionTimingReliable &&
    durationSeconds >= settings.wechatPauseSeconds;
  const pauseForDeviceRecovery =
    command.session.status === "ACTIVE" &&
    input.failureCode === "DEVICE_RECONNECT_TIMEOUT";
  const pauseForCallSetupFailure =
    command.session.status === "ACTIVE" &&
    isDialSetupFailureCode(input.failureCode);
  const endForComplaint =
    existing?.businessResult === "COMPLAINT" &&
    command.session.status !== "ENDED";
  await tx.crmDialSession.update({
    where: { id: command.sessionId },
    data: {
      processedCount: { increment: 1 },
      ...(isConnectedDialResult(input.technicalResult)
        ? { connectedCount: { increment: 1 } }
        : {}),
      lastActivityAt: now,
      currentCommandId: null,
      ...(endForComplaint
        ? {
            status: "ENDED",
            pauseReason: "COMPLAINT",
            endedAt: now,
          }
        : {}),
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
      ...(pauseForDeviceRecovery
        ? {
            status: "PAUSED",
            pauseReason: "DEVICE_OFFLINE",
            pausedAt: now,
          }
        : {}),
      ...(pauseForCallSetupFailure
        ? {
            status: "PAUSED",
            pauseReason:
              DEVICE_CALL_SETUP_FAILED_PAUSE_REASON,
            pausedAt: now,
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
      conflict: claimed.conflict,
    },
  });
  return {
    attemptId: attempt.id,
    technicalResult: input.technicalResult,
    claimed: claimed.claimed,
    followUpAt: claimed.followUpAt,
    conflict: claimed.conflict,
  };
}
