import {
  Prisma,
  type CrmDialBusinessResult,
  type CrmDialSessionStatus,
  type PrismaClient,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { auditTx } from "@/server/audit";
import { syncPermanentDialBlocks } from "./blocks";
import {
  dialBlockLockKey,
  lockDialBlocksTx,
  lockDialerStateTx,
} from "./locks";

export type DialBusinessResultEffect =
  | { kind: "NONE" }
  | { kind: "TEMPORARY_COMPANY"; days: number }
  | { kind: "PERMANENT_COMPANY" };

export function dialBusinessResultEffect(
  result: CrmDialBusinessResult,
  settings: {
    wechatBlockDays: number;
    refusalBlockDays: number;
  },
): DialBusinessResultEffect {
  if (result === "WECHAT_ADDED") {
    return {
      kind: "TEMPORARY_COMPANY",
      days: settings.wechatBlockDays,
    };
  }
  if (result === "EXPLICIT_REFUSAL") {
    return {
      kind: "TEMPORARY_COMPANY",
      days: settings.refusalBlockDays,
    };
  }
  if (result === "COMPLAINT") {
    return {
      kind: "PERMANENT_COMPANY",
    };
  }
  return { kind: "NONE" };
}

async function upsertTemporaryCompanyBlockTx(
  tx: Prisma.TransactionClient,
  input: {
    companyKey: string;
    reason: "WECHAT_ADDED" | "EXPLICIT_REFUSAL";
    days: number;
    now: Date;
    actorId: string;
    sourceId: string;
  },
) {
  if (
    !Number.isSafeInteger(input.days) ||
    input.days < 1 ||
    input.days > 3_650
  ) {
    throw new ActionError("外呼停呼天数无效");
  }
  await lockDialBlocksTx(tx, [
    dialBlockLockKey({
      scope: "COMPANY",
      scopeKey: input.companyKey,
      reason: input.reason,
    }),
  ]);
  const block = await tx.crmDialBlock.findUnique({
    where: {
      scope_scopeKey_reason: {
        scope: "COMPANY",
        scopeKey: input.companyKey,
        reason: input.reason,
      },
    },
    select: {
      id: true,
      type: true,
      expiresAt: true,
      clearedAt: true,
    },
  });
  const expiresAt = new Date(
    input.now.getTime() + input.days * 86_400_000,
  );
  if (block?.type === "PERMANENT" && !block.clearedAt) {
    return block.id;
  }
  if (block) {
    await tx.crmDialBlock.update({
      where: { id: block.id },
      data: {
        type: "TEMPORARY",
        effectiveFrom: input.now,
        expiresAt:
          block.type === "TEMPORARY" &&
          block.expiresAt &&
          block.expiresAt.getTime() > expiresAt.getTime()
            ? block.expiresAt
            : expiresAt,
        sourceType: "CrmDialAttempt",
        sourceId: input.sourceId,
        createdById: input.actorId,
        clearedAt: null,
        clearedById: null,
        clearReason: null,
      },
      select: { id: true },
    });
    return block.id;
  }
  const created = await tx.crmDialBlock.create({
    data: {
      scope: "COMPANY",
      scopeKey: input.companyKey,
      type: "TEMPORARY",
      reason: input.reason,
      effectiveFrom: input.now,
      expiresAt,
      sourceType: "CrmDialAttempt",
      sourceId: input.sourceId,
      createdById: input.actorId,
    },
    select: { id: true },
  });
  return created.id;
}

export async function markDialSessionWechatPausedTx(
  tx: Prisma.TransactionClient,
  input: {
    commandId: string;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  const command = await tx.crmDialCommand.findUnique({
    where: { id: input.commandId },
    select: {
      id: true,
      requestedById: true,
      sessionId: true,
      phoneNumberId: true,
      companyKey: true,
      phoneKey: true,
      operationId: true,
      dialingAt: true,
      session: { select: { status: true } },
    },
  });
  if (!command) throw new ActionError("外呼指令不存在");
  if (command.session.status !== "ACTIVE") {
    return { changed: false, sessionId: command.sessionId };
  }
  const startedAt = command.dialingAt ?? now;
  const durationSeconds = Math.max(
    0,
    Math.floor((now.getTime() - startedAt.getTime()) / 1_000),
  );
  const attempt = await tx.crmDialAttempt.findUnique({
    where: { commandId: command.id },
    select: {
      id: true,
      technicalResult: true,
      durationSeconds: true,
      endedAt: true,
    },
  });
  if (!attempt) {
    await tx.crmDialAttempt.create({
      data: {
        commandId: command.id,
        companyKey: command.companyKey,
        phoneKey: command.phoneKey,
        technicalResult: "CONNECTED",
        startedAt,
        endedAt: null,
        durationSeconds,
        operatorId: command.requestedById,
        eventOperationId: `wechat-pause:${command.operationId}`,
        resultRecordedAt: null,
      },
      select: { id: true },
    });
  } else if (!attempt.endedAt) {
    await tx.crmDialAttempt.update({
      where: { id: attempt.id },
      data: {
        technicalResult:
          attempt.technicalResult ?? "CONNECTED",
        startedAt,
        durationSeconds: Math.max(
          attempt.durationSeconds,
          durationSeconds,
        ),
      },
      select: { id: true },
    });
  }
  await tx.crmDialSession.update({
    where: { id: command.sessionId },
    data: {
      status: "PAUSED_WECHAT",
      pauseReason: "CALL_REACHED_60_SECONDS",
      pausedAt: now,
      lastActivityAt: now,
      wechatCount: { increment: 1 },
    },
  });
  await auditTx(tx, {
    userId: command.requestedById,
    action: "CRM_DIAL_SESSION_PAUSED_WECHAT",
    targetType: "CrmDialSession",
    targetId: command.sessionId,
    detail: { commandId: command.id },
  });
  return { changed: true, sessionId: command.sessionId };
}

export async function recordDialBusinessResultTx(
  tx: Prisma.TransactionClient,
  input: {
    actorId: string;
    commandId: string;
    result: CrmDialBusinessResult;
    reachedDecisionMaker?: boolean;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  await lockDialerStateTx(tx);
  const command = await tx.crmDialCommand.findUnique({
    where: { id: input.commandId },
    select: {
      id: true,
      requestedById: true,
      sessionId: true,
      clientId: true,
      companyKey: true,
      status: true,
      phoneNumber: {
        select: { normalizedPhone: true },
      },
      session: { select: { status: true } },
      attempt: {
        select: {
          id: true,
          technicalResult: true,
          businessResult: true,
          resultRecordedAt: true,
          reachedDecisionMaker: true,
        },
      },
    },
  });
  if (!command) throw new ActionError("外呼指令不存在");
  if (command.requestedById !== input.actorId) {
    throw new ActionError("无权标记其他销售的通话结果");
  }
  if (!command.attempt) {
    throw new ActionError("通话尚未完成，暂时不能标记结果");
  }
  if (command.attempt.businessResult === input.result) {
    return {
      changed: false,
      attemptId: command.attempt.id,
      blockId: null as string | null,
      sessionStatus: command.session.status,
    };
  }
  if (command.attempt.businessResult) {
    throw new ActionError("该通话已经标记过业务结果");
  }
  if (command.attempt.technicalResult !== "CONNECTED") {
    throw new ActionError("仅已接通的通话可以标记业务结果");
  }
  if (command.session.status === "ENDED") {
    throw new ActionError("外呼会话已结束，不能再补记业务结果");
  }

  const settings = await tx.crmDialSettings.findUnique({
    where: { id: "default" },
    select: {
      wechatBlockDays: true,
      refusalBlockDays: true,
    },
  });
  if (!settings) throw new ActionError("外呼规则尚未初始化");
  const effect = dialBusinessResultEffect(input.result, settings);

  await tx.crmDialAttempt.update({
    where: { id: command.attempt.id },
    data: {
      businessResult: input.result,
      ...(input.reachedDecisionMaker === undefined
        ? {}
        : {
            reachedDecisionMaker:
              input.reachedDecisionMaker,
          }),
      resultRecordedAt: now,
    },
  });

  let blockId: string | null = null;
  let sessionStatus: CrmDialSessionStatus =
    command.session.status;
  if (effect.kind === "TEMPORARY_COMPANY") {
    blockId = await upsertTemporaryCompanyBlockTx(tx, {
      companyKey: command.companyKey,
      reason: input.result as
        | "WECHAT_ADDED"
        | "EXPLICIT_REFUSAL",
      days: effect.days,
      now,
      actorId: input.actorId,
      sourceId: command.attempt.id,
    });
    await tx.crmDialSession.update({
      where: { id: command.sessionId },
      data: {
        status: "PAUSED_WECHAT",
        pauseReason: input.result,
        pausedAt: now,
        lastActivityAt: now,
      },
    });
    sessionStatus = "PAUSED_WECHAT";
  } else if (effect.kind === "PERMANENT_COMPANY") {
    const permanent = await syncPermanentDialBlocks(tx, {
      clientIds: [command.clientId],
      phoneValues: [command.phoneNumber.normalizedPhone],
      reason: "COMPLAINT",
      sourceType: "CrmDialAttempt",
      sourceId: command.attempt.id,
      createdById: input.actorId,
    });
    blockId =
      permanent.companyKeys[0] ?? permanent.phoneKeys[0] ?? null;
    if (command.status === "COMPLETED") {
      await tx.crmDialSession.update({
        where: { id: command.sessionId },
        data: {
          status: "ENDED",
          pauseReason: "COMPLAINT",
          endedAt: now,
          lastActivityAt: now,
          currentCommandId: null,
        },
      });
      await tx.crmDialCommand.updateMany({
        where: {
          sessionId: command.sessionId,
          status: "PENDING",
        },
        data: { status: "CANCELED" },
      });
      await tx.crmCompanyLease.deleteMany({
        where: { sessionId: command.sessionId },
      });
      sessionStatus = "ENDED";
    } else {
      await tx.crmDialSession.update({
        where: { id: command.sessionId },
        data: {
          status: "PAUSED",
          pauseReason: "COMPLAINT",
          pausedAt: now,
          lastActivityAt: now,
        },
      });
      sessionStatus = "PAUSED";
    }
  } else if (command.session.status === "PAUSED_WECHAT") {
    await tx.crmDialSession.update({
      where: { id: command.sessionId },
      data: {
        status: "PAUSED",
        pauseReason: input.result,
        pausedAt: now,
        lastActivityAt: now,
      },
    });
    sessionStatus = "PAUSED";
  }

  await auditTx(tx, {
    userId: input.actorId,
    action: "CRM_DIAL_BUSINESS_RESULT",
    targetType: "CrmDialAttempt",
    targetId: command.attempt.id,
    detail: {
      commandId: command.id,
      result: input.result,
      blockId,
      reachedDecisionMaker:
        input.reachedDecisionMaker ??
        command.attempt.reachedDecisionMaker,
    },
  });
  return {
    changed: true,
    attemptId: command.attempt.id,
    blockId,
    sessionStatus,
  };
}

export async function recordDialBusinessResult(
  prisma: PrismaClient,
  input: {
    actorId: string;
    commandId: string;
    result: CrmDialBusinessResult;
    reachedDecisionMaker?: boolean;
    now?: Date;
  },
) {
  return prisma.$transaction(
    (tx) => recordDialBusinessResultTx(tx, input),
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 20_000,
    },
  );
}

export async function markDialAttemptDecisionMaker(
  prisma: PrismaClient,
  input: {
    actorId: string;
    commandId: string;
  },
) {
  return prisma.$transaction(
    async (tx) => {
      await lockDialerStateTx(tx);
      const command = await tx.crmDialCommand.findUnique({
        where: { id: input.commandId },
        select: {
          id: true,
          requestedById: true,
          phoneNumberId: true,
          session: { select: { status: true } },
          attempt: {
            select: {
              id: true,
              technicalResult: true,
              reachedDecisionMaker: true,
            },
          },
        },
      });
      if (!command) throw new ActionError("外呼指令不存在");
      if (command.requestedById !== input.actorId) {
        throw new ActionError("无权标记其他销售的通话结果");
      }
      if (command.session.status === "ENDED") {
        throw new ActionError("外呼会话已结束，不能再补记通话结果");
      }
      if (command.attempt?.technicalResult !== "CONNECTED") {
        throw new ActionError("仅已接通的通话可标记为负责人号码");
      }
      if (command.attempt.reachedDecisionMaker) {
        return {
          changed: false,
          attemptId: command.attempt.id,
        };
      }
      await tx.crmDialAttempt.update({
        where: { id: command.attempt.id },
        data: {
          reachedDecisionMaker: true,
        },
      });
      await tx.crmPhoneNumber.update({
        where: { id: command.phoneNumberId },
        data: {
          role: "DECISION_MAKER",
          sourceConfidence: 95,
        },
      });
      await auditTx(tx, {
        userId: input.actorId,
        action: "CRM_DIAL_DECISION_MAKER",
        targetType: "CrmDialAttempt",
        targetId: command.attempt.id,
        detail: { commandId: command.id },
      });
      return {
        changed: true,
        attemptId: command.attempt.id,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
    },
  );
}
