"use server";

import { z } from "zod/v3";
import { requireSystemAdmin } from "@/lib/auth/session";
import {
  readAiOutboundSettings,
  saveAiOutboundSettings,
} from "@/lib/crm/ai-outbound/settings";
import { withAiOutboundMcpSession } from "@/lib/crm/ai-outbound/mcp-client";
import { audit } from "@/server/audit";
import {
  previewAiOutboundLeads,
  syncAiOutboundLeads,
} from "./sync";

const settingsSchema = z.object({
  apiKey: z.string().trim().max(500).optional().or(z.literal("")),
  enabled: z.boolean(),
  autoSyncEnabled: z.boolean(),
  mcpUrl: z.string().url().max(500),
});

const previewSchema = z.object({
  limit: z.number().int().min(1).max(500).optional(),
  maxPages: z.number().int().min(1).max(5).optional(),
});

export async function saveAiOutboundSettingsAction(
  input: z.input<typeof settingsSchema>,
) {
  const session = await requireSystemAdmin();
  const data = settingsSchema.parse(input);
  await saveAiOutboundSettings({
    apiKey: data.apiKey || undefined,
    enabled: data.enabled,
    autoSyncEnabled: data.autoSyncEnabled,
    mcpUrl: data.mcpUrl,
  });
  await audit({
    userId: session.user.id,
    action: "AI_OUTBOUND_SETTINGS_SAVE",
    targetType: "SystemSetting",
    targetId: "aiOutboundSettings",
    detail: {
      changedKey: Boolean(data.apiKey),
      enabled: data.enabled,
      autoSyncEnabled: data.autoSyncEnabled,
      mcpUrl: data.mcpUrl,
    },
  });
  return { ok: true as const };
}

export async function testAiOutboundConnectionAction() {
  await requireSystemAdmin();
  const settings = await readAiOutboundSettings();
  return withAiOutboundMcpSession(settings, async (session) => {
    const result = await session.listTools();
    const tools = result.tools.map((tool) => tool.name);
    return {
      ok: true as const,
      toolCount: tools.length,
      tools,
    };
  });
}

export async function previewAiOutboundLeadsAction(
  input: z.input<typeof previewSchema> = {},
) {
  await requireSystemAdmin();
  const data = previewSchema.parse(input);
  return previewAiOutboundLeads(data);
}

export async function syncAiOutboundLeadsAction(
  input: z.input<typeof previewSchema> = {},
) {
  const session = await requireSystemAdmin();
  const data = previewSchema.parse(input);
  return syncAiOutboundLeads({
    actorId: session.user.id,
    ...data,
  });
}
