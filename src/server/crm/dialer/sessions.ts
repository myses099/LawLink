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
  authenticateDialDeviceByToken,
  isDeviceOnline,
} from "./devices";
import {
  DialerApiError,
  invalidDeviceError,
} from "./errors";
import { lockDialerStateTx } from "./locks";

export type DialSessionAction = "PAUSE" | "RESUME" | "END";
export type DeviceDialSessionAction = "pause" | "resume";
export type DialSessionBusinessErrorCode =
  | "FORBIDDEN"
  | "DEVICE_OFFLINE"
  | "SESSION_CONFLICT"
  | "ILLEGAL_COMMAND_TRANSITION";
export const DIAL_SESSION_END_RECOVERY_MS = 2 * 60_000;
export const DIAL_SESSION_TRANSACTION_MAX_ATTEMPTS = 3;
export const DIAL_SESSION_TRANSACTION_RETRY_BUDGET_MS = 12_000;

const DIAL_SESSION_TRANSACTION_TIMEOUT_MS = 15_000;
const DIAL_SESSION_RETRY_BASE_DELAY_MS = 25;
const OPEN_DIAL_SESSION_STATUSES: CrmDialSessionStatus[] = [
  "ACTIVE",
  "PAUSED",
  "PAUSED_WECHAT",
];

export class DialSessionBusinessError extends ActionError {
  readonly code: DialSessionBusinessErrorCode;

  constructor(
    code: DialSessionBusinessErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DialSessionBusinessError";
    this.code = code;
  }
}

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

function openDeviceSessionWhere(input: {
  userId: string;
  deviceId: string;
}): Prisma.CrmDialSessionWhereInput {
  return {
    startedById: input.userId,
    deviceId: input.deviceId,
    endedAt: null,
    status: {
      in: OPEN_DIAL_SESSION_STATUSES,
    },
  };
}

const OPEN_DEVICE_SESSION_ORDER: Prisma.CrmDialSessionOrderByWithRelationInput[] =
  [{ startedAt: "desc" }, { id: "desc" }];

export async function resolveAuthenticatedDialSessionActor(
  db: DialerDatabase,
  input: {
    token: string;
    expectedDeviceId?: string;
    now?: Date;
  },
) {
  const device = await authenticateDialDeviceByToken(db, {
    token: input.token,
    now: input.now,
  });
  if (
    input.expectedDeviceId &&
    device.id !== input.expectedDeviceId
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
    { token: input.token },
  );
  const session = await db.crmDialSession.findFirst({
    where: openDeviceSessionWhere(actor),
    orderBy: OPEN_DEVICE_SESSION_ORDER,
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
    throw new DialSessionBusinessError(
      "FORBIDDEN",
      "当前账号无客户外呼权限",
    );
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
  throw new DialSessionBusinessError(
    "ILLEGAL_COMMAND_TRANSITION",
    "外呼会话状态不允许此操作",
  );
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
    expectedDeviceId?: string;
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
  if (locked.length === 0) {
    throw new DialSessionBusinessError(
      "SESSION_CONFLICT",
      "外呼会话不存在或已结束",
    );
  }
  const row = await tx.crmDialSession.findUnique({
    where: { id: input.sessionId },
    select: sessionSelect,
  });
  if (!row) {
    throw new DialSessionBusinessError(
      "SESSION_CONFLICT",
      "外呼会话不存在或已结束",
    );
  }
  if (
    input.expectedDeviceId &&
    row.deviceId !== input.expectedDeviceId
  ) {
    throw new DialSessionBusinessError(
      "FORBIDDEN",
      "无权操作其他设备的外呼会话",
    );
  }
  if (row.deviceId) {
    const owner = await tx.crmDialDevice.findUnique({
      where: { id: row.deviceId },
      select: { userId: true },
    });
    if (owner?.userId !== input.actorId) {
      throw new DialSessionBusinessError(
        "FORBIDDEN",
        "无权操作其他销售的外呼会话",
      );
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
    expectedDeviceId?: string;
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
  if (input.action === "RESUME" && current.status === "ACTIVE") {
    return toDto(current);
  }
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
      throw new DialSessionBusinessError(
        "SESSION_CONFLICT",
        "当前通话尚未结束，不能继续下一条外呼",
      );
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
      throw new DialSessionBusinessError(
        "DEVICE_OFFLINE",
        "外呼手机当前离线，暂时不能继续",
      );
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
        throw new DialSessionBusinessError(
          "SESSION_CONFLICT",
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

function dialSessionTransactionErrorCodes(error: unknown) {
  const codes = new Set<string>();
  const queue: Array<{ value: unknown; depth: number }> = [
    { value: error, depth: 0 },
  ];
  const seen = new Set<object>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth > 4) continue;
    const { value, depth } = current;
    if (typeof value !== "object" || value === null) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ["code", "errorCode", "sqlState"]) {
      const code = record[key];
      if (
        typeof code === "string" ||
        typeof code === "number"
      ) {
        codes.add(String(code));
      }
    }
    for (const key of [
      "meta",
      "cause",
      "originalError",
      "error",
      "innerError",
    ]) {
      const nested = record[key];
      if (nested !== undefined) {
        queue.push({ value: nested, depth: depth + 1 });
      }
    }
  }
  return codes;
}

function isDialSessionTransactionRetry(error: unknown) {
  const codes = dialSessionTransactionErrorCodes(error);
  return (
    codes.has("P2034") ||
    codes.has("P2028") ||
    codes.has("55P03")
  );
}

function dialSessionConflictError() {
  return new DialSessionBusinessError(
    "SESSION_CONFLICT",
    "外呼会话并发冲突，请稍后重试",
  );
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function runDialSessionTransaction<T>(
  prisma: PrismaClient,
  action: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  const deadlineAt =
    Date.now() + DIAL_SESSION_TRANSACTION_RETRY_BUDGET_MS;
  for (
    let attempt = 1;
    attempt <= DIAL_SESSION_TRANSACTION_MAX_ATTEMPTS;
    attempt += 1
  ) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) throw dialSessionConflictError();
    try {
      return await prisma.$transaction(action, {
        isolationLevel:
          Prisma.TransactionIsolationLevel.Serializable,
        timeout: Math.max(
          1,
          Math.min(
            DIAL_SESSION_TRANSACTION_TIMEOUT_MS,
            remainingMs,
          ),
        ),
      });
    } catch (error) {
      if (!isDialSessionTransactionRetry(error)) throw error;
      if (
        attempt === DIAL_SESSION_TRANSACTION_MAX_ATTEMPTS ||
        Date.now() >= deadlineAt
      ) {
        throw dialSessionConflictError();
      }
      const delayMs = Math.min(
        250,
        DIAL_SESSION_RETRY_BASE_DELAY_MS * attempt,
      );
      if (Date.now() + delayMs >= deadlineAt) {
        throw dialSessionConflictError();
      }
      await wait(delayMs);
    }
  }
  throw dialSessionConflictError();
}

function deviceSessionControlError(error: unknown) {
  if (!(error instanceof DialSessionBusinessError)) return error;
  switch (error.code) {
    case "FORBIDDEN":
      return new DialerApiError(
        "FORBIDDEN",
        403,
        error.message,
      );
    case "DEVICE_OFFLINE":
      return new DialerApiError(
        "DEVICE_OFFLINE",
        409,
        error.message,
        { retryable: true },
      );
    case "SESSION_CONFLICT":
      return new DialerApiError(
        "SESSION_CONFLICT",
        409,
        error.message,
        { retryable: true },
      );
    case "ILLEGAL_COMMAND_TRANSITION":
      return new DialerApiError(
        "ILLEGAL_COMMAND_TRANSITION",
        409,
        error.message,
      );
  }
}

export async function controlDeviceDialSession(
  prisma: PrismaClient,
  input: {
    token: string;
    action: DeviceDialSessionAction;
    now?: Date;
  },
) {
  try {
    return await runDialSessionTransaction(prisma, async (tx) => {
      const actor = await resolveAuthenticatedDialSessionActor(
        tx,
        {
          token: input.token,
          now: input.now,
        },
      );
      const current = await tx.crmDialSession.findFirst({
        where: openDeviceSessionWhere(actor),
        orderBy: OPEN_DEVICE_SESSION_ORDER,
        select: { id: true },
      });
      if (!current) return { session: null };

      const changed = await changeDialSessionTx(tx, {
        actorId: actor.userId,
        sessionId: current.id,
        expectedDeviceId: actor.deviceId,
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
    });
  } catch (error) {
    throw deviceSessionControlError(error);
  }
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
