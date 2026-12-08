import { randomUUID } from "node:crypto";
import {
  Prisma,
  type CrmDialCommandStatus,
  type CrmDialTechnicalResult,
  type PrismaClient,
} from "@prisma/client";
import { maskPhone } from "@/lib/crm/display";
import {
  authenticateDialDevice,
  type AuthenticatedDialDevice,
} from "./devices";
import {
  DialerApiError,
  dialerServiceBusyError,
  illegalCommandTransitionError,
} from "./errors";
import { lockDialerStateTx } from "./locks";
import {
  advanceDialSweepRound,
  queryDialSweepPage,
  updateDialSweepCursor,
  type DialSweepState,
} from "./sweep";

export const DIALER_COMMAND_TTL_MS = 30_000;
export const DIALER_COMMAND_LEASE_SAFETY_MS = 30_000;
export const DIAL_ACTIVE_COMMAND_RECOVERY_MS = 2 * 60_000;
export const DIALER_LONG_POLL_MAX_MS = 25_000;
export const DIALER_LONG_POLL_RETRY_MS = 2_000;
export const DIALER_LONG_POLL_MAX_ROUNDS = 13;
export const DIALER_TRANSACTION_BUSY_MAX_ATTEMPTS = 3;
export const DIALER_EXPIRED_CLEANUP_BATCH_SIZE = 100;
export const DIAL_LEGAL_REPRESENTATIVE_SNAPSHOT_MAX_LENGTH = 100;

function normalizeDialLegalRepresentative(
  value: string | null | undefined,
) {
  const normalized = value?.trim();
  if (!normalized) return null;
  return Array.from(normalized)
    .slice(0, DIAL_LEGAL_REPRESENTATIVE_SNAPSHOT_MAX_LENGTH)
    .join("");
}

export function resolveDialLegalRepresentativeSnapshot(input: {
  clientLegalRep?: string | null;
  archiveLegalRepresentative?: string | null;
}) {
  return (
    normalizeDialLegalRepresentative(input.clientLegalRep) ??
    normalizeDialLegalRepresentative(
      input.archiveLegalRepresentative,
    )
  );
}

export function resolveDialCommandTiming(input: {
  commandTimeoutSeconds: number;
  companyLeaseSeconds: number;
}) {
  if (input.commandTimeoutSeconds !== 30) {
    throw new Error("外呼指令超时必须固定为 30 秒");
  }
  const leaseTtlMs = input.companyLeaseSeconds * 1_000;
  if (
    !Number.isFinite(leaseTtlMs) ||
    leaseTtlMs < DIALER_COMMAND_TTL_MS + DIALER_COMMAND_LEASE_SAFETY_MS
  ) {
    throw new Error("外呼企业租约必须覆盖指令超时及安全余量");
  }
  return {
    commandTtlMs: DIALER_COMMAND_TTL_MS,
    leaseTtlMs,
    safetyMarginMs: DIALER_COMMAND_LEASE_SAFETY_MS,
  };
}

export type DialerCommandEvent = "ACK" | "DIALING" | "CALL_ENDED" | "COMPLETE";

const TERMINAL_COMMAND_STATUSES = new Set<CrmDialCommandStatus>([
  "EXPIRED",
  "CANCELED",
]);

const ACTIVE_COMMAND_STATUSES: CrmDialCommandStatus[] = [
  "PENDING",
  "RECEIVED",
  "DIALING",
  "CALL_ENDED",
];

function databaseTimestamp(now: Date) {
  return Prisma.sql`(${now}::timestamptz AT TIME ZONE 'UTC')`;
}

type NextDialAttempt =
  | { kind: "command"; command: DialerCommandDto }
  | { kind: "empty"; continueScan: boolean }
  | { kind: "retry" };

export function advanceDialCommandStatus(
  current: CrmDialCommandStatus,
  event: DialerCommandEvent,
): CrmDialCommandStatus {
  if (TERMINAL_COMMAND_STATUSES.has(current)) {
    throw illegalCommandTransitionError();
  }

  if (event === "ACK") {
    if (current === "PENDING") return "RECEIVED";
    if (
      current === "RECEIVED" ||
      current === "DIALING" ||
      current === "CALL_ENDED" ||
      current === "COMPLETED"
    ) {
      return current;
    }
  }

  if (event === "DIALING") {
    if (current === "RECEIVED") return "DIALING";
    if (current === "DIALING") return current;
  }

  if (event === "CALL_ENDED") {
    if (current === "DIALING") return "CALL_ENDED";
    if (current === "CALL_ENDED" || current === "COMPLETED") {
      return current;
    }
  }

  if (event === "COMPLETE") {
    if (current === "CALL_ENDED") return "COMPLETED";
    if (current === "COMPLETED") return current;
  }

  throw illegalCommandTransitionError();
}

export function advanceDialCommandCompletion(
  current: CrmDialCommandStatus,
  technicalResult: CrmDialTechnicalResult,
) {
  if (TERMINAL_COMMAND_STATUSES.has(current)) {
    throw illegalCommandTransitionError();
  }
  if (current === "COMPLETED") return "COMPLETED" as const;
  if (
    technicalResult === "FAILED" &&
    (current === "RECEIVED" ||
      current === "DIALING" ||
      current === "CALL_ENDED")
  ) {
    return "COMPLETED" as const;
  }
  return advanceDialCommandStatus(current, "COMPLETE");
}

const commandSelect = {
  id: true,
  sessionId: true,
  deviceId: true,
  requestedById: true,
  clientId: true,
  salesLeadId: true,
  clientNameSnapshot: true,
  legalRepresentativeSnapshot: true,
  contactNameSnapshot: true,
  phoneType: true,
  phoneRoleSnapshot: true,
  phoneLast4: true,
  status: true,
  operationId: true,
  expiresAt: true,
  receivedAt: true,
  dialingAt: true,
  callEndedAt: true,
  completedAt: true,
  failureCode: true,
  createdAt: true,
  updatedAt: true,
  phoneNumber: {
    select: {
      normalizedPhone: true,
    },
  },
  session: {
    select: {
      startedById: true,
      deviceId: true,
      status: true,
    },
  },
} satisfies Prisma.CrmDialCommandSelect;

type CommandRow = Prisma.CrmDialCommandGetPayload<{
  select: typeof commandSelect;
}>;

export type DialerCommandDto = {
  id: string;
  sessionId: string;
  clientId: string;
  salesLeadId: string;
  operationId: string;
  clientName: string;
  legalRepresentative: string | null;
  contactName: string | null;
  phone: string;
  phoneLast4: string;
  phoneType: string;
  phoneRole: string;
  status: CrmDialCommandStatus;
  expiresAt: Date;
  receivedAt: Date | null;
  dialingAt: Date | null;
  callEndedAt: Date | null;
  completedAt: Date | null;
  failureCode: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function commandDto(
  command: CommandRow,
  options: { includeFullPhone: boolean },
): DialerCommandDto {
  const normalizedPhone = command.phoneNumber.normalizedPhone;
  return {
    id: command.id,
    sessionId: command.sessionId,
    clientId: command.clientId,
    salesLeadId: command.salesLeadId,
    operationId: command.operationId,
    clientName: command.clientNameSnapshot,
    legalRepresentative: command.legalRepresentativeSnapshot,
    contactName: command.contactNameSnapshot,
    phone: options.includeFullPhone
      ? normalizedPhone
      : maskPhone(normalizedPhone),
    phoneLast4: command.phoneLast4,
    phoneType: command.phoneType,
    phoneRole: command.phoneRoleSnapshot,
    status: command.status,
    expiresAt: command.expiresAt,
    receivedAt: command.receivedAt,
    dialingAt: command.dialingAt,
    callEndedAt: command.callEndedAt,
    completedAt: command.completedAt,
    failureCode: command.failureCode,
    createdAt: command.createdAt,
    updatedAt: command.updatedAt,
  };
}

async function cleanupExpiredPendingCommandsGlobalTx(
  tx: Prisma.TransactionClient,
  now: Date,
) {
  const databaseNow = databaseTimestamp(now);
  await tx.$queryRaw(Prisma.sql`
    WITH expired AS (
      SELECT "id"
      FROM "CrmDialCommand"
      WHERE
        "status" = 'PENDING'
        AND "expiresAt" <= ${databaseNow}
      ORDER BY "expiresAt" ASC, "id" ASC
      LIMIT ${DIALER_EXPIRED_CLEANUP_BATCH_SIZE}
      FOR UPDATE SKIP LOCKED
    ),
    updated AS (
      UPDATE "CrmDialCommand" AS command
      SET
        "status" = 'EXPIRED',
        "updatedAt" = ${databaseNow}
      FROM expired
      WHERE command."id" = expired."id"
      RETURNING command."id"
    ),
    clearedSessions AS (
      UPDATE "CrmDialSession" AS session
      SET
        "currentCommandId" = NULL,
        "updatedAt" = ${databaseNow}
      FROM updated
      WHERE session."currentCommandId" = updated."id"
      RETURNING session."id"
    )
    DELETE FROM "CrmCompanyLease"
    WHERE "commandId" IN (SELECT "id" FROM updated)
  `);
}

async function expireExpiredPendingCommandsForDeviceTx(
  tx: Prisma.TransactionClient,
  deviceId: string,
  now: Date,
) {
  const databaseNow = databaseTimestamp(now);
  await tx.$queryRaw(Prisma.sql`
    WITH expired AS (
      UPDATE "CrmDialCommand"
      SET
        "status" = 'EXPIRED',
        "updatedAt" = ${databaseNow}
      WHERE
        "status" = 'PENDING'
        AND "expiresAt" <= ${databaseNow}
        AND "deviceId" = ${deviceId}
      RETURNING "id"
    ),
    clearedSessions AS (
      UPDATE "CrmDialSession" AS session
      SET
        "currentCommandId" = NULL,
        "updatedAt" = ${databaseNow}
      FROM expired
      WHERE session."currentCommandId" = expired."id"
      RETURNING session."id"
    )
    DELETE FROM "CrmCompanyLease"
    WHERE "commandId" IN (SELECT "id" FROM expired)
  `);
}

async function loadCommandForUpdateTx(
  tx: Prisma.TransactionClient,
  commandId: string,
) {
  await tx.$queryRaw(Prisma.sql`
    SELECT "id"
    FROM "CrmDialCommand"
    WHERE "id" = ${commandId}
    FOR UPDATE
  `);
  return tx.crmDialCommand.findUnique({
    where: { id: commandId },
    select: commandSelect,
  });
}

function assertCommandOwnedByDevice(
  command: CommandRow,
  device: AuthenticatedDialDevice,
) {
  if (
    command.deviceId !== device.id ||
    command.requestedById !== device.userId ||
    command.session.deviceId !== device.id ||
    command.session.startedById !== device.userId
  ) {
    throw new DialerApiError(
      "FORBIDDEN",
      403,
      "无权操作其他设备或账号的外呼指令",
    );
  }
  if (command.session.status === "ENDED") {
    throw illegalCommandTransitionError();
  }
}

async function markExpiredPendingCommandTx(
  tx: Prisma.TransactionClient,
  command: CommandRow,
  now: Date,
) {
  if (command.status !== "PENDING") return false;
  if (command.expiresAt.getTime() > now.getTime()) return false;

  await tx.crmDialCommand.update({
    where: { id: command.id },
    data: { status: "EXPIRED" },
  });
  await tx.crmDialSession.updateMany({
    where: { currentCommandId: command.id },
    data: {
      currentCommandId: null,
      lastActivityAt: now,
    },
  });
  await tx.crmCompanyLease.deleteMany({
    where: { commandId: command.id },
  });
  return true;
}

async function loadActiveCommandTx(
  tx: Prisma.TransactionClient,
  device: AuthenticatedDialDevice,
  now: Date,
) {
  const ownedSession = {
    deviceId: device.id,
    startedById: device.userId,
  };
  return tx.crmDialCommand.findFirst({
    where: {
      deviceId: device.id,
      requestedById: device.userId,
      OR: [
        {
          status: "PENDING",
          expiresAt: { gt: now },
          session: {
            ...ownedSession,
            status: "ACTIVE",
          },
        },
        {
          status: {
            in: ACTIVE_COMMAND_STATUSES.filter(
              (status) => status !== "PENDING",
            ),
          },
          session: {
            ...ownedSession,
            status: {
              in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
            },
          },
        },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: commandSelect,
  });
}

function isRetryableTransactionRace(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2002" || error.code === "P2034")
  );
}

function isTransactionBusy(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2024"
  );
}

const defaultSleep = (milliseconds: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  });

async function sleepUnlessAborted(
  milliseconds: number,
  signal: AbortSignal | undefined,
  sleep: (milliseconds: number) => Promise<void>,
) {
  if (!signal) {
    await sleep(milliseconds);
    return true;
  }
  if (signal.aborted) return false;

  let removeAbortListener: () => void = () => {};
  const aborted = new Promise<false>((resolve) => {
    const onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    return await Promise.race([
      sleep(milliseconds).then(() => true as const),
      aborted,
    ]);
  } finally {
    removeAbortListener();
  }
}

export async function getNextDialCommand(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    maxWaitMs?: number;
    pollIntervalMs?: number;
    maxRounds?: number;
    candidateLeadLimit?: number;
    now?: () => Date;
    sleep?: (milliseconds: number) => Promise<void>;
    signal?: AbortSignal;
  },
) {
  const clock = input.now ?? (() => new Date());
  const sleep = input.sleep ?? defaultSleep;
  const maxWaitMs = Math.max(
    0,
    Math.min(
      input.maxWaitMs ?? DIALER_LONG_POLL_MAX_MS,
      DIALER_LONG_POLL_MAX_MS,
    ),
  );
  const paginationDeadlineMs =
    maxWaitMs > 0 ? maxWaitMs : DIALER_LONG_POLL_MAX_MS;
  const pollIntervalMs = Math.max(
    100,
    input.pollIntervalMs ?? DIALER_LONG_POLL_RETRY_MS,
  );
  const maxRounds = Math.max(
    1,
    Math.min(
      input.maxRounds ?? DIALER_LONG_POLL_MAX_ROUNDS,
      DIALER_LONG_POLL_MAX_ROUNDS,
    ),
  );
  const startedAt = clock().getTime();
  let rounds = 0;
  let busyAttempts = 0;

  while (rounds < maxRounds) {
    if (input.signal?.aborted) return null;
    rounds += 1;
    const attemptNow = clock();
    const attemptStartedAt = attemptNow.getTime();
    const remainingForAttempt =
      maxWaitMs > 0
        ? Math.max(1, maxWaitMs - (attemptStartedAt - startedAt))
        : 15_000;
    const attemptTimeoutMs = Math.max(
      250,
      Math.min(15_000, remainingForAttempt),
    );
    let attempt: NextDialAttempt;
    try {
      attempt = await prisma.$transaction(
        async (tx) => {
          await lockDialerStateTx(tx);
          const device = await authenticateDialDevice(tx, {
            deviceId: input.deviceId,
            token: input.token,
            now: attemptNow,
            lock: true,
          });
          await expireExpiredPendingCommandsForDeviceTx(
            tx,
            device.id,
            attemptNow,
          );
          await cleanupExpiredPendingCommandsGlobalTx(tx, attemptNow);

          const active = await loadActiveCommandTx(tx, device, attemptNow);
          if (active) {
            return {
              kind: "command" as const,
              command: commandDto(active, {
                includeFullPhone: true,
              }),
            };
          }

          const session = await tx.crmDialSession.findFirst({
            where: {
              deviceId: device.id,
              startedById: device.userId,
              status: "ACTIVE",
              endedAt: null,
            },
            orderBy: [{ startedAt: "desc" }, { id: "asc" }],
            select: { id: true },
          });
          if (!session) {
            return {
              kind: "empty" as const,
              continueScan: false,
            };
          }

          const settings = await tx.crmDialSettings.findUnique({
            where: { id: "default" },
            select: {
              commandTimeoutSeconds: true,
              companyLeaseSeconds: true,
              sweepRoundNumber: true,
              sweepCursorSortKey: true,
              sweepCursorClientId: true,
            },
          });
          if (!settings) {
            throw new Error("外呼规则尚未初始化，自动外呼已停止");
          }
          const timing = resolveDialCommandTiming(settings);
          const sweepState: DialSweepState = {
            roundNumber: settings.sweepRoundNumber,
            cursorSortKey: settings.sweepCursorSortKey,
            cursorClientId: settings.sweepCursorClientId,
          };
          const sweepPage = await queryDialSweepPage(tx, {
            now: attemptNow,
            state: sweepState,
            companyLimit: input.candidateLeadLimit,
          });
          const lockedSession = await tx.$queryRaw<Array<{ status: string }>>(
            Prisma.sql`
              SELECT "status"::text AS "status"
              FROM "CrmDialSession"
              WHERE "id" = ${session.id}
              FOR UPDATE
            `,
          );
          if (lockedSession[0]?.status !== "ACTIVE") {
            return {
              kind: "empty" as const,
              continueScan: false,
            };
          }

          if (!sweepPage.candidate) {
            if (sweepPage.exhausted) {
              if (sweepState.cursorSortKey && sweepState.cursorClientId) {
                await advanceDialSweepRound(tx, attemptNow);
              }
              return {
                kind: "empty" as const,
                continueScan: false,
              };
            }
            await updateDialSweepCursor(tx, sweepPage.nextCursor);
            return {
              kind: "empty" as const,
              continueScan: sweepPage.hasRows,
            };
          }

          await updateDialSweepCursor(tx, sweepPage.nextCursor);
          const candidate = sweepPage.candidate;
          const client = await tx.client.findUnique({
            where: { id: candidate.clientId },
            select: {
              legalRep: true,
              enterpriseArchive: {
                select: {
                  legalRepresentative: true,
                },
              },
            },
          });
          if (!client) {
            throw new Error("外呼候选客户不存在");
          }
          const legalRepresentativeSnapshot =
            resolveDialLegalRepresentativeSnapshot({
              clientLegalRep: client.legalRep,
              archiveLegalRepresentative:
                client.enterpriseArchive?.legalRepresentative,
            });

          const expiresAt = new Date(
            attemptNow.getTime() + timing.commandTtlMs,
          );
          const leaseExpiresAt = new Date(
            attemptNow.getTime() + timing.leaseTtlMs,
          );
          const created = await tx.crmDialCommand.create({
            data: {
              sessionId: session.id,
              deviceId: device.id,
              requestedById: device.userId,
              clientId: candidate.clientId,
              salesLeadId: candidate.salesLeadId,
              phoneNumberId: candidate.phoneNumberId,
              clientNameSnapshot: candidate.clientName,
              salesLeadTitleSnapshot: null,
              legalRepresentativeSnapshot,
              contactNameSnapshot: null,
              companyKey: candidate.companyKey,
              phoneKey: candidate.phoneKey,
              phoneType: candidate.phoneType,
              phoneRoleSnapshot: candidate.role,
              phoneLast4: candidate.phoneLast4,
              status: "PENDING",
              operationId: randomUUID(),
              expiresAt,
            },
            select: commandSelect,
          });
          await tx.crmCompanyLease.create({
            data: {
              companyKey: candidate.companyKey,
              sessionId: session.id,
              commandId: created.id,
              expiresAt: leaseExpiresAt,
            },
          });
          await tx.crmDialSession.update({
            where: { id: session.id },
            data: { currentCommandId: created.id },
          });
          return {
            kind: "command" as const,
            command: commandDto(created, {
              includeFullPhone: true,
            }),
          };
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: Math.max(250, Math.min(5_000, remainingForAttempt)),
          timeout: attemptTimeoutMs,
        },
      );
    } catch (error) {
      if (isTransactionBusy(error)) {
        busyAttempts += 1;
        if (busyAttempts >= DIALER_TRANSACTION_BUSY_MAX_ATTEMPTS) {
          throw dialerServiceBusyError();
        }
        const slept = await sleepUnlessAborted(
          100 * 2 ** (busyAttempts - 1),
          input.signal,
          sleep,
        );
        if (!slept) return null;
        rounds = Math.max(0, rounds - 1);
        continue;
      }
      if (!isRetryableTransactionRace(error)) throw error;
      // A concurrent device won the company unique constraint or a
      // serializable read/write conflict became visible. Re-query policy.
      attempt = { kind: "retry" };
    }

    if (attempt.kind === "command") {
      return input.signal?.aborted ? null : { command: attempt.command };
    }
    if (attempt.kind === "empty" && attempt.continueScan) {
      const elapsed = clock().getTime() - startedAt;
      if (elapsed >= paginationDeadlineMs) return null;
      continue;
    }

    const elapsed = clock().getTime() - startedAt;
    if (elapsed >= maxWaitMs) return null;
    const slept = await sleepUnlessAborted(
      Math.min(pollIntervalMs, maxWaitMs - elapsed),
      input.signal,
      sleep,
    );
    if (!slept) return null;
  }

  return null;
}

async function withLockedCommand(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    commandId: string;
    now?: Date;
  },
  action: (input: {
    tx: Prisma.TransactionClient;
    device: AuthenticatedDialDevice;
    command: CommandRow;
    now: Date;
  }) => Promise<{ command: DialerCommandDto }>,
) {
  const now = input.now ?? new Date();
  const result = await prisma.$transaction(async (tx) => {
    await lockDialerStateTx(tx);
    const device = await authenticateDialDevice(tx, {
      deviceId: input.deviceId,
      token: input.token,
      now,
      lock: true,
    });
    const command = await loadCommandForUpdateTx(tx, input.commandId);
    if (!command) {
      throw new DialerApiError("COMMAND_NOT_FOUND", 404, "外呼指令不存在");
    }
    assertCommandOwnedByDevice(command, device);
    const expired = await markExpiredPendingCommandTx(tx, command, now);
    if (expired) {
      return { kind: "expired" as const };
    }
    return {
      kind: "ok" as const,
      value: await action({ tx, device, command, now }),
    };
  });
  if (result.kind === "expired") {
    throw new DialerApiError("COMMAND_EXPIRED", 410, "外呼指令已过期");
  }
  return result.value;
}

export async function ackDialCommand(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    commandId: string;
    now?: Date;
  },
) {
  return withLockedCommand(prisma, input, async ({ tx, command, now }) => {
    if (command.status === "PENDING" && command.session.status !== "ACTIVE") {
      throw illegalCommandTransitionError();
    }
    const status = advanceDialCommandStatus(command.status, "ACK");
    const updated =
      status === command.status
        ? command
        : await tx.crmDialCommand.update({
            where: { id: command.id },
            data: {
              status,
              receivedAt: command.receivedAt ?? now,
            },
            select: commandSelect,
          });
    return {
      command: commandDto(updated, {
        includeFullPhone: false,
      }),
    };
  });
}

export type DialerCommandHooks = {
  onCompleted?: (input: {
    tx: Prisma.TransactionClient;
    command: DialerCommandDto;
    completion: {
      technicalResult: CrmDialTechnicalResult;
      startedAt: Date | null;
      endedAt: Date | null;
      durationSeconds: number;
      failureCode: string | null;
    };
    now: Date;
  }) => Promise<void>;
};

export async function progressDialCommand(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    commandId: string;
    event: "DIALING" | "CALL_ENDED" | "PROGRESS";
    progressSeconds?: number;
    startedAt?: Date | null;
    endedAt?: Date | null;
    durationSeconds?: number;
    now?: Date;
    hooks?: DialerCommandHooks;
  },
) {
  return withLockedCommand(prisma, input, async ({ tx, command, now }) => {
    if (
      input.event === "PROGRESS" &&
      command.status !== "DIALING" &&
      command.status !== "CALL_ENDED"
    ) {
      throw illegalCommandTransitionError();
    }

    const status =
      input.event === "PROGRESS"
        ? command.status
        : advanceDialCommandStatus(command.status, input.event);
    const changed = status !== command.status;
    const data: Prisma.CrmDialCommandUpdateInput = {};
    if (changed) {
      data.status = status;
      if (status === "DIALING") {
        data.dialingAt = now;
      }
      if (status === "CALL_ENDED") {
        data.callEndedAt = now;
      }
    }
    const updated =
      Object.keys(data).length > 0
        ? await tx.crmDialCommand.update({
            where: { id: command.id },
            data,
            select: commandSelect,
          })
        : command;
    return {
      command: commandDto(updated, {
        includeFullPhone: false,
      }),
    };
  });
}

export async function completeDialCommand(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    commandId: string;
    technicalResult: CrmDialTechnicalResult;
    startedAt?: Date | null;
    endedAt?: Date | null;
    durationSeconds?: number;
    failureCode?: string | null;
    now?: Date;
    hooks?: DialerCommandHooks;
  },
) {
  return withLockedCommand(prisma, input, async ({ tx, command, now }) => {
    if (command.status === "COMPLETED") {
      await tx.crmCompanyLease.deleteMany({
        where: { commandId: command.id },
      });
      return {
        command: commandDto(command, {
          includeFullPhone: false,
        }),
      };
    }

    const status = advanceDialCommandCompletion(
      command.status,
      input.technicalResult,
    );
    const failureCode =
      input.failureCode?.trim() ||
      (input.technicalResult === "FAILED" ? "DIAL_FAILED" : null);
    const updated = await tx.crmDialCommand.update({
      where: { id: command.id },
      data: {
        status,
        completedAt: now,
        failureCode,
      },
      select: commandSelect,
    });
    await tx.crmCompanyLease.deleteMany({
      where: { commandId: command.id },
    });
    const dto = commandDto(updated, {
      includeFullPhone: false,
    });
    await input.hooks?.onCompleted?.({
      tx,
      command: dto,
      completion: {
        technicalResult: input.technicalResult,
        startedAt: input.startedAt ?? null,
        endedAt: input.endedAt ?? null,
        durationSeconds: Math.max(0, input.durationSeconds ?? 0),
        failureCode,
      },
      now,
    });
    return { command: dto };
  });
}

export async function recoverStaleActiveDialCommand(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    activeCommandId?: string | null;
    now?: Date;
    hooks?: DialerCommandHooks;
  },
) {
  const now = input.now ?? new Date();
  const device = await authenticateDialDevice(prisma, {
    deviceId: input.deviceId,
    token: input.token,
    now,
  });
  if (
    device.lastHeartbeatAt &&
    now.getTime() - device.lastHeartbeatAt.getTime() <
      DIAL_ACTIVE_COMMAND_RECOVERY_MS
  ) {
    return null;
  }
  const command = await prisma.crmDialCommand.findFirst({
    where: {
      deviceId: device.id,
      requestedById: device.userId,
      status: {
        in: ["RECEIVED", "DIALING", "CALL_ENDED"],
      },
      session: {
        deviceId: device.id,
        startedById: device.userId,
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    select: {
      id: true,
      status: true,
      callEndedAt: true,
    },
  });
  if (!command) return null;
  if (input.activeCommandId?.trim() === command.id) {
    return null;
  }
  return completeDialCommand(prisma, {
    deviceId: device.id,
    token: input.token,
    commandId: command.id,
    technicalResult: "FAILED",
    startedAt: null,
    endedAt:
      command.status === "CALL_ENDED" && command.callEndedAt
        ? command.callEndedAt
        : now,
    durationSeconds: 0,
    failureCode: "DEVICE_RECONNECT_TIMEOUT",
    now,
    hooks: input.hooks,
  });
}
