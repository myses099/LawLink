// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireSystemAdmin: vi.fn(),
  saveSettings: vi.fn(),
  readSettings: vi.fn(),
  withSession: vi.fn(),
  preview: vi.fn(),
  sync: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth/session", () => ({
  requireSystemAdmin: mocks.requireSystemAdmin,
}));
vi.mock("@/lib/crm/ai-outbound/settings", () => ({
  saveAiOutboundSettings: mocks.saveSettings,
  readAiOutboundSettings: mocks.readSettings,
}));
vi.mock("@/lib/crm/ai-outbound/mcp-client", () => ({
  withAiOutboundMcpSession: mocks.withSession,
}));
vi.mock("@/server/crm/ai-outbound/sync", () => ({
  previewAiOutboundLeads: mocks.preview,
  syncAiOutboundLeads: mocks.sync,
}));
vi.mock("@/server/audit", () => ({
  audit: mocks.audit,
}));

import {
  previewAiOutboundLeadsAction,
  saveAiOutboundSettingsAction,
  syncAiOutboundLeadsAction,
  testAiOutboundConnectionAction,
} from "@/server/crm/ai-outbound/actions";

describe("AI 外呼管理员动作", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireSystemAdmin.mockResolvedValue({
      user: { id: "admin-1" },
    });
    mocks.saveSettings.mockResolvedValue({ ok: true });
    mocks.audit.mockResolvedValue(undefined);
    mocks.preview.mockResolvedValue({ ok: true, items: [] });
    mocks.sync.mockResolvedValue({ ok: true, imported: 1 });
  });

  it("保存配置时只审计 Key 是否变化，不记录明文", async () => {
    await saveAiOutboundSettingsAction({
      apiKey: "secret-token",
      enabled: true,
      autoSyncEnabled: true,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
    });

    expect(mocks.saveSettings).toHaveBeenCalledWith({
      apiKey: "secret-token",
      enabled: true,
      autoSyncEnabled: true,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "AI_OUTBOUND_SETTINGS_SAVE",
        detail: expect.objectContaining({
          changedKey: true,
        }),
      }),
    );
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(
      "secret-token",
    );
  });

  it("测试连接返回 MCP 工具数量", async () => {
    mocks.readSettings.mockResolvedValue({
      enabled: true,
      autoSyncEnabled: true,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
      apiKey: "secret-token",
      configured: true,
    });
    mocks.withSession.mockImplementation(async (_settings, run) =>
      run({
        listTools: vi.fn().mockResolvedValue({
          tools: [
            { name: "task_list" },
            { name: "task_records_list" },
          ],
        }),
      }),
    );

    await expect(testAiOutboundConnectionAction()).resolves.toEqual({
      ok: true,
      toolCount: 2,
      tools: ["task_list", "task_records_list"],
    });
  });

  it("预览和同步动作显式使用当前系统管理员", async () => {
    await previewAiOutboundLeadsAction({ limit: 50 });
    expect(mocks.preview).toHaveBeenCalledWith({ limit: 50 });

    await syncAiOutboundLeadsAction({ limit: 50 });
    expect(mocks.sync).toHaveBeenCalledWith({
      actorId: "admin-1",
      limit: 50,
    });
  });
});
