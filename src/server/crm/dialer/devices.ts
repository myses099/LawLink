import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { DialerDatabase } from "./database";
import {
  DialerApiError,
  dialerServiceBusyError,
  invalidDeviceError,
  type DialerDeviceBindingErrorCode,
} from "./errors";
import {
  lockDialerStateTx,
  setDialerTransactionLockTimeoutTx,
} from "./locks";
import {
  crmScopeFor,
  validGrants,
  type RoleUser,
} from "@/lib/roles/catalog";

export const PAIRING_CODE_TTL_MS = 5 * 60_000;
const DIAL_PAIRING_QR_FAMILY_PREFIX = "lawlink-pair:";
export const DIAL_PAIRING_QR_PREFIX =
  `${DIAL_PAIRING_QR_FAMILY_PREFIX}v1:`;
export const DIAL_PAIRING_TOKEN_LENGTH = 24;
export const DIAL_PAIRING_TOKEN_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DIAL_PAIRING_TOKEN_ALPHABET_SIZE =
  DIAL_PAIRING_TOKEN_ALPHABET.length;
export const DIAL_DEVICE_ONLINE_TTL_MS = 90_000;
export const DIAL_DEVICE_PAIR_ACTION = "CRM_DIAL_DEVICE_PAIR";
export const DIAL_DEVICE_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
export const DIAL_DEVICE_PAIR_TOTAL_BUDGET_MS = 12_000;

const PAIRING_CODE_DOMAIN =
  "lawlink:crm-dialer:pairing-code:v1:";
const DEVICE_TOKEN_DOMAIN =
  "lawlink:crm-dialer:device-token:v1:";
const DIAL_PAIRING_TOKEN_PATTERN = new RegExp(
  `^[${DIAL_PAIRING_TOKEN_ALPHABET}]{${DIAL_PAIRING_TOKEN_LENGTH}}$`,
);
const PAIR_TRANSACTION_MAX_ATTEMPTS = 3;
const PAIR_TRANSACTION_MAX_WAIT_MS = 500;
const PAIR_TRANSACTION_TIMEOUT_MS = 3_500;
const PAIR_TRANSACTION_MIN_TIMEOUT_MS = 200;
const PAIR_TRANSACTION_SAFETY_MS = 250;
const PAIR_TRANSACTION_RETRY_CODES = new Set([
  "P2002",
  "P2024",
  "P2028",
  "P2034",
  "55P03",
]);

export function resolveDialDevicePairingAttemptBudget(input: {
  deadlineAt: number;
  now: number;
  maxWaitMs?: number;
  transactionTimeoutMs?: number;
  minTransactionMs?: number;
  safetyMs?: number;
}) {
  const minTransactionMs = Math.max(
    1,
    Math.floor(input.minTransactionMs ?? PAIR_TRANSACTION_MIN_TIMEOUT_MS),
  );
  const safetyMs = Math.max(
    0,
    Math.floor(input.safetyMs ?? PAIR_TRANSACTION_SAFETY_MS),
  );
  const remainingMs = Math.max(
    0,
    Math.floor(input.deadlineAt - input.now - safetyMs),
  );
  const maxWaitCap = Math.max(
    0,
    Math.floor(input.maxWaitMs ?? PAIR_TRANSACTION_MAX_WAIT_MS),
  );
  const timeoutCap = Math.max(
    1,
    Math.floor(
      input.transactionTimeoutMs ?? PAIR_TRANSACTION_TIMEOUT_MS,
    ),
  );
  const maxWait = Math.min(
    maxWaitCap,
    Math.max(0, remainingMs - minTransactionMs),
  );
  const timeout = Math.min(
    timeoutCap,
    Math.max(0, remainingMs - maxWait),
  );
  if (timeout < minTransactionMs) return null;
  return { maxWait, timeout, remainingMs };
}

function deviceBindingError(
  code: DialerDeviceBindingErrorCode,
): DialerApiError {
  const messages: Record<DialerDeviceBindingErrorCode, string> = {
    DEVICE_BOUND_TO_ANOTHER_USER:
      "该手机已绑定其他账号，请先由原账号解绑",
    DEVICE_ALREADY_BOUND:
      "该手机已绑定当前账号，请先解绑原设备",
    USER_ALREADY_HAS_DEVICE:
      "当前账号已绑定其他外呼设备，请先解绑已有手机",
  };
  return new DialerApiError(code, 409, messages[code]);
}

function assertDialDeviceFingerprint(
  fingerprintHash: string | null | undefined,
): asserts fingerprintHash is string {
  if (
    typeof fingerprintHash !== "string" ||
    !DIAL_DEVICE_FINGERPRINT_PATTERN.test(fingerprintHash)
  ) {
    throw new DialerApiError(
      "INVALID_INPUT",
      400,
      "设备指纹格式无效",
    );
  }
}

function isPairingTransactionRetry(error: unknown) {
  const codes = new Set<string>();
  const messages: string[] = [];
  const queue: Array<{ value: unknown; depth: number }> = [
    { value: error, depth: 0 },
  ];
  const seen = new Set<object>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth > 5) continue;
    const { value, depth } = current;
    if (typeof value === "string") {
      messages.push(value);
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of ["code", "errorCode", "sqlState"]) {
      const signal = record[key];
      if (
        typeof signal === "string" ||
        typeof signal === "number"
      ) {
        codes.add(String(signal));
      }
    }
    for (const key of ["message", "detail"]) {
      const signal = record[key];
      if (typeof signal === "string") messages.push(signal);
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
  if (
    [...codes].some((code) =>
      PAIR_TRANSACTION_RETRY_CODES.has(code),
    )
  ) {
    return true;
  }
  return messages.some(
    (message) =>
      /Code:\s*`?55P03`?/i.test(message) ||
      /lock timeout|could not obtain lock/i.test(message),
  );
}

export function normalizeDialPairingCode(value: string) {
  return value
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function assertDialPairingToken(token: string) {
  if (!DIAL_PAIRING_TOKEN_PATTERN.test(token)) {
    throw new DialerApiError(
      "INVALID_INPUT",
      400,
      "绑定二维码令牌无效",
    );
  }
}

export function buildDialPairingQrPayload(token: string) {
  assertDialPairingToken(token);
  return `${DIAL_PAIRING_QR_PREFIX}${token}`;
}

export function parseDialPairingQrPayload(payload: string) {
  if (!payload.startsWith(DIAL_PAIRING_QR_PREFIX)) {
    throw new DialerApiError(
      "INVALID_INPUT",
      400,
      "绑定二维码无效",
    );
  }
  const token = payload.slice(DIAL_PAIRING_QR_PREFIX.length);
  if (!DIAL_PAIRING_TOKEN_PATTERN.test(token)) {
    throw new DialerApiError(
      "INVALID_INPUT",
      400,
      "绑定二维码无效",
    );
  }
  return token;
}

export function hashDialDevicePairingCode(value: string) {
  return createHash("sha256")
    .update(PAIRING_CODE_DOMAIN)
    .update(normalizeDialPairingCode(value))
    .digest("hex");
}

export function hashDialDeviceToken(token: string) {
  return createHash("sha256")
    .update(DEVICE_TOKEN_DOMAIN)
    .update(token)
    .digest("hex");
}

function randomPairingCode() {
  return Array.from(
    { length: DIAL_PAIRING_TOKEN_LENGTH },
    () =>
      DIAL_PAIRING_TOKEN_ALPHABET[
        randomInt(DIAL_PAIRING_TOKEN_ALPHABET_SIZE)
      ],
  ).join("");
}

function safeTokenHashMatch(token: string, storedHash: string) {
  const actual = Buffer.from(hashDialDeviceToken(token), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return (
    actual.length === expected.length &&
    actual.length > 0 &&
    timingSafeEqual(actual, expected)
  );
}

function hasCurrentCrmAccess(user: {
  active: boolean;
  role: string;
  managerAuthorized: boolean;
  roleDefinition: {
    active: boolean;
    permissions: Array<{
      permissionKey: string;
      scope: string;
    }>;
  } | null;
}) {
  if (!user.active) return false;
  if (user.role === "CUSTOM" && !user.roleDefinition?.active) {
    return false;
  }
  const roleUser: RoleUser = {
    role: user.role,
    managerAuthorized: user.managerAuthorized,
    rolePermissions:
      user.role === "CUSTOM"
        ? validGrants(user.roleDefinition?.permissions ?? [])
        : undefined,
  };
  return Boolean(
    crmScopeFor(roleUser, "crm.read") &&
      crmScopeFor(roleUser, "crm.write"),
  );
}

export function isDeviceOnline(
  lastHeartbeatAt: Date | null | undefined,
  now: Date,
) {
  if (!lastHeartbeatAt) return false;
  const ageMs = now.getTime() - lastHeartbeatAt.getTime();
  return ageMs >= 0 && ageMs <= DIAL_DEVICE_ONLINE_TTL_MS;
}

export async function createDialDevicePairingCode(
  db: DialerDatabase,
  input: {
    userId: string;
    now?: Date;
    generateCode?: () => string;
  },
) {
  const now = input.now ?? new Date();
  const code = normalizeDialPairingCode(
    input.generateCode?.() ?? randomPairingCode(),
  );
  assertDialPairingToken(code);
  const expiresAt = new Date(
    now.getTime() + PAIRING_CODE_TTL_MS,
  );

  await db.crmOperationReceipt.create({
    data: {
      operationId: hashDialDevicePairingCode(code),
      actorId: input.userId,
      action: DIAL_DEVICE_PAIR_ACTION,
      targetId: input.userId,
      payloadHash: hashDialDevicePairingCode(
        `${code}:${input.userId}`,
      ),
      status: "PENDING",
      expiresAt,
    },
  });

  return {
    qrPayload: buildDialPairingQrPayload(code),
    expiresAt,
  };
}

const publicDeviceSelect = {
  id: true,
  userId: true,
  name: true,
  platform: true,
  appVersion: true,
  online: true,
  lastHeartbeatAt: true,
  revokedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CrmDialDeviceSelect;

export type PublicDialDevice = Prisma.CrmDialDeviceGetPayload<{
  select: typeof publicDeviceSelect;
}>;

const pairingSelect = {
  id: true,
  actorId: true,
  actor: {
    select: {
      active: true,
      name: true,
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
    },
  },
} satisfies Prisma.CrmOperationReceiptSelect;

function safeDialAccountName(name: string | null | undefined) {
  const normalized = name?.trim();
  return normalized ? normalized.slice(0, 100) : "未命名账号";
}

type PairingDatabase = Pick<
  Prisma.TransactionClient,
  "crmOperationReceipt"
>;

function pairingWhere(
  normalizedCode: string,
  now: Date,
): Prisma.CrmOperationReceiptWhereInput {
  return {
    action: DIAL_DEVICE_PAIR_ACTION,
    operationId: hashDialDevicePairingCode(normalizedCode),
    status: "PENDING",
    expiresAt: { gt: now },
    actor: { active: true },
  };
}

async function requirePendingPairing(
  db: PairingDatabase,
  input: {
    normalizedCode: string;
    now: Date;
  },
) {
  const pairing = await db.crmOperationReceipt.findFirst({
    where: pairingWhere(input.normalizedCode, input.now),
    select: pairingSelect,
  });
  if (
    !pairing ||
    !hasCurrentCrmAccess(pairing.actor)
  ) {
    throw new DialerApiError(
      "INVALID_PAIRING_CODE",
      400,
      "配对码无效、已使用或已过期",
    );
  }
  return pairing;
}

function toPublicDevice(
  device: PublicDialDevice,
  now = new Date(),
): PublicDialDevice {
  return {
    id: device.id,
    userId: device.userId,
    name: device.name,
    platform: device.platform,
    appVersion: device.appVersion,
    online:
      device.revokedAt === null &&
      isDeviceOnline(device.lastHeartbeatAt, now),
    lastHeartbeatAt: device.lastHeartbeatAt,
    revokedAt: device.revokedAt,
    createdAt: device.createdAt,
    updatedAt: device.updatedAt,
  };
}

function resolveDialPairingToken(value: string) {
  const normalizedValue = value.trim();
  if (normalizedValue.startsWith(DIAL_PAIRING_QR_FAMILY_PREFIX)) {
    return parseDialPairingQrPayload(normalizedValue);
  }
  return normalizeDialPairingCode(normalizedValue);
}

export async function exchangeDialDevicePairingCode(
  prisma: PrismaClient,
  input: {
    code: string;
    deviceName: string;
    fingerprintHash: string;
    platform?: string;
    appVersion?: string | null;
    now?: Date;
    generateToken?: () => string;
    pairingBudget?: {
      totalMs?: number;
      maxWaitMs?: number;
      transactionTimeoutMs?: number;
      minTransactionMs?: number;
      safetyMs?: number;
      clock?: () => number;
    };
  },
) {
  const now = input.now ?? new Date();
  const normalizedCode = resolveDialPairingToken(input.code);
  const fingerprintHash = input.fingerprintHash;
  assertDialDeviceFingerprint(fingerprintHash);
  const platform = (input.platform ?? "ANDROID").toUpperCase();
  if (platform !== "ANDROID") {
    throw new DialerApiError(
      "INVALID_INPUT",
      400,
      "仅支持安卓外呼设备",
    );
  }
  const pairingBudget = input.pairingBudget;
  const clock = pairingBudget?.clock ?? (() => Date.now());
  const deadlineAt =
    clock() +
    Math.max(
      1,
      Math.floor(
        pairingBudget?.totalMs ??
          DIAL_DEVICE_PAIR_TOTAL_BUDGET_MS,
      ),
    );

  await requirePendingPairing(prisma, {
    normalizedCode,
    now,
  });

  for (
    let attempt = 1;
    attempt <= PAIR_TRANSACTION_MAX_ATTEMPTS;
    attempt += 1
  ) {
    const attemptBudget =
      resolveDialDevicePairingAttemptBudget({
        deadlineAt,
        now: clock(),
        maxWaitMs: pairingBudget?.maxWaitMs,
        transactionTimeoutMs:
          pairingBudget?.transactionTimeoutMs,
        minTransactionMs: pairingBudget?.minTransactionMs,
        safetyMs: pairingBudget?.safetyMs,
      });
    if (!attemptBudget) throw dialerServiceBusyError();
    try {
      return await prisma.$transaction(
        async (tx) => {
          await setDialerTransactionLockTimeoutTx(
            tx,
            attemptBudget.timeout,
          );
          await lockDialerStateTx(tx);
          const pairing = await requirePendingPairing(tx, {
            normalizedCode,
            now,
          });
          const activeDevices = await tx.crmDialDevice.findMany({
            where: {
              revokedAt: null,
              OR: [
                { fingerprintHash },
                { userId: pairing.actorId },
              ],
            },
            select: {
              id: true,
              userId: true,
              fingerprintHash: true,
            },
          });
          const fingerprintDevice = activeDevices.find(
            (device) =>
              device.fingerprintHash === fingerprintHash,
          );
          if (fingerprintDevice) {
            throw deviceBindingError(
              fingerprintDevice.userId === pairing.actorId
                ? "DEVICE_ALREADY_BOUND"
                : "DEVICE_BOUND_TO_ANOTHER_USER",
            );
          }
          if (
            activeDevices.some(
              (device) => device.userId === pairing.actorId,
            )
          ) {
            throw deviceBindingError("USER_ALREADY_HAS_DEVICE");
          }

          const claimed = await tx.crmOperationReceipt.updateMany({
            where: {
              id: pairing.id,
              status: "PENDING",
              expiresAt: { gt: now },
            },
            data: { status: "RUNNING" },
          });
          if (claimed.count !== 1) {
            throw new DialerApiError(
              "INVALID_PAIRING_CODE",
              400,
              "配对码无效、已使用或已过期",
            );
          }

          const token =
            input.generateToken?.() ??
            randomBytes(32).toString("base64url");
          if (!token || token.length < 24) {
            throw new Error("设备令牌生成失败");
          }
          const device = await tx.crmDialDevice.create({
            data: {
              userId: pairing.actorId,
              name: input.deviceName.trim(),
              platform,
              appVersion: input.appVersion?.trim() || null,
              fingerprintHash,
              tokenHash: hashDialDeviceToken(token),
              online: false,
            },
            select: publicDeviceSelect,
          });
          await tx.crmOperationReceipt.update({
            where: { id: pairing.id },
            data: {
              status: "SUCCESS",
              resultJson: { deviceId: device.id },
            },
          });

          return {
            token,
            accountName: safeDialAccountName(pairing.actor.name),
            device: toPublicDevice(device, now),
          };
        },
        {
          maxWait: attemptBudget.maxWait,
          timeout: attemptBudget.timeout,
        },
      );
    } catch (error) {
      if (!isPairingTransactionRetry(error)) throw error;
      if (attempt === PAIR_TRANSACTION_MAX_ATTEMPTS) {
        throw dialerServiceBusyError();
      }
    }
  }
  throw dialerServiceBusyError();
}

const authDeviceSelect = {
  id: true,
  userId: true,
  name: true,
  platform: true,
  appVersion: true,
  online: true,
  lastHeartbeatAt: true,
  revokedAt: true,
  createdAt: true,
  updatedAt: true,
  tokenHash: true,
  user: {
    select: {
      active: true,
      name: true,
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
    },
  },
} satisfies Prisma.CrmDialDeviceSelect;

export type AuthenticatedDialDevice = PublicDialDevice & {
  accountName: string;
};

type AuthenticatedDeviceRow = Prisma.CrmDialDeviceGetPayload<{
  select: typeof authDeviceSelect;
}>;

function authenticatedDialDevice(
  device: AuthenticatedDeviceRow | null,
  token: string,
  now: Date,
): AuthenticatedDialDevice {
  if (
    !device ||
    !hasCurrentCrmAccess(device.user) ||
    device.revokedAt !== null ||
    !safeTokenHashMatch(token, device.tokenHash)
  ) {
    throw invalidDeviceError();
  }
  return {
    ...toPublicDevice(device, now),
    accountName: safeDialAccountName(device.user.name),
  };
}

export async function authenticateDialDevice(
  db: DialerDatabase,
  input: {
    deviceId: string;
    token: string;
    now?: Date;
    lock?: boolean;
  },
): Promise<AuthenticatedDialDevice> {
  const deviceId = input.deviceId.trim();
  const token = input.token.trim();
  if (!deviceId || !token) throw invalidDeviceError();

  if (
    input.lock &&
    "$queryRaw" in db &&
    typeof db.$queryRaw === "function"
  ) {
    await db.$queryRaw(Prisma.sql`
      SELECT "id"
      FROM "CrmDialDevice"
      WHERE "id" = ${deviceId}
      FOR UPDATE
    `);
  }

  const device = await db.crmDialDevice.findUnique({
    where: { id: deviceId },
    select: authDeviceSelect,
  });
  return authenticatedDialDevice(
    device,
    token,
    input.now ?? new Date(),
  );
}

export async function authenticateDialDeviceByToken(
  db: DialerDatabase,
  input: {
    token: string;
    now?: Date;
  },
): Promise<AuthenticatedDialDevice> {
  const token = input.token.trim();
  if (!token) throw invalidDeviceError();
  const device = await db.crmDialDevice.findUnique({
    where: { tokenHash: hashDialDeviceToken(token) },
    select: authDeviceSelect,
  });
  return authenticatedDialDevice(
    device,
    token,
    input.now ?? new Date(),
  );
}

export async function recordDialDeviceHeartbeat(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    token: string;
    appVersion?: string | null;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    const device = await authenticateDialDevice(tx, {
      deviceId: input.deviceId,
      token: input.token,
      now,
      lock: true,
    });
    const heartbeatAt = now;
    const updated = await tx.crmDialDevice.update({
      where: { id: device.id },
      data: {
        online: true,
        lastHeartbeatAt: heartbeatAt,
        ...(input.appVersion !== undefined
          ? { appVersion: input.appVersion?.trim() || null }
          : {}),
      },
      select: publicDeviceSelect,
    });
    return {
      device: toPublicDevice(updated, now),
      serverTime: now,
    };
  });
}

export async function revokeDialDevice(
  prisma: PrismaClient,
  input: {
    deviceId: string;
    byUserId: string;
    revocationReason?: string | null;
    now?: Date;
  },
) {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    await lockDialerStateTx(tx);
    await tx.$queryRaw(Prisma.sql`
      SELECT "id"
      FROM "CrmDialDevice"
      WHERE "id" = ${input.deviceId}
      FOR UPDATE
    `);
    const device = await tx.crmDialDevice.findUnique({
      where: { id: input.deviceId },
      select: {
        id: true,
        userId: true,
        revokedAt: true,
      },
    });
    if (!device || device.userId !== input.byUserId) {
      throw new DialerApiError(
        "FORBIDDEN",
        403,
        "无权撤销该外呼设备",
      );
    }

    const activeCommands = await tx.crmDialCommand.findMany({
      where: {
        deviceId: device.id,
        status: {
          in: [
            "PENDING",
            "RECEIVED",
            "DIALING",
            "CALL_ENDED",
          ],
        },
      },
      select: { id: true, sessionId: true },
    });
    const commandIds = activeCommands.map((command) => command.id);
    if (commandIds.length > 0) {
      await tx.crmDialCommand.updateMany({
        where: {
          id: { in: commandIds },
          status: {
            in: [
              "PENDING",
              "RECEIVED",
              "DIALING",
              "CALL_ENDED",
            ],
          },
        },
        data: {
          status: "CANCELED",
          failureCode: "DEVICE_REVOKED",
        },
      });
      await tx.crmCompanyLease.deleteMany({
        where: { commandId: { in: commandIds } },
      });
      await tx.crmDialSession.updateMany({
        where: { currentCommandId: { in: commandIds } },
        data: { currentCommandId: null },
      });
    }
    await tx.crmDialSession.updateMany({
      where: {
        deviceId: device.id,
        endedAt: null,
        status: {
          in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
        },
      },
      data: {
        status: "PAUSED",
        pauseReason: "DEVICE_REVOKED",
        pausedAt: now,
        lastActivityAt: now,
      },
    });

    const updated = await tx.crmDialDevice.update({
      where: { id: device.id },
      data: {
        revokedAt: device.revokedAt ?? now,
        online: false,
        ...(input.revocationReason !== undefined
          ? { revocationReason: input.revocationReason }
          : {}),
      },
      select: publicDeviceSelect,
    });
    return { device: toPublicDevice(updated, now) };
  });
}

export async function revokeDialDeviceByToken(
  prisma: PrismaClient,
  input: {
    token: string;
    now?: Date;
  },
) {
  const token = input.token.trim();
  if (!token) throw invalidDeviceError();
  const device = await prisma.crmDialDevice.findUnique({
    where: { tokenHash: hashDialDeviceToken(token) },
    select: {
      id: true,
      userId: true,
      revokedAt: true,
      tokenHash: true,
    },
  });
  if (
    !device ||
    device.revokedAt !== null ||
    !safeTokenHashMatch(token, device.tokenHash)
  ) {
    throw invalidDeviceError();
  }

  return revokeDialDevice(prisma, {
    deviceId: device.id,
    byUserId: device.userId,
    revocationReason: "USER_UNBIND",
    now: input.now,
  });
}
