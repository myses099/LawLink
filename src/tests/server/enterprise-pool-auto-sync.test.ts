// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  resolveEnterprisePoolAutoSyncBatchLimit,
  runEnterprisePoolAutoSync,
} from "@/server/crm/enterprise-pool-auto-sync";

vi.mock("server-only", () => ({}));

function batchResult(overrides: Record<string, unknown> = {}) {
  return {
    ok: true as const,
    createdCount: 100,
    clientCount: 100,
    leadCount: 100,
    phoneCount: 180,
    skippedCount: 0,
    hasMoreCandidates: true,
    ...overrides,
  };
}

describe("企业档案自动同步公海", () => {
  it("未取得同步锁时直接跳过", async () => {
    const runBatch = vi.fn();
    await expect(
      runEnterprisePoolAutoSync(
        { maxBatches: 3 },
        {
          withLock: vi.fn().mockResolvedValue({ acquired: false }),
          findAdmin: vi.fn(),
          runBatch,
          audit: vi.fn(),
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      skipped: true,
      reason: "LOCKED",
      createdCount: 0,
    });
    expect(runBatch).not.toHaveBeenCalled();
  });

  it("没有在职超级管理员时记录汇总并跳过", async () => {
    const audit = vi.fn().mockResolvedValue(undefined);
    await expect(
      runEnterprisePoolAutoSync(
        { maxBatches: 3 },
        {
          withLock: async (operation) => ({
            acquired: true,
            value: await operation(),
          }),
          findAdmin: vi.fn().mockResolvedValue(null),
          runBatch: vi.fn(),
          audit,
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      skipped: true,
      reason: "NO_ADMIN",
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CRM_ENTERPRISE_POOL_AUTO_SYNC",
        detail: expect.objectContaining({ reason: "NO_ADMIN" }),
      }),
    );
  });

  it("达到单次批次上限后停止并累计结果", async () => {
    const runBatch = vi.fn().mockResolvedValue(batchResult());
    const audit = vi.fn().mockResolvedValue(undefined);

    await expect(
      runEnterprisePoolAutoSync(
        { maxBatches: 2 },
        {
          withLock: async (operation) => ({
            acquired: true,
            value: await operation(),
          }),
          findAdmin: vi
            .fn()
            .mockResolvedValue({ id: "cmadmin00000000000000001" }),
          runBatch,
          audit,
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      skipped: false,
      batches: 2,
      createdCount: 200,
      clientCount: 200,
      leadCount: 200,
      phoneCount: 360,
      hasMoreCandidates: true,
    });
    expect(runBatch).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CRM_ENTERPRISE_POOL_AUTO_SYNC",
        targetType: "Cron",
        detail: expect.objectContaining({
          batches: 2,
          createdCount: 200,
        }),
      }),
    );
  });

  it("某一批没有新增时立即停止，避免永久禁呼候选死循环", async () => {
    const runBatch = vi
      .fn()
      .mockResolvedValue(
        batchResult({
          createdCount: 0,
          clientCount: 0,
          leadCount: 0,
          phoneCount: 0,
          skippedCount: 200,
          hasMoreCandidates: true,
        }),
      );

    await expect(
      runEnterprisePoolAutoSync(
        { maxBatches: 5 },
        {
          withLock: async (operation) => ({
            acquired: true,
            value: await operation(),
          }),
          findAdmin: vi
            .fn()
            .mockResolvedValue({ id: "cmadmin00000000000000001" }),
          runBatch,
          audit: vi.fn(),
        },
      ),
    ).resolves.toMatchObject({
      ok: true,
      skipped: false,
      batches: 1,
      createdCount: 0,
      hasMoreCandidates: true,
    });
    expect(runBatch).toHaveBeenCalledTimes(1);
  });

  it("批次数默认 200 并限制在 1 到 200", () => {
    expect(resolveEnterprisePoolAutoSyncBatchLimit(undefined, {})).toBe(
      200,
    );
    expect(
      resolveEnterprisePoolAutoSyncBatchLimit(undefined, {
        CRM_ENTERPRISE_POOL_AUTO_SYNC_BATCHES: "8",
      }),
    ).toBe(8);
    expect(
      resolveEnterprisePoolAutoSyncBatchLimit(undefined, {
        CRM_ENTERPRISE_POOL_AUTO_SYNC_BATCHES: "99",
      }),
    ).toBe(99);
    expect(
      resolveEnterprisePoolAutoSyncBatchLimit(undefined, {
        CRM_ENTERPRISE_POOL_AUTO_SYNC_BATCHES: "999",
      }),
    ).toBe(200);
  });
});
