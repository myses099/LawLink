// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { ActionError } from "@/lib/action-error";

const database = vi.hoisted(() => ({
  crmOperationReceipt: {
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  crmDialDevice: {
    create: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  crmDialCommand: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
  crmCompanyLease: {
    deleteMany: vi.fn(),
  },
  crmDialSession: {
    updateMany: vi.fn(),
  },
  $executeRaw: vi.fn(),
  $queryRaw: vi.fn(),
  $transaction: vi.fn(),
}));

const crmSession = vi.hoisted(() => ({
  requireCrmSession: vi.fn(),
}));
const qrCode = vi.hoisted(() => ({
  toDataURL: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: database }));
vi.mock("@/lib/crm/session", () => ({
  requireCrmSession: crmSession.requireCrmSession,
}));
vi.mock("qrcode", () => ({
  default: { toDataURL: qrCode.toDataURL },
  toDataURL: qrCode.toDataURL,
}));

import {
  authenticateDialDevice,
  authenticateDialDeviceByToken,
  buildDialPairingQrPayload,
  createDialDevicePairingCode,
  exchangeDialDevicePairingCode,
  hashDialDevicePairingCode,
  hashDialDeviceToken,
  isDeviceOnline,
  parseDialPairingQrPayload,
  revokeDialDeviceByToken,
  resolveDialDevicePairingAttemptBudget,
  DIAL_PAIRING_QR_PREFIX,
  DIAL_PAIRING_TOKEN_ALPHABET_SIZE,
  DIAL_PAIRING_TOKEN_LENGTH,
  DIAL_DEVICE_PAIR_TOTAL_BUDGET_MS,
  DIAL_DEVICE_ONLINE_TTL_MS,
  PAIRING_CODE_TTL_MS,
} from "@/server/crm/dialer/devices";
import { createDialDevicePairingCodeAction } from "@/server/crm/dialer/actions";
import {
  advanceDialCommandCompletion,
  advanceDialCommandStatus,
  DIALER_COMMAND_TTL_MS,
  DIALER_COMMAND_LEASE_SAFETY_MS,
  DIALER_EXPIRED_CLEANUP_BATCH_SIZE,
  DIALER_LONG_POLL_MAX_MS,
  getNextDialCommand,
  resolveDialCommandTiming,
} from "@/server/crm/dialer/commands";

const NOW = new Date("2026-12-05T10:00:00+08:00");
const TOKEN = "test-device-token-with-at-least-32-bytes";
const PAIRING_TOKEN = "ABCD2345EFGH6789JKLMNPQR";
const FINGERPRINT_A = "a".repeat(64);
const FINGERPRINT_B = "b".repeat(64);

type PairingExchangeInput = {
  code: string;
  deviceName: string;
  platform?: string;
  appVersion?: string | null;
  fingerprintHash?: string;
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
};

function exchangePairing(input: PairingExchangeInput) {
  return exchangeDialDevicePairingCode(database as never, input as never);
}

function pendingPairing(
  actorId = "user-a",
  token = "ABCD2345EFGH",
) {
  return {
    id: "pair-1",
    actorId,
    action: "CRM_DIAL_DEVICE_PAIR",
    operationId: hashDialDevicePairingCode(token),
    status: "PENDING",
    expiresAt: new Date(NOW.getTime() + 60_000),
    actor: {
      active: true,
      name: "王律师",
      role: "CLIENT_ADVISOR",
      managerAuthorized: false,
      roleDefinition: null,
    },
  };
}

function p2002(target: string | string[]) {
  return new Prisma.PrismaClientKnownRequestError(
    "Unique constraint failed",
    {
      code: "P2002",
      clientVersion: "5.22.0",
      meta: { target },
    },
  );
}

function p2028() {
  return new Prisma.PrismaClientKnownRequestError(
    "Transaction already closed: could not obtain lock",
    {
      code: "P2028",
      clientVersion: "5.22.0",
    },
  );
}

function p2010LockTimeout() {
  return new Prisma.PrismaClientKnownRequestError(
    "Raw query failed. Code: `P2010`",
    {
      code: "P2010",
      clientVersion: "5.22.0",
      meta: {
        code: "55P03",
        message:
          "ERROR: canceling statement due to lock timeout",
      },
    },
  );
}

function executeSql(call: unknown) {
  const sql = call as
    | {
        strings?: readonly string[];
        values?: readonly unknown[];
      }
    | undefined;
  return {
    text: sql?.strings?.join("?") ?? "",
    values: sql?.values ?? [],
  };
}

function isSetLockTimeoutCall(call: unknown) {
  return /set_config\s*\(\s*'lock_timeout'/.test(
    executeSql(call).text,
  );
}

function isAdvisoryLockCall(call: unknown) {
  return executeSql(call).text.includes(
    "pg_advisory_xact_lock",
  );
}

function deviceRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "device-a",
    userId: "user-a",
    name: "销售手机",
    platform: "ANDROID",
    appVersion: "1.0.0",
    online: false,
    lastHeartbeatAt: null,
    revokedAt: null,
    tokenHash: hashDialDeviceToken(TOKEN),
    user: {
      active: true,
      name: "王律师",
      role: "CLIENT_ADVISOR",
      managerAuthorized: false,
      roleDefinition: null,
    },
    ...overrides,
  };
}

describe("外呼设备配对与鉴权", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    database.$executeRaw.mockResolvedValue(undefined);
    database.crmDialDevice.findMany.mockResolvedValue([]);
    database.$transaction.mockImplementation(async (callback) =>
      callback(database),
    );
  });

  describe("二维码绑定载荷契约", () => {
    it("二维码载荷可严格 round-trip 且保持约 120 bit 熵", () => {
      const payload = buildDialPairingQrPayload(PAIRING_TOKEN);

      expect(payload).toBe(
        `${DIAL_PAIRING_QR_PREFIX}${PAIRING_TOKEN}`,
      );
      expect(parseDialPairingQrPayload(payload)).toBe(
        PAIRING_TOKEN,
      );
      expect(DIAL_PAIRING_TOKEN_LENGTH).toBe(24);
      expect(
        Math.log2(DIAL_PAIRING_TOKEN_ALPHABET_SIZE) *
          DIAL_PAIRING_TOKEN_LENGTH,
      ).toBe(120);
    });

    it.each([
      [
        "错误版本前缀",
        `lawlink-pair:v2:${PAIRING_TOKEN}`,
      ],
      [
        "令牌少一位",
        `${DIAL_PAIRING_QR_PREFIX}${PAIRING_TOKEN.slice(0, -1)}`,
      ],
      [
        "令牌多一位",
        `${DIAL_PAIRING_QR_PREFIX}${PAIRING_TOKEN}2`,
      ],
      [
        "令牌含歧义字符",
        `${DIAL_PAIRING_QR_PREFIX}OOOOOOOOOOOOOOOOOOOOOOOO`,
      ],
    ])("%s时拒绝解析", (_label, payload) => {
      expect(() => parseDialPairingQrPayload(payload)).toThrow(
        "绑定二维码无效",
      );
    });

    it("构建器拒绝不符合共享契约的令牌", () => {
      expect(() => buildDialPairingQrPayload("short")).toThrow(
        "绑定二维码令牌无效",
      );
    });
  });

  it("二维码载荷只含一次性令牌且服务端只落域隔离哈希", async () => {
    database.crmOperationReceipt.create.mockResolvedValue({ id: "pair-1" });

    const result = await createDialDevicePairingCode(database as never, {
      userId: "user-a",
      now: NOW,
      generateCode: () => PAIRING_TOKEN,
    });

    expect(result).toEqual({
      qrPayload: `${DIAL_PAIRING_QR_PREFIX}${PAIRING_TOKEN}`,
      expiresAt: new Date(NOW.getTime() + PAIRING_CODE_TTL_MS),
    });
    expect(result).not.toHaveProperty("code");
    const serializedResult = JSON.stringify(result);
    expect(serializedResult).not.toContain("lawlink.hlhlawyer.cn");
    expect(serializedResult).not.toContain("user-a");
    expect(serializedResult).not.toContain(
      hashDialDevicePairingCode(PAIRING_TOKEN),
    );
    expect(database.crmOperationReceipt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: "user-a",
        action: "CRM_DIAL_DEVICE_PAIR",
        operationId: hashDialDevicePairingCode(PAIRING_TOKEN),
        status: "PENDING",
        expiresAt: new Date(NOW.getTime() + PAIRING_CODE_TTL_MS),
      }),
    });
    expect(
      JSON.stringify(
        database.crmOperationReceipt.create.mock.calls[0],
      ),
    ).not.toContain(PAIRING_TOKEN);
  });

  it("销售端配对 action 在服务端生成二维码 data URL", async () => {
    const qrDataUrl = "data:image/png;base64,dGVzdC1xcg==";
    crmSession.requireCrmSession.mockResolvedValue({
      session: { user: { id: "user-a" } },
      scope: "OWN",
    });
    database.crmOperationReceipt.create.mockResolvedValue({ id: "pair-1" });
    qrCode.toDataURL.mockResolvedValue(qrDataUrl);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);

    try {
      const result = await createDialDevicePairingCodeAction();

      expect(Object.keys(result).sort()).toEqual([
        "expiresAt",
        "qrDataUrl",
      ]);
      expect(result.qrDataUrl).toBe(qrDataUrl);
      expect(result.expiresAt).toEqual(
        new Date(NOW.getTime() + PAIRING_CODE_TTL_MS),
      );
      expect(qrCode.toDataURL).toHaveBeenCalledWith(
        expect.stringMatching(
          /^lawlink-pair:v1:[A-Z0-9]{24}$/,
        ),
        expect.any(Object),
      );
      const encodedPayload = qrCode.toDataURL.mock
        .calls[0]?.[0] as string;
      const encodedToken =
        parseDialPairingQrPayload(encodedPayload);
      expect(encodedToken).toMatch(/^[A-Z0-9]{24}$/);
      const serializedResult = JSON.stringify(result);
      expect(serializedResult).not.toContain("lawlink.hlhlawyer.cn");
      expect(serializedResult).not.toContain(DIAL_PAIRING_QR_PREFIX);
      expect(serializedResult).not.toContain("user-a");
      expect(serializedResult).not.toContain(
        hashDialDevicePairingCode(encodedToken),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("二维码生成异常转换为固定 ActionError 且不泄露内部信息", async () => {
    crmSession.requireCrmSession.mockResolvedValue({
      session: { user: { id: "user-a" } },
      scope: "OWN",
    });
    database.crmOperationReceipt.create.mockResolvedValue({ id: "pair-1" });
    qrCode.toDataURL.mockRejectedValueOnce(
      new Error("qrcode internal secret: stack and implementation detail"),
    );

    const error = await createDialDevicePairingCodeAction().catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(ActionError);
    expect(error).toMatchObject({
      message: "二维码生成失败，请稍后重试",
      digest: "ACTION_ERROR:二维码生成失败，请稍后重试",
    });
    expect(
      JSON.stringify({
        message: (error as Error).message,
        digest: (error as Error & { digest?: string }).digest,
        stack: (error as Error).stack,
      }),
    ).not.toContain("qrcode internal secret");
  });

  it("旧版原始配对码仍兼容，兑换只存设备令牌哈希", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({ count: 1 });
    database.crmDialDevice.create.mockResolvedValue(
      deviceRow({
        userId: "user-a",
        tokenHash: hashDialDeviceToken(TOKEN),
      }),
    );
    database.crmOperationReceipt.update.mockResolvedValue({ id: "pair-1" });

    const result = await exchangePairing({
      code: "abcd 2345 efgh",
      deviceName: "销售手机",
      platform: "ANDROID",
      appVersion: "1.2.3",
      fingerprintHash: FINGERPRINT_A,
      now: NOW,
      generateToken: () => TOKEN,
    });

    expect(result.token).toBe(TOKEN);
    expect(result.accountName).toBe("王律师");
    expect(JSON.stringify(result.accountName)).not.toContain("@");
    expect(result).not.toHaveProperty("email");
    expect(result.device).not.toHaveProperty("email");
    expect(result.device).not.toHaveProperty("tokenHash");
    expect(database.crmDialDevice.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "user-a",
        name: "销售手机",
        platform: "ANDROID",
        appVersion: "1.2.3",
        fingerprintHash: FINGERPRINT_A,
        tokenHash: hashDialDeviceToken(TOKEN),
      }),
      select: expect.any(Object),
    });
    expect(
      JSON.stringify([
        ...database.crmDialDevice.create.mock.calls,
        ...database.crmOperationReceipt.update.mock.calls,
      ]),
    ).not.toContain(TOKEN);
    expect(
      database.crmOperationReceipt.findFirst.mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      database.$executeRaw.mock.invocationCallOrder[0],
    );
    const executeCalls = database.$executeRaw.mock.calls;
    expect(isSetLockTimeoutCall(executeCalls[0]?.[0])).toBe(true);
    expect(isAdvisoryLockCall(executeCalls[1]?.[0])).toBe(true);
    expect(
      database.$executeRaw.mock.invocationCallOrder[1],
    ).toBeLessThan(
      database.crmOperationReceipt.findFirst.mock
        .invocationCallOrder[1],
    );
  });

  it("兑换会统一 trim 完整二维码载荷并只哈希解析出的令牌", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing("user-a", PAIRING_TOKEN),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({ count: 1 });
    database.crmDialDevice.create.mockResolvedValue(
      deviceRow({
        userId: "user-a",
        tokenHash: hashDialDeviceToken(TOKEN),
      }),
    );
    database.crmOperationReceipt.update.mockResolvedValue({ id: "pair-1" });

    const result = await exchangePairing({
      code: `  ${buildDialPairingQrPayload(PAIRING_TOKEN)}
`,
      deviceName: "扫码手机",
      platform: "ANDROID",
      fingerprintHash: FINGERPRINT_A,
      now: NOW,
      generateToken: () => TOKEN,
    });

    expect(result.token).toBe(TOKEN);
    expect(database.crmOperationReceipt.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          operationId: hashDialDevicePairingCode(PAIRING_TOKEN),
        }),
      }),
    );
  });

  it("同指纹已绑定其他账号时返回跨账号稳定错误且不创建设备", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmDialDevice.findMany.mockResolvedValue([
      {
        id: "device-b",
        userId: "user-b",
        fingerprintHash: FINGERPRINT_A,
      },
    ]);

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "跨账号手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_BOUND_TO_ANOTHER_USER",
      status: 409,
    });
    expect(database.crmOperationReceipt.updateMany).not.toHaveBeenCalled();
    expect(database.crmDialDevice.create).not.toHaveBeenCalled();
    expect(
      database.crmOperationReceipt.update,
    ).not.toHaveBeenCalled();
  });

  it("同指纹已绑定当前账号时返回重复设备稳定错误", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmDialDevice.findMany.mockResolvedValue([
      {
        id: "device-a",
        userId: "user-a",
        fingerprintHash: FINGERPRINT_A,
      },
    ]);

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "重复手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "DEVICE_ALREADY_BOUND",
      status: 409,
    });
    expect(database.crmOperationReceipt.updateMany).not.toHaveBeenCalled();
    expect(database.crmDialDevice.create).not.toHaveBeenCalled();
  });

  it("当前账号已有另一活动设备时返回每用户仅一机错误", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmDialDevice.findMany.mockResolvedValue([
      {
        id: "device-a",
        userId: "user-a",
        fingerprintHash: FINGERPRINT_B,
      },
    ]);

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "第二台手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "USER_ALREADY_HAS_DEVICE",
      status: 409,
    });
    expect(database.crmOperationReceipt.updateMany).not.toHaveBeenCalled();
    expect(database.crmDialDevice.create).not.toHaveBeenCalled();
  });

  it.each([
    ["缺失", undefined],
    ["大写", "A".repeat(64)],
    ["过短", "a".repeat(63)],
    ["过长", "a".repeat(65)],
    ["非十六进制", `${"a".repeat(63)}g`],
  ])(
    "指纹%s时返回 400 且不读取或消耗配对码",
    async (_label, fingerprintHash) => {
      await expect(
        exchangePairing({
          code: "ABCD2345EFGH",
          deviceName: "非法指纹手机",
          fingerprintHash,
          now: NOW,
          generateToken: () => TOKEN,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        status: 400,
      });

      expect(database.$transaction).not.toHaveBeenCalled();
      expect(
        database.crmOperationReceipt.findFirst,
      ).not.toHaveBeenCalled();
      expect(
        database.crmOperationReceipt.updateMany,
      ).not.toHaveBeenCalled();
      expect(database.crmDialDevice.create).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "同手机被其他账号抢先绑定",
      target: "CrmDialDevice_fingerprint_active_key",
      conflict: {
        id: "device-b",
        userId: "user-b",
        fingerprintHash: FINGERPRINT_A,
      },
      code: "DEVICE_BOUND_TO_ANOTHER_USER",
    },
    {
      name: "同账号抢先绑定同手机",
      target: ["fingerprintHash"],
      conflict: {
        id: "device-a",
        userId: "user-a",
        fingerprintHash: FINGERPRINT_A,
      },
      code: "DEVICE_ALREADY_BOUND",
    },
    {
      name: "同账号抢先绑定另一台手机",
      target: "CrmDialDevice_user_active_key",
      conflict: {
        id: "device-a2",
        userId: "user-a",
        fingerprintHash: FINGERPRINT_B,
      },
      code: "USER_ALREADY_HAS_DEVICE",
    },
  ])(
    "P2002 后整事务重试并在锁内映射为 $code：$name",
    async ({ target, conflict, code }) => {
      database.crmOperationReceipt.findFirst.mockResolvedValue(
        pendingPairing(),
      );
      database.crmOperationReceipt.updateMany.mockResolvedValue({
        count: 1,
      });
      database.crmDialDevice.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([conflict]);
      database.crmDialDevice.create.mockRejectedValueOnce(
        p2002(target),
      );

      await expect(
        exchangePairing({
          code: "ABCD2345EFGH",
          deviceName: "并发手机",
          fingerprintHash: FINGERPRINT_A,
          now: NOW,
          generateToken: () => TOKEN,
        }),
      ).rejects.toMatchObject({
        code,
        status: 409,
      });
      expect(
        database.crmOperationReceipt.update,
      ).not.toHaveBeenCalled();
      expect(database.$transaction).toHaveBeenCalledTimes(2);
      expect(database.$executeRaw).toHaveBeenCalledTimes(4);
      expect(database.crmDialDevice.create).toHaveBeenCalledTimes(1);
    },
  );

  it("P2002 后冲突记录消失时重新获取锁并完成配对", async () => {
    let elapsed = 0;
    const clock = () => elapsed;
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.crmDialDevice.create
      .mockImplementationOnce(async () => {
        elapsed += 1_000;
        throw p2002("CrmDialDevice_fingerprint_active_key");
      })
      .mockResolvedValueOnce(
        deviceRow({
          userId: "user-a",
          tokenHash: hashDialDeviceToken(TOKEN),
        }),
      );
    database.crmOperationReceipt.update.mockResolvedValue({
      id: "pair-1",
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "重试成功手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
        pairingBudget: { clock },
      }),
    ).resolves.toMatchObject({
      token: TOKEN,
      device: { userId: "user-a" },
    });
    expect(database.$transaction).toHaveBeenCalledTimes(2);
    expect(database.$transaction).toHaveBeenNthCalledWith(
      1,
      expect.any(Function),
      { maxWait: 500, timeout: 3_500 },
    );
    expect(database.$transaction).toHaveBeenNthCalledWith(
      2,
      expect.any(Function),
      { maxWait: 500, timeout: 3_500 },
    );
    expect(database.$executeRaw).toHaveBeenCalledTimes(4);
    expect(database.crmDialDevice.create).toHaveBeenCalledTimes(2);
    expect(database.crmOperationReceipt.update).toHaveBeenCalledTimes(1);
    expect(database.crmOperationReceipt.update).toHaveBeenCalledWith({
      where: { id: "pair-1" },
      data: {
        status: "SUCCESS",
        resultJson: { deviceId: "device-a" },
      },
    });
  });

  it("连续 P2002 耗尽有限重试后返回可重试 SERVICE_BUSY", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.crmDialDevice.create.mockRejectedValue(
      p2002("CrmDialDevice_user_active_key"),
    );

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "持续冲突手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "SERVICE_BUSY",
      status: 503,
      retryable: true,
    });
    expect(database.$transaction).toHaveBeenCalledTimes(3);
    expect(database.$executeRaw).toHaveBeenCalledTimes(6);
    expect(database.crmOperationReceipt.update).not.toHaveBeenCalled();
  });

  it("P2002 后锁超时返回可重试 SERVICE_BUSY", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.crmDialDevice.create.mockRejectedValueOnce(
      p2002("CrmDialDevice_fingerprint_active_key"),
    );
    let advisoryLockAttempts = 0;
    database.$executeRaw.mockImplementation(async (sql) => {
      if (isSetLockTimeoutCall(sql)) return undefined;
      if (!isAdvisoryLockCall(sql)) return undefined;
      advisoryLockAttempts += 1;
      if (advisoryLockAttempts > 1) throw p2028();
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "锁超时手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "SERVICE_BUSY",
      status: 503,
      retryable: true,
    });
    expect(database.crmOperationReceipt.update).not.toHaveBeenCalled();
  });

  it("Prisma P2010 包装的 55P03 也按锁超时重试", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.$executeRaw.mockImplementation(async (sql) => {
      if (isSetLockTimeoutCall(sql)) return undefined;
      if (isAdvisoryLockCall(sql)) {
        throw p2010LockTimeout();
      }
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "P2010锁超时手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
        pairingBudget: {
          totalMs: 2_000,
          maxWaitMs: 100,
          transactionTimeoutMs: 300,
          minTransactionMs: 100,
          safetyMs: 50,
          clock: () => 0,
        },
      }),
    ).rejects.toMatchObject({
      code: "SERVICE_BUSY",
      status: 503,
      retryable: true,
    });
    expect(database.$transaction).toHaveBeenCalledTimes(3);
    expect(
      database.$executeRaw.mock.calls.filter((call) =>
        isAdvisoryLockCall(call[0]),
      ),
    ).toHaveLength(3);
  });

  it("多次锁超时按总 deadline 收缩事务预算并提前返回 SERVICE_BUSY", async () => {
    let elapsed = 0;
    const clock = () => elapsed;
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.$executeRaw.mockImplementation(async (sql) => {
      if (isSetLockTimeoutCall(sql)) return undefined;
      if (!isAdvisoryLockCall(sql)) return undefined;
      const options = database.$transaction.mock.calls.at(-1)?.[1] as
        | { maxWait: number; timeout: number }
        | undefined;
      expect(options).toBeDefined();
      if (!options) throw new Error("transaction options missing");
      elapsed += options.maxWait + options.timeout;
      throw p2028();
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "预算耗尽手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
        pairingBudget: {
          totalMs: 7_000,
          clock,
        },
      }),
    ).rejects.toMatchObject({
      code: "SERVICE_BUSY",
      status: 503,
      retryable: true,
    });

    expect(database.$transaction).toHaveBeenCalledTimes(2);
    expect(database.$transaction).toHaveBeenNthCalledWith(
      1,
      expect.any(Function),
      { maxWait: 500, timeout: 3_500 },
    );
    expect(database.$transaction).toHaveBeenNthCalledWith(
      2,
      expect.any(Function),
      { maxWait: 500, timeout: 2_250 },
    );
    expect(elapsed).toBe(6_750);
    expect(elapsed).toBeLessThan(7_000);
  });

  it("每次事务先设置当前尝试的 lock_timeout，再获取 advisory lock", async () => {
    let elapsed = 0;
    const clock = () => elapsed;
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.crmDialDevice.create
      .mockImplementationOnce(async () => {
        elapsed += 4_000;
        throw p2002("CrmDialDevice_fingerprint_active_key");
      })
      .mockResolvedValueOnce(
        deviceRow({
          userId: "user-a",
          tokenHash: hashDialDeviceToken(TOKEN),
        }),
      );
    database.crmOperationReceipt.update.mockResolvedValue({
      id: "pair-1",
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "锁预算手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
        pairingBudget: {
          totalMs: 7_000,
          clock,
        },
      }),
    ).resolves.toMatchObject({
      token: TOKEN,
      device: { userId: "user-a" },
    });

    const executeCalls = database.$executeRaw.mock.calls;
    expect(executeCalls).toHaveLength(4);
    expect(executeSql(executeCalls[0]?.[0])).toMatchObject({
      text: expect.stringMatching(
        /set_config\s*\(\s*'lock_timeout'/,
      ),
      values: ["3500ms"],
    });
    expect(isAdvisoryLockCall(executeCalls[1]?.[0])).toBe(true);
    expect(executeSql(executeCalls[2]?.[0])).toMatchObject({
      text: expect.stringMatching(
        /set_config\s*\(\s*'lock_timeout'/,
      ),
      values: ["2250ms"],
    });
    expect(isAdvisoryLockCall(executeCalls[3]?.[0])).toBe(true);
  });

  it("总预算和事务预算求解器始终保留安全余量", () => {
    expect(DIAL_DEVICE_PAIR_TOTAL_BUDGET_MS).toBe(12_000);
    expect(
      resolveDialDevicePairingAttemptBudget({
        deadlineAt: 12_000,
        now: 0,
      }),
    ).toEqual({
      maxWait: 500,
      timeout: 3_500,
      remainingMs: 11_750,
    });
    expect(
      resolveDialDevicePairingAttemptBudget({
        deadlineAt: 12_000,
        now: 11_000,
      }),
    ).toEqual({
      maxWait: 500,
      timeout: 250,
      remainingMs: 750,
    });
    expect(
      resolveDialDevicePairingAttemptBudget({
        deadlineAt: 12_000,
        now: 12_000,
      }),
    ).toBeNull();
  });

  it("锁前预查询耗时计入同一个总 deadline", async () => {
    let elapsed = 0;
    const clock = () => elapsed;
    database.crmOperationReceipt.findFirst
      .mockImplementationOnce(async () => {
        elapsed += 10_000;
        return pendingPairing();
      })
      .mockResolvedValue(pendingPairing());
    database.crmOperationReceipt.updateMany.mockResolvedValue({
      count: 1,
    });
    database.crmDialDevice.create.mockResolvedValue(
      deviceRow({
        userId: "user-a",
        tokenHash: hashDialDeviceToken(TOKEN),
      }),
    );
    database.crmOperationReceipt.update.mockResolvedValue({
      id: "pair-1",
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "预算预查询手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
        pairingBudget: { clock },
      }),
    ).resolves.toMatchObject({
      token: TOKEN,
      device: { userId: "user-a" },
    });
    expect(database.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      { maxWait: 500, timeout: 1_250 },
    );
  });

  it("明显无效的配对码在获取全局锁前直接拒绝", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(null);

    await expect(
      exchangePairing({
        code: "INVALID2345",
        deviceName: "无效码手机",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_PAIRING_CODE",
      status: 400,
    });
    expect(database.crmOperationReceipt.findFirst).toHaveBeenCalledTimes(
      1,
    );
    expect(database.$transaction).not.toHaveBeenCalled();
    expect(database.$executeRaw).not.toHaveBeenCalled();
  });

  it("一次性配对码已被领取后再次兑换立即失败", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue(
      pendingPairing(),
    );
    database.crmOperationReceipt.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "第二台手机",
        platform: "ANDROID",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_PAIRING_CODE",
      status: 400,
    });
    expect(database.crmDialDevice.create).not.toHaveBeenCalled();
  });

  it("未知设备、伪造令牌和已撤销设备统一拒绝", async () => {
    database.crmDialDevice.findUnique.mockResolvedValue(null);
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "missing",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({ tokenHash: hashDialDeviceToken("different-token") }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({ revokedAt: NOW }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        user: {
          active: false,
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });
  });

  it("仅凭设备 token 的鉴权与 deviceId 鉴权共用同一套实时权限校验", async () => {
    database.crmDialDevice.findUnique.mockResolvedValue(deviceRow());

    await expect(
      authenticateDialDeviceByToken(database as never, {
        token: TOKEN,
        now: NOW,
      }),
    ).resolves.toMatchObject({
      id: "device-a",
      userId: "user-a",
      accountName: "王律师",
    });
    expect(database.crmDialDevice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tokenHash: hashDialDeviceToken(TOKEN) },
        select: expect.objectContaining({
          tokenHash: true,
          user: expect.objectContaining({
            select: expect.not.objectContaining({
              email: true,
            }),
          }),
        }),
      }),
    );

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({ revokedAt: NOW }),
    );
    await expect(
      authenticateDialDeviceByToken(database as never, {
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_DEVICE",
      status: 401,
    });
  });

  it("仅当前有效设备 token 可读取最小账号名称", async () => {
    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        user: {
          active: true,
          name: "王律师",
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).resolves.toMatchObject({ accountName: "王律师" });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        tokenHash: hashDialDeviceToken("another-token"),
        user: {
          active: true,
          name: "王律师",
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });
  });

  it("每次设备鉴权实时要求当前用户同时拥有 crm.read 和 crm.write", async () => {
    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        user: {
          active: true,
          role: "LAWYER",
          managerAuthorized: true,
          roleDefinition: null,
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        user: {
          active: true,
          name: "王律师",
          role: "CUSTOM",
          managerAuthorized: false,
          roleDefinition: {
            active: true,
            permissions: [
              { permissionKey: "crm.read", scope: "OWN" },
            ],
          },
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        user: {
          active: true,
          name: "王律师",
          role: "CUSTOM",
          managerAuthorized: false,
          roleDefinition: {
            active: true,
            permissions: [
              { permissionKey: "crm.write", scope: "OWN" },
            ],
          },
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_DEVICE", status: 401 });

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({
        user: {
          active: true,
          name: "王律师",
          role: "CUSTOM",
          managerAuthorized: false,
          roleDefinition: {
            active: true,
            permissions: [
              { permissionKey: "crm.read", scope: "OWN" },
              { permissionKey: "crm.write", scope: "OWN" },
            ],
          },
        },
      }),
    );
    await expect(
      authenticateDialDevice(database as never, {
        deviceId: "device-a",
        token: TOKEN,
        now: NOW,
      }),
    ).resolves.toMatchObject({
      id: "device-a",
      accountName: "王律师",
    });
    const lookup = database.crmDialDevice.findUnique.mock.calls.at(-1)?.[0];
    expect(lookup?.select?.user?.select).toMatchObject({ name: true });
    expect(lookup?.select?.user?.select).not.toHaveProperty("email");
  });

  it("停用账号仍可凭原设备 token 自助撤销并写入 USER_UNBIND", async () => {
    database.crmDialDevice.findUnique.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) => {
        if ("tokenHash" in where) {
          return deviceRow({
            user: {
              active: false,
              role: "CLIENT_ADVISOR",
              managerAuthorized: false,
              roleDefinition: null,
            },
          });
        }
        return {
          id: "device-a",
          userId: "user-a",
          revokedAt: null,
        };
      },
    );
    database.crmDialCommand.findMany.mockResolvedValue([]);
    database.crmDialSession.updateMany.mockResolvedValue({ count: 0 });
    database.crmDialDevice.update.mockResolvedValue(
      deviceRow({ revokedAt: NOW }),
    );

    await expect(
      revokeDialDeviceByToken(database as never, {
        token: TOKEN,
        now: NOW,
      }),
    ).resolves.toMatchObject({
      device: { id: "device-a" },
    });

    expect(
      database.$executeRaw.mock.calls.some((call) =>
        isAdvisoryLockCall(call[0]),
      ),
    ).toBe(true);
    expect(database.crmDialDevice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "device-a" },
        data: expect.objectContaining({
          online: false,
          revokedAt: NOW,
          revocationReason: "USER_UNBIND",
        }),
      }),
    );
    expect(database.crmDialDevice.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "another-device" },
      }),
    );

    database.crmDialDevice.findUnique.mockResolvedValue(
      deviceRow({ revokedAt: NOW }),
    );
    await expect(
      revokeDialDeviceByToken(database as never, {
        token: TOKEN,
        now: NOW,
      }),
    ).rejects.toMatchObject({
      code: "INVALID_DEVICE",
      status: 401,
    });
  });

  it("CRM 权限收回后仍可凭原设备 token 自助撤销", async () => {
    database.crmDialDevice.findUnique.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) => {
        if ("tokenHash" in where) {
          return deviceRow({
            user: {
              active: true,
              role: "CUSTOM",
              managerAuthorized: false,
              roleDefinition: {
                active: true,
                permissions: [],
              },
            },
          });
        }
        return {
          id: "device-a",
          userId: "user-a",
          revokedAt: null,
        };
      },
    );
    database.crmDialCommand.findMany.mockResolvedValue([]);
    database.crmDialSession.updateMany.mockResolvedValue({ count: 0 });
    database.crmDialDevice.update.mockResolvedValue(
      deviceRow({ revokedAt: NOW }),
    );

    await expect(
      revokeDialDeviceByToken(database as never, {
        token: TOKEN,
        now: NOW,
      }),
    ).resolves.toMatchObject({
      device: { id: "device-a" },
    });
    expect(database.crmDialDevice.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "device-a" },
        data: expect.objectContaining({
          revocationReason: "USER_UNBIND",
        }),
      }),
    );
  });

  it("配对兑换必须同时实时拥有 crm.read 和 crm.write", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue({
      id: "pair-1",
      actorId: "user-a",
      action: "CRM_DIAL_DEVICE_PAIR",
      status: "PENDING",
      expiresAt: new Date(NOW.getTime() + 60_000),
      actor: {
        active: true,
        role: "CUSTOM",
        managerAuthorized: false,
        roleDefinition: {
          active: true,
          permissions: [
            { permissionKey: "crm.write", scope: "OWN" },
          ],
        },
      },
    });

    await expect(
      exchangePairing({
        code: "ABCD2345EFGH",
        deviceName: "写权限手机",
        platform: "ANDROID",
        fingerprintHash: FINGERPRINT_A,
        now: NOW,
        generateToken: () => TOKEN,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PAIRING_CODE" });
    expect(database.crmOperationReceipt.updateMany).not.toHaveBeenCalled();
  });

  it("在线状态由最近心跳时间推导，不依赖数据库 online 标记", () => {
    expect(DIAL_DEVICE_ONLINE_TTL_MS).toBe(90_000);
    expect(isDeviceOnline(null, NOW)).toBe(false);
    expect(
      isDeviceOnline(
        new Date(NOW.getTime() - DIAL_DEVICE_ONLINE_TTL_MS),
        NOW,
      ),
    ).toBe(true);
    expect(
      isDeviceOnline(
        new Date(
          NOW.getTime() - DIAL_DEVICE_ONLINE_TTL_MS - 1,
        ),
        NOW,
      ),
    ).toBe(false);
    expect(
      isDeviceOnline(new Date(NOW.getTime() + 1), NOW),
    ).toBe(false);
  });
});

describe("外呼指令状态机", () => {
  it("长轮询上限 25 秒，PENDING 默认 30 秒过期", () => {
    expect(DIALER_LONG_POLL_MAX_MS).toBe(25_000);
    expect(DIALER_COMMAND_TTL_MS).toBe(30_000);
  });

  it("生产指令超时固定 30 秒，异常设置被拒绝", () => {
    expect(
      resolveDialCommandTiming({
        commandTimeoutSeconds: 30,
        companyLeaseSeconds: 60,
      }),
    ).toEqual({
      commandTtlMs: 30_000,
      leaseTtlMs: 60_000,
      safetyMarginMs: DIALER_COMMAND_LEASE_SAFETY_MS,
    });
    expect(() =>
      resolveDialCommandTiming({
        commandTimeoutSeconds: 31,
        companyLeaseSeconds: 180,
      }),
    ).toThrow("指令超时必须固定为 30 秒");
    expect(() =>
      resolveDialCommandTiming({
        commandTimeoutSeconds: 30,
        companyLeaseSeconds: 59,
      }),
    ).toThrow("企业租约必须覆盖指令超时及安全余量");
  });

  it("严格按 PENDING→RECEIVED→DIALING→CALL_ENDED→COMPLETED 推进", () => {
    const received = advanceDialCommandStatus("PENDING", "ACK");
    const dialing = advanceDialCommandStatus(received, "DIALING");
    const callEnded = advanceDialCommandStatus(dialing, "CALL_ENDED");
    const completed = advanceDialCommandStatus(callEnded, "COMPLETE");

    expect([
      received,
      dialing,
      callEnded,
      completed,
    ]).toEqual([
      "RECEIVED",
      "DIALING",
      "CALL_ENDED",
      "COMPLETED",
    ]);
  });

  it("重复提交同一阶段保持幂等", () => {
    expect(advanceDialCommandStatus("RECEIVED", "ACK")).toBe(
      "RECEIVED",
    );
    expect(advanceDialCommandStatus("DIALING", "DIALING")).toBe(
      "DIALING",
    );
    expect(
      advanceDialCommandStatus("CALL_ENDED", "CALL_ENDED"),
    ).toBe("CALL_ENDED");
    expect(advanceDialCommandStatus("COMPLETED", "COMPLETE")).toBe(
      "COMPLETED",
    );
  });

  it("ACTION_CALL 启动失败允许 RECEIVED/DIALING 直接完成", () => {
    expect(
      advanceDialCommandCompletion("RECEIVED", "FAILED"),
    ).toBe("COMPLETED");
    expect(
      advanceDialCommandCompletion("DIALING", "FAILED"),
    ).toBe("COMPLETED");
    expect(
      advanceDialCommandCompletion("CALL_ENDED", "FAILED"),
    ).toBe("COMPLETED");
    expect(
      advanceDialCommandCompletion("COMPLETED", "FAILED"),
    ).toBe("COMPLETED");
    for (const result of [
      "UNKNOWN",
      "CONNECTED",
      "NO_ANSWER",
      "SHORT_CALL",
    ] as const) {
      expect(() =>
        advanceDialCommandCompletion("RECEIVED", result),
      ).toThrowError(
        expect.objectContaining({
          code: "ILLEGAL_COMMAND_TRANSITION",
        }),
      );
    }
  });

  it("跳步、回退及 EXPIRED/CANCELED 终态均拒绝", () => {
    expect(() =>
      advanceDialCommandStatus("PENDING", "DIALING"),
    ).toThrowError(
      expect.objectContaining({
        code: "ILLEGAL_COMMAND_TRANSITION",
        status: 409,
      }),
    );
    expect(() =>
      advanceDialCommandStatus("RECEIVED", "COMPLETE"),
    ).toThrowError(
      expect.objectContaining({
        code: "ILLEGAL_COMMAND_TRANSITION",
      }),
    );

    for (const terminal of ["EXPIRED", "CANCELED"] as const) {
      for (const event of [
        "ACK",
        "DIALING",
        "CALL_ENDED",
        "COMPLETE",
      ] as const) {
        expect(() =>
          advanceDialCommandStatus(terminal, event),
        ).toThrowError(
          expect.objectContaining({
            code: "ILLEGAL_COMMAND_TRANSITION",
          }),
        );
      }
    }
  });
});

describe("外呼长轮询", () => {
  it("每轮候选前执行一次全局有界过期清理", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const findActiveCommand = vi.fn().mockResolvedValue(null);
    const tx = {
      $queryRaw: queryRaw,
      $executeRaw: vi.fn().mockResolvedValue(1),
      crmDialDevice: {
        findUnique: vi.fn().mockResolvedValue(deviceRow()),
      },
      crmDialCommand: {
        findFirst: findActiveCommand,
      },
      crmDialSession: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };

    await expect(
      getNextDialCommand(
        {
          $transaction: vi.fn(async (callback) => callback(tx)),
        } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 0,
          now: () => NOW,
        },
      ),
    ).resolves.toBeNull();

    const cleanupSql = queryRaw.mock.calls
      .map((call) => {
        const sql = call[0] as
          | {
              strings?: readonly string[];
              values?: readonly unknown[];
            }
          | undefined;
        return sql ?? null;
      })
      .find((sql) =>
        (sql?.strings?.join("") ?? "").includes(
          'UPDATE "CrmDialCommand"',
        ) &&
        (sql?.strings?.join("") ?? "").includes("LIMIT"),
      );
    const cleanupText = cleanupSql?.strings?.join("") ?? "";
    expect(cleanupText).toContain(
      `ORDER BY "expiresAt" ASC, "id" ASC`,
    );
    expect(cleanupText).toContain("LIMIT");
    expect(cleanupText).toContain(
      "AT TIME ZONE 'UTC'",
    );
    expect(cleanupSql?.values).toContain(
      DIALER_EXPIRED_CLEANUP_BATCH_SIZE,
    );
    expect(cleanupText).not.toContain('"deviceId" =');
    expect(cleanupText).not.toContain('"companyKey" =');
    expect(findActiveCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            {
              status: "PENDING",
              expiresAt: { gt: NOW },
              session: expect.objectContaining({
                status: "ACTIVE",
              }),
            },
            {
              status: {
                in: ["RECEIVED", "DIALING", "CALL_ENDED"],
              },
              session: expect.objectContaining({
                status: {
                  in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
                },
              }),
            },
          ]),
        }),
      }),
    );
  });

  it("使用注入时钟验证 25 秒上限、2 秒退避和最大轮次", async () => {
    let timestamp = 0;
    const clock = vi.fn(() => new Date(timestamp));
    const sleep = vi.fn(async (milliseconds: number) => {
      timestamp += milliseconds;
    });
    const transaction = vi.fn().mockResolvedValue({
      kind: "empty",
      nextCursor: null,
    });

    await expect(
      getNextDialCommand(
        { $transaction: transaction } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 120_000,
          now: clock,
          sleep,
        },
      ),
    ).resolves.toBeNull();

    expect(timestamp).toBe(DIALER_LONG_POLL_MAX_MS);
    expect(transaction).toHaveBeenCalledTimes(13);
    expect(sleep.mock.calls).toEqual([
      ...Array.from({ length: 12 }, () => [2_000]),
      [1_000],
    ]);
  });

  it("已中断的请求不再进入数据库事务", async () => {
    const controller = new AbortController();
    controller.abort();
    const transaction = vi.fn();

    await expect(
      getNextDialCommand(
        { $transaction: transaction } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 0,
          now: () => NOW,
          sleep: async () => undefined,
          signal: controller.signal,
        },
      ),
    ).resolves.toBeNull();
    expect(transaction).not.toHaveBeenCalled();
  });

  it("退避等待期间中断会立即结束长轮询", async () => {
    const controller = new AbortController();
    const transaction = vi.fn().mockResolvedValue({
      kind: "empty",
      nextCursor: null,
    });
    const sleep = vi.fn(async () => {
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    await expect(
      getNextDialCommand(
        { $transaction: transaction } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 25_000,
          now: () => NOW,
          sleep,
          signal: controller.signal,
        },
      ),
    ).resolves.toBeNull();
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  it("多页慢事务跨越 25 秒后不再启动下一候选页", async () => {
    let timestamp = 0;
    let pages = 0;
    const transaction = vi.fn(async () => {
      timestamp += 6_000;
      pages += 1;
      return {
        kind: "empty" as const,
        nextCursor: `cursor-${pages}`,
      };
    });

    await expect(
      getNextDialCommand(
        { $transaction: transaction } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 25_000,
          now: () => new Date(timestamp),
          sleep: async () => undefined,
        },
      ),
    ).resolves.toBeNull();

    expect(transaction).toHaveBeenCalledTimes(5);
    expect(timestamp).toBe(30_000);
  });

  it("maxWait 为 0 时只执行一次事务且不进入等待", async () => {
    const transaction = vi.fn(async () => ({
      kind: "empty" as const,
      nextCursor: null,
    }));
    const sleep = vi.fn(async () => undefined);

    await expect(
      getNextDialCommand(
        { $transaction: transaction } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 0,
          now: () => NOW,
          sleep,
        },
      ),
    ).resolves.toBeNull();

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("P2024 重试三次后返回可重试 503，而不是伪装成无指令", async () => {
    const busy = new Prisma.PrismaClientKnownRequestError(
      "Timed out fetching a connection",
      {
        code: "P2024",
        clientVersion: "5.22.0",
      },
    );
    const transaction = vi.fn().mockRejectedValue(busy);

    await expect(
      getNextDialCommand(
        { $transaction: transaction } as never,
        {
          deviceId: "device-a",
          token: TOKEN,
          maxWaitMs: 0,
          now: () => NOW,
          sleep: async () => undefined,
        },
      ),
    ).rejects.toMatchObject({
      code: "SERVICE_BUSY",
      status: 503,
      retryable: true,
    });
    expect(transaction).toHaveBeenCalledTimes(3);
  });
});
