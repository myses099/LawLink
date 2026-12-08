import { describe, expect, it, vi } from "vitest";
import {
  DIAL_SESSION_TRANSACTION_MAX_ATTEMPTS,
  DialSessionBusinessError,
  changeDialSessionTx,
  controlDeviceDialSession,
  getDeviceDialSessionStatus,
  recoveredDialDurationSeconds,
  resolveAuthenticatedDialSessionActor,
  startDialSessionTx,
  transitionDialSessionStatus,
} from "@/server/crm/dialer/sessions";
import { hashDialDeviceToken } from "@/server/crm/dialer/devices";
import { DialerApiError } from "@/server/crm/dialer/errors";

const DEVICE_TOKEN = "device-session-token-a";

function dialActor(id = "actor-a", active = true) {
  return {
    id,
    active,
    role: "CLIENT_ADVISOR",
    managerAuthorized: false,
    roleDefinition: null,
  };
}

function deviceRow(
  userId = "actor-a",
  revokedAt: Date | null = null,
  token = DEVICE_TOKEN,
) {
  return {
    id: userId === "actor-a" ? "device-a" : "device-b",
    userId,
    revokedAt,
    tokenHash: hashDialDeviceToken(token),
    lastHeartbeatAt: new Date(),
    online: true,
    user: dialActor(userId),
  };
}

function sessionRow(
  overrides: Partial<{
    id: string;
    deviceId: string;
    status: "ACTIVE" | "PAUSED" | "PAUSED_WECHAT" | "ENDED";
    pauseReason: string | null;
    currentCommandId: string | null;
  }> = {},
) {
  return {
    id: "session-a",
    deviceId: "device-a",
    status: "ACTIVE" as const,
    pauseReason: null,
    currentCommandId: null as string | null,
    processedCount: 0,
    connectedCount: 0,
    wechatCount: 0,
    startedAt: new Date("2026-12-07T03:00:00.000Z"),
    pausedAt: null,
    endedAt: null,
    lastActivityAt: new Date("2026-12-07T03:00:00.000Z"),
    ...overrides,
  };
}

describe("外呼会话状态机", () => {
  it("ACTIVE 可手动暂停，暂停会话可恢复", () => {
    expect(transitionDialSessionStatus("ACTIVE", "PAUSE")).toBe("PAUSED");
    expect(transitionDialSessionStatus("PAUSED", "RESUME")).toBe("ACTIVE");
    expect(transitionDialSessionStatus("PAUSED_WECHAT", "RESUME")).toBe(
      "ACTIVE",
    );
  });

  it("暂停与恢复操作幂等", () => {
    expect(transitionDialSessionStatus("PAUSED", "PAUSE")).toBe("PAUSED");
    expect(transitionDialSessionStatus("PAUSED_WECHAT", "PAUSE")).toBe(
      "PAUSED_WECHAT",
    );
    expect(transitionDialSessionStatus("ACTIVE", "RESUME")).toBe("ACTIVE");
  });

  it("设备会话状态同时按 token 用户和设备读取最新未结束会话", async () => {
    const now = new Date("2026-12-07T03:00:30.000Z");
    const findSession = vi.fn(async () => ({
      status: "PAUSED",
      pauseReason: "MANUAL_PAUSE",
      currentCommandId: null,
    }));
    const db = {
      crmDialDevice: {
        findUnique: vi.fn(async ({ where }) => {
          expect(where).toEqual({
            tokenHash: hashDialDeviceToken(DEVICE_TOKEN),
          });
          return {
            ...deviceRow("actor-a"),
            lastHeartbeatAt: now,
          };
        }),
      },
      crmDialSession: {
        findFirst: findSession,
      },
    };

    await expect(
      getDeviceDialSessionStatus(db as never, {
        token: DEVICE_TOKEN,
        now,
      }),
    ).resolves.toEqual({
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
      deviceOnline: true,
    });
    expect(findSession).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          startedById: "actor-a",
          deviceId: "device-a",
          endedAt: null,
          status: {
            in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
          },
        },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      }),
    );
  });

  it("设备只按自身 userId + deviceId 查找，他人或旧设备会话不可见", async () => {
    const now = new Date("2026-12-07T03:00:30.000Z");
    const db = {
      crmDialDevice: {
        findUnique: vi.fn(async () => ({
          ...deviceRow(
            "actor-b",
            null,
            "device-session-token-b",
          ),
          lastHeartbeatAt: now,
        })),
      },
      crmDialSession: {
        findFirst: vi.fn(async ({ where }) => {
          expect(where).toEqual({
            startedById: "actor-b",
            deviceId: "device-b",
            endedAt: null,
            status: {
              in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
            },
          });
          return null;
        }),
      },
    };

    await expect(
      getDeviceDialSessionStatus(db as never, {
        token: "device-session-token-b",
        now,
      }),
    ).resolves.toEqual({
      session: null,
      deviceOnline: true,
    });
  });

  it("同一销售的新设备不会继承旧设备撤销后的暂停会话", async () => {
    const now = new Date("2026-12-07T03:00:30.000Z");
    const newDevice = {
      ...deviceRow("actor-a"),
      id: "device-new",
      lastHeartbeatAt: now,
    };
    const statusDb = {
      crmDialDevice: {
        findUnique: vi.fn(async () => newDevice),
      },
      crmDialSession: {
        findFirst: vi.fn(async ({ where }) => {
          expect(where).toMatchObject({
            startedById: "actor-a",
            deviceId: "device-new",
            endedAt: null,
          });
          return null;
        }),
      },
    };

    await expect(
      getDeviceDialSessionStatus(statusDb as never, {
        token: DEVICE_TOKEN,
        now,
      }),
    ).resolves.toEqual({
      session: null,
      deviceOnline: true,
    });

    const controlFind = vi.fn(async ({ where }) => {
      expect(where).toMatchObject({
        startedById: "actor-a",
        deviceId: "device-new",
        endedAt: null,
      });
      return null;
    });
    const tx = {
      crmDialDevice: {
        findUnique: vi.fn(async () => newDevice),
      },
      crmDialSession: {
        findFirst: controlFind,
      },
    };

    await expect(
      controlDeviceDialSession(
        {
          $transaction: vi.fn(
            async (callback: (db: typeof tx) => unknown) =>
              callback(tx),
          ),
        } as never,
        {
          token: DEVICE_TOKEN,
          action: "pause",
        },
      ),
    ).resolves.toEqual({ session: null });
    expect(controlFind).toHaveBeenCalledOnce();
  });

  it("设备状态返回基于心跳计算的 deviceOnline，离线仍可读取会话", async () => {
    const now = new Date("2026-12-07T03:05:00.000Z");
    const offlineDevice = {
      ...deviceRow("actor-a"),
      lastHeartbeatAt: new Date(now.getTime() - 120_000),
      online: false,
    };
    const db = {
      crmDialDevice: {
        findUnique: vi.fn(async () => offlineDevice),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => ({
          status: "PAUSED_WECHAT",
          pauseReason: "WECHAT_CONNECTED",
          currentCommandId: null,
        })),
      },
    };

    await expect(
      getDeviceDialSessionStatus(db as never, {
        token: DEVICE_TOKEN,
        now,
      }),
    ).resolves.toEqual({
      session: {
        status: "PAUSED_WECHAT",
        pauseReason: "WECHAT_CONNECTED",
        currentCommandId: null,
      },
      deviceOnline: false,
    });
  });

  it("共享认证 helper 复核 expectedDeviceId，设备不匹配时不查询会话", async () => {
    const findSession = vi.fn();
    const db = {
      crmDialDevice: {
        findUnique: vi.fn(async () => deviceRow("actor-a")),
      },
      crmDialSession: {
        findFirst: findSession,
      },
    };

    await expect(
      resolveAuthenticatedDialSessionActor(db as never, {
        token: DEVICE_TOKEN,
        expectedDeviceId: "device-b",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_DEVICE",
      status: 401,
    });
    expect(findSession).not.toHaveBeenCalled();
  });

  it("设备 token 已撤销、用户失效或无外呼权限时统一认证失败", async () => {
    for (const device of [
      deviceRow("actor-a", new Date("2026-12-07T04:00:00.000Z")),
      {
        ...deviceRow("actor-a"),
        user: {
          ...dialActor("actor-a"),
          active: false,
        },
      },
      {
        ...deviceRow("actor-a"),
        user: {
          ...dialActor("actor-a"),
          role: "CUSTOM" as const,
          roleDefinition: null,
        },
      },
    ]) {
      const findSession = vi.fn();
      const db = {
        crmDialDevice: {
          findUnique: vi.fn(async () => device),
        },
        crmDialSession: {
          findFirst: findSession,
        },
      };

      await expect(
        getDeviceDialSessionStatus(db as never, {
          token: DEVICE_TOKEN,
        }),
      ).rejects.toMatchObject({
        name: "DialerApiError",
        code: "INVALID_DEVICE",
        status: 401,
      });
      expect(findSession).not.toHaveBeenCalled();
    }
  });

  it("任何未结束状态均可结束，结束后不可恢复或暂停", () => {
    expect(transitionDialSessionStatus("ACTIVE", "END")).toBe("ENDED");
    expect(transitionDialSessionStatus("PAUSED_WECHAT", "END")).toBe("ENDED");
    expect(transitionDialSessionStatus("ENDED", "END")).toBe("ENDED");
    expect(() => transitionDialSessionStatus("ENDED", "RESUME")).toThrow(
      "外呼会话状态不允许此操作",
    );
    expect(() => transitionDialSessionStatus("ENDED", "PAUSE")).toThrow(
      "外呼会话状态不允许此操作",
    );
    try {
      transitionDialSessionStatus("ENDED", "RESUME");
    } catch (error) {
      expect(error).toBeInstanceOf(DialSessionBusinessError);
      expect(error).toMatchObject({
        code: "ILLEGAL_COMMAND_TRANSITION",
      });
    }
  });

  it("悬挂通话回收时长只采用真实 CallLog 时长", () => {
    expect(recoveredDialDurationSeconds(undefined)).toBe(0);
    expect(recoveredDialDurationSeconds(null)).toBe(0);
    expect(recoveredDialDurationSeconds(-1)).toBe(0);
    expect(recoveredDialDurationSeconds(80)).toBe(80);
    expect(recoveredDialDurationSeconds(90_000)).toBe(86_400);
  });

  it("当前电话尚未结束时不能恢复下一条外呼", async () => {
    const tx = {
      $executeRaw: async () => 1,
      $queryRaw: async () => [{ id: "session-a" }],
      user: {
        findUnique: async () => ({
          id: "actor-a",
          active: true,
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        }),
      },
      crmDialSession: {
        findUnique: async () => ({
          id: "session-a",
          deviceId: "device-a",
          status: "PAUSED_WECHAT",
          pauseReason: "CALL_REACHED_60_SECONDS",
          processedCount: 0,
          connectedCount: 0,
          wechatCount: 1,
          startedAt: new Date("2026-12-07T03:00:00.000Z"),
          pausedAt: new Date("2026-12-07T03:01:00.000Z"),
          endedAt: null,
          lastActivityAt: new Date("2026-12-07T03:01:00.000Z"),
        }),
        update: vi.fn(),
      },
      crmDialDevice: {
        findUnique: async () => ({
          userId: "actor-a",
          revokedAt: null,
          lastHeartbeatAt: new Date(),
        }),
      },
      crmDialCommand: {
        findFirst: async () => ({
          id: "command-a",
          status: "DIALING",
        }),
      },
      auditLog: { create: vi.fn() },
    };

    await expect(
      changeDialSessionTx(tx as never, {
        actorId: "actor-a",
        sessionId: "session-a",
        action: "RESUME",
        now: new Date("2026-12-07T03:01:05.000Z"),
      }),
    ).rejects.toMatchObject({
      code: "SESSION_CONFLICT",
      message: "当前通话尚未结束，不能继续下一条外呼",
    });
    expect(tx.crmDialSession.update).not.toHaveBeenCalled();
  });

  it("会话变更在行锁后复核 expectedDeviceId，拒绝旧设备跨会话写入", async () => {
    const current = sessionRow({ deviceId: "device-a" });
    const update = vi.fn();
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: current.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialSession: {
        findUnique: vi.fn(async () => current),
        update,
      },
      crmDialDevice: {
        findUnique: vi.fn(async () => ({ userId: "actor-a" })),
      },
      auditLog: {
        create: vi.fn(),
      },
    };

    await expect(
      changeDialSessionTx(tx as never, {
        actorId: "actor-a",
        sessionId: current.id,
        expectedDeviceId: "device-b",
        action: "PAUSE",
        lockGlobalState: false,
      }),
    ).rejects.toMatchObject({
      name: "DialSessionBusinessError",
      code: "FORBIDDEN",
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("会话已 ACTIVE 时 resume 幂等，不检查刚下发的活动指令", async () => {
    const current = sessionRow({ status: "ACTIVE" });
    const commandLookup = vi.fn(async () => ({
      id: "command-active",
      status: "DIALING",
    }));
    const update = vi.fn();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: current.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialSession: {
        findUnique: vi.fn(async () => current),
        update,
      },
      crmDialDevice: {
        findUnique: vi.fn(async () => ({
          userId: "actor-a",
          revokedAt: null,
          lastHeartbeatAt: new Date(),
        })),
      },
      crmDialCommand: {
        findFirst: commandLookup,
      },
      auditLog: {
        create: vi.fn(),
      },
    };

    await expect(
      changeDialSessionTx(tx as never, {
        actorId: "actor-a",
        sessionId: current.id,
        expectedDeviceId: "device-a",
        action: "RESUME",
      }),
    ).resolves.toMatchObject({
      id: current.id,
      status: "ACTIVE",
    });
    expect(commandLookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("设备重复 resume ACTIVE 会话时即使有活动指令也幂等通过", async () => {
    const current = sessionRow({ status: "ACTIVE" });
    const commandLookup = vi.fn();
    const update = vi.fn();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: current.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialDevice: {
        findUnique: vi.fn(async (input: { select?: object }) =>
          input.select && "user" in input.select
            ? deviceRow()
            : { userId: "actor-a" },
        ),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => current),
        findUnique: vi.fn(async () => current),
        update,
      },
      crmDialCommand: {
        findFirst: commandLookup,
      },
      auditLog: {
        create: vi.fn(),
      },
    };

    await expect(
      controlDeviceDialSession(
        {
          $transaction: vi.fn(
            async (callback: (db: typeof tx) => unknown) =>
              callback(tx),
          ),
        } as never,
        {
          token: DEVICE_TOKEN,
          action: "resume",
        },
      ),
    ).resolves.toEqual({
      session: {
        status: "ACTIVE",
        pauseReason: null,
        currentCommandId: null,
      },
    });
    expect(commandLookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("手机离线且已有业务结果时可以结束会话并收敛悬挂指令", async () => {
    const now = new Date("2026-12-07T03:05:00.000Z");
    const sessionRow = {
      id: "session-a",
      deviceId: "device-a",
      status: "PAUSED_WECHAT",
      pauseReason: "EXPLICIT_REFUSAL",
      processedCount: 0,
      connectedCount: 0,
      wechatCount: 1,
      startedAt: new Date("2026-12-07T03:00:00.000Z"),
      pausedAt: new Date("2026-12-07T03:01:30.000Z"),
      endedAt: null,
      lastActivityAt: new Date("2026-12-07T03:01:30.000Z"),
    };
    const commandUpdate = vi.fn(async () => ({ id: "command-a" }));
    const attemptUpdate = vi.fn(async () => ({ id: "attempt-a" }));
    const sessionUpdate = vi.fn(async () => ({
      ...sessionRow,
      status: "ENDED",
      endedAt: now,
      lastActivityAt: now,
    }));
    const tx = {
      $queryRaw: async () => [{ id: "session-a" }],
      user: {
        findUnique: async () => ({
          id: "actor-a",
          active: true,
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        }),
      },
      crmDialSession: {
        findUnique: async () => sessionRow,
        update: sessionUpdate,
      },
      crmDialDevice: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ userId: "actor-a" })
          .mockResolvedValueOnce({
            userId: "actor-a",
            revokedAt: null,
            lastHeartbeatAt: new Date(now.getTime() - 5 * 60_000),
          }),
      },
      crmDialCommand: {
        findFirst: async () => ({
          id: "command-a",
          status: "DIALING",
          dialingAt: new Date("2026-12-07T03:00:10.000Z"),
          callEndedAt: null,
          companyKey: "company-a",
          phoneKey: "phone-a",
          phoneNumberId: "phone-number-a",
          salesLeadId: "lead-a",
          attempt: {
            id: "attempt-a",
            technicalResult: null,
            businessResult: "EXPLICIT_REFUSAL",
            endedAt: null,
            durationSeconds: 80,
            resultRecordedAt: new Date("2026-12-07T03:01:30.000Z"),
            reachedDecisionMaker: false,
          },
        }),
        update: commandUpdate,
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      crmDialAttempt: {
        update: attemptUpdate,
      },
      crmPhoneNumber: {
        update: vi.fn(async () => ({ id: "phone-number-a" })),
      },
      salesLead: {
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      crmCompanyLease: {
        deleteMany: vi.fn(async () => ({ count: 1 })),
      },
      auditLog: { create: vi.fn(async () => ({ id: "audit-a" })) },
    };

    await expect(
      changeDialSessionTx(tx as never, {
        actorId: "actor-a",
        sessionId: "session-a",
        action: "END",
        now,
        lockGlobalState: false,
      }),
    ).resolves.toMatchObject({ status: "ENDED" });

    expect(commandUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "command-a" },
        data: expect.objectContaining({
          status: "COMPLETED",
          failureCode: "SESSION_END_RECOVERED",
        }),
      }),
    );
    expect(attemptUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "attempt-a" },
        data: expect.objectContaining({
          technicalResult: "UNKNOWN",
          durationSeconds: 80,
          endedAt: new Date("2026-12-07T03:01:30.000Z"),
        }),
      }),
    );
    expect(sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "ENDED",
          currentCommandId: null,
          processedCount: { increment: 1 },
        }),
      }),
    );
    expect(tx.salesLead.updateMany).toHaveBeenCalledWith({
      where: {
        id: "lead-a",
        intentLevel: null,
        closedAt: null,
      },
      data: {
        intentLevel: "D",
        revision: { increment: 1 },
      },
    });
  });

  it("手机在线且没有业务结果时仍阻止结束活动通话", async () => {
    const now = new Date("2026-12-07T03:01:05.000Z");
    const tx = {
      $queryRaw: async () => [{ id: "session-a" }],
      user: {
        findUnique: async () => ({
          id: "actor-a",
          active: true,
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        }),
      },
      crmDialSession: {
        findUnique: async () => ({
          id: "session-a",
          deviceId: "device-a",
          status: "ACTIVE",
          pauseReason: null,
          processedCount: 0,
          connectedCount: 0,
          wechatCount: 0,
          startedAt: new Date("2026-12-07T03:00:00.000Z"),
          pausedAt: null,
          endedAt: null,
          lastActivityAt: new Date("2026-12-07T03:00:00.000Z"),
        }),
        update: vi.fn(),
      },
      crmDialDevice: {
        findUnique: vi
          .fn()
          .mockResolvedValueOnce({ userId: "actor-a" })
          .mockResolvedValueOnce({
            userId: "actor-a",
            revokedAt: null,
            lastHeartbeatAt: new Date(now.getTime() - 10_000),
          }),
      },
      crmDialCommand: {
        findFirst: async () => ({
          id: "command-a",
          status: "DIALING",
          dialingAt: new Date(now.getTime() - 30_000),
          callEndedAt: null,
          attempt: null,
        }),
      },
      auditLog: { create: vi.fn() },
    };

    await expect(
      changeDialSessionTx(tx as never, {
        actorId: "actor-a",
        sessionId: "session-a",
        action: "END",
        now,
        lockGlobalState: false,
      }),
    ).rejects.toThrow("当前通话尚未结束");
  });

  it("设备凭 bearer 令牌暂停本人 ACTIVE 会话", async () => {
    const now = new Date("2026-12-07T03:01:05.000Z");
    const current = sessionRow();
    const updated = sessionRow({
      status: "PAUSED",
      pauseReason: "MANUAL_PAUSE",
    });
    const update = vi.fn(async () => updated);
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: current.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialDevice: {
        findUnique: vi.fn(async (input: { select?: object }) =>
          input.select && "user" in input.select
            ? deviceRow()
            : { userId: "actor-a" },
        ),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => current),
        findUnique: vi.fn(async () => current),
        update,
      },
      crmDialCommand: {
        findFirst: vi.fn(),
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-a" })),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (db: typeof tx) => unknown) =>
        callback(tx),
      ),
    };

    await expect(
      controlDeviceDialSession(prisma as never, {
        token: DEVICE_TOKEN,
        action: "pause",
        now,
      }),
    ).resolves.toEqual({
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
    });
    expect(tx.crmDialDevice.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tokenHash: hashDialDeviceToken(DEVICE_TOKEN),
        },
      }),
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: current.id },
        data: expect.objectContaining({
          status: "PAUSED",
          pauseReason: "MANUAL_PAUSE",
        }),
      }),
    );
  });

  it("设备可继续 PAUSED_WECHAT 会话，重复暂停保持幂等", async () => {
    const now = new Date("2026-12-07T03:01:05.000Z");
    const paused = sessionRow({
      status: "PAUSED_WECHAT",
      pauseReason: "WECHAT_NOT_ADDED",
    });
    const activeUpdate = vi.fn(async () =>
      sessionRow({ status: "ACTIVE", pauseReason: null }),
    );
    const resumeTx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: paused.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialDevice: {
        findUnique: vi.fn(async (input: { select?: object }) => {
          if (input.select && "user" in input.select) {
            return deviceRow();
          }
          if (input.select && "lastHeartbeatAt" in input.select) {
            return {
              revokedAt: null,
              lastHeartbeatAt: now,
            };
          }
          return { userId: "actor-a" };
        }),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => paused),
        findUnique: vi.fn(async () => paused),
        update: activeUpdate,
      },
      crmDialCommand: {
        findFirst: vi.fn(async () => null),
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-a" })),
      },
    };
    const resumePrisma = {
      $transaction: vi.fn(
        async (callback: (db: typeof resumeTx) => unknown) =>
          callback(resumeTx),
      ),
    };

    await expect(
      controlDeviceDialSession(resumePrisma as never, {
        token: DEVICE_TOKEN,
        action: "resume",
        now,
      }),
    ).resolves.toEqual({
      session: {
        status: "ACTIVE",
        pauseReason: null,
        currentCommandId: null,
      },
    });
    expect(activeUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "ACTIVE",
          pauseReason: null,
        }),
      }),
    );

    const pausedAgainUpdate = vi.fn();
    const pauseTx = {
      ...resumeTx,
      crmDialSession: {
        findFirst: vi.fn(async () => paused),
        findUnique: vi.fn(async () => paused),
        update: pausedAgainUpdate,
      },
      auditLog: {
        create: vi.fn(),
      },
    };
    const pausePrisma = {
      $transaction: vi.fn(
        async (callback: (db: typeof pauseTx) => unknown) =>
          callback(pauseTx),
      ),
    };
    await expect(
      controlDeviceDialSession(pausePrisma as never, {
        token: DEVICE_TOKEN,
        action: "pause",
        now,
      }),
    ).resolves.toEqual({
      session: {
        status: "PAUSED_WECHAT",
        pauseReason: "WECHAT_NOT_ADDED",
        currentCommandId: null,
      },
    });
    expect(pausedAgainUpdate).not.toHaveBeenCalled();
  });

  it("活动通话阻止设备继续，并返回稳定业务错误", async () => {
    const paused = sessionRow({
      status: "PAUSED_WECHAT",
      pauseReason: "CALL_REACHED_60_SECONDS",
    });
    const update = vi.fn();
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: paused.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialDevice: {
        findUnique: vi.fn(async (input: { select?: object }) =>
          input.select && "user" in input.select
            ? deviceRow()
            : { userId: "actor-a" },
        ),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => paused),
        findUnique: vi.fn(async () => paused),
        update,
      },
      crmDialCommand: {
        findFirst: vi.fn(async () => ({
          id: "command-a",
          status: "DIALING",
        })),
      },
      auditLog: {
        create: vi.fn(),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (db: typeof tx) => unknown) =>
        callback(tx),
      ),
    };

    await expect(
      controlDeviceDialSession(prisma as never, {
        token: DEVICE_TOKEN,
        action: "resume",
      }),
    ).rejects.toMatchObject<DialerApiError>({
      name: "DialerApiError",
      code: "SESSION_CONFLICT",
      status: 409,
      message: "当前通话尚未结束，不能继续下一条外呼",
      retryable: true,
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("Serializable 写冲突在有限次数内重试并成功", async () => {
    const now = new Date("2026-12-07T03:01:05.000Z");
    const current = sessionRow();
    const updated = sessionRow({
      status: "PAUSED",
      pauseReason: "MANUAL_PAUSE",
    });
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: current.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialDevice: {
        findUnique: vi.fn(async (input: { select?: object }) =>
          input.select && "user" in input.select
            ? deviceRow()
            : { userId: "actor-a" },
        ),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => current),
        findUnique: vi.fn(async () => current),
        update: vi.fn(async () => updated),
      },
      crmDialCommand: { findFirst: vi.fn() },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-a" })),
      },
    };
    let attempts = 0;
    const transaction = vi.fn(
      async (callback: (db: typeof tx) => unknown) => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("write conflict"), {
            code: "P2034",
          });
        }
        return callback(tx);
      },
    );

    await expect(
      controlDeviceDialSession(
        { $transaction: transaction } as never,
        {
          token: DEVICE_TOKEN,
          action: "pause",
          now,
        },
      ),
    ).resolves.toEqual({
      session: {
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      },
    });
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it.each(["P2034", "P2028", "55P03"])(
    "Serializable %s 持续冲突在最大次数后映射 SESSION_CONFLICT",
    async (code) => {
      const transaction = vi.fn(async () => {
        throw Object.assign(new Error("transaction conflict"), {
          code,
        });
      });

      await expect(
        controlDeviceDialSession(
          { $transaction: transaction } as never,
          {
            token: DEVICE_TOKEN,
            action: "pause",
          },
        ),
      ).rejects.toMatchObject<DialerApiError>({
        name: "DialerApiError",
        code: "SESSION_CONFLICT",
        status: 409,
        retryable: true,
      });
      expect(transaction).toHaveBeenCalledTimes(
        DIAL_SESSION_TRANSACTION_MAX_ATTEMPTS,
      );
    },
  );

  it.each([
    [
      "P2010 meta.code=40001",
      {
        code: "P2010",
        meta: { code: "40001" },
      },
    ],
    [
      "P2010 meta.code=40P01",
      {
        code: "P2010",
        meta: { code: "40P01" },
      },
    ],
    [
      "nested cause SQLSTATE 40001",
      {
        code: "P2010",
        cause: {
          meta: { code: "40001" },
        },
      },
    ],
    [
      "string Code 40001",
      new Error(
        "Raw query failed. Code: `40001`. Message: could not serialize access",
      ),
    ],
    [
      "meta.message SQLSTATE 40P01",
      {
        code: "P2010",
        meta: {
          message:
            "ERROR: deadlock detected (SQLSTATE 40P01)",
        },
      },
    ],
  ])(
    "Serializable %s 按可重试冲突处理",
    async (_label, conflict) => {
      const transaction = vi.fn(async () => {
        throw conflict;
      });

      await expect(
        controlDeviceDialSession(
          { $transaction: transaction } as never,
          {
            token: DEVICE_TOKEN,
            action: "pause",
          },
        ),
      ).rejects.toMatchObject<DialerApiError>({
        name: "DialerApiError",
        code: "SESSION_CONFLICT",
        status: 409,
        retryable: true,
      });
      expect(transaction).toHaveBeenCalledTimes(
        DIAL_SESSION_TRANSACTION_MAX_ATTEMPTS,
      );
    },
  );

  it("普通 Prisma P2010 不按并发冲突重试", async () => {
    const ordinaryP2010 = Object.assign(
      new Error("Raw query failed"),
      {
        code: "P2010",
        meta: {
          code: "P2010",
          message: "column 40001 does not exist",
        },
      },
    );
    const transaction = vi.fn(async () => {
      throw ordinaryP2010;
    });

    await expect(
      controlDeviceDialSession(
        { $transaction: transaction } as never,
        {
          token: DEVICE_TOKEN,
          action: "pause",
        },
      ),
    ).rejects.toBe(ordinaryP2010);
    expect(transaction).toHaveBeenCalledOnce();
  });

  it.each([
    "postal Code: 40001 is invalid",
    "Raw query failed. Code: `40001ABC`. Message: invalid",
  ])(
    "普通错误消息不触发 session 重试：%s",
    async (message) => {
      const ordinaryError = new Error(message);
      const transaction = vi.fn(async () => {
        throw ordinaryError;
      });

      await expect(
        controlDeviceDialSession(
          { $transaction: transaction } as never,
          {
            token: DEVICE_TOKEN,
            action: "pause",
          },
        ),
      ).rejects.toBe(ordinaryError);
      expect(transaction).toHaveBeenCalledOnce();
    },
  );

  it("设备离线继续返回明确 retryable DEVICE_OFFLINE", async () => {
    const now = new Date("2026-12-07T03:01:05.000Z");
    const paused = sessionRow({
      status: "PAUSED",
      pauseReason: "MANUAL_PAUSE",
    });
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: paused.id }]),
      user: {
        findUnique: vi.fn(async () => dialActor()),
      },
      crmDialDevice: {
        findUnique: vi.fn(async (input: { select?: object }) => {
          if (input.select && "user" in input.select) {
            return deviceRow();
          }
          if (input.select && "lastHeartbeatAt" in input.select) {
            return {
              revokedAt: null,
              lastHeartbeatAt: new Date(
                now.getTime() - 120_000,
              ),
            };
          }
          return { userId: "actor-a" };
        }),
      },
      crmDialSession: {
        findFirst: vi.fn(async () => paused),
        findUnique: vi.fn(async () => paused),
        update: vi.fn(),
      },
      crmDialCommand: {
        findFirst: vi.fn(async () => null),
      },
      auditLog: {
        create: vi.fn(),
      },
    };

    await expect(
      controlDeviceDialSession(
        {
          $transaction: vi.fn(
            async (callback: (db: typeof tx) => unknown) =>
              callback(tx),
          ),
        } as never,
        {
          token: DEVICE_TOKEN,
          action: "resume",
          now,
        },
      ),
    ).rejects.toMatchObject<DialerApiError>({
      name: "DialerApiError",
      code: "DEVICE_OFFLINE",
      status: 409,
      retryable: true,
    });
  });

  it("不同设备 token 按各自 userId 查找，不能控制或看到他人会话", async () => {
    const update = vi.fn();
    const findFirst = vi.fn(async ({ where }) => {
      expect(where).toMatchObject({
        startedById: "actor-b",
        deviceId: "device-b",
        endedAt: null,
      });
      return null;
    });
    const tx = {
      crmDialDevice: {
        findUnique: vi.fn(async () =>
          deviceRow("actor-b", null, "device-session-token-b"),
        ),
      },
      crmDialSession: {
        findFirst,
        update,
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (db: typeof tx) => unknown) =>
        callback(tx),
      ),
    };

    await expect(
      controlDeviceDialSession(prisma as never, {
        token: "device-session-token-b",
        action: "pause",
      }),
    ).resolves.toEqual({ session: null });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          startedById: "actor-b",
          deviceId: "device-b",
          endedAt: null,
          status: {
            in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
          },
        },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      }),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("暂停不等待全局外呼锁，只锁当前会话并完成状态更新", async () => {
    const executeRaw = vi.fn();
    const updated = {
      id: "session-a",
      deviceId: "device-a",
      status: "PAUSED",
      pauseReason: "销售手动暂停",
      processedCount: 0,
      connectedCount: 0,
      wechatCount: 0,
      startedAt: new Date("2026-12-07T03:00:00.000Z"),
      pausedAt: new Date("2026-12-07T03:01:05.000Z"),
      endedAt: null,
      lastActivityAt: new Date("2026-12-07T03:01:05.000Z"),
    };
    const update = vi.fn(async () => updated);
    const tx = {
      $executeRaw: executeRaw,
      $queryRaw: async () => [{ id: "session-a" }],
      user: {
        findUnique: async () => ({
          id: "actor-a",
          active: true,
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        }),
      },
      crmDialSession: {
        findUnique: async () => ({
          ...updated,
          status: "ACTIVE",
          pauseReason: null,
          pausedAt: null,
        }),
        update,
      },
      crmDialDevice: {
        findUnique: async () => ({
          userId: "actor-a",
        }),
      },
      auditLog: { create: vi.fn() },
    };

    await expect(
      changeDialSessionTx(tx as never, {
        actorId: "actor-a",
        sessionId: "session-a",
        action: "PAUSE",
        pauseReason: "销售手动暂停",
        now: new Date("2026-12-07T03:01:05.000Z"),
        lockGlobalState: false,
      }),
    ).resolves.toMatchObject({ status: "PAUSED" });
    expect(executeRaw).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
  });

  it("新设备启动会话只检查自身设备，不被旧设备暂停会话阻塞", async () => {
    const oldPaused = sessionRow({
      id: "session-old",
      deviceId: "device-a",
      status: "PAUSED",
      pauseReason: "DEVICE_REVOKED",
    });
    const created = sessionRow({
      id: "session-new",
      deviceId: "device-b",
      status: "ACTIVE",
    });
    const findFirst = vi.fn(async ({ where }) => {
      if (
        !where.deviceId ||
        where.deviceId === oldPaused.deviceId
      ) {
        return oldPaused;
      }
      return null;
    });
    const create = vi.fn(async () => created);
    const tx = {
      $executeRaw: async () => 1,
      user: {
        findUnique: async () => ({
          id: "actor-a",
          active: true,
          role: "CLIENT_ADVISOR",
          managerAuthorized: false,
          roleDefinition: null,
        }),
      },
      crmDialDevice: {
        findUnique: async () => ({
          id: "device-b",
          userId: "actor-a",
          revokedAt: null,
          lastHeartbeatAt: new Date("2026-12-07T03:00:55.000Z"),
        }),
      },
      crmDialSession: {
        findFirst,
        create,
      },
      auditLog: {
        create: vi.fn(async () => ({ id: "audit-a" })),
      },
    };

    await expect(
      startDialSessionTx(tx as never, {
        actorId: "actor-a",
        deviceId: "device-b",
        now: new Date("2026-12-07T03:01:00.000Z"),
      }),
    ).resolves.toMatchObject({
      id: "session-new",
      deviceId: "device-b",
      status: "ACTIVE",
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          startedById: "actor-a",
          deviceId: "device-b",
          endedAt: null,
          status: {
            in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
          },
        },
        orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      }),
    );
    expect(create).toHaveBeenCalledOnce();
  });
});
