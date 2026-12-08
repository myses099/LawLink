import {
  Prisma,
  type CrmDialSessionStatus,
  type PrismaClient,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { crmScopeFor, validGrants, type RoleUser } from "@/lib/roles/catalog";
import { auditTx } from "@/server/audit";
import type { DialerDatabase } from "./database";
import {
  hashDialDeviceToken,
  isDeviceOnline,
} from "./devices";
import {
  DialerApiError,
  invalidDeviceError,
} from "./errors";
import { lockDialerStateTx } from "./locks";

export type DialSessionAction = "PAUSE" | "RESUME" | "END";
export type DeviceDialSessionAction = "pause" | "resume";
export const DIAL_SESSION_END_RECOVERY_MS = 2 * 60_000;

export function recoveredDialDurationSeconds(
  recordedDurationSeconds: number | null | undefined,
) {
  return Math.min(
    86_400,
    Math.max(0, recordedDurationSeconds ?? 0),
  );
}

export type DialSessionDto = {
  id: string;
  deviceId: string;
  status: CrmDialSessionStatus;
  pauseReason: string | null;
  currentCommandId: string | null;
  processedCount: number;
  connectedCount: number;
  wechatCount: number;
  startedAt: Date;
  pausedAt: Date | null;
  endedAt: Date | null;
  lastActivityAt: Date;
};

const sessionSelect = {
  id: true,
  deviceId: true,
  status: true,
  pauseReason: true,
  currentCommandId: true,
  processedCount: true,
  connectedCount: true,
  wechatCount: true,
  startedAt: true,
  pausedAt: true,
  endedAt: true,
  lastActivityAt: true,
} satisfies Prisma.CrmDialSessionSelect;

type SessionRow = Prisma.CrmDialSessionGetPayload<{
  select: typeof sessionSelect;
}>;

const actorSelect = {
  id: true,
  active: true,
  role: true,
  managerAuthorized: true,
  roleDefinition: {
    select: {
      active: true,
      permissions: {
        select: {
          permissionKey: true,
          scope: true,
        },
      },
    },
  },
} satisfies Prisma.UserSelect;

type DialActor = Prisma.UserGetPayload<{
  select: typeof actorSelect;
}>;

function roleUser(actor: DialActor): RoleUser {
  return {
    role: actor.role,
    managerAuthorized: actor.managerAuthorized,
    rolePermissions:
      actor.role === "CUSTOM"
        ? validGrants(
            actor.roleDefinition?.active
              ? actor.roleDefinition.permissions
              : [],
          )
        : undefined,
  };
}

export function hasDialSessionAccess(
  actor: DialActor,
  permission: "crm.read" | "crm.write",
) {
  if (!actor.active) return false;
  if (actor.role === "CUSTOM" && !actor.roleDefinition?.active) {
    return false;
  }
  return Boolean(crmScopeFor(roleUser(actor), permission));
}

const sessionDeviceActorSelect = {
  id: true,
  userId: true,
  revokedAt: true,
  user: {
    select: actorSelect,
  },
} satisfies Prisma.CrmDialDeviceSelect;

const deviceSessionSummarySelect = {
  status: true,
  pauseReason: true,
  currentCommandId: true,
} satisfies Prisma.CrmDialSessionSelect;

type DeviceSessionSummaryRow =
  Prisma.CrmDialSessionGetPayload<{
    select: typeof deviceSessionSummarySelect;
  }>;

export type DeviceDialSessionSummary = {
  status: CrmDialSessionStatus;
  pauseReason: string | null;
  currentCommandId: string | null;
};

function toDeviceSessionSummary(
  row: DeviceSessionSummaryRow,
): DeviceDialSessionSummary {
  return {
    status: row.status,
    pauseReason: row.pauseReason,
    currentCommandId: row.currentCommandId,
  };
}

export async function resolveAuthenticatedDialSessionActor(
  db: DialerDatabase,
  token: string,
) {
  const normalizedToken = token.trim();
  if (!normalizedToken) throw invalidDeviceError();
  const device = await db.crmDialDevice.findUnique({
    where: {
      tokenHash: hashDialDeviceToken(normalizedToken),
    },
    select: sessionDeviceActorSelect,
  });
  if (
    !device ||
    device.revokedAt !== null ||
    !hasDialSessionAccess(device.user, "crm.read") ||
    !hasDialSessionAccess(device.user, "crm.write")
  ) {
    throw invalidDeviceError();
  }
  return {
    deviceId: device.id,
    userId: device.userId,
  };
}

export async function getDeviceDialSessionStatus(
  db: DialerDatabase,
  input: {
    token: string;
  },
) {
  const actor = await resolveAuthenticatedDialSessionActor(
    db,
    input.token,
  );
  const session = await db.crmDialSession.findFirst({
    where: {
      startedById: actor.userId,
    },
    orderBy: [{ startedAt: "desc" }, { id: "asc" }],
    select: deviceSessionSummarySelect,
  });
  return {
    session: session ? toDeviceSessionSummary(session) : null,
  };
}

async function loadAuthorizedActorTx(
  tx: Prisma.TransactionClient,
  actorId: string,
) {
  const actor = await tx.user.findUnique({
    where: { id: actorId },
    select: actorSelect,
  });
  if (
    !actor ||
    !hasDialSessionAccess(actor, "crm.read") ||
    !hasDialSessionAccess(actor, "crm.write")
  ) {
    throw new ActionError("当前账号无客户外呼权限");
  }
  return actor;
}

export function transitionDialSessionStatus(
  current: CrmDialSessionStatus,
  action: DialSessionAction,
): CrmDialSessionStatus {
  if (action === "PAUSE") {
    if (current === "ACTIVE") return "PAUSED";
    if (current === "PAUSED" || current === "PAUSED_WECHAT") {
      return current;
    }
  }
  if (action === "RESUME") {
    if (current === "ACTIVE") return current;
    if (current === "PAUSED" || current === "PAUSED_WECHAT") {
      return "ACTIVE";
    }
  }
  if (action === "END") {
    return "ENDED";
  }
  throw new ActionError("外呼会话状态不允许此操作");
}

function toDto(row: SessionRow): DialSessionDto {
  return {
    id: row.id,
    deviceId: row.deviceId,
    status: row.status,
    pauseReason: row.pauseReason,
    currentCommandId: row.currentCommandId,
    processedCount: row.processedCount,
    connectedCount: row.connectedCount,
    wechatCount: row.wechatCount,
    startedAt: row.startedAt,
    pausedAt: row.pausedAt,
    endedAt: row.endedAt,
    lastActivityAt: row.lastActivityAt,
  };
}

async function loadSessionForActorTx(
  tx: Prisma.TransactionClient,
  input: {
    sessionId: string;
    actorId: string;
  },
) {
  const locked = await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`
      SELECT "id"
      FROM "CrmDialSession"
      WHERE "id" = ${input.sessionId}
      FOR UPDATE
    `,
  );
  if (locked.length === 0) throw new ActionError("外呼会话不存在");
  const row = await tx.crmDialSession.findUnique({
    where: { id: input.sessionId },
    select: sessionSelect,
  });
  if (!row) throw new ActionError("外呼会话不存在");
  if (row.deviceId) {
    const owner = await tx.crmDialDevice.findUnique({
      where: { id: row.deviceId },
      select: { userId: true },
    });
    if (owner?.userId !== input.actorId) {
      throw new ActionError("无权操作其他销售的外呼会话");
    }
  }
  return row;
}

export async function startDialSessionTx(
  tx: Prisma.TransactionClient,
  input: {
    actorId: string;
    deviceId: string;
    now?: Date;
    requireOnline?: boolean;
  },
) {
  const now = input.now ?? new Date();
  await lockDialerStateTx(tx);
  await loadAuthorizedActorTx(tx, input.actorId);
  const device = await tx.crmDialDevice.findUnique({
    where: { id: input.deviceId },
    select: {
      id: true,
      userId: true,
      revokedAt: true,
      lastHeartbeatAt: true,
    },
  });
  if (!device || device.userId !== input.actorId) {
    throw new ActionError("外呼设备不存在或不属于当前账号");
  }
  if (device.revokedAt) {
    throw new ActionError("外呼设备已撤销");
  }
  if (
    input.requireOnline !== false &&
    !isDeviceOnline(device.lastHeartbeatAt, now)
  ) {
    throw new ActionError("外呼手机当前离线，请让手机保持联网后重试");
  }

  const current = await tx.crmDialSession.findFirst({
    where: {
      startedById: input.actorId,
      endedAt: null,
      status: { in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"] },
    },
    orderBy: [{ startedAt: "desc" }, { id: "asc" }],
    select: sessionSelect,
  });
  if (current) {
    if (current.deviceId === device.id && current.status === "ACTIVE") {
      return toDto(current);
    }
    if (current.deviceId !== device.id) {
      throw new ActionError("已有未结束的外呼会话，请先在原设备继续或结束");
    }
    throw new ActionError("已有暂停中的外呼会话，请选择继续或结束");
  }

  const created = await tx.crmDialSession.create({
    data: {
      startedById: input.actorId,
      deviceId: device.id,
      status: "ACTIVE",
      startedAt: now,
      lastActivityAt: now,
    },
    select: sessionSelect,
  });
  await auditTx(tx, {
    userId: input.actorId,
    action: "CRM_DIAL_SESSION_START",
    targetType: "CrmDialSession",
    targetId: created.id,
    detail: { deviceId: device.id },
  });
  return toDto(created);
}

export async function changeDialSessionTx(
  tx: Prisma.TransactionClient,
  input: {
    actorId: string;
    sessionId: string;
    action: DialSessionAction;
    pauseReason?: string | null;
    now?: Date;
    lockGlobalState?: boolean;
  },
) {
  const now = input.now ?? new Date();
  if (input.lockGlobalState !== false) {
    await lockDialerStateTx(tx);
  }
  await loadAuthorizedActorTx(tx, input.actorId);
  const current = await loadSessionForActorTx(tx, input);
  if (input.action === "RESUME") {
    const activeCommand = await tx.crmDialCommand.findFirst({
      where: {
        sessionId: current.id,
        status: {
          in: ["RECEIVED", "DIALING", "CALL_ENDED"],
        },
      },
      select: { id: true },
    });
    if (activeCommand) {
      throw new ActionError("当前通话尚未结束，不能继续下一条外呼");
    }
    const device = await tx.crmDialDevice.findUnique({
      where: { id: current.deviceId },
      select: {
        revokedAt: true,
        lastHeartbeatAt: true,
      },
    });
    if (
      !device ||
      device.revokedAt ||
      !isDeviceOnline(device.lastHeartbeatAt, now)
    ) {
      throw new ActionError("外呼手机当前离线，暂时不能继续");
    }
  }
  if (input.action === "END" && current.status !== "ENDED") {
    const activeCommand = await tx.crmDialCommand.findFirst({
      where: {
        sessionId: current.id,
        status: {
          in: ["RECEIVED", "DIALING", "CALL_ENDED"],
        },
      },
      select: {
        id: true,
        status: true,
        operationId: true,
        companyKey: true,
        phoneKey: true,
        phoneNumberId: true,
        salesLeadId: true,
        dialingAt: true,
        callEndedAt: true,
        failureCode: true,
        attempt: {
          select: {
            id: true,
            technicalResult: true,
            businessResult: true,
            endedAt: true,
            durationSeconds: true,
            resultRecordedAt: true,
            reachedDecisionMaker: true,
          },
        },
      },
    });
    if (activeCommand) {
      const device = await tx.crmDialDevice.findUnique({
        where: { id: current.deviceId },
        select: {
          revokedAt: true,
          lastHeartbeatAt: true,
        },
      });
      const deviceOffline =
        !device ||
        device.revokedAt !== null ||
        !isDeviceOnline(device.lastHeartbeatAt, now);
      const commandAgeMs = activeCommand.dialingAt
        ? now.getTime() - activeCommand.dialingAt.getTime()
        : Number.POSITIVE_INFINITY;
      const hasBusinessResult = Boolean(
        activeCommand.attempt?.businessResult,
      );
      const canRecover =
        deviceOffline ||
        hasBusinessResult ||
        commandAgeMs >= DIAL_SESSION_END_RECOVERY_MS;
      if (!canRecover) {
        throw new ActionError(
          "当前通话尚未结束，请先完成通话结果再结束外呼会话",
        );
      }

      const technicalResult =
        activeCommand.attempt?.technicalResult ?? "UNKNOWN";
      const endedAt =
        activeCommand.attempt?.resultRecordedAt ??
        activeCommand.callEndedAt ??
        now;
      const durationSeconds = recoveredDialDurationSeconds(
        activeCommand.attempt?.durationSeconds,
      );
      await tx.crmDialCommand.update({
        where: { id: activeCommand.id },
        data: {
          status: "COMPLETED",
          completedAt: now,
          callEndedAt: activeCommand.callEndedAt ?? endedAt,
          failureCode:
            activeCommand.failureCode ??
            (technicalResult === "UNKNOWN"
              ? "SESSION_END_RECOVERED"
              : null),
        },
      });
      if (activeCommand.attempt) {
        await tx.crmDialAttempt.update({
          where: { id: activeCommand.attempt.id },
          data: {
            technicalResult,
            endedAt,
            durationSeconds,
            resultRecordedAt:
              activeCommand.attempt.resultRecordedAt ?? now,
          },
        });
      } else {
        await tx.crmDialAttempt.create({
          data: {
            commandId: activeCommand.id,
            companyKey: activeCommand.companyKey,
            phoneKey: activeCommand.phoneKey,
            technicalResult,
            startedAt: activeCommand.dialingAt,
            endedAt,
            durationSeconds,
            operatorId: input.actorId,
            eventOperationId: `session-end:${activeCommand.operationId}`,
            resultRecordedAt: now,
          },
        });
      }
      await tx.crmPhoneNumber.update({
        where: { id: activeCommand.phoneNumberId },
        data: {
          lastAttemptAt: now,
          ...(technicalResult === "CONNECTED"
            ? { lastConnectedAt: now }
            : {}),
        },
      });
      if (technicalResult !== "FAILED") {
        await tx.salesLead.updateMany({
          where: {
            id: activeCommand.salesLeadId,
            intentLevel: null,
            closedAt: null,
          },
          data: {
            intentLevel: "D",
            revision: { increment: 1 },
          },
        });
      }
      await tx.crmCompanyLease.deleteMany({
        where: { commandId: activeCommand.id },
      });
      await auditTx(tx, {
        userId: input.actorId,
        action: "CRM_DIAL_COMMAND_COMPLETED",
        targetType: "CrmDialCommand",
        targetId: activeCommand.id,
        detail: {
          technicalResult,
          durationSeconds,
          failureCode: "SESSION_END_RECOVERED",
          reason: deviceOffline
            ? "DEVICE_OFFLINE"
            : hasBusinessResult
              ? "BUSINESS_RESULT_RECORDED"
              : "COMMAND_STALE",
        },
      });
      await cancelPendingSessionCommandsTx(tx, current.id);

      const recovered = await tx.crmDialSession.update({
        where: { id: current.id },
        data: {
          status: "ENDED",
          currentCommandId: null,
          endedAt: now,
          lastActivityAt: now,
          processedCount: { increment: 1 },
          ...(technicalResult === "CONNECTED"
            ? { connectedCount: { increment: 1 } }
            : {}),
        },
        select: sessionSelect,
      });
      await auditTx(tx, {
        userId: input.actorId,
        action: "CRM_DIAL_SESSION_END",
        targetType: "CrmDialSession",
        targetId: current.id,
        detail: {
          from: current.status,
          to: "ENDED",
          recoveredCommandId: activeCommand.id,
        },
      });
      return toDto(recovered);
    }
  }
  const next = transitionDialSessionStatus(current.status, input.action);
  if (next === current.status) {
    if (input.action === "END") {
      await cancelPendingSessionCommandsTx(tx, current.id);
    }
    return toDto(current);
  }

  const updated = await tx.crmDialSession.update({
    where: { id: current.id },
    data: {
      status: next,
      lastActivityAt: now,
      ...(next === "PAUSED"
        ? {
            pausedAt: now,
            pauseReason: input.pauseReason?.trim() || "MANUAL_PAUSE",
          }
        : {}),
      ...(next === "ACTIVE"
        ? {
            pausedAt: null,
            pauseReason: null,
          }
        : {}),
      ...(next === "ENDED"
        ? {
            endedAt: now,
            currentCommandId: null,
          }
        : {}),
    },
    select: sessionSelect,
  });
  if (next === "ENDED") {
    await cancelPendingSessionCommandsTx(tx, current.id);
  }
  await auditTx(tx, {
    userId: input.actorId,
    action: `CRM_DIAL_SESSION_${input.action}`,
    targetType: "CrmDialSession",
    targetId: current.id,
    detail: {
      from: current.status,
      to: next,
      pauseReason: input.pauseReason ?? null,
    },
  });
  return toDto(updated);
}

async function cancelPendingSessionCommandsTx(
  tx: Prisma.TransactionClient,
  sessionId: string,
) {
  await tx.crmDialCommand.updateMany({
    where: { sessionId, status: "PENDING" },
    data: { status: "CANCELED" },
  });
  await tx.crmCompanyLease.deleteMany({ where: { sessionId } });
}

function runDialSessionTransaction<T>(
  prisma: PrismaClient,
  action: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  return prisma.$transaction(action, {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    timeout: 15_000,
  });
}

function deviceSessionControlError(error: unknown) {
  if (!(error instanceof ActionError)) return error;
  if (error.message === "当前账号无客户外呼权限") {
    return invalidDeviceError();
  }
  if (error.message === "无权操作其他销售的外呼会话") {
    return new DialerApiError(
      "FORBIDDEN",
      403,
      error.message,
    );
  }
  return new DialerApiError(
    "ILLEGAL_COMMAND_TRANSITION",
    409,
    error.message,
  );
}

export async function controlDeviceDialSession(
  prisma: PrismaClient,
  input: {
    token: string;
    action: DeviceDialSessionAction;
    now?: Date;
  },
) {
  return runDialSessionTransaction(prisma, async (tx) => {
    const actor = await resolveAuthenticatedDialSessionActor(
      tx,
      input.token,
    );
    const current = await tx.crmDialSession.findFirst({
      where: {
        startedById: actor.userId,
        endedAt: null,
        status: {
          in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
        },
      },
      orderBy: [{ startedAt: "desc" }, { id: "asc" }],
      select: { id: true },
    });
    if (!current) return { session: null };

    try {
      const changed = await changeDialSessionTx(tx, {
        actorId: actor.userId,
        sessionId: current.id,
        action: input.action === "pause" ? "PAUSE" : "RESUME",
        ...(input.action === "pause"
          ? {
              pauseReason: "MANUAL_PAUSE",
              lockGlobalState: false,
            }
          : {}),
        now: input.now,
      });
      return {
        session: toDeviceSessionSummary(changed),
      };
    } catch (error) {
      throw deviceSessionControlError(error);
    }
  });
}

export async function startDialSession(
  prisma: PrismaClient,
  input: {
    actorId: string;
    deviceId: string;
    now?: Date;
    requireOnline?: boolean;
  },
) {
  return runDialSessionTransaction(prisma, (tx) =>
    startDialSessionTx(tx, input),
  );
}

export async function pauseDialSession(
  prisma: PrismaClient,
  input: {
    actorId: string;
    sessionId: string;
    pauseReason?: string;
    now?: Date;
  },
) {
  return runDialSessionTransaction(prisma, (tx) =>
    changeDialSessionTx(tx, {
      ...input,
      action: "PAUSE",
      lockGlobalState: false,
    }),
  );
}

export async function resumeDialSession(
  prisma: PrismaClient,
  input: {
    actorId: string;
    sessionId: string;
    now?: Date;
  },
) {
  return runDialSessionTransaction(prisma, (tx) =>
    changeDialSessionTx(tx, {
      ...input,
      action: "RESUME",
    }),
  );
}

export async function endDialSession(
  prisma: PrismaClient,
  input: {
    actorId: string;
    sessionId: string;
    now?: Date;
  },
) {
  return runDialSessionTransaction(prisma, (tx) =>
    changeDialSessionTx(tx, {
      ...input,
      action: "END",
      lockGlobalState: false,
    }),
  );
}
