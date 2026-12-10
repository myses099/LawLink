// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  systemSetting: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));

import {
  AI_OUTBOUND_SETTINGS_DEFAULTS,
  readAiOutboundSettings,
  readPublicAiOutboundSettings,
  saveAiOutboundSettings,
} from "@/lib/crm/ai-outbound/settings";

describe("AI 外呼接入配置", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
      "base64",
    );
    db.systemSetting.findUnique.mockResolvedValue(null);
    db.systemSetting.upsert.mockResolvedValue({});
  });

  it("未配置时返回安全的默认值和 configured=false", async () => {
    await expect(readAiOutboundSettings()).resolves.toEqual({
      ...AI_OUTBOUND_SETTINGS_DEFAULTS,
      apiKey: "",
      configured: false,
    });
  });

  it("公共设置不返回明文 Key", async () => {
    db.systemSetting.findUnique.mockResolvedValue({
      value: {
        enabled: true,
        autoSyncEnabled: false,
        mcpUrl: "https://ai.telrobot.top/cli/mcp",
        apiKeyCipher: {
          ct: "not-a-real-ciphertext",
          iv: "not-a-real-iv",
          tag: "not-a-real-tag",
        },
      },
    });

    const result = await readPublicAiOutboundSettings();

    expect(result).toMatchObject({
      enabled: true,
      autoSyncEnabled: false,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
      configured: true,
    });
    expect(JSON.stringify(result)).not.toContain("not-a-real-ciphertext");
    expect(result).not.toHaveProperty("apiKey");
  });

  it("保存时加密 Key，并保留未提交的原有字段", async () => {
    await saveAiOutboundSettings({
      apiKey: "mcp-secret-value",
      enabled: true,
      autoSyncEnabled: true,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
    });

    const written = db.systemSetting.upsert.mock.calls[0]?.[0];
    expect(written?.where).toEqual({ key: "aiOutboundSettings" });
    expect(written?.create?.value).toMatchObject({
      enabled: true,
      autoSyncEnabled: true,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
    });
    expect(
      JSON.stringify(written?.create?.value),
    ).not.toContain("mcp-secret-value");
    expect(
      written?.create?.value?.apiKeyCipher,
    ).toEqual(
      expect.objectContaining({
        ct: expect.any(String),
        iv: expect.any(String),
        tag: expect.any(String),
      }),
    );
  });

  it("显式清除 Key 后保留 URL 和开关", async () => {
    db.systemSetting.findUnique.mockResolvedValue({
      value: {
        enabled: false,
        autoSyncEnabled: true,
        mcpUrl: "https://ai.telrobot.top/cli/mcp",
        apiKeyCipher: {
          ct: "ciphertext",
          iv: "iv",
          tag: "tag",
        },
      },
    });

    await saveAiOutboundSettings({ clearKey: true, enabled: true });

    const written = db.systemSetting.upsert.mock.calls[0]?.[0];
    expect(written?.update?.value).toMatchObject({
      enabled: true,
      autoSyncEnabled: true,
      mcpUrl: "https://ai.telrobot.top/cli/mcp",
      apiKeyCipher: null,
    });
  });
});
