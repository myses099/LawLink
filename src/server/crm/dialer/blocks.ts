import type {
  CrmDialBlockReason,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import { ActionError } from "@/lib/action-error";
import { blindIdNumber } from "@/lib/clients/id-number-crypto";
import { normalizeIdNumber } from "@/lib/clients/identity";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { auditTx } from "@/server/audit";
import { isConvertedSalesLeadStage } from "@/server/crm/conversion";
import {
  dialBlockLockKey,
  lockDialBlocksTx,
  lockDialClientsTx,
  lockDialerStateTx,
} from "./locks";
import type { DialerDatabase } from "./database";

export { hasFuzzyCompanyDialConflict } from "./company-conflicts";

export const PERMANENT_DIAL_BLOCK_REASONS = [
  "COMPLAINT",
  "INTAKE_EXISTS",
  "CASE_EXISTS",
  "DEAL_WON",
] as const;

export type PermanentDialBlockReason =
  (typeof PERMANENT_DIAL_BLOCK_REASONS)[number];

const clientSelect = {
  id: true,
  type: true,
  idType: true,
  idNumberBlind: true,
  phone: true,
  contacts: {
    select: {
      id: true,
      phone: true,
      isPrimary: true,
    },
  },
  salesLeads: {
    select: {
      id: true,
      contactPhone: true,
    },
  },
} satisfies Prisma.ClientSelect;

type LoadedClient = Prisma.ClientGetPayload<{
  select: typeof clientSelect;
}>;

export type SyncPermanentDialBlocksInput = {
  clientIds?: string[];
  usccBlindIndexes?: Array<string | null | undefined>;
  phoneValues?: Array<string | null | undefined>;
  reason: PermanentDialBlockReason;
  sourceType: string;
  sourceId?: string | null;
  createdById?: string | null;
  dryRun?: boolean;
};

export type SyncPermanentDialBlocksResult = {
  companyKeys: string[];
  phoneKeys: string[];
  matchedClientIds: string[];
  created: number;
  updated: number;
  upgraded: number;
  revived: number;
};

export type PermanentDialBlockBackfillResult = {
  applied: boolean;
  intakesScanned: number;
  mattersScanned: number;
  wonLeadsScanned: number;
  companyBlocksPlanned: number;
  phoneBlocksPlanned: number;
};

type BlockDefinition = {
  scope: "PHONE" | "COMPANY";
  scopeKey: string;
  reason: CrmDialBlockReason;
  sourceType: string;
  sourceId: string | null;
  createdById: string | null;
};

function uniqueNonEmpty(values: Array<string | null | undefined>) {
  return [...new Set(
    values
      .map((value) => value?.trim() ?? "")
      .filter(Boolean),
  )];
}

function usccBlindIndex(value: string | null | undefined) {
  const normalized = normalizeIdNumber(value);
  if (
    !normalized ||
    !/^[0-9A-HJ-NPQRTUWXY]{18}$/u.test(normalized)
  ) {
    return null;
  }
  return blindIdNumber(normalized);
}

function normalizeBatchSize(value: number | undefined) {
  const batchSize = value ?? 100;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new ActionError("batchSize 必须是 1 到 100 的整数");
  }
  return batchSize;
}

async function loadClientsByIdentity(
  db: DialerDatabase,
  clientIds: string[],
  usccBlindIndexes: string[],
): Promise<LoadedClient[]> {
  const direct =
    clientIds.length > 0
      ? await db.client.findMany({
          where: { id: { in: clientIds } },
          select: clientSelect,
        })
      : [];

  const aliases = uniqueNonEmpty([
    ...usccBlindIndexes,
    ...direct.map((client) => client.idNumberBlind),
  ]);
  const aliasClients =
    aliases.length > 0
      ? await db.client.findMany({
          where: {
            idNumberBlind: { in: aliases },
            type: { in: ["COMPANY", "ORGANIZATION"] },
          },
          select: clientSelect,
        })
      : [];

  return [...new Map(
    [...direct, ...aliasClients].map((client) => [
      client.id,
      client,
    ]),
  ).values()];
}

async function upsertPermanentBlock(
  tx: Prisma.TransactionClient,
  definition: BlockDefinition,
  effectiveFrom: Date,
) {
  const current = await tx.crmDialBlock.findUnique({
    where: {
      scope_scopeKey_reason: {
        scope: definition.scope,
        scopeKey: definition.scopeKey,
        reason: definition.reason,
      },
    },
    select: {
      id: true,
      type: true,
      effectiveFrom: true,
      clearedAt: true,
      sourceType: true,
      sourceId: true,
      createdById: true,
    },
  });
  if (!current) {
    await tx.crmDialBlock.create({
      data: {
        ...definition,
        type: "PERMANENT",
        effectiveFrom,
        expiresAt: null,
      },
    });
    return {
      created: 1,
      updated: 0,
      upgraded: 0,
      revived: 0,
    };
  }

  const sameSource = current.sourceId === definition.sourceId;
  if (
    current.clearedAt &&
    current.type === "PERMANENT" &&
    sameSource
  ) {
    return {
      created: 0,
      updated: 0,
      upgraded: 0,
      revived: 0,
    };
  }
  if (
    !current.clearedAt &&
    current.type === "PERMANENT" &&
    sameSource
  ) {
    return {
      created: 0,
      updated: 0,
      upgraded: 0,
      revived: 0,
    };
  }

  const revived = Boolean(current.clearedAt);
  const upgraded = current.type === "TEMPORARY";
  await tx.crmDialBlock.update({
    where: { id: current.id },
    data: {
      type: "PERMANENT",
      effectiveFrom: revived ? effectiveFrom : current.effectiveFrom,
      expiresAt: null,
      sourceType: definition.sourceType,
      sourceId: definition.sourceId,
      createdById: definition.createdById,
      clearedAt: null,
      clearedById: null,
      clearReason: null,
    },
  });
  return {
    created: 0,
    updated: 1,
    upgraded: upgraded ? 1 : 0,
    revived: revived ? 1 : 0,
  };
}

async function upsertPermanentBlocks(
  tx: Prisma.TransactionClient,
  definitions: BlockDefinition[],
) {
  const uniqueDefinitions = [
    ...new Map(
      definitions.map((definition) => [
        `${definition.scope}:${definition.scopeKey}:${definition.reason}`,
        definition,
      ]),
    ).values(),
  ];
  if (uniqueDefinitions.length === 0) {
    return {
      created: 0,
      updated: 0,
      upgraded: 0,
      revived: 0,
    };
  }
  const result = {
    created: 0,
    updated: 0,
    upgraded: 0,
    revived: 0,
  };
  const effectiveFrom = new Date();
  for (const definition of uniqueDefinitions) {
    const written = await upsertPermanentBlock(
      tx,
      definition,
      effectiveFrom,
    );
    result.created += written.created;
    result.updated += written.updated;
    result.upgraded += written.upgraded;
    result.revived += written.revived;
  }
  return result;
}

async function containPermanentDialBlocksTx(
  tx: Prisma.TransactionClient,
  input: {
    companyKeys: string[];
    phoneKeys: string[];
    reason: CrmDialBlockReason;
    now: Date;
  },
) {
  if (
    input.companyKeys.length === 0 &&
    input.phoneKeys.length === 0
  ) {
    return;
  }
  const commands = await tx.crmDialCommand.findMany({
    where: {
      status: {
        in: ["PENDING", "RECEIVED", "DIALING", "CALL_ENDED"],
      },
      OR: [
        ...(input.companyKeys.length > 0
          ? [{ companyKey: { in: input.companyKeys } }]
          : []),
        ...(input.phoneKeys.length > 0
          ? [{ phoneKey: { in: input.phoneKeys } }]
          : []),
      ],
    },
    select: {
      id: true,
      status: true,
      sessionId: true,
    },
  });
  if (commands.length === 0) return;

  const pendingIds = commands
    .filter((command) => command.status === "PENDING")
    .map((command) => command.id);
  if (pendingIds.length > 0) {
    await tx.crmDialCommand.updateMany({
      where: {
        id: { in: pendingIds },
        status: "PENDING",
      },
      data: { status: "CANCELED" },
    });
    await tx.crmDialSession.updateMany({
      where: { currentCommandId: { in: pendingIds } },
      data: { currentCommandId: null },
    });
    await tx.crmCompanyLease.deleteMany({
      where: { commandId: { in: pendingIds } },
    });
  }
  const sessionIds = [
    ...new Set(commands.map((command) => command.sessionId)),
  ];
  await tx.crmDialSession.updateMany({
    where: {
      id: { in: sessionIds },
      status: "ACTIVE",
    },
    data: {
      status: "PAUSED",
      pauseReason: `PERMANENT_DIAL_BLOCK:${input.reason}`,
      pausedAt: input.now,
      lastActivityAt: input.now,
    },
  });
}

async function syncPermanentDialBlocksTx(
  db: Prisma.TransactionClient,
  input: SyncPermanentDialBlocksInput,
): Promise<SyncPermanentDialBlocksResult> {
  if (!PERMANENT_DIAL_BLOCK_REASONS.includes(input.reason)) {
    throw new ActionError("不支持的永久禁呼原因");
  }

  if (!input.dryRun) {
    await lockDialerStateTx(db);
  }
  const clients = await loadClientsByIdentity(
    db,
    uniqueNonEmpty(input.clientIds ?? []),
    uniqueNonEmpty(input.usccBlindIndexes ?? []),
  );

  const phoneValues = [
    ...(input.phoneValues ?? []),
    ...clients.flatMap((client) => [
      client.phone,
      ...client.contacts.map((contact) => contact.phone),
      ...client.salesLeads.map((lead) => lead.contactPhone),
    ]),
  ];
  const phoneKeys = uniqueNonEmpty(
    phoneValues.map((phone) => deriveDialPhoneKey(phone)),
  );
  const companyKeys = uniqueNonEmpty(
    clients.map((client) => companyKeyFromClientId(client.id)),
  );
  const sourceId = input.sourceId?.trim() || null;
  const createdById = input.createdById?.trim() || null;
  const definitions: BlockDefinition[] = [
    ...companyKeys.map((scopeKey) => ({
      scope: "COMPANY" as const,
      scopeKey,
      reason: input.reason,
      sourceType: input.sourceType,
      sourceId,
      createdById,
    })),
    ...phoneKeys.map((scopeKey) => ({
      scope: "PHONE" as const,
      scopeKey,
      reason: input.reason,
      sourceType: input.sourceType,
      sourceId,
      createdById,
    })),
  ];

  if (!input.dryRun) {
    await lockDialBlocksTx(
      db,
      definitions.map(dialBlockLockKey),
    );
    await lockDialClientsTx(
      db,
      clients.map((client) => client.id),
    );
  }
  const written = input.dryRun
    ? {
        created: 0,
        updated: 0,
        upgraded: 0,
        revived: 0,
      }
    : await upsertPermanentBlocks(db, definitions);

  if (!input.dryRun) {
    const containmentNow = new Date();
    const activeBlocks =
      companyKeys.length === 0 && phoneKeys.length === 0
        ? []
        : await db.crmDialBlock.findMany({
            where: {
              type: "PERMANENT",
              clearedAt: null,
              effectiveFrom: { lte: containmentNow },
              OR: [
                ...(companyKeys.length > 0
                  ? [
                      {
                        scope: "COMPANY" as const,
                        scopeKey: { in: companyKeys },
                      },
                    ]
                  : []),
                ...(phoneKeys.length > 0
                  ? [
                      {
                        scope: "PHONE" as const,
                        scopeKey: { in: phoneKeys },
                      },
                    ]
                  : []),
              ],
            },
            select: { scope: true, scopeKey: true },
          });
    await containPermanentDialBlocksTx(db, {
      companyKeys: activeBlocks
        .filter((block) => block.scope === "COMPANY")
        .map((block) => block.scopeKey),
      phoneKeys: activeBlocks
        .filter((block) => block.scope === "PHONE")
        .map((block) => block.scopeKey),
      reason: input.reason,
      now: containmentNow,
    });
  }

  return {
    companyKeys,
    phoneKeys,
    matchedClientIds: clients.map((client) => client.id),
    ...written,
  };
}

export async function syncPermanentDialBlocks(
  db: DialerDatabase,
  input: SyncPermanentDialBlocksInput,
): Promise<SyncPermanentDialBlocksResult> {
  if (input.dryRun || !("$transaction" in db)) {
    return syncPermanentDialBlocksTx(
      db as Prisma.TransactionClient,
      input,
    );
  }
  return db.$transaction(
    (tx) => syncPermanentDialBlocksTx(tx, input),
    { timeout: 20_000 },
  );
}

export async function syncPermanentDialBlocksForIntake(
  db: DialerDatabase,
  input: {
    intakeId: string;
    createdById?: string | null;
    includeClientIds?: string[];
    dryRun?: boolean;
  },
) {
  const intake = await db.intake.findUnique({
    where: { id: input.intakeId },
    select: {
      id: true,
      clientId: true,
      contactPhone: true,
      client: {
        select: {
          id: true,
          idNumberBlind: true,
        },
      },
      parties: {
        select: {
          phone: true,
          enterpriseSocialCode: true,
        },
      },
    },
  });
  if (!intake) {
    throw new ActionError("收案不存在，无法同步永久禁呼");
  }

  return syncPermanentDialBlocks(db, {
    clientIds: uniqueNonEmpty([
      intake.clientId,
      intake.client?.id,
      ...(input.includeClientIds ?? []),
    ]),
    usccBlindIndexes: uniqueNonEmpty([
      intake.client?.idNumberBlind,
      ...intake.parties.map((party) =>
        usccBlindIndex(party.enterpriseSocialCode),
      ),
    ]),
    phoneValues: [
      intake.contactPhone,
      ...intake.parties.map((party) => party.phone),
    ],
    reason: "INTAKE_EXISTS",
    sourceType: "Intake",
    sourceId: intake.id,
    createdById: input.createdById,
    dryRun: input.dryRun,
  });
}

export async function syncPermanentDialBlocksForMatter(
  db: DialerDatabase,
  input: {
    matterId: string;
    createdById?: string | null;
    includeClientIds?: string[];
    dryRun?: boolean;
  },
) {
  const matter = await db.matter.findUnique({
    where: { id: input.matterId },
    select: {
      id: true,
      primaryClientId: true,
      clientLinks: {
        select: { clientId: true },
      },
      parties: {
        select: {
          phone: true,
          enterpriseSocialCode: true,
        },
      },
    },
  });
  if (!matter) {
    throw new ActionError("案件不存在，无法同步永久禁呼");
  }

  return syncPermanentDialBlocks(db, {
    clientIds: uniqueNonEmpty([
      matter.primaryClientId,
      ...matter.clientLinks.map((link) => link.clientId),
      ...(input.includeClientIds ?? []),
    ]),
    usccBlindIndexes: uniqueNonEmpty(
      matter.parties.map((party) =>
        usccBlindIndex(party.enterpriseSocialCode),
      ),
    ),
    phoneValues: matter.parties.map((party) => party.phone),
    reason: "CASE_EXISTS",
    sourceType: "Matter",
    sourceId: matter.id,
    createdById: input.createdById,
    dryRun: input.dryRun,
  });
}

export async function syncPermanentDialBlocksForSalesLeadWon(
  db: DialerDatabase,
  input: {
    salesLeadId: string;
    createdById?: string | null;
    includeClientIds?: string[];
    dryRun?: boolean;
  },
) {
  const lead = await db.salesLead.findUnique({
    where: { id: input.salesLeadId },
    select: {
      id: true,
      clientId: true,
      contactPhone: true,
      stage: true,
    },
  });
  if (!lead) {
    throw new ActionError("销售机会不存在，无法同步永久禁呼");
  }
  if (!isConvertedSalesLeadStage(lead.stage)) {
    throw new ActionError("仅成交销售机会可同步永久禁呼");
  }

  return syncPermanentDialBlocks(db, {
    clientIds: uniqueNonEmpty([
      lead.clientId,
      ...(input.includeClientIds ?? []),
    ]),
    phoneValues: [lead.contactPhone],
    reason: "DEAL_WON",
    sourceType: "SalesLead",
    sourceId: lead.id,
    createdById: input.createdById,
    dryRun: input.dryRun,
  });
}

export async function syncPermanentDialBlocksForComplaint(
  db: DialerDatabase,
  input: {
    clientId: string;
    phoneValues?: Array<string | null | undefined>;
    sourceId?: string | null;
    createdById?: string | null;
    dryRun?: boolean;
  },
) {
  return syncPermanentDialBlocks(db, {
    clientIds: [input.clientId],
    phoneValues: input.phoneValues,
    reason: "COMPLAINT",
    sourceType: "Complaint",
    sourceId: input.sourceId,
    createdById: input.createdById,
    dryRun: input.dryRun,
  });
}

export async function hasActivePermanentDialBlock(
  db: DialerDatabase,
  input: {
    companyKey?: string | null;
    phoneKey?: string | null;
    now?: Date;
  },
) {
  const companyKey = input.companyKey?.trim() || null;
  const phoneKey = input.phoneKey?.trim() || null;
  if (!companyKey && !phoneKey) {
    throw new ActionError("查询永久禁呼至少需要企业键或号码键");
  }

  const matched = await db.crmDialBlock.findFirst({
    where: {
      type: "PERMANENT",
      clearedAt: null,
      expiresAt: null,
      effectiveFrom: { lte: input.now ?? new Date() },
      OR: [
        ...(companyKey
          ? [{ scope: "COMPANY" as const, scopeKey: companyKey }]
          : []),
        ...(phoneKey
          ? [{ scope: "PHONE" as const, scopeKey: phoneKey }]
          : []),
      ],
    },
    select: { id: true },
  });
  return Boolean(matched);
}

export async function repairPermanentDialBlock(
  db: PrismaClient,
  input: {
    blockId: string;
    actorId: string;
    reason: string;
  },
) {
  const reason = input.reason.trim();
  if (!reason) {
    throw new ActionError("请填写永久禁呼纠正原因");
  }

  return db.$transaction(async (tx) => {
    await lockDialerStateTx(tx);
    const actor = await tx.user.findUnique({
      where: { id: input.actorId },
      select: { active: true, systemRole: true },
    });
    if (!actor?.active || actor.systemRole !== "SUPER_ADMIN") {
      throw new ActionError("仅在职系统超级管理员可以纠正永久禁呼");
    }

    const block = await tx.crmDialBlock.findUnique({
      where: { id: input.blockId },
      select: {
        id: true,
        scope: true,
        type: true,
        reason: true,
        sourceType: true,
        sourceId: true,
        effectiveFrom: true,
        clearedAt: true,
      },
    });
    if (!block) throw new ActionError("永久禁呼记录不存在");
    if (block.type !== "PERMANENT") {
      throw new ActionError("只有永久禁呼记录需要超级管理员纠正");
    }
    if (block.clearedAt) {
      throw new ActionError("永久禁呼记录已经解除");
    }

    const now = new Date(
      Math.max(Date.now(), block.effectiveFrom.getTime() + 1),
    );
    const repaired = await tx.crmDialBlock.updateMany({
      where: {
        id: block.id,
        type: "PERMANENT",
        clearedAt: null,
      },
      data: {
        clearedAt: now,
        clearedById: input.actorId,
        clearReason: reason,
      },
    });
    if (repaired.count !== 1) {
      throw new ActionError(
        "永久禁呼记录已被其他管理员纠正，请刷新后重试",
      );
    }
    await auditTx(tx, {
      userId: input.actorId,
      action: "CRM_DIAL_BLOCK_REPAIR",
      targetType: "CrmDialBlock",
      targetId: block.id,
      detail: {
        scope: block.scope,
        blockReason: block.reason,
        sourceType: block.sourceType,
        sourceId: block.sourceId,
        repairReason: reason,
      },
    });
    return { ok: true as const, id: block.id, clearedAt: now };
  });
}

export async function backfillPermanentDialBlocks(
  db: PrismaClient,
  input: {
    dryRun: boolean;
    batchSize?: number;
    actorId?: string | null;
  },
): Promise<PermanentDialBlockBackfillResult> {
  const batchSize = normalizeBatchSize(input.batchSize);
  if (!input.dryRun) {
    if (!input.actorId) {
      throw new ActionError("应用永久禁呼回填必须提供超级管理员");
    }
    const actor = await db.user.findUnique({
      where: { id: input.actorId },
      select: { active: true, systemRole: true },
    });
    if (!actor?.active || actor.systemRole !== "SUPER_ADMIN") {
      throw new ActionError("应用永久禁呼回填必须由在职超级管理员执行");
    }
  }

  const result: PermanentDialBlockBackfillResult = {
    applied: !input.dryRun,
    intakesScanned: 0,
    mattersScanned: 0,
    wonLeadsScanned: 0,
    companyBlocksPlanned: 0,
    phoneBlocksPlanned: 0,
  };
  const plannedCompanyKeys = new Set<string>();
  const plannedPhoneKeys = new Set<string>();

  const addResult = (
    synced: SyncPermanentDialBlocksResult,
    reason: PermanentDialBlockReason,
  ) => {
    for (const key of synced.companyKeys) {
      plannedCompanyKeys.add(`COMPANY:${key}:${reason}`);
    }
    for (const key of synced.phoneKeys) {
      plannedPhoneKeys.add(`PHONE:${key}:${reason}`);
    }
  };

  let cursor: string | undefined;
  for (;;) {
    const intakes: Array<{ id: string }> = await db.intake.findMany({
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor
        ? { cursor: { id: cursor }, skip: 1 }
        : {}),
      select: { id: true },
    });
    for (const intake of intakes) {
      const synced = await (input.dryRun
        ? syncPermanentDialBlocksForIntake(db, {
            intakeId: intake.id,
            dryRun: true,
          })
        : db.$transaction((tx) =>
            syncPermanentDialBlocksForIntake(tx, {
              intakeId: intake.id,
              createdById: input.actorId,
            }),
            { timeout: 20_000 },
          ));
      result.intakesScanned += 1;
      addResult(synced, "INTAKE_EXISTS");
    }
    if (intakes.length < batchSize) break;
    cursor = intakes.at(-1)?.id;
    if (!cursor) break;
  }

  cursor = undefined;
  for (;;) {
    const matters: Array<{ id: string }> = await db.matter.findMany({
      where: { deletedAt: null },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor
        ? { cursor: { id: cursor }, skip: 1 }
        : {}),
      select: { id: true },
    });
    for (const matter of matters) {
      const synced = await (input.dryRun
        ? syncPermanentDialBlocksForMatter(db, {
            matterId: matter.id,
            dryRun: true,
          })
        : db.$transaction((tx) =>
            syncPermanentDialBlocksForMatter(tx, {
              matterId: matter.id,
              createdById: input.actorId,
            }),
            { timeout: 20_000 },
          ));
      result.mattersScanned += 1;
      addResult(synced, "CASE_EXISTS");
    }
    if (matters.length < batchSize) break;
    cursor = matters.at(-1)?.id;
    if (!cursor) break;
  }

  cursor = undefined;
  for (;;) {
    const leads: Array<{ id: string }> = await db.salesLead.findMany({
      where: { stage: "CONVERTED" },
      orderBy: { id: "asc" },
      take: batchSize,
      ...(cursor
        ? { cursor: { id: cursor }, skip: 1 }
        : {}),
      select: { id: true },
    });
    for (const lead of leads) {
      const synced = await (input.dryRun
        ? syncPermanentDialBlocksForSalesLeadWon(db, {
            salesLeadId: lead.id,
            dryRun: true,
          })
        : db.$transaction((tx) =>
            syncPermanentDialBlocksForSalesLeadWon(tx, {
              salesLeadId: lead.id,
              createdById: input.actorId,
            }),
            { timeout: 20_000 },
          ));
      result.wonLeadsScanned += 1;
      addResult(synced, "DEAL_WON");
    }
    if (leads.length < batchSize) break;
    cursor = leads.at(-1)?.id;
    if (!cursor) break;
  }

  result.companyBlocksPlanned = plannedCompanyKeys.size;
  result.phoneBlocksPlanned = plannedPhoneKeys.size;
  return result;
}
