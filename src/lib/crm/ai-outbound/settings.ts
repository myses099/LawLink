import "server-only";

import { prisma } from "@/lib/prisma";
import {
  decryptBuffer,
  encryptBuffer,
} from "@/lib/storage/crypto";

const SETTINGS_KEY = "aiOutboundSettings";

export const AI_OUTBOUND_SETTINGS_DEFAULTS = {
  enabled: false,
  autoSyncEnabled: true,
  mcpUrl: "https://ai.telrobot.top/cli/mcp",
} as const;

type Cipher = {
  ct: string;
  iv: string;
  tag: string;
};

type StoredAiOutboundSettings = {
  enabled: boolean;
  autoSyncEnabled: boolean;
  mcpUrl: string;
  apiKeyCipher: Cipher | null;
};

export type ResolvedAiOutboundSettings = {
  enabled: boolean;
  autoSyncEnabled: boolean;
  mcpUrl: string;
  apiKey: string;
  configured: boolean;
};

export type PublicAiOutboundSettings = {
  enabled: boolean;
  autoSyncEnabled: boolean;
  mcpUrl: string;
  configured: boolean;
  apiKeyMasked: string;
};

function encryptKey(value: string): Cipher {
  const encrypted = encryptBuffer(Buffer.from(value, "utf8"));
  return {
    ct: encrypted.ciphertext.toString("base64"),
    iv: encrypted.iv.toString("base64"),
    tag: encrypted.authTag.toString("base64"),
  };
}

function decryptKey(cipher: Cipher | null) {
  if (!cipher) return "";
  return decryptBuffer(
    Buffer.from(cipher.ct, "base64"),
    cipher.iv,
    cipher.tag,
  ).toString("utf8");
}

function safeMcpUrl(value: unknown) {
  if (typeof value !== "string") {
    return AI_OUTBOUND_SETTINGS_DEFAULTS.mcpUrl;
  }
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return AI_OUTBOUND_SETTINGS_DEFAULTS.mcpUrl;
    }
    return parsed.toString();
  } catch {
    return AI_OUTBOUND_SETTINGS_DEFAULTS.mcpUrl;
  }
}

function cipher(value: unknown): Cipher | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.ct !== "string" ||
    typeof row.iv !== "string" ||
    typeof row.tag !== "string"
  ) {
    return null;
  }
  return { ct: row.ct, iv: row.iv, tag: row.tag };
}

async function readStoredAiOutboundSettings(): Promise<StoredAiOutboundSettings> {
  const stored = await prisma.systemSetting.findUnique({
    where: { key: SETTINGS_KEY },
  });
  const value =
    stored?.value && typeof stored.value === "object"
      ? (stored.value as Record<string, unknown>)
      : {};
  return {
    enabled:
      typeof value.enabled === "boolean"
        ? value.enabled
        : AI_OUTBOUND_SETTINGS_DEFAULTS.enabled,
    autoSyncEnabled:
      typeof value.autoSyncEnabled === "boolean"
        ? value.autoSyncEnabled
        : AI_OUTBOUND_SETTINGS_DEFAULTS.autoSyncEnabled,
    mcpUrl: safeMcpUrl(value.mcpUrl),
    apiKeyCipher: cipher(value.apiKeyCipher),
  };
}

export async function readAiOutboundSettings(): Promise<ResolvedAiOutboundSettings> {
  const stored = await readStoredAiOutboundSettings();
  const apiKey = decryptKey(stored.apiKeyCipher);
  return {
    enabled: stored.enabled,
    autoSyncEnabled: stored.autoSyncEnabled,
    mcpUrl: stored.mcpUrl,
    apiKey,
    configured: Boolean(apiKey),
  };
}

export async function readPublicAiOutboundSettings(): Promise<PublicAiOutboundSettings> {
  const stored = await readStoredAiOutboundSettings();
  const configured = Boolean(stored.apiKeyCipher);
  return {
    enabled: stored.enabled,
    autoSyncEnabled: stored.autoSyncEnabled,
    mcpUrl: stored.mcpUrl,
    configured,
    apiKeyMasked: configured ? "已配置" : "",
  };
}

export async function saveAiOutboundSettings(input: {
  apiKey?: string;
  clearKey?: boolean;
  enabled?: boolean;
  autoSyncEnabled?: boolean;
  mcpUrl?: string;
}) {
  const current = await readStoredAiOutboundSettings();
  const next: StoredAiOutboundSettings = {
    enabled: input.enabled ?? current.enabled,
    autoSyncEnabled:
      input.autoSyncEnabled ?? current.autoSyncEnabled,
    mcpUrl: safeMcpUrl(input.mcpUrl ?? current.mcpUrl),
    apiKeyCipher: input.clearKey
      ? null
      : input.apiKey?.trim()
        ? encryptKey(input.apiKey.trim())
        : current.apiKeyCipher,
  };

  await prisma.systemSetting.upsert({
    where: { key: SETTINGS_KEY },
    update: { value: next },
    create: { key: SETTINGS_KEY, value: next },
  });
  return { ok: true as const };
}
