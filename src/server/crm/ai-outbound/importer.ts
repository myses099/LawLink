import "server-only";

import {
  Prisma,
  type LeadIntentLevel,
  type SalesLeadStage,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import type { AiOutboundLeadCandidate } from "@/lib/crm/ai-outbound/mapper";
import { prisma } from "@/lib/prisma";
import { generateClientCodeWithClient } from "@/server/clients/code-generator";
import { auditTx } from "@/server/audit";
import { individualPhoneAliases } from "@/server/crm/customer-entry/individual-match";
import { lockDialerStateTx } from "@/server/crm/dialer/locks";
import { syncPhoneInventoryForClientTx } from "@/server/crm/dialer/phone-inventory";
import { ensureClientSource } from "@/server/crm/sources";

export type AiOutboundImportDecision =
  | { action: "CREATE" }
  | { action: "CREATE_LEAD" }
  | { action: "ATTACH" }
  | {
      action: "SKIP";
      code: "PERMANENT_BLOCK" | "AMBIGUOUS_CLIENT";
      message: string;
    };

export function decideAiOutboundImportState(input: {
  blocked: boolean;
  clientIds: string[];
  openLeadId: string | null;
}): AiOutboundImportDecision {
  if (input.blocked) {
    return {
      action: "SKIP",
      code: "PERMANENT_BLOCK",
      message: "号码已永久禁呼",
    };
  }
  if (input.clientIds.length > 1) {
    return {
      action: "SKIP",
      code: "AMBIGUOUS_CLIENT",
      message: "同一号码匹配到多个客户",
    };
  }
  if (input.clientIds.length === 0) return { action: "CREATE" };
  if (!input.openLeadId) return { action: "CREATE_LEAD" };
  return { action: "ATTACH" };
}

export type AiOutboundImportResult =
  | {
      status: "IMPORTED";
      createdClient: boolean;
      createdLead: boolean;
      clientId: string;
      salesLeadId: string;
      activityId: string;
    }
  | {
      status: "ALREADY_IMPORTED";
      clientId: string | null;
      salesLeadId: string | null;
      activityId: string | null;
    }
  | {
      status: "SKIPPED";
      code: "PERMANENT_BLOCK" | "AMBIGUOUS_CLIENT";
      message: string;
    }
  | {
      status: "FAILED";
      message: string;
    };

function ledgerData(lead: AiOutboundLeadCandidate) {
  return {
    provider: lead.provider,
    externalTaskId: lead.externalTaskId,
    externalRecordId: lead.externalRecordId,
    externalTaskName: lead.externalTaskName,
    phoneKey: lead.phoneKey,
    phoneLast4: lead.phoneLast4,
    intentLevel: lead.intentLevel,
    intentionTag: lead.intentionTag,
    summary: lead.summary,
    tags: lead.tags,
    callStartedAt: lead.callStartedAt,
    callAnsweredAt: lead.callAnsweredAt,
    durationMs: lead.durationMs,
  };
}

function intentRank(value: LeadIntentLevel | null | undefined) {
  return (
    {
      A: 5,
      B: 4,
      C: 3,
      D: 2,
      E: 1,
    } as const
  )[value ?? "E"];
}

async function attachCallActivityTx(
  tx: Prisma.TransactionClient,
  input: {
    actorId: string;
    lead: AiOutboundLeadCandidate;
    clientId: string;
    salesLeadId: string;
    ownerId: string | null;
    stage: SalesLeadStage;
    currentIntent: LeadIntentLevel | null;
    currentEffectiveAt: Date | null;
    revision: number;
  },
) {
  const occurredAt =
    input.lead.callAnsweredAt ?? input.lead.callStartedAt;
  const activity = await tx.clientActivity.create({
    data: {
      salesLeadId: input.salesLeadId,
      clientId: input.clientId,
      channel: "PHONE",
      direction: "OUTBOUND",
      outcome: "CONNECTED",
      summary: input.lead.summary,
      intentLevel: input.lead.intentLevel,
      occurredAt,
      operationId: `ai-outbound:${input.lead.externalRecordId}`,
      createdById: input.actorId,
    },
    select: { id: true },
  });

  const nextIntent =
    intentRank(input.lead.intentLevel) >
    intentRank(input.currentIntent)
      ? input.lead.intentLevel
      : input.currentIntent;
  const nextEffectiveAt =
    !input.currentEffectiveAt ||
    occurredAt > input.currentEffectiveAt
      ? occurredAt
      : input.currentEffectiveAt;

  await tx.salesLead.update({
    where: { id: input.salesLeadId },
    data: {
      intentLevel: nextIntent,
      stage: input.stage === "NEW" ? "CONTACTED" : input.stage,
      lastEffectiveFollowUpAt: nextEffectiveAt,
      firstFollowUpDueAt: null,
      revision: { increment: 1 },
    },
  });
  void input.ownerId;
  void input.revision;
  return activity.id;
}

async function importInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    actorId: string;
    lead: AiOutboundLeadCandidate;
    now: Date;
  },
): Promise<AiOutboundImportResult> {
  await lockDialerStateTx(tx);
  const existing = await tx.aiOutboundLeadRecord.findUnique({
    where: {
      provider_externalRecordId: {
        provider: input.lead.provider,
        externalRecordId: input.lead.externalRecordId,
      },
    },
  });
  if (existing?.status === "IMPORTED") {
    return {
      status: "ALREADY_IMPORTED",
      clientId: existing.clientId,
      salesLeadId: existing.salesLeadId,
      activityId: existing.activityId,
    };
  }
  if (existing?.status === "SKIPPED") {
    return {
      status: "SKIPPED",
      code:
        existing.failureCode === "AMBIGUOUS_CLIENT"
          ? "AMBIGUOUS_CLIENT"
          : "PERMANENT_BLOCK",
      message: existing.failureMessage ?? "记录已跳过",
    };
  }

  const ledger = existing
    ? await tx.aiOutboundLeadRecord.update({
        where: { id: existing.id },
        data: {
          ...ledgerData(input.lead),
          status: "PENDING",
          failureCode: null,
          failureMessage: null,
        },
      })
    : await tx.aiOutboundLeadRecord.create({
        data: {
          ...ledgerData(input.lead),
          status: "PENDING",
        },
      });

  const permanentBlock = await tx.crmDialBlock.findFirst({
    where: {
      scope: "PHONE",
      scopeKey: input.lead.phoneKey,
      type: "PERMANENT",
      clearedAt: null,
      effectiveFrom: { lte: input.now },
      OR: [{ expiresAt: null }, { expiresAt: { gt: input.now } }],
    },
    select: { id: true },
  });
  const inventoryMatches = await tx.crmPhoneNumber.findMany({
    where: {
      phoneKey: input.lead.phoneKey,
      active: true,
      client: { deletedAt: null },
    },
    select: { clientId: true },
  });
  const legacyMatches = await tx.client.findMany({
    where: {
      deletedAt: null,
      phone: {
        in: individualPhoneAliases(input.lead.phone),
      },
    },
    select: { id: true },
  });
  const legacyLeadMatches = await tx.salesLead.findMany({
    where: {
      closedAt: null,
      contactPhone: {
        in: individualPhoneAliases(input.lead.phone),
      },
      client: { deletedAt: null },
    },
    select: { clientId: true },
  });
  const clientIds = [
    ...new Set([
      ...inventoryMatches.map((row) => row.clientId),
      ...legacyMatches.map((row) => row.id),
      ...legacyLeadMatches.map((row) => row.clientId),
    ]),
  ];
  const clientId = clientIds.length === 1 ? clientIds[0] : null;
  const openLead = clientId
    ? await tx.salesLead.findFirst({
        where: { clientId, closedAt: null },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          ownerId: true,
          stage: true,
          intentLevel: true,
          lastEffectiveFollowUpAt: true,
          revision: true,
        },
      })
    : null;
  const decision = decideAiOutboundImportState({
    blocked: Boolean(permanentBlock),
    clientIds,
    openLeadId: openLead?.id ?? null,
  });
  if (decision.action === "SKIP") {
    await tx.aiOutboundLeadRecord.update({
      where: { id: ledger.id },
      data: {
        status: "SKIPPED",
        clientId,
        failureCode: decision.code,
        failureMessage: decision.message,
      },
    });
    await auditTx(tx, {
      userId: input.actorId,
      action: "CRM_AI_OUTBOUND_SKIP",
      targetType: "AiOutboundLeadRecord",
      targetId: ledger.id,
      detail: {
        externalRecordId: input.lead.externalRecordId,
        phoneLast4: input.lead.phoneLast4,
        code: decision.code,
      },
    });
    return {
      status: "SKIPPED",
      code: decision.code,
      message: decision.message,
    };
  }

  const source = await ensureClientSource(
    input.lead.sourceName,
    input.actorId,
    tx,
  );
  let resolvedClientId = clientId;
  let createdClient = false;
  if (!resolvedClientId) {
    const internalCode = await generateClientCodeWithClient(tx);
    const client = await tx.client.create({
      data: {
        name: `AI外呼意向客户-${input.lead.phoneLast4}`,
        type: "INDIVIDUAL",
        phone: input.lead.phone,
        source: input.lead.sourceName,
        tags: ["AI外呼", `${input.lead.intentLevel}级`],
        cooperationStatus: "POTENTIAL",
        internalCode,
      },
      select: { id: true },
    });
    resolvedClientId = client.id;
    createdClient = true;
  }

  let salesLeadId = openLead?.id ?? null;
  let createdLead = false;
  let activityId: string;
  if (openLead) {
    activityId = await attachCallActivityTx(tx, {
      actorId: input.actorId,
      lead: input.lead,
      clientId: resolvedClientId,
      salesLeadId: openLead.id,
      ownerId: openLead.ownerId,
      stage: openLead.stage,
      currentIntent: openLead.intentLevel,
      currentEffectiveAt: openLead.lastEffectiveFollowUpAt,
      revision: openLead.revision,
    });
  } else {
    const lead = await tx.salesLead.create({
      data: {
        clientId: resolvedClientId,
        title: input.lead.title,
        summary: input.lead.summary,
        contactPhone: input.lead.phone,
        ownerId: null,
        createdById: input.actorId,
        sourceId: source.id,
        stage: "CONTACTED",
        intentLevel: input.lead.intentLevel,
        poolStatus: "POOL",
        poolEnteredAt: input.now,
      },
      select: { id: true },
    });
    salesLeadId = lead.id;
    createdLead = true;
    await tx.salesLeadOwnershipEvent.create({
      data: {
        salesLeadId: lead.id,
        action: "RECLAIM",
        fromOwnerId: null,
        toOwnerId: null,
        actorId: input.actorId,
        reason: `AI外呼${input.lead.intentLevel}级意向自动入公海`,
      },
    });
    activityId = await attachCallActivityTx(tx, {
      actorId: input.actorId,
      lead: input.lead,
      clientId: resolvedClientId,
      salesLeadId: lead.id,
      ownerId: null,
      stage: "NEW",
      currentIntent: null,
      currentEffectiveAt: null,
      revision: 0,
    });
  }

  if (!salesLeadId) {
    throw new ActionError("AI 外呼导入未生成销售机会");
  }
  await syncPhoneInventoryForClientTx(tx, resolvedClientId);
  await tx.aiOutboundLeadRecord.update({
    where: { id: ledger.id },
    data: {
      status: "IMPORTED",
      clientId: resolvedClientId,
      salesLeadId,
      activityId,
      importedAt: input.now,
      failureCode: null,
      failureMessage: null,
    },
  });
  await auditTx(tx, {
    userId: input.actorId,
    action: "CRM_AI_OUTBOUND_IMPORT",
    targetType: "AiOutboundLeadRecord",
    targetId: ledger.id,
    detail: {
      externalRecordId: input.lead.externalRecordId,
      externalTaskId: input.lead.externalTaskId,
      phoneLast4: input.lead.phoneLast4,
      intentLevel: input.lead.intentLevel,
      createdClient,
      createdLead,
      clientId: resolvedClientId,
      salesLeadId,
      activityId,
    },
  });
  return {
    status: "IMPORTED",
    createdClient,
    createdLead,
    clientId: resolvedClientId,
    salesLeadId,
    activityId,
  };
}

export async function importAiOutboundLeadInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    actorId: string;
    lead: AiOutboundLeadCandidate;
    now?: Date;
  },
) {
  return importInTransaction(tx, {
    actorId: input.actorId,
    lead: input.lead,
    now: input.now ?? new Date(),
  });
}

async function markFailed(input: {
  actorId: string;
  lead: AiOutboundLeadCandidate;
  error: unknown;
  now: Date;
}) {
  const message =
    input.error instanceof Error ? input.error.message : String(input.error);
  const existing = await prisma.aiOutboundLeadRecord.findUnique({
    where: {
      provider_externalRecordId: {
        provider: input.lead.provider,
        externalRecordId: input.lead.externalRecordId,
      },
    },
  });
  if (existing?.status === "IMPORTED") return;
  await prisma.aiOutboundLeadRecord.upsert({
    where: {
      provider_externalRecordId: {
        provider: input.lead.provider,
        externalRecordId: input.lead.externalRecordId,
      },
    },
    create: {
      ...ledgerData(input.lead),
      status: "FAILED",
      failureCode: "IMPORT_ERROR",
      failureMessage: message.slice(0, 2000),
    },
    update: {
      ...ledgerData(input.lead),
      status: "FAILED",
      failureCode: "IMPORT_ERROR",
      failureMessage: message.slice(0, 2000),
    },
  });
  await auditTx(prisma, {
    userId: input.actorId,
    action: "CRM_AI_OUTBOUND_IMPORT_FAILED",
    targetType: "AiOutboundLeadRecord",
    targetId: input.lead.externalRecordId,
    detail: {
      externalTaskId: input.lead.externalTaskId,
      phoneLast4: input.lead.phoneLast4,
      error: message.slice(0, 500),
    },
  });
  void input.now;
}

export async function importAiOutboundLead(input: {
  actorId: string;
  lead: AiOutboundLeadCandidate;
  now?: Date;
}): Promise<AiOutboundImportResult> {
  const now = input.now ?? new Date();
  try {
    return await prisma.$transaction(
      (tx) =>
        importInTransaction(tx, {
          actorId: input.actorId,
          lead: input.lead,
          now,
        }),
      {
        timeout: 30_000,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    try {
      await markFailed({
        actorId: input.actorId,
        lead: input.lead,
        error,
        now,
      });
    } catch {
      // 数据库本身不可用时，保留原始错误给调用方和队列重试。
    }
    return {
      status: "FAILED",
      message:
        error instanceof Error ? error.message : String(error),
    };
  }
}
