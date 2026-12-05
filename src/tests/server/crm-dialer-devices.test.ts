// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
  crmOperationReceipt: {
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  crmDialDevice: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  $transaction: vi.fn(),
}));

import {
  authenticateDialDevice,
  createDialDevicePairingCode,
  exchangeDialDevicePairingCode,
  hashDialDevicePairingCode,
  hashDialDeviceToken,
  PAIRING_CODE_TTL_MS,
} from "@/server/crm/dialer/devices";
import {
  advanceDialCommandStatus,
  DIALER_COMMAND_TTL_MS,
  DIALER_COMMAND_LEASE_SAFETY_MS,
  DIALER_LONG_POLL_MAX_MS,
  resolveDialCommandTiming,
} from "@/server/crm/dialer/commands";

const NOW = new Date("2026-12-05T10:00:00+08:00");
const TOKEN = "test-device-token-with-at-least-32-bytes";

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
      role: "CLIENT_ADVISOR",
      managerAuthorized: false,
      roleDefinition: null,
    },
    ...overrides,
  };
}

describe("外呼设备配对与鉴权", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    database.$transaction.mockImplementation(async (callback) =>
      callback(database),
    );
  });

  it("配对码只以域隔离哈希落库并设置短时有效期", async () => {
    database.crmOperationReceipt.create.mockResolvedValue({ id: "pair-1" });

    const result = await createDialDevicePairingCode(database as never, {
      userId: "user-a",
      now: NOW,
      generateCode: () => "abcd-2345-efgh",
    });

    expect(result.code).toBe("ABCD2345EFGH");
    expect(result.expiresAt).toEqual(
      new Date(NOW.getTime() + PAIRING_CODE_TTL_MS),
    );
    expect(database.crmOperationReceipt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        actorId: "user-a",
        action: "CRM_DIAL_DEVICE_PAIR",
        operationId: hashDialDevicePairingCode("ABCD2345EFGH"),
        status: "PENDING",
        expiresAt: new Date(NOW.getTime() + PAIRING_CODE_TTL_MS),
      }),
    });
    expect(
      JSON.stringify(
        database.crmOperationReceipt.create.mock.calls[0],
      ),
    ).not.toContain("abcd-2345-efgh");
  });

  it("兑换时只存设备令牌哈希，明文令牌仅在返回值出现一次", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue({
      id: "pair-1",
      actorId: "user-a",
      action: "CRM_DIAL_DEVICE_PAIR",
      operationId: hashDialDevicePairingCode("ABCD2345EFGH"),
      status: "PENDING",
      expiresAt: new Date(NOW.getTime() + 60_000),
      actor: {
        active: true,
        role: "CLIENT_ADVISOR",
        managerAuthorized: false,
        roleDefinition: null,
      },
    });
    database.crmOperationReceipt.updateMany.mockResolvedValue({ count: 1 });
    database.crmDialDevice.create.mockResolvedValue(
      deviceRow({
        userId: "user-a",
        tokenHash: hashDialDeviceToken(TOKEN),
      }),
    );
    database.crmOperationReceipt.update.mockResolvedValue({ id: "pair-1" });

    const result = await exchangeDialDevicePairingCode(database as never, {
      code: "abcd 2345 efgh",
      deviceName: "销售手机",
      platform: "ANDROID",
      appVersion: "1.2.3",
      now: NOW,
      generateToken: () => TOKEN,
    });

    expect(result.token).toBe(TOKEN);
    expect(result.device).not.toHaveProperty("tokenHash");
    expect(database.crmDialDevice.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "user-a",
        name: "销售手机",
        platform: "ANDROID",
        appVersion: "1.2.3",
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
  });

  it("一次性配对码已被领取后再次兑换立即失败", async () => {
    database.crmOperationReceipt.findFirst.mockResolvedValue({
      id: "pair-1",
      actorId: "user-a",
      action: "CRM_DIAL_DEVICE_PAIR",
      status: "PENDING",
      expiresAt: new Date(NOW.getTime() + 60_000),
      actor: {
        active: true,
        role: "CLIENT_ADVISOR",
        managerAuthorized: false,
        roleDefinition: null,
      },
    });
    database.crmOperationReceipt.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      exchangeDialDevicePairingCode(database as never, {
        code: "ABCD2345EFGH",
        deviceName: "第二台手机",
        platform: "ANDROID",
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

  it("每次设备鉴权实时要求当前用户拥有 crm.write", async () => {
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
    ).resolves.toMatchObject({ id: "device-a" });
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
