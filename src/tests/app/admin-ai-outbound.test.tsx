import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  saveAiOutboundSettingsAction: vi.fn(),
  testAiOutboundConnectionAction: vi.fn(),
  previewAiOutboundLeadsAction: vi.fn(),
  syncAiOutboundLeadsAction: vi.fn(),
}));

vi.mock("@/server/crm/ai-outbound/actions", () => ({
  saveAiOutboundSettingsAction:
    mocks.saveAiOutboundSettingsAction,
  testAiOutboundConnectionAction:
    mocks.testAiOutboundConnectionAction,
  previewAiOutboundLeadsAction:
    mocks.previewAiOutboundLeadsAction,
  syncAiOutboundLeadsAction:
    mocks.syncAiOutboundLeadsAction,
}));

import { AiOutboundSettingsForm } from "@/app/(admin)/admin/ai-outbound/_components/ai-outbound-settings-form";

const initial = {
  enabled: true,
  autoSyncEnabled: true,
  mcpUrl: "https://ai.telrobot.top/cli/mcp",
  configured: true,
  apiKeyMasked: "已配置",
};

describe("AI 外呼接入管理页", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.saveAiOutboundSettingsAction.mockResolvedValue({ ok: true });
    mocks.testAiOutboundConnectionAction.mockResolvedValue({
      ok: true,
      toolCount: 10,
      tools: ["task_list", "task_records_list"],
    });
    mocks.previewAiOutboundLeadsAction.mockResolvedValue({
      ok: true,
      taskCount: 2,
      candidateCount: 1,
      rejectedCount: 0,
      alreadyImportedCount: 0,
      items: [
        {
          externalRecordId: "record-1",
          externalTaskId: "task-1",
          externalTaskName: "企业客户邀约",
          phoneLast4: "6333",
          intentLevel: "B",
          intentionTag: "B级（可能有意向）",
          summary: "客户确认有案件，金额较大",
          tags: ["有案件", "金额较大"],
          callStartedAt: "2026-12-10T07:20:35.000Z",
          durationMs: 49_940,
          alreadyImported: false,
        },
      ],
      rejected: [],
    });
    mocks.syncAiOutboundLeadsAction.mockResolvedValue({
      ok: true,
      taskCount: 2,
      scanned: 1,
      imported: 1,
      alreadyImported: 0,
      skipped: 0,
      failed: 0,
      rejected: 0,
      items: [],
    });
  });

  it("可保存最小权限凭据和自动同步开关", async () => {
    render(<AiOutboundSettingsForm initial={initial} />);

    fireEvent.change(
      screen.getByLabelText("MCP 访问 Key"),
      { target: { value: "secret-token" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() =>
      expect(
        mocks.saveAiOutboundSettingsAction,
      ).toHaveBeenCalledWith({
        apiKey: "secret-token",
        enabled: true,
        autoSyncEnabled: true,
        mcpUrl: "https://ai.telrobot.top/cli/mcp",
      }),
    );
  });

  it("测试连接显示授权工具数量", async () => {
    render(<AiOutboundSettingsForm initial={initial} />);
    fireEvent.click(
      screen.getByRole("button", { name: "测试 MCP 连接" }),
    );
    expect(
      await screen.findByText("连接成功，当前凭据可用 10 个工具"),
    ).toBeVisible();
  });

  it("预览只显示手机号后四位并允许确认同步", async () => {
    render(<AiOutboundSettingsForm initial={initial} />);
    fireEvent.click(
      screen.getByRole("button", { name: "预览 A/B 线索" }),
    );

    expect(await screen.findByText("•••• 6333")).toBeVisible();
    expect(screen.queryByText("17798336333")).not.toBeInTheDocument();
    const syncButton = screen.getByRole("button", {
      name: "同步到客户公海",
    });
    await waitFor(() => expect(syncButton).toBeEnabled());
    fireEvent.click(
      syncButton,
    );

    await waitFor(() =>
      expect(mocks.syncAiOutboundLeadsAction).toHaveBeenCalledWith({
        limit: 500,
        maxPages: 5,
      }),
    );
    expect(
      await screen.findByText("同步完成：新增 1，已存在 0，跳过 0，失败 0"),
    ).toBeVisible();
  });
});
