// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  AI_OUTBOUND_SYNC_CRON,
  AI_OUTBOUND_SYNC_FAILED_ACTION,
  registerAiOutboundSyncCron,
  runAiOutboundAutoSync,
} from "@/server/cron/ai-outbound-sync-cron";

vi.mock("server-only", () => ({}));

describe("AI 外呼自动同步定时器", () => {
  it("每 5 分钟注册一次任务", async () => {
    const run = vi.fn().mockResolvedValue({ ok: true });
    let callback: (() => Promise<unknown>) | undefined;
    const schedule = vi.fn(
      (
        expression: string,
        task: () => Promise<unknown>,
        options: { timezone: string },
      ) => {
        expect(expression).toBe("*/5 * * * *");
        expect(options).toEqual({ timezone: "Asia/Shanghai" });
        callback = task;
      },
    );

    expect(
      registerAiOutboundSyncCron({
        schedule,
        run,
        audit: vi.fn(),
      }),
    ).toBe(true);
    expect(AI_OUTBOUND_SYNC_CRON).toBe("*/5 * * * *");
    await callback?.();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("配置关闭时跳过且不调用同步", async () => {
    const sync = vi.fn();
    const audit = vi.fn().mockResolvedValue(undefined);
    const result = await runAiOutboundAutoSync(
      {},
      {
        loadSettings: vi.fn().mockResolvedValue({
          enabled: false,
          autoSyncEnabled: true,
          mcpUrl: "https://ai.telrobot.top/cli/mcp",
          apiKey: "token",
          configured: true,
        }),
        withLock: vi.fn(),
        findAdmin: vi.fn(),
        sync,
        audit,
      },
    );
    expect(result).toMatchObject({
      ok: true,
      skipped: true,
      reason: "DISABLED",
    });
    expect(sync).not.toHaveBeenCalled();
  });

  it("没有系统管理员时跳过", async () => {
    const result = await runAiOutboundAutoSync(
      {},
      {
        loadSettings: vi.fn().mockResolvedValue({
          enabled: true,
          autoSyncEnabled: true,
          mcpUrl: "https://ai.telrobot.top/cli/mcp",
          apiKey: "token",
          configured: true,
        }),
        withLock: async (operation) => ({
          acquired: true,
          value: await operation(),
        }),
        findAdmin: vi.fn().mockResolvedValue(null),
        sync: vi.fn(),
        audit: vi.fn().mockResolvedValue(undefined),
      },
    );
    expect(result).toMatchObject({
      ok: true,
      skipped: true,
      reason: "NO_ADMIN",
    });
  });

  it("异常写失败审计后继续抛出", async () => {
    let callback: (() => Promise<unknown>) | undefined;
    const error = new Error("sync failed");
    const audit = vi.fn().mockResolvedValue(undefined);
    const schedule = vi.fn(
      (
        _expression: string,
        task: () => Promise<unknown>,
      ) => {
        callback = task;
      },
    );
    registerAiOutboundSyncCron({
      schedule,
      run: vi.fn().mockRejectedValue(error),
      audit,
    });

    await expect(callback?.()).rejects.toThrow("sync failed");
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AI_OUTBOUND_SYNC_FAILED_ACTION,
        targetType: "Cron",
        detail: expect.objectContaining({ error: "sync failed" }),
      }),
    );
  });
});
