import {
  createHash,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { DialerDatabase } from "./database";
import {
  DialerApiError,
  invalidDeviceError,
} from "./errors";
import { lockDialerStateTx } from "./locks";
import {
  crmScopeFor,
  validGrants,
  type RoleUser,
} from "@/lib/roles/catalog";

export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const DIAL_DEVICE_ONLINE_TTL_MS = 90_000;
export const DIAL_DEVICE_PAIR_ACTION = "CRM_DIAL_DEVICE_PAIR";
export const DIAL_DEVICE_FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;

const PAIRING_CODE_DOMAIN =
  "lawlink:crm-dialer:pairing-code:v1:";
const DEVICE_TOKEN_DOMAIN =
  "lawlink:crm-dialer:device-token:v1:";
const PAIRING_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const FINGERPRINT_ACTIVE_INDEX =
  "crmdialdevice_fingerprint_active_key";
const USER_ACTIVE_INDEX = "crmdialdevice_user_active_key";
const FINGERPRINT_ACTIVE_TARGETS = new Set([
  FINGERPRINT_ACTIVE_INDEX,
  "fingerprinthash",
  "fingerprint_hash",
]);
const USER_ACTIVE_TARGETS = new Set([
  USER_ACTIVE_INDEX,
  "userid",
  "user_id",
]);

type DeviceBindingErrorCode =
  | "DEVICE_BOUND_TO_ANOTHER_USER"
  | "DEVICE_ALREADY_BOUND"
  | "USER_ALREADY_HAS_DEVICE";

function deviceBindingError(
  code: DeviceBindingErrorCode,
): DialerApiError {
  const messages: Record<DeviceBindingErrorCode, string> = {
    DEVICE_BOUND_TO_ANOTHER_USER:
      "该手机已绑定其他账号，请先由原账号解绑",
    DEVICE_ALREADY_BOUND:
      "该手机已绑定当前账号，请先解绑原设备",
    USER_ALREADY_HAS_DEVICE:
      "当前账号已绑定其他外呼设备，请先解绑已有手机",
  };
  return new DialerApiError(
    code as DialerApiError["code"],
    409,
    messages[code],
  );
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

function normalizePrismaTarget(error: unknown) {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== "P2002"
  ) {
    return null;
  }
  const target = error.meta?.target;
  if (Array.isArray(target)) {
    return target.map(String).join(",").toLowerCase();
  }
  return typeof target === "string" ? target.toLowerCase() : null;
}

function isPairingBindingTarget(target: string | null) {
  return Boolean(
    target &&
      (FINGERPRINT_ACTIVE_TARGETS.has(target) ||
        USER_ACTIVE_TARGETS.has(target)),
  );
}

async function mapPairingBindingConflict(
  prisma: PrismaClient,
  error: unknown,
  input: {
    actorId: string;
    fingerprintHash: string;
  },
) {
  const target = normalizePrismaTarget(error);
  if (!isPairingBindingTarget(target)) throw error;

  const conflicts = await prisma.crmDialDevice.findMany({
    where: {
      revokedAt: null,
      OR: [
        { fingerprintHash: input.fingerprintHash },
        { userId: input.actorId },
      ],
    },
    select: {
      id: true,
      userId: true,
      fingerprintHash: true,
    },
  });
  const fingerprintConflict = conflicts.find(
    (device) =>
      device.fingerprintHash === input.fingerprintHash,
  );
  if (fingerprintConflict) {
    throw deviceBindingError(
      fingerprintConflict.userId === input.actorId
        ? "DEVICE_ALREADY_BOUND"
        : "DEVICE_BOUND_TO_ANOTHER_USER",
    );
  }
  if (
    USER_ACTIVE_TARGETS.has(target ?? "") ||
    conflicts.some((device) => device.userId === input.actorId)
  ) {
    throw deviceBindingError("USER_ALREADY_HAS_DEVICE");
  }

  throw error;
}

export function normalizeDialPairingCode(value: string) {
  return value
    .normalize("NFKC")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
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
  const bytes = randomBytes(12);
  return Array.from(
    bytes,
    (byte) => PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length],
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
  if (!/^[A-Z0-9]{8,24}$/.test(code)) {
    throw new Error("外呼设备配对码格式无效");
  }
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

  return { code, expiresAt };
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
  },
) {
  const now = input.now ?? new Date();
  const normalizedCode = normalizeDialPairingCode(input.code);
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

  let actorId: string | null = null;
  try {
    return await prisma.$transaction(async (tx) => {
      await lockDialerStateTx(tx);
      const pairing = await tx.crmOperationReceipt.findFirst({
        where: {
          action: DIAL_DEVICE_PAIR_ACTION,
          operationId: hashDialDevicePairingCode(normalizedCode),
          status: "PENDING",
          expiresAt: { gt: now },
          actor: { active: true },
        },
        select: {
          id: true,
          actorId: true,
          actor: {
            select: {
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
            },
          },
        },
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
      actorId = pairing.actorId;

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
        (device) => device.fingerprintHash === fingerprintHash,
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

      return { token, device: toPublicDevice(device, now) };
    });
  } catch (error) {
    if (!actorId) throw error;
    await mapPairingBindingConflict(prisma, error, {
      actorId,
      fingerprintHash,
    });
    throw error;
  }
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

export type AuthenticatedDialDevice = PublicDialDevice;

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
  if (
    !device ||
    !hasCurrentCrmAccess(device.user) ||
    device.revokedAt !== null ||
    !safeTokenHashMatch(token, device.tokenHash)
  ) {
    throw invalidDeviceError();
  }

  return toPublicDevice(device, input.now ?? new Date());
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
      },
      select: publicDeviceSelect,
    });
    return { device: toPublicDevice(updated, now) };
  });
}
