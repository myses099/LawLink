import "server-only";

import { ActionError } from "@/lib/action-error";
import type { AiOutboundLeadCandidate } from "@/lib/crm/ai-outbound/mapper";
import { mapAiOutboundLead } from "@/lib/crm/ai-outbound/mapper";
import {
  readAiOutboundSettings,
  type ResolvedAiOutboundSettings,
} from "@/lib/crm/ai-outbound/settings";
import { withAiOutboundMcpSession } from "@/lib/crm/ai-outbound/mcp-client";
import { prisma } from "@/lib/prisma";
import { audit } from "@/server/audit";
import {
  collectAiOutboundLeads,
  type AiOutboundQualitySource,
  type AiOutboundRecordSource,
  type AiOutboundTaskSource,
} from "./source";
import {
  importAiOutboundLead,
  type AiOutboundImportResult,
} from "./importer";

const DEFAULT_LIMIT = 500;

type CandidateBundle = {
  tasks: AiOutboundTaskSource[];
  leads: AiOutboundLeadCandidate[];
  rejected: Array<{
    taskId: string;
    taskName: string;
    recordId: string;
    code: string;
    message: string;
  }>;
};

type SyncDeps = {
  loadSettings?: () => Promise<ResolvedAiOutboundSettings>;
  loadCandidates?: (
    settings: ResolvedAiOutboundSettings,
    maxPages?: number,
    maxLeads?: number,
  ) => Promise<CandidateBundle>;
  findImportedRecordIds?: (ids: string[]) => Promise<Set<string>>;
  importLead?: (input: {
    actorId: string;
    lead: AiOutboundLeadCandidate;
    now: Date;
  }) => Promise<AiOutboundImportResult>;
  audit?: typeof audit;
  now?: () => Date;
};

function normalizeLimit(value: number | undefined) {
  if (!Number.isFinite(value)) return DEFAULT_LIMIT;
  return Math.min(
    DEFAULT_LIMIT,
    Math.max(1, Math.floor(value ?? DEFAULT_LIMIT)),
  );
}

function dedupeLeads(leads: AiOutboundLeadCandidate[]) {
  return [
    ...new Map(
      leads.map((lead) => [lead.externalRecordId, lead]),
    ).values(),
  ];
}

function assertConfigured(settings: ResolvedAiOutboundSettings) {
  if (!settings.enabled) {
    throw new ActionError("AI 外呼接入未启用");
  }
  if (!settings.configured || !settings.apiKey) {
    throw new ActionError("AI 外呼 MCP 凭据未配置");
  }
}

async function loadCandidatesFromMcp(
  settings: ResolvedAiOutboundSettings,
  maxPages = 5,
  maxLeads = 500,
): Promise<CandidateBundle> {
  return withAiOutboundMcpSession(settings, (session) =>
    collectAiOutboundLeads(session, {
      maxPages,
      maxLeads,
      mapRecord: (input: {
        externalTaskId: string;
        externalTaskName: string;
        record: AiOutboundRecordSource;
        quality: AiOutboundQualitySource | null;
      }) => mapAiOutboundLead(input),
    }),
  );
}

async function findImportedRecordIdsDefault(ids: string[]) {
  if (ids.length === 0) return new Set<string>();
  const rows = await prisma.aiOutboundLeadRecord.findMany({
    where: {
      externalRecordId: { in: ids },
      status: "IMPORTED",
    },
    select: { externalRecordId: true },
  });
  return new Set(rows.map((row) => row.externalRecordId));
}

export async function previewAiOutboundLeads(
  input: { limit?: number; maxPages?: number } = {},
  deps: Pick<
    SyncDeps,
    "loadSettings" | "loadCandidates" | "findImportedRecordIds"
  > = {},
) {
  const settings = await (
    deps.loadSettings ?? readAiOutboundSettings
  )();
  assertConfigured(settings);
  const bundle = await (
    deps.loadCandidates ?? loadCandidatesFromMcp
  )(settings, input.maxPages, normalizeLimit(input.limit));
  const leads = dedupeLeads(bundle.leads).slice(
    0,
    normalizeLimit(input.limit),
  );
  const imported = await (
    deps.findImportedRecordIds ?? findImportedRecordIdsDefault
  )(leads.map((lead) => lead.externalRecordId));

  return {
    ok: true as const,
    taskCount: bundle.tasks.length,
    candidateCount: leads.length,
    rejectedCount: bundle.rejected.length,
    alreadyImportedCount: leads.filter((lead) =>
      imported.has(lead.externalRecordId),
    ).length,
    items: leads.map((lead) => ({
      externalRecordId: lead.externalRecordId,
      externalTaskId: lead.externalTaskId,
      externalTaskName: lead.externalTaskName,
      phoneLast4: lead.phoneLast4,
      intentLevel: lead.intentLevel,
      intentionTag: lead.intentionTag,
      summary: lead.summary,
      tags: lead.tags,
      callStartedAt: lead.callStartedAt.toISOString(),
      durationMs: lead.durationMs,
      alreadyImported: imported.has(lead.externalRecordId),
    })),
    rejected: bundle.rejected.slice(0, 50),
  };
}

export async function syncAiOutboundLeads(
  input: {
    actorId: string;
    limit?: number;
    maxPages?: number;
  },
  deps: SyncDeps = {},
) {
  const settings = await (
    deps.loadSettings ?? readAiOutboundSettings
  )();
  assertConfigured(settings);
  const bundle = await (
    deps.loadCandidates ?? loadCandidatesFromMcp
  )(settings, input.maxPages, normalizeLimit(input.limit));
  const leads = dedupeLeads(bundle.leads).slice(
    0,
    normalizeLimit(input.limit),
  );
  const importLead = deps.importLead ?? importAiOutboundLead;
  const writeAudit = deps.audit ?? audit;
  const now = deps.now ?? (() => new Date());
  const result = {
    ok: true as const,
    taskCount: bundle.tasks.length,
    scanned: leads.length,
    imported: 0,
    alreadyImported: 0,
    skipped: 0,
    failed: 0,
    rejected: bundle.rejected.length,
    items: [] as Array<{
      externalRecordId: string;
      status: AiOutboundImportResult["status"];
      salesLeadId?: string | null;
      code?: string;
      message?: string;
    }>,
  };

  for (const lead of leads) {
    const imported = await importLead({
      actorId: input.actorId,
      lead,
      now: now(),
    });
    if (imported.status === "IMPORTED") result.imported += 1;
    if (imported.status === "ALREADY_IMPORTED") {
      result.alreadyImported += 1;
    }
    if (imported.status === "SKIPPED") result.skipped += 1;
    if (imported.status === "FAILED") result.failed += 1;
    result.items.push({
      externalRecordId: lead.externalRecordId,
      status: imported.status,
      ...("salesLeadId" in imported
        ? { salesLeadId: imported.salesLeadId }
        : {}),
      ...("code" in imported ? { code: imported.code } : {}),
      ...("message" in imported ? { message: imported.message } : {}),
    });
  }

  await writeAudit({
    userId: input.actorId,
    action: "CRM_AI_OUTBOUND_SYNC",
    targetType: "AiOutboundLeadRecord",
    targetId: "ai-outbound-sync",
    detail: {
      taskCount: result.taskCount,
      scanned: result.scanned,
      imported: result.imported,
      alreadyImported: result.alreadyImported,
      skipped: result.skipped,
      failed: result.failed,
      rejected: result.rejected,
    },
  });
  return result;
}
