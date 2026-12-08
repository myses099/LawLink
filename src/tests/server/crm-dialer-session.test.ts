import { describe, expect, it, vi } from "vitest";
import {
  changeDialSessionTx,
  startDialSessionTx,
  transitionDialSessionStatus,
} from "@/server/crm/dialer/sessions";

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
    ).rejects.toThrow("当前通话尚未结束");
    expect(tx.crmDialSession.update).not.toHaveBeenCalled();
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

  it("同一销售不能在第二台设备另开外呼会话", async () => {
    const create = vi.fn();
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
        findFirst: async () => ({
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
        create,
      },
      auditLog: { create: vi.fn() },
    };

    await expect(
      startDialSessionTx(tx as never, {
        actorId: "actor-a",
        deviceId: "device-b",
        now: new Date("2026-12-07T03:01:00.000Z"),
      }),
    ).rejects.toThrow("已有未结束的外呼会话");
    expect(create).not.toHaveBeenCalled();
  });
});
