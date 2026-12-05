import type { Prisma } from "@prisma/client";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import {
  syncPermanentDialBlocks,
  syncPermanentDialBlocksForIntake,
  syncPermanentDialBlocksForMatter,
  syncPermanentDialBlocksForSalesLeadWon,
  type PermanentDialBlockReason,
} from "./blocks";
import {
  syncPhoneInventoryForClientTx,
  type PhoneInventorySyncResult,
} from "./phone-inventory";

const PERMANENT_REASON_SET = new Set<PermanentDialBlockReason>([
  "COMPLAINT",
  "INTAKE_EXISTS",
  "CASE_EXISTS",
  "DEAL_WON",
]);

export async function reconcileClientDialState(
  tx: Prisma.TransactionClient,
  input: {
    clientId: string;
    sourceClientIds?: string[];
    createdById?: string | null;
  },
) {
  await tx.$queryRaw`
    SELECT "id"
    FROM "Client"
    WHERE "id" = ${input.clientId}
    FOR UPDATE
  `;
  const client = await tx.client.findUnique({
    where: { id: input.clientId },
    select: { id: true },
  });
  if (!client) throw new Error("客户不存在，无法核对外呼禁呼状态");
  const sourceClientIds = [...new Set([
    input.clientId,
    ...(input.sourceClientIds ?? []),
  ])];

  const [intakes, matters, wonLeads] = await Promise.all([
    tx.intake.findMany({
      where: { clientId: { in: sourceClientIds } },
      orderBy: { id: "asc" },
      select: { id: true },
    }),
    tx.matter.findMany({
      where: {
        deletedAt: null,
        OR: [
          { primaryClientId: { in: sourceClientIds } },
          {
            clientLinks: {
              some: { clientId: { in: sourceClientIds } },
            },
          },
        ],
      },
      orderBy: { id: "asc" },
      select: { id: true },
    }),
    tx.salesLead.findMany({
      where: {
        clientId: { in: sourceClientIds },
        stage: "CONVERTED",
      },
      orderBy: { id: "asc" },
      select: { id: true },
    }),
  ]);

  for (const intake of intakes) {
    await syncPermanentDialBlocksForIntake(tx, {
      intakeId: intake.id,
      createdById: input.createdById,
      includeClientIds: [input.clientId],
    });
  }
  for (const matter of matters) {
    await syncPermanentDialBlocksForMatter(tx, {
      matterId: matter.id,
      createdById: input.createdById,
      includeClientIds: [input.clientId],
    });
  }
  for (const lead of wonLeads) {
    await syncPermanentDialBlocksForSalesLeadWon(tx, {
      salesLeadId: lead.id,
      createdById: input.createdById,
      includeClientIds: [input.clientId],
    });
  }

  const inventory: PhoneInventorySyncResult =
    await syncPhoneInventoryForClientTx(tx, input.clientId);
  return {
    intakes: intakes.length,
    matters: matters.length,
    wonLeads: wonLeads.length,
    inventory,
  };
}

export async function migrateCompanyDialBlocksTx(
  tx: Prisma.TransactionClient,
  input: {
    fromClientId: string;
    toClientId: string;
    createdById?: string | null;
  },
) {
  const fromKey = companyKeyFromClientId(input.fromClientId);
  const toKey = companyKeyFromClientId(input.toClientId);
  if (fromKey === toKey) {
    return { migrated: 0, cleared: 0 };
  }
  const blocks = await tx.crmDialBlock.findMany({
    where: {
      scope: "COMPANY",
      scopeKey: fromKey,
      clearedAt: null,
    },
    orderBy: { createdAt: "asc" },
  });
  let migrated = 0;
  let cleared = 0;
  for (const block of blocks) {
    if (PERMANENT_REASON_SET.has(block.reason as PermanentDialBlockReason)) {
      await syncPermanentDialBlocks(tx, {
        clientIds: [input.toClientId],
        reason: block.reason as PermanentDialBlockReason,
        sourceType: block.sourceType ?? "ClientMerge",
        sourceId: block.sourceId,
        createdById: input.createdById,
      });
    } else {
      const current = await tx.crmDialBlock.findUnique({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey: toKey,
            reason: block.reason,
          },
        },
        select: { id: true, type: true },
      });
      if (current?.type !== "PERMANENT") {
        await tx.crmDialBlock.upsert({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: toKey,
              reason: block.reason,
            },
          },
          create: {
            scope: "COMPANY",
            scopeKey: toKey,
            type: block.type,
            reason: block.reason,
            effectiveFrom: block.effectiveFrom,
            expiresAt: block.expiresAt,
            sourceType: block.sourceType,
            sourceId: block.sourceId,
            createdById: input.createdById ?? block.createdById,
          },
          update: {
            type: block.type,
            effectiveFrom: block.effectiveFrom,
            expiresAt: block.expiresAt,
            sourceType: block.sourceType,
            sourceId: block.sourceId,
            createdById: input.createdById ?? block.createdById,
            clearedAt: null,
            clearedById: null,
            clearReason: null,
          },
        });
      }
    }

    const clearedAt = new Date(
      Math.max(Date.now(), block.effectiveFrom.getTime() + 1),
    );
    const result = await tx.crmDialBlock.updateMany({
      where: {
        id: block.id,
        clearedAt: null,
      },
      data: {
        clearedAt,
        clearedById: input.createdById ?? null,
        clearReason: "客户合并迁移",
      },
    });
    if (result.count === 1) {
      migrated += 1;
      cleared += 1;
    }
  }
  return { migrated, cleared };
}
