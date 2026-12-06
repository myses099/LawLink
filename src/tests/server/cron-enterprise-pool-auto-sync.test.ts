// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  ENTERPRISE_POOL_AUTO_SYNC_CRON,
  ENTERPRISE_POOL_AUTO_SYNC_FAILED_ACTION,
  registerEnterprisePoolAutoSyncCron,
} from "@/server/cron/enterprise-pool-auto-sync-cron";

vi.mock("server-only", () => ({}));

describe("企业档案自动同步定时器", () => {
  it("默认每 5 分钟注册一个自动同步任务", async () => {
    const run = vi.fn().mockResolvedValue({ createdCount: 100 });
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
      registerEnterprisePoolAutoSyncCron({
        enabled: true,
        schedule,
        run,
        audit: vi.fn(),
      }),
    ).toBe(true);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(ENTERPRISE_POOL_AUTO_SYNC_CRON).toBe("*/5 * * * *");
    await callback?.();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("显式关闭时不注册", () => {
    const schedule = vi.fn();
    expect(
      registerEnterprisePoolAutoSyncCron({
        enabled: false,
        schedule,
        run: vi.fn(),
        audit: vi.fn(),
      }),
    ).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });

  it("任务异常时写入 cron 失败审计后继续抛出", async () => {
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
    registerEnterprisePoolAutoSyncCron({
      enabled: true,
      schedule,
      run: vi.fn().mockRejectedValue(error),
      audit,
    });

    await expect(callback?.()).rejects.toThrow("sync failed");
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: ENTERPRISE_POOL_AUTO_SYNC_FAILED_ACTION,
        targetType: "Cron",
        detail: expect.objectContaining({ error: "sync failed" }),
      }),
    );
  });
});
