// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ActionError } from "@/lib/action-error";

vi.mock("server-only", () => ({}));

import {
  parseAiOutboundToolResult,
  withAiOutboundMcpSession,
  type AiOutboundMcpClientLike,
} from "@/lib/crm/ai-outbound/mcp-client";

const settings = {
  mcpUrl: "https://ai.telrobot.top/cli/mcp",
  apiKey: "secret-token",
  enabled: true,
  autoSyncEnabled: true,
  configured: true,
};

function fakeClient(
  overrides: Partial<AiOutboundMcpClientLike> = {},
): AiOutboundMcpClientLike {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue({
      tools: [
        {
          name: "task_list",
          description: "任务列表",
          inputSchema: { type: "object" },
        },
      ],
    }),
    callTool: vi.fn().mockResolvedValue({
      structuredContent: { ok: true },
      content: [],
    }),
    close: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe("AI 外呼 MCP 客户端", () => {
  it("未配置时不发起网络连接", async () => {
    const createClient = vi.fn();
    await expect(
      withAiOutboundMcpSession(
        { ...settings, apiKey: "", configured: false },
        async () => undefined,
        { createClient },
      ),
    ).rejects.toMatchObject({
      message: "AI 外呼 MCP 凭据未配置",
    });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("使用 Bearer Key 建立连接并在成功后关闭", async () => {
    const client = fakeClient();
    const transport = {};
    const createTransport = vi.fn(() => transport);
    const createClient = vi.fn(() => client);

    const result = await withAiOutboundMcpSession(
      settings,
      async (session) => {
        await expect(session.listTools()).resolves.toMatchObject({
          tools: [expect.objectContaining({ name: "task_list" })],
        });
        return "ok";
      },
      {
        createClient,
        createTransport,
        safeFetch: vi.fn(),
      },
    );

    expect(result).toBe("ok");
    expect(createTransport).toHaveBeenCalledWith({
      url: new URL("https://ai.telrobot.top/cli/mcp"),
      apiKey: "secret-token",
      safeFetch: expect.any(Function),
    });
    expect(client.connect).toHaveBeenCalledWith(transport, {
      timeout: 30_000,
    });
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("业务回调异常时仍关闭 MCP 连接", async () => {
    const client = fakeClient();
    await expect(
      withAiOutboundMcpSession(
        settings,
        async () => {
          throw new Error("sync failed");
        },
        {
          createClient: () => client,
          createTransport: () => ({}),
          safeFetch: vi.fn(),
        },
      ),
    ).rejects.toThrow("sync failed");
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("优先读取 structuredContent，兼容文本 JSON", () => {
    expect(
      parseAiOutboundToolResult({
        structuredContent: { data: [1] },
        content: [{ type: "text", text: "{\"data\":[2]}" }],
      }),
    ).toEqual({ data: [1] });

    expect(
      parseAiOutboundToolResult({
        content: [{ type: "text", text: "{\"data\":[2]}" }],
      }),
    ).toEqual({ data: [2] });
  });

  it("MCP 工具错误转换为可读 ActionError", () => {
    expect(() =>
      parseAiOutboundToolResult({
        isError: true,
        content: [{ type: "text", text: "权限不足" }],
      }),
    ).toThrow(new ActionError("AI 外呼平台返回错误：权限不足"));
  });
});
