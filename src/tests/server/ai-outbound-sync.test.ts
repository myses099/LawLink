// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ActionError } from "@/lib/action-error";
import type { AiOutboundLeadCandidate } from "@/lib/crm/ai-outbound/mapper";
import {
  previewAiOutboundLeads,
  syncAiOutboundLeads,
} from "@/server/crm/ai-outbound/sync";

vi.mock("server-only", () => ({}));

function lead(
  id: string,
  intentLevel: "A" | "B" = "B",
): AiOutboundLeadCandidate {
  return {
    provider: "telrobot",
    externalTaskId: "task-1",
    externalRecordId: id,
    externalTaskName: "企业客户邀约",
    phone: "17798336333",
    phoneKey: "a".repeat(64),
    phoneLast4: "6333",
    intentLevel,
    intentionTag:
      intentLevel === "A"
        ? "A级（有明确意向）"
        : "B级（可能有意向）",
    summary: "客户确认有案件",
    tags: ["有案件"],
    callStartedAt: new Date("2026-12-10T07:20:28.000Z"),
    callAnsweredAt: new Date("2026-12-10T07:20:35.000Z"),
    durationMs: 49_940,
    title: `AI外呼${intentLevel}级意向 · 6333`,
    sourceName: "AI外呼 / 企业客户邀约",
  };
}

const settings = {
  enabled: true,
  autoSyncEnabled: true,
  mcpUrl: "https://ai.telrobot.top/cli/mcp",
  apiKey: "secret",
  configured: true,
};

describe("AI 外呼同步编排", () => {
  it("预览仅返回脱敏候选，不写入客户或线索", async () => {
    const importLead = vi.fn();
    const result = await previewAiOutboundLeads(
      { limit: 100 },
      {
        loadSettings: vi.fn().mockResolvedValue(settings),
        loadCandidates: vi.fn().mockResolvedValue({
          tasks: [{ taskId: "task-1", taskName: "企业客户邀约" }],
          leads: [lead("record-1")],
          rejected: [],
        }),
        findImportedRecordIds: vi
          .fn()
          .mockResolvedValue(new Set(["record-1"])),
        importLead,
      },
    );

    expect(result).toMatchObject({
      ok: true,
      taskCount: 1,
      candidateCount: 1,
      alreadyImportedCount: 1,
      items: [
        {
          externalRecordId: "record-1",
          phoneLast4: "6333",
          intentLevel: "B",
          alreadyImported: true,
        },
      ],
    });
    expect(importLead).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("17798336333");
  });

  it("同步按记录 ID 去重并汇总四种结果", async () => {
    const importLead = vi
      .fn()
      .mockResolvedValueOnce({
        status: "IMPORTED",
        createdClient: true,
        createdLead: true,
        clientId: "client-1",
        salesLeadId: "lead-1",
        activityId: "activity-1",
      })
      .mockResolvedValueOnce({
        status: "ALREADY_IMPORTED",
        clientId: "client-2",
        salesLeadId: "lead-2",
        activityId: "activity-2",
      })
      .mockResolvedValueOnce({
        status: "SKIPPED",
        code: "PERMANENT_BLOCK",
        message: "号码已永久禁呼",
      })
      .mockResolvedValueOnce({
        status: "FAILED",
        message: "database timeout",
      });
    const audit = vi.fn().mockResolvedValue(undefined);

    const result = await syncAiOutboundLeads(
      { actorId: "admin-1", limit: 10 },
      {
        loadSettings: vi.fn().mockResolvedValue(settings),
        loadCandidates: vi.fn().mockResolvedValue({
          tasks: [{ taskId: "task-1", taskName: "企业客户邀约" }],
          leads: [
            lead("record-1"),
            lead("record-1"),
            lead("record-2"),
            lead("record-3"),
            lead("record-4"),
          ],
          rejected: [],
        }),
        importLead,
        audit,
        now: () => new Date("2026-12-10T09:00:00.000Z"),
      },
    );

    expect(importLead).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({
      ok: true,
      scanned: 4,
      imported: 1,
      alreadyImported: 1,
      skipped: 1,
      failed: 1,
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "admin-1",
        action: "CRM_AI_OUTBOUND_SYNC",
        detail: expect.objectContaining({
          imported: 1,
          skipped: 1,
          failed: 1,
        }),
      }),
    );
  });

  it("未配置凭据时拒绝预览和同步", async () => {
    await expect(
      previewAiOutboundLeads(
        {},
        {
          loadSettings: vi.fn().mockResolvedValue({
            ...settings,
            configured: false,
            apiKey: "",
          }),
        },
      ),
    ).rejects.toBeInstanceOf(ActionError);
    await expect(
      syncAiOutboundLeads(
        { actorId: "admin-1" },
        {
          loadSettings: vi.fn().mockResolvedValue({
            ...settings,
            enabled: false,
          }),
        },
      ),
    ).rejects.toMatchObject({
      message: "AI 外呼接入未启用",
    });
  });
});
