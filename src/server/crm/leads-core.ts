import type {
  LeadIntentLevel,
  Prisma,
  SalesLeadStage,
} from "@prisma/client";
import { auditTx } from "@/server/audit";
import { isConvertedSalesLeadStage } from "./conversion";
import { syncPermanentDialBlocksForSalesLeadWon } from "./dialer/blocks";
import { syncPhoneInventoryForClient } from "./dialer/phone-inventory";
import { lockDialerStateTx } from "./dialer/locks";
import { assertFutureFollowUpWithinPolicyTx } from "./pool-limits";

export type CreateSalesLeadCoreInput = {
  clientId: string;
  title: string;
  summary?: string | null;
  contactName?: string | null;
  contactPhone?: string | null;
  sourceId?: string | null;
  ownerId: string;
  createdById: string;
  stage: SalesLeadStage;
  intentLevel?: LeadIntentLevel | null;
  nextFollowUpAt?: Date | null;
};

function trimmedNullable(value: string | null | undefined) {
  const trimmed = value?.trim() ?? "";
  return trimmed || null;
}

export async function createSalesLeadCore(
  tx: Prisma.TransactionClient,
  input: CreateSalesLeadCoreInput,
) {
  await lockDialerStateTx(tx);
  const now = new Date();
  await assertFutureFollowUpWithinPolicyTx(tx, {
    dueAt: input.nextFollowUpAt,
    now,
  });
  const lead = await tx.salesLead.create({
    data: {
      clientId: input.clientId,
      title: input.title,
      summary: input.summary || null,
      contactName: trimmedNullable(input.contactName),
      contactPhone: trimmedNullable(input.contactPhone),
      sourceId: input.sourceId ?? null,
      ownerId: input.ownerId,
      createdById: input.createdById,
      stage: input.stage,
      intentLevel: input.intentLevel ?? null,
      ownerAssignedAt: now,
      firstFollowUpDueAt: null,
      nextFollowUpAt: input.nextFollowUpAt ?? null,
      poolStatus: "OWNED",
      poolEnteredAt: null,
    },
    select: { id: true, clientId: true },
  });

  await tx.salesLeadOwnershipEvent.create({
    data: {
      salesLeadId: lead.id,
      action: "ASSIGN",
      toOwnerId: input.ownerId,
      actorId: input.createdById,
      reason: "创建销售机会",
    },
  });
  await auditTx(tx, {
    userId: input.createdById,
    action: "CRM_SALES_LEAD_CREATE",
    targetType: "SalesLead",
    targetId: lead.id,
    detail: {
      clientId: lead.clientId,
      ownerId: input.ownerId,
      sourceId: input.sourceId ?? null,
    },
  });
  if (isConvertedSalesLeadStage(input.stage)) {
    await syncPermanentDialBlocksForSalesLeadWon(tx, {
      salesLeadId: lead.id,
      createdById: input.createdById,
    });
  } else {
    await syncPhoneInventoryForClient(tx, lead.clientId);
  }
  return lead;
}
