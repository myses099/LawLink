import type { Prisma } from "@prisma/client";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import {
  PERMANENT_DIAL_BLOCK_REASONS,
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
import {
  dialBlockLockKey,
  lockDialBlocksTx,
  lockDialClientsTx,
  lockDialerStateTx,
} from "./locks";

const COMPANY_TYPES = ["COMPANY", "ORGANIZATION"] as const;

function isPermanentReason(
  reason: string,
): reason is PermanentDialBlockReason {
  return PERMANENT_DIAL_BLOCK_REASONS.includes(
    reason as PermanentDialBlockReason,
  );
}

function isActiveBlockAt(
  block: {
    type: "PERMANENT" | "TEMPORARY";
    clearedAt: Date | null;
    expiresAt: Date | null;
  },
  now: Date,
) {
  return (
    block.clearedAt === null &&
    (block.type === "PERMANENT" ||
      (block.expiresAt !== null && block.expiresAt > now))
  );
}

async function clearMergedSourceBlockTx(
  tx: Prisma.TransactionClient,
  block: {
    id: string;
    effectiveFrom: Date;
  },
  createdById: string | null | undefined,
  reason: string,
) {
  const clearedAt = new Date(
    Math.max(Date.now(), block.effectiveFrom.getTime() + 1),
  );
  return tx.crmDialBlock.updateMany({
    where: {
      id: block.id,
      clearedAt: null,
    },
    data: {
      clearedAt,
      clearedById: createdById ?? null,
      clearReason: reason,
    },
  });
}

export async function reconcileClientDialState(
  tx: Prisma.TransactionClient,
  input: {
    clientId: string;
    sourceClientIds?: string[];
    createdById?: string | null;
  },
) {
  await lockDialerStateTx(tx);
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

  await syncCompanyDialBlocksForIdentityAliasesTx(tx, {
    clientId: input.clientId,
    createdById: input.createdById,
  });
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
  await lockDialerStateTx(tx);
  const blocks = await tx.crmDialBlock.findMany({
    where: {
      scope: "COMPANY",
      scopeKey: fromKey,
      clearedAt: null,
    },
    orderBy: { createdAt: "asc" },
  });
  await lockDialBlocksTx(
    tx,
    blocks.flatMap((block) => [
      dialBlockLockKey({
        scope: "COMPANY",
        scopeKey: fromKey,
        reason: block.reason,
      }),
      dialBlockLockKey({
        scope: "COMPANY",
        scopeKey: toKey,
        reason: block.reason,
      }),
    ]),
  );
  await lockDialClientsTx(tx, [
    input.fromClientId,
    input.toClientId,
  ]);

  const now = new Date();
  let migrated = 0;
  let cleared = 0;
  for (const block of blocks) {
    if (!isActiveBlockAt(block, now)) {
      const result = await clearMergedSourceBlockTx(
        tx,
        block,
        input.createdById,
        "客户合并迁移：来源已过期",
      );
      cleared += result.count;
      continue;
    }

    if (isPermanentReason(block.reason)) {
      await syncPermanentDialBlocks(tx, {
        clientIds: [input.toClientId],
        reason: block.reason,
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
        select: {
          id: true,
          type: true,
          effectiveFrom: true,
          expiresAt: true,
          sourceType: true,
          sourceId: true,
          createdById: true,
          clearedAt: true,
        },
      });
      const targetActive = Boolean(
        current && isActiveBlockAt(current, now),
      );
      if (current?.type === "PERMANENT" && targetActive) {
        // An existing permanent block is already stricter.
      } else if (
        targetActive &&
        current &&
        current.expiresAt &&
        block.expiresAt &&
        current.expiresAt >= block.expiresAt &&
        current.effectiveFrom <= block.effectiveFrom
      ) {
        // Keep the longer target expiry and its provenance.
      } else {
        const sourceIsStricter = Boolean(
          !current ||
            !targetActive ||
            !current.expiresAt ||
            !block.expiresAt ||
            block.expiresAt > current.expiresAt,
        );
        const effectFrom = targetActive && current
          ? new Date(
              Math.min(
                current.effectiveFrom.getTime(),
                block.effectiveFrom.getTime(),
              ),
            )
          : block.effectiveFrom;
        const expiresAt = targetActive && current?.expiresAt
          ? new Date(
              Math.max(
                current.expiresAt.getTime(),
                block.expiresAt!.getTime(),
              ),
            )
          : block.expiresAt;
        const sourceType = sourceIsStricter
          ? block.sourceType
          : current?.sourceType ?? block.sourceType;
        const sourceId = sourceIsStricter
          ? block.sourceId
          : current?.sourceId ?? block.sourceId;
        const createdById = input.createdById
          ?? (sourceIsStricter
            ? block.createdById
            : current?.createdById ?? block.createdById);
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
            effectiveFrom: effectFrom,
            expiresAt,
            sourceType,
            sourceId,
            createdById,
          },
          update: {
            type: "TEMPORARY",
            effectiveFrom: effectFrom,
            expiresAt,
            sourceType,
            sourceId,
            createdById,
            clearedAt: null,
            clearedById: null,
            clearReason: null,
          },
        });
      }
    }

    const result = await clearMergedSourceBlockTx(
      tx,
      block,
      input.createdById,
      "客户合并迁移",
    );
    if (result.count === 1) {
      migrated += 1;
      cleared += 1;
    }
  }
  return { migrated, cleared };
}

export async function syncCompanyDialBlocksForIdentityAliasesTx(
  tx: Prisma.TransactionClient,
  input: {
    clientId: string;
    createdById?: string | null;
  },
) {
  await lockDialerStateTx(tx);
  const client = await tx.client.findUnique({
    where: { id: input.clientId },
    select: {
      id: true,
      type: true,
      idNumberBlind: true,
      deletedAt: true,
    },
  });
  if (
    !client ||
    client.deletedAt ||
    !client.idNumberBlind ||
    !COMPANY_TYPES.includes(
      client.type as (typeof COMPANY_TYPES)[number],
    )
  ) {
    return { aliases: 0, permanent: 0, temporary: 0 };
  }

  const aliases = await tx.client.findMany({
    where: {
      idNumberBlind: client.idNumberBlind,
      type: { in: [...COMPANY_TYPES] },
      deletedAt: null,
    },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  if (aliases.length === 0) {
    return { aliases: 0, permanent: 0, temporary: 0 };
  }
  const aliasKeys = aliases.map((alias) =>
    companyKeyFromClientId(alias.id),
  );
  const now = new Date();
  const blocks = await tx.crmDialBlock.findMany({
    where: {
      scope: "COMPANY",
      scopeKey: { in: aliasKeys },
      clearedAt: null,
      OR: [
        { type: "PERMANENT" },
        { expiresAt: { gt: now } },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  await lockDialBlocksTx(
    tx,
    blocks.flatMap((block) =>
      aliasKeys.map((scopeKey) =>
        dialBlockLockKey({
          scope: "COMPANY",
          scopeKey,
          reason: block.reason,
        }),
      ),
    ),
  );
  await lockDialClientsTx(
    tx,
    aliases.map((alias) => alias.id),
  );

  const permanentByReason = new Map<string, typeof blocks[number]>();
  const temporaryByReason = new Map<string, typeof blocks[number]>();
  for (const block of blocks) {
    if (isPermanentReason(block.reason)) {
      const previous = permanentByReason.get(block.reason);
      if (!previous || block.effectiveFrom > previous.effectiveFrom) {
        permanentByReason.set(block.reason, block);
      }
      continue;
    }
    const previous = temporaryByReason.get(block.reason);
    if (
      !previous ||
      !previous.expiresAt ||
      (block.expiresAt && block.expiresAt > previous.expiresAt)
    ) {
      temporaryByReason.set(block.reason, block);
    }
  }

  for (const block of permanentByReason.values()) {
    await syncPermanentDialBlocks(tx, {
      clientIds: [input.clientId],
      reason: block.reason as PermanentDialBlockReason,
      sourceType: block.sourceType ?? "ClientAlias",
      sourceId: block.sourceId,
      createdById: input.createdById ?? block.createdById,
    });
  }

  let temporary = 0;
  for (const block of temporaryByReason.values()) {
    for (const alias of aliases) {
      const scopeKey = companyKeyFromClientId(alias.id);
      const current = await tx.crmDialBlock.findUnique({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey,
            reason: block.reason,
          },
        },
        select: {
          type: true,
          effectiveFrom: true,
          expiresAt: true,
          clearedAt: true,
        },
      });
      const targetActive = Boolean(
        current && isActiveBlockAt(current, now),
      );
      if (current?.type === "PERMANENT" && targetActive) {
        continue;
      }
      if (
        targetActive &&
        current?.expiresAt &&
        block.expiresAt &&
        current.expiresAt >= block.expiresAt &&
        current.effectiveFrom <= block.effectiveFrom
      ) {
        continue;
      }
      const effectFrom = targetActive && current
        ? new Date(
            Math.min(
              current.effectiveFrom.getTime(),
              block.effectiveFrom.getTime(),
            ),
          )
        : block.effectiveFrom;
      const expiresAt =
        targetActive && current?.expiresAt && block.expiresAt
          ? new Date(
              Math.max(
                current.expiresAt.getTime(),
                block.expiresAt.getTime(),
              ),
            )
          : block.expiresAt;
      await tx.crmDialBlock.upsert({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey,
            reason: block.reason,
          },
        },
        create: {
          scope: "COMPANY",
          scopeKey,
          type: "TEMPORARY",
          reason: block.reason,
          effectiveFrom: effectFrom,
          expiresAt,
          sourceType: block.sourceType,
          sourceId: block.sourceId,
          createdById:
            input.createdById ?? block.createdById,
        },
        update: {
          type: "TEMPORARY",
          effectiveFrom: effectFrom,
          expiresAt,
          sourceType: block.sourceType,
          sourceId: block.sourceId,
          createdById:
            input.createdById ?? block.createdById,
          clearedAt: null,
          clearedById: null,
          clearReason: null,
        },
      });
      temporary += 1;
    }
  }
  return {
    aliases: aliases.length,
    permanent: permanentByReason.size,
    temporary,
  };
}
