// @vitest-environment node
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import {
  createDialDevicePairingCode,
  exchangeDialDevicePairingCode,
  hashDialDevicePairingCode,
  hashDialDeviceToken,
  parseDialPairingQrPayload,
  recordDialDeviceHeartbeat,
  revokeDialDeviceByToken,
} from "@/server/crm/dialer/devices";
import { DIALER_STATE_LOCK_KEY } from "@/server/crm/dialer/locks";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;

function databaseUrlFailure(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼设备绑定测试必须使用 PostgreSQL URL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼设备绑定测试只允许本地 PostgreSQL";
  }
  const schema = parsed.searchParams.get("schema") ?? "";
  if (!/^crm_dialer_test_[a-z0-9_]+$/.test(schema)) {
    return "外呼设备绑定测试必须使用 crm_dialer_test_ 前缀的隔离 schema";
  }
  if (productionMarker.test(schema)) {
    return "外呼设备绑定测试 schema 含生产标记";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) {
  throw new Error(configFailure);
}

const NOW = new Date("2099-12-08T10:00:00+08:00");
function fingerprint(seed: string) {
  return seed.repeat(64).slice(0, 64);
}

let prisma: PrismaClient;

function newPrismaClient() {
  return new PrismaClient({
    datasources: { db: { url: configuredUrl } },
  });
}

async function createActor(
  label: string,
  db: PrismaClient = prisma,
) {
  const marker = randomUUID();
  return db.user.create({
    data: {
      name: `外呼设备绑定测试${label}-${marker}`,
      email: `dialer-device-${label}-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: "CLIENT_ADVISOR",
    },
    select: { id: true },
  });
}

async function pairingCode(
  userId: string,
  suffix: string,
  db: PrismaClient = prisma,
) {
  const generatedCode = `${suffix}-${randomUUID()}`
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/[01IO]/g, "2")
    .padEnd(24, "2")
    .slice(0, 24);
  return createDialDevicePairingCode(db, {
    userId,
    now: NOW,
    generateCode: () => generatedCode,
  });
}

function pairingToken(pairing: { qrPayload: string }) {
  return parseDialPairingQrPayload(pairing.qrPayload);
}

async function createDevice(input: {
  userId: string;
  fingerprintHash: string;
  revoked?: boolean;
  token?: string;
}) {
  const token =
    input.token ?? `token-${randomUUID()}-${randomUUID()}`;
  const device = await prisma.crmDialDevice.create({
    data: {
      userId: input.userId,
      name: `既有设备-${randomUUID()}`,
      tokenHash: hashDialDeviceToken(token),
      fingerprintHash: input.fingerprintHash,
      revokedAt: input.revoked ? new Date(NOW.getTime() - 1_000) : null,
      revocationReason: input.revoked ? "TEST_REVOKED" : null,
    },
  });
  return { ...device, token };
}

async function receiptStatus(
  code: string,
  db: PrismaClient = prisma,
) {
  return db.crmOperationReceipt.findFirstOrThrow({
    where: {
      action: "CRM_DIAL_DEVICE_PAIR",
      operationId: hashDialDevicePairingCode(code),
    },
    select: { status: true, resultJson: true },
  });
}

function exchange(input: {
  code: string;
  deviceName: string;
  fingerprintHash?: string;
  pairingBudget?: {
    totalMs?: number;
    maxWaitMs?: number;
    transactionTimeoutMs?: number;
    minTransactionMs?: number;
    safetyMs?: number;
    clock?: () => number;
  };
}, db: PrismaClient = prisma) {
  return exchangeDialDevicePairingCode(db, {
    code: input.code,
    deviceName: input.deviceName,
    platform: "ANDROID",
    fingerprintHash: input.fingerprintHash,
    now: NOW,
    generateToken: () => `token-${randomUUID()}-${randomUUID()}`,
    pairingBudget: input.pairingBudget,
  } as never);
}

describe.skipIf(!configuredUrl)("外呼设备唯一绑定", () => {
  beforeAll(() => {
    prisma = newPrismaClient();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it("非法指纹不创建设备且配对码保持可重试", async () => {
    const actor = await createActor("invalid");
    const pairing = await pairingCode(actor.id, "invalid");

    await expect(
      exchange({
        code: pairingToken(pairing),
        deviceName: "非法指纹手机",
        fingerprintHash: "A".repeat(64),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      status: 400,
    });

    await expect(receiptStatus(pairingToken(pairing))).resolves.toMatchObject({
      status: "PENDING",
      resultJson: null,
    });
    expect(
      await prisma.crmDialDevice.count({
        where: { userId: actor.id },
      }),
    ).toBe(0);
  });

  it("同指纹绑定其他账号时拒绝且不消耗配对码", async () => {
    const owner = await createActor("owner");
    const other = await createActor("other");
    const fingerprintHash = fingerprint("a");
    const existing = await createDevice({
      userId: owner.id,
      fingerprintHash,
    });
    const pairing = await pairingCode(other.id, "cross");
    await expect(receiptStatus(pairingToken(pairing))).resolves.toMatchObject({
      status: "PENDING",
      resultJson: null,
    });

    await expect(
      exchange({
        code: pairingToken(pairing),
        deviceName: "跨账号手机",
        fingerprintHash,
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_BOUND_TO_ANOTHER_USER",
      status: 409,
    });

    await expect(receiptStatus(pairingToken(pairing))).resolves.toMatchObject({
      status: "PENDING",
      resultJson: null,
    });
    expect(
      await prisma.crmDialDevice.count({
        where: { userId: other.id },
      }),
    ).toBe(0);
    expect(
      await prisma.crmDialDevice.findUniqueOrThrow({
        where: { id: existing.id },
        select: { userId: true, revokedAt: true },
      }),
    ).toEqual({ userId: owner.id, revokedAt: null });
  });

  it("同账号重复绑定与每账号第二台分别返回稳定错误", async () => {
    const actor = await createActor("same-user");
    const fingerprintA = fingerprint("b");
    const fingerprintB = fingerprint("c");
    await createDevice({
      userId: actor.id,
      fingerprintHash: fingerprintA,
    });

    const duplicate = await pairingCode(actor.id, "duplicate");
    await expect(
      exchange({
        code: pairingToken(duplicate),
        deviceName: "同账号重复手机",
        fingerprintHash: fingerprintA,
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_ALREADY_BOUND",
      status: 409,
    });
    await expect(
      receiptStatus(pairingToken(duplicate)),
    ).resolves.toMatchObject({ status: "PENDING", resultJson: null });

    const second = await pairingCode(actor.id, "second");
    await expect(
      exchange({
        code: pairingToken(second),
        deviceName: "第二台手机",
        fingerprintHash: fingerprintB,
      }),
    ).rejects.toMatchObject({
      code: "USER_ALREADY_HAS_DEVICE",
      status: 409,
    });
    await expect(
      receiptStatus(pairingToken(second)),
    ).resolves.toMatchObject({ status: "PENDING", resultJson: null });
    expect(
      await prisma.crmDialDevice.count({
        where: { userId: actor.id, revokedAt: null },
      }),
    ).toBe(1);
  });

  it("撤销设备可由另一账号重新绑定且新设备持久化指纹", async () => {
    const previous = await createActor("previous");
    const next = await createActor("next");
    const fingerprintHash = fingerprint("d");
    await createDevice({
      userId: previous.id,
      fingerprintHash,
      revoked: true,
    });
    const pairing = await pairingCode(next.id, "rebind");

    const result = await exchange({
      code: pairing.qrPayload,
      deviceName: "重新绑定手机",
      fingerprintHash,
    });

    expect(result.device.userId).toBe(next.id);
    expect(
      await prisma.crmDialDevice.findUniqueOrThrow({
        where: { id: result.device.id },
        select: {
          userId: true,
          fingerprintHash: true,
          revokedAt: true,
        },
      }),
    ).toEqual({
      userId: next.id,
      fingerprintHash,
      revokedAt: null,
    });
    await expect(receiptStatus(pairingToken(pairing))).resolves.toMatchObject({
      status: "SUCCESS",
      resultJson: { deviceId: result.device.id },
    });
  });

  it("设备 token 自助撤销只撤销自身，记录 USER_UNBIND 并立即失效隐藏", async () => {
    const owner = await createActor("self-revoke-owner");
    const other = await createActor("self-revoke-other");
    const ownerDevice = await createDevice({
      userId: owner.id,
      fingerprintHash: fingerprint("8"),
      token: `owner-${randomUUID()}-${randomUUID()}`,
    });
    const otherDevice = await createDevice({
      userId: other.id,
      fingerprintHash: fingerprint("9"),
      token: `other-${randomUUID()}-${randomUUID()}`,
    });
    const revokedAt = new Date(NOW.getTime() + 1_000);

    await revokeDialDeviceByToken(prisma, {
      token: ownerDevice.token,
      now: revokedAt,
    });

    await expect(
      prisma.crmDialDevice.findUniqueOrThrow({
        where: { id: ownerDevice.id },
        select: {
          revokedAt: true,
          revocationReason: true,
          online: true,
        },
      }),
    ).resolves.toEqual({
      revokedAt,
      revocationReason: "USER_UNBIND",
      online: false,
    });
    await expect(
      prisma.crmDialDevice.findUniqueOrThrow({
        where: { id: otherDevice.id },
        select: { revokedAt: true, revocationReason: true },
      }),
    ).resolves.toEqual({
      revokedAt: null,
      revocationReason: null,
    });
    await expect(
      recordDialDeviceHeartbeat(prisma, {
        deviceId: ownerDevice.id,
        token: ownerDevice.token,
        now: revokedAt,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_DEVICE",
      status: 401,
    });
    await expect(
      prisma.crmDialDevice.findMany({
        where: { userId: owner.id, revokedAt: null },
        select: { id: true },
      }),
    ).resolves.toEqual([]);
  });

  it("账号停用或 CRM 权限收回后，原设备 token 仍可自助撤销", async () => {
    const inactive = await createActor("revoke-inactive");
    const inactiveDevice = await createDevice({
      userId: inactive.id,
      fingerprintHash: fingerprint("0"),
      token: `inactive-${randomUUID()}-${randomUUID()}`,
    });
    await prisma.user.update({
      where: { id: inactive.id },
      data: { active: false },
    });

    const roleMarker = randomUUID();
    const role = await prisma.roleDefinition.create({
      data: {
        name: `外呼撤销无权限角色-${roleMarker}`,
        normalizedName: `外呼撤销无权限角色-${roleMarker}`,
      },
      select: { id: true },
    });
    const revokedPermissions =
      await createActor("revoke-no-crm-permission");
    const permissionDevice = await createDevice({
      userId: revokedPermissions.id,
      fingerprintHash: fingerprint("3"),
      token: `permission-${randomUUID()}-${randomUUID()}`,
    });
    await prisma.user.update({
      where: { id: revokedPermissions.id },
      data: {
        role: "CUSTOM",
        roleDefinitionId: role.id,
      },
    });

    const revokedAt = new Date(NOW.getTime() + 2_000);
    await revokeDialDeviceByToken(prisma, {
      token: inactiveDevice.token,
      now: revokedAt,
    });
    await revokeDialDeviceByToken(prisma, {
      token: permissionDevice.token,
      now: revokedAt,
    });

    for (const device of [inactiveDevice, permissionDevice]) {
      await expect(
        prisma.crmDialDevice.findUniqueOrThrow({
          where: { id: device.id },
          select: {
            revokedAt: true,
            revocationReason: true,
          },
        }),
      ).resolves.toEqual({
        revokedAt,
        revocationReason: "USER_UNBIND",
      });
      await expect(
        recordDialDeviceHeartbeat(prisma, {
          deviceId: device.id,
          token: device.token,
          now: revokedAt,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_DEVICE",
        status: 401,
      });
    }
  });

  it("两个独立连接并发兑换同指纹时仅一个成功且失败 receipt 可重试", async () => {
    const first = await createActor("concurrent-fingerprint-a");
    const second = await createActor("concurrent-fingerprint-b");
    const fingerprintHash = fingerprint("e");
    const firstPairing = await pairingCode(first.id, "concurrent-a");
    const secondPairing = await pairingCode(second.id, "concurrent-b");
    const firstClient = newPrismaClient();
    const secondClient = newPrismaClient();

    try {
      let release: () => void = () => undefined;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const start = (
        client: PrismaClient,
        code: string,
        deviceName: string,
      ) =>
        barrier.then(() =>
          exchange(
            { code, deviceName, fingerprintHash },
            client,
          ),
        );
      const requests = [
        start(firstClient, pairingToken(firstPairing), "并发手机甲"),
        start(secondClient, pairingToken(secondPairing), "并发手机乙"),
      ];
      release();

      const settled = await Promise.allSettled(requests);
      expect(
        settled.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const rejection = settled.find(
        (result) => result.status === "rejected",
      );
      expect(rejection).toMatchObject({
        status: "rejected",
        reason: {
          code: "DEVICE_BOUND_TO_ANOTHER_USER",
          status: 409,
        },
      });
      expect(
        await prisma.crmDialDevice.count({
          where: { fingerprintHash, revokedAt: null },
        }),
      ).toBe(1);

      const loserIndex = settled[0].status === "fulfilled" ? 1 : 0;
      const loserPairing =
        loserIndex === 0 ? firstPairing : secondPairing;
      const winnerPairing =
        loserIndex === 0 ? secondPairing : firstPairing;
      const loserActorId =
        loserIndex === 0 ? first.id : second.id;
      const winnerReceipt = await receiptStatus(
        pairingToken(winnerPairing),
      );
      expect(winnerReceipt.status).toBe("SUCCESS");
      expect(winnerReceipt.resultJson).toMatchObject({
        deviceId: expect.any(String),
      });
      await expect(
        receiptStatus(pairingToken(loserPairing)),
      ).resolves.toMatchObject({ status: "PENDING", resultJson: null });
      expect(
        await prisma.crmDialDevice.count({
          where: { userId: loserActorId },
        }),
      ).toBe(0);
    } finally {
      await Promise.all([
        firstClient.$disconnect(),
        secondClient.$disconnect(),
      ]);
    }
  });

  it("两个独立连接并发兑换同一用户时仅一个成功且失败 receipt 可重试", async () => {
    const actor = await createActor("concurrent-user");
    const firstFingerprint = fingerprint("f");
    const secondFingerprint = fingerprint("6");
    const firstPairing = await pairingCode(actor.id, "user-a");
    const secondPairing = await pairingCode(actor.id, "user-b");
    const firstClient = newPrismaClient();
    const secondClient = newPrismaClient();

    try {
      let release: () => void = () => undefined;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      const start = (
        client: PrismaClient,
        code: string,
        deviceName: string,
        fingerprintHash: string,
      ) =>
        barrier.then(() =>
          exchange(
            { code, deviceName, fingerprintHash },
            client,
          ),
        );
      const requests = [
        start(
          firstClient,
          pairingToken(firstPairing),
          "同账号并发甲",
          firstFingerprint,
        ),
        start(
          secondClient,
          pairingToken(secondPairing),
          "同账号并发乙",
          secondFingerprint,
        ),
      ];
      release();

      const settled = await Promise.allSettled(requests);
      expect(
        settled.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const rejection = settled.find(
        (result) => result.status === "rejected",
      );
      expect(rejection).toMatchObject({
        status: "rejected",
        reason: {
          code: "USER_ALREADY_HAS_DEVICE",
          status: 409,
        },
      });
      expect(
        await prisma.crmDialDevice.count({
          where: { userId: actor.id, revokedAt: null },
        }),
      ).toBe(1);

      const loserIndex = settled[0].status === "fulfilled" ? 1 : 0;
      const loserPairing =
        loserIndex === 0 ? firstPairing : secondPairing;
      const winnerPairing =
        loserIndex === 0 ? secondPairing : firstPairing;
      const winnerReceipt = await receiptStatus(
        pairingToken(winnerPairing),
      );
      expect(winnerReceipt.status).toBe("SUCCESS");
      expect(winnerReceipt.resultJson).toMatchObject({
        deviceId: expect.any(String),
      });
      await expect(
        receiptStatus(pairingToken(loserPairing)),
      ).resolves.toMatchObject({ status: "PENDING", resultJson: null });
    } finally {
      await Promise.all([
        firstClient.$disconnect(),
        secondClient.$disconnect(),
      ]);
    }
  });

  it("advisory lock 超时在短预算内失败且释放后同一码可成功", async () => {
    const actor = await createActor("advisory-timeout");
    const fingerprintHash = fingerprint("7");
    const pairing = await pairingCode(actor.id, "lock-timeout");
    const holder = newPrismaClient();
    const contender = newPrismaClient();
    let releaseLock: () => void = () => undefined;
    let markLocked: () => void = () => undefined;
    const lockHeld = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    const holdUntil = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    try {
      const holderTransaction = holder.$transaction(
        async (tx) => {
          await tx.$executeRaw(
            Prisma.sql`
              SELECT pg_advisory_xact_lock(
                hashtextextended(${DIALER_STATE_LOCK_KEY}, 0)
              )
            `,
          );
          markLocked();
          await holdUntil;
        },
        { maxWait: 5_000, timeout: 10_000 },
      );
      await lockHeld;

      const startedAt = Date.now();
      await expect(
        exchange(
          {
            code: pairingToken(pairing),
            deviceName: "锁超时手机",
            fingerprintHash,
            pairingBudget: {
              totalMs: 1_200,
              maxWaitMs: 100,
              transactionTimeoutMs: 300,
              minTransactionMs: 100,
              safetyMs: 50,
            },
          },
          contender,
        ),
      ).rejects.toMatchObject({
        code: "SERVICE_BUSY",
        status: 503,
        retryable: true,
      });
      const elapsedMs = Date.now() - startedAt;
      process.stderr.write(
        `DIALER_ADVISORY_LOCK_TIMEOUT_ELAPSED_MS=${elapsedMs}\n`,
      );
      expect(elapsedMs).toBeGreaterThanOrEqual(600);
      expect(elapsedMs).toBeLessThan(1_800);
      await expect(receiptStatus(pairingToken(pairing))).resolves.toMatchObject({
        status: "PENDING",
        resultJson: null,
      });
      expect(
        await prisma.crmDialDevice.count({
          where: { userId: actor.id },
        }),
      ).toBe(0);

      releaseLock();
      await holderTransaction;

      const retried = await exchange(
        {
          code: pairingToken(pairing),
          deviceName: "锁释放后重试手机",
          fingerprintHash,
          pairingBudget: {
            totalMs: 1_200,
            maxWaitMs: 100,
            transactionTimeoutMs: 300,
            minTransactionMs: 100,
            safetyMs: 50,
          },
        },
        contender,
      );
      expect(retried.device.userId).toBe(actor.id);
      await expect(receiptStatus(pairingToken(pairing))).resolves.toMatchObject({
        status: "SUCCESS",
        resultJson: { deviceId: retried.device.id },
      });
    } finally {
      releaseLock();
      await Promise.all([
        holder.$disconnect(),
        contender.$disconnect(),
      ]);
    }
  });
});
