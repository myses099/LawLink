import { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import { sealIdNumber } from "@/lib/clients/id-number-crypto";
import { normalizeIdNumber } from "@/lib/clients/identity";
import {
  classifyDialPhone,
  deriveDialPhoneKey,
} from "@/lib/crm/dialer/phone";
import { normalizeDialableContactPhone } from "@/lib/enterprise/contact-phone";
import {
  decryptEnterpriseContact,
  decryptEnterpriseUscc,
} from "@/lib/enterprise/contact-crypto";
import { prisma } from "@/lib/prisma";
import { requireCrmSession } from "@/lib/crm/session";
import { auditTx } from "@/server/audit";
import { requireEnterpriseImportAdmin } from "@/server/enterprise/access";
import {
  finishOperation,
  replayOrReserveOperation,
} from "./operation-receipt";
import { syncPhoneInventoryForClientTx } from "./dialer/phone-inventory";
import { ensureClientSource } from "./sources";
import {
  classifyEnterpriseBridgeCandidate,
  normalizeBridgeQuery,
  planEnterprisePoolBridgePreview,
  type EnterprisePoolBridgeCandidate,
} from "./enterprise-pool-bridge-core";

const optionalFilter = z
  .string()
  .trim()
  .max(100)
  .transform((value) => value || undefined)
  .optional();

export const enterprisePoolBridgeFiltersSchema = z
  .object({
    query: optionalFilter,
    region: optionalFilter,
    industry: optionalFilter,
    registrationStatus: optionalFilter,
    sort: z.enum(["NEWEST", "NAME"]).default("NEWEST"),
  })
  .strict();

const previewSchema = z
  .object({
    quantity: z.number().int().min(1).max(1000),
    filters: enterprisePoolBridgeFiltersSchema.default({ sort: "NEWEST" }),
  })
  .strict();

export const enterprisePoolBridgeBatchSchema = z
  .object({
    limit: z.number().int().min(1).max(100),
    filters: enterprisePoolBridgeFiltersSchema.default({ sort: "NEWEST" }),
    operationId: z.string().uuid(),
  })
  .strict();

export type EnterprisePoolBridgeFilters = z.infer<
  typeof enterprisePoolBridgeFiltersSchema
>;
export type EnterprisePoolBridgePreviewInput = z.input<
  typeof previewSchema
>;
export type EnterprisePoolBridgeBatchInput = z.input<
  typeof enterprisePoolBridgeBatchSchema
>;

type BridgeAdmin = {
  user: { id: string };
};

type CandidateSnapshot = {
  totalUnlinkedCount: number;
  filteredArchiveCount?: number;
  filteredUnlinkedCount: number;
  candidates: EnterprisePoolBridgeCandidate[];
};

export type EnterprisePoolBridgeBatchResult = {
  createdCount: number;
  clientCount: number;
  leadCount: number;
  phoneCount: number;
  skippedCount: number;
};

export type EnterprisePoolBridgePreviewDeps = {
  authorize?: () => Promise<BridgeAdmin>;
  loadSnapshot?: (
    filters: EnterprisePoolBridgeFilters,
    scanLimit: number,
  ) => Promise<CandidateSnapshot>;
  loadBlockedPhoneKeys?: (phones: string[]) => Promise<Set<string>>;
};

export type EnterprisePoolBridgeBatchDeps =
  EnterprisePoolBridgePreviewDeps & {
    executeBatch?: (input: {
      actorId: string;
      candidates: EnterprisePoolBridgeCandidate[];
      filters: EnterprisePoolBridgeFilters;
      operationId: string;
      now: Date;
    }) => Promise<EnterprisePoolBridgeBatchResult>;
    revalidate?: (path: string) => void;
  };

function unlinkedEnterpriseSql() {
  return Prisma.sql`
    "deletedAt" IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM "Client" c
      WHERE c."deletedAt" IS NULL
        AND (
          c."enterpriseArchiveId" = "EnterpriseArchive"."id"
          OR (
            c."idType" = 'USCC'::"ClientIdType"
            AND c."idNumberBlind" = "EnterpriseArchive"."unifiedSocialCreditCodeBlind"
          )
        )
    )
  `;
}

function archiveFilterSql(filters: EnterprisePoolBridgeFilters) {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`"EnterpriseArchive"."deletedAt" IS NULL`,
  ];
  if (filters.query) {
    const query = normalizeBridgeQuery(filters.query);
    if (query.usccBlind) {
      conditions.push(
        Prisma.sql`"EnterpriseArchive"."unifiedSocialCreditCodeBlind" = ${query.usccBlind}`,
      );
    } else if (query.text) {
      const contains = `%${query.text}%`;
      conditions.push(Prisma.sql`(
        "EnterpriseArchive"."name" ILIKE ${contains}
        OR "EnterpriseArchive"."legalRepresentative" ILIKE ${contains}
      )`);
    }
  }
  if (filters.region) {
    const contains = `%${filters.region}%`;
    conditions.push(Prisma.sql`(
      "EnterpriseArchive"."province" ILIKE ${contains}
      OR "EnterpriseArchive"."city" ILIKE ${contains}
      OR "EnterpriseArchive"."district" ILIKE ${contains}
    )`);
  }
  if (filters.industry) {
    conditions.push(
      Prisma.sql`"EnterpriseArchive"."industry" ILIKE ${`%${filters.industry}%`}`,
    );
  }
  if (filters.registrationStatus) {
    conditions.push(
      Prisma.sql`"EnterpriseArchive"."registrationStatus" ILIKE ${`%${filters.registrationStatus}%`}`,
    );
  }
  return Prisma.sql`${Prisma.join(conditions, " AND ")}`;
}

function candidateFilterSql(filters: EnterprisePoolBridgeFilters) {
  return Prisma.sql`
    ${unlinkedEnterpriseSql()}
    AND ${archiveFilterSql(filters)}
  `;
}

async function countUnlinked(
  filters?: EnterprisePoolBridgeFilters,
): Promise<number> {
  const where = filters
    ? candidateFilterSql(filters)
    : unlinkedEnterpriseSql();
  const rows = await prisma.$queryRaw<Array<{ count: number }>>(
    Prisma.sql`
      SELECT COUNT(*)::int AS "count"
      FROM "EnterpriseArchive"
      WHERE ${where}
    `,
  );
  return rows[0]?.count ?? 0;
}

async function countFilteredArchives(
  filters: EnterprisePoolBridgeFilters,
) {
  const rows = await prisma.$queryRaw<Array<{ count: number }>>(
    Prisma.sql`
      SELECT COUNT(*)::int AS "count"
      FROM "EnterpriseArchive"
      WHERE ${archiveFilterSql(filters)}
    `,
  );
  return rows[0]?.count ?? 0;
}

async function loadSnapshot(
  filters: EnterprisePoolBridgeFilters,
  scanLimit: number,
): Promise<CandidateSnapshot> {
  const orderBy =
    filters.sort === "NAME"
      ? Prisma.raw(
          `"EnterpriseArchive"."normalizedName" ASC, "EnterpriseArchive"."id" ASC`,
        )
      : Prisma.raw(
          `"EnterpriseArchive"."lastImportedAt" DESC, "EnterpriseArchive"."id" ASC`,
        );
  const [
    totalUnlinkedCount,
    filteredArchiveCount,
    filteredUnlinkedCount,
    ids,
  ] =
    await Promise.all([
      countUnlinked(),
      countFilteredArchives(filters),
      countUnlinked(filters),
      prisma.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          SELECT "EnterpriseArchive"."id"
          FROM "EnterpriseArchive"
          WHERE ${candidateFilterSql(filters)}
          ORDER BY ${orderBy}
          LIMIT ${scanLimit}
        `,
      ),
    ]);

  if (ids.length === 0) {
    return {
      totalUnlinkedCount,
      filteredArchiveCount,
      filteredUnlinkedCount,
      candidates: [],
    };
  }

  const rows = await prisma.enterpriseArchive.findMany({
    where: {
      id: { in: ids.map((row) => row.id) },
      deletedAt: null,
    },
    select: {
      id: true,
      name: true,
      legalRepresentative: true,
      province: true,
      city: true,
      district: true,
      industry: true,
      registrationStatus: true,
      registeredAddress: true,
      unifiedSocialCreditCodeEncrypted: true,
      unifiedSocialCreditCodeLast4: true,
      phones: {
        orderBy: [{ kind: "asc" }, { sourceIndex: "asc" }, { id: "asc" }],
        select: {
          encryptedValue: true,
        },
      },
    },
  });
  const rowById = new Map(rows.map((row) => [row.id, row]));

  return {
    totalUnlinkedCount,
    filteredArchiveCount,
    filteredUnlinkedCount,
    candidates: ids.flatMap(({ id }): EnterprisePoolBridgeCandidate[] => {
      const row = rowById.get(id);
      if (!row) return [];
      const phones = row.phones.flatMap((phone) => {
        try {
          return [
            decryptEnterpriseContact("PHONE", phone.encryptedValue),
          ];
        } catch {
          return [];
        }
      });
      return [
        {
          id: row.id,
          name: row.name,
          legalRepresentative: row.legalRepresentative,
          province: row.province,
          city: row.city,
          district: row.district,
          industry: row.industry,
          registrationStatus: row.registrationStatus,
          registeredAddress: row.registeredAddress,
          unifiedSocialCreditCodeEncrypted:
            row.unifiedSocialCreditCodeEncrypted,
          unifiedSocialCreditCodeLast4:
            row.unifiedSocialCreditCodeLast4,
          phones,
        },
      ];
    }),
  };
}

async function loadBlockedPhoneKeys(phones: string[]) {
  if (phones.length === 0) return new Set<string>();
  const phoneKeys = [
    ...new Set(
      phones.flatMap((phone) => {
        const key = deriveDialPhoneKey(phone);
        return key ? [key] : [];
      }),
    ),
  ];
  if (phoneKeys.length === 0) return new Set<string>();

  const now = new Date();
  const rows = await prisma.crmDialBlock.findMany({
    where: {
      scope: "PHONE",
      type: "PERMANENT",
      clearedAt: null,
      effectiveFrom: { lte: now },
      scopeKey: { in: phoneKeys },
    },
    select: { scopeKey: true },
  });
  return new Set(rows.map((row) => row.scopeKey));
}

async function authorizeBridgeAdmin(): Promise<BridgeAdmin> {
  const [admin] = await Promise.all([
    requireEnterpriseImportAdmin(),
    requireCrmSession("crm.pool.assign"),
  ]);
  return { user: { id: admin.user.id } };
}

export async function previewEnterprisePoolBridge(
  input: EnterprisePoolBridgePreviewInput,
  deps: EnterprisePoolBridgePreviewDeps = {},
) {
  const authorize = deps.authorize ?? authorizeBridgeAdmin;
  await authorize();
  const parsed = previewSchema.safeParse(input);
  if (!parsed.success) {
    throw new ActionError("企业档案转入数量或筛选条件无效");
  }

  const scanLimit = Math.min(
    3000,
    Math.max(100, parsed.data.quantity * 3),
  );
  const snapshot = await (
    deps.loadSnapshot ?? loadSnapshot
  )(parsed.data.filters, scanLimit);
  const blockedPhoneKeys = await (
    deps.loadBlockedPhoneKeys ?? loadBlockedPhoneKeys
  )([...new Set(snapshot.candidates.flatMap((row) => row.phones))]);
  const plan = planEnterprisePoolBridgePreview({
    quantity: parsed.data.quantity,
    totalUnlinkedCount: snapshot.totalUnlinkedCount,
    candidates: snapshot.candidates,
    blockedPhoneKeys,
  });

  return {
    ok: true as const,
    ...plan,
    linkedCustomerCount: Math.max(
      0,
      (snapshot.filteredArchiveCount ?? 0) -
        snapshot.filteredUnlinkedCount,
    ),
    filteredUnlinkedCount: snapshot.filteredUnlinkedCount,
    scannedCount: snapshot.candidates.length,
    scanLimit,
  };
}

const batchResultSchema = z
  .object({
    createdCount: z.number().int().nonnegative(),
    clientCount: z.number().int().nonnegative(),
    leadCount: z.number().int().nonnegative(),
    phoneCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
  })
  .strict();

type EnterprisePoolBridgeTx = Prisma.TransactionClient;

type BridgeBatchWriteDeps = {
  audit?: typeof auditTx;
  ensureSource?: typeof ensureClientSource;
  syncInventory?: typeof syncPhoneInventoryForClientTx;
  decryptUscc?: typeof decryptEnterpriseUscc;
};

function firstContactPhone(candidate: EnterprisePoolBridgeCandidate) {
  const preferred =
    candidate.phones.find(
      (phone) => classifyDialPhone(phone) === "MOBILE",
    ) ?? candidate.phones[0];
  return preferred
    ? normalizeDialableContactPhone(preferred)
    : null;
}

function leadSummary(candidate: EnterprisePoolBridgeCandidate) {
  return [
    "来源：爱企查企业档案",
    candidate.industry ? `行业：${candidate.industry}` : null,
    [candidate.province, candidate.city, candidate.district]
      .filter(Boolean)
      .join(" "),
  ]
    .filter(Boolean)
    .join("；");
}

export async function createEnterprisePoolBridgeBatchTx(
  tx: EnterprisePoolBridgeTx,
  input: {
    actorId: string;
    candidates: EnterprisePoolBridgeCandidate[];
    now: Date;
    operationId?: string;
  },
  deps: BridgeBatchWriteDeps = {},
): Promise<EnterprisePoolBridgeBatchResult> {
  const writeAudit = deps.audit ?? auditTx;
  const ensureSource = deps.ensureSource ?? ensureClientSource;
  const syncInventory =
    deps.syncInventory ?? syncPhoneInventoryForClientTx;
  const decryptUscc = deps.decryptUscc ?? decryptEnterpriseUscc;
  const result: EnterprisePoolBridgeBatchResult = {
    createdCount: 0,
    clientCount: 0,
    leadCount: 0,
    phoneCount: 0,
    skippedCount: 0,
  };
  if (input.candidates.length === 0) return result;

  const source = await ensureSource("爱企查", input.actorId, tx);
  const created: Array<{
    enterpriseArchiveId: string;
    clientId: string;
    salesLeadId: string;
  }> = [];

  for (const candidate of input.candidates) {
    const normalizedUscc = normalizeIdNumber(
      decryptUscc(candidate.unifiedSocialCreditCodeEncrypted),
    );
    if (!normalizedUscc) {
      throw new ActionError(
        `企业档案 ${candidate.name} 的统一社会信用代码无效`,
      );
    }
    const contactPhone = firstContactPhone(candidate);
    const client = await tx.client.create({
      data: {
        name: candidate.name,
        type: "COMPANY",
        idType: "USCC",
        ...sealIdNumber(normalizedUscc),
        enterpriseArchiveId: candidate.id,
        legalRep: candidate.legalRepresentative,
        address: candidate.registeredAddress,
        industry: candidate.industry,
        phone: contactPhone || null,
        source: "爱企查",
        cooperationStatus: "POTENTIAL",
      },
      select: { id: true },
    });
    const lead = await tx.salesLead.create({
      data: {
        clientId: client.id,
        title: `${candidate.name} · 企业客户邀约`,
        summary: leadSummary(candidate),
        contactName: candidate.legalRepresentative,
        contactPhone: contactPhone || null,
        ownerId: null,
        createdById: input.actorId,
        sourceId: source.id,
        stage: "NEW",
        poolStatus: "POOL",
        poolEnteredAt: input.now,
      },
      select: { id: true },
    });
    await tx.salesLeadOwnershipEvent.create({
      data: {
        salesLeadId: lead.id,
        action: "RECLAIM",
        fromOwnerId: null,
        toOwnerId: null,
        actorId: input.actorId,
        reason: "企业档案转入公海",
      },
    });
    const inventory = await syncInventory(tx, client.id);
    result.createdCount += 1;
    result.clientCount += 1;
    result.leadCount += 1;
    result.phoneCount += inventory.planned;
    created.push({
      enterpriseArchiveId: candidate.id,
      clientId: client.id,
      salesLeadId: lead.id,
    });
  }

  await writeAudit(tx, {
    userId: input.actorId,
    action: "CRM_ENTERPRISE_POOL_BRIDGE_BATCH",
    targetType: "EnterpriseArchive",
    targetId: input.operationId ?? created[0]?.enterpriseArchiveId ?? "batch",
    detail: {
      operationId: input.operationId ?? null,
      createdCount: result.createdCount,
      phoneCount: result.phoneCount,
      created,
    },
  });
  return result;
}

async function executeEnterprisePoolBridgeBatch(input: {
  actorId: string;
  candidates: EnterprisePoolBridgeCandidate[];
  filters: EnterprisePoolBridgeFilters;
  operationId: string;
  now: Date;
}): Promise<EnterprisePoolBridgeBatchResult> {
  return prisma.$transaction(
    async (tx) => {
      const operation = await replayOrReserveOperation(tx, {
        operationId: input.operationId,
        actorId: input.actorId,
        action: "crm.enterprise_pool_bridge",
        targetId: input.operationId,
        payload: {
          candidateIds: input.candidates.map((candidate) => candidate.id),
          filters: input.filters,
        },
      });
      if (operation.replay) {
        return batchResultSchema.parse(operation.result);
      }

      const result = await createEnterprisePoolBridgeBatchTx(tx, {
        actorId: input.actorId,
        candidates: input.candidates,
        now: input.now,
        operationId: input.operationId,
      });
      await finishOperation(
        tx,
        input.actorId,
        input.operationId,
        result,
      );
      return result;
    },
    {
      timeout: 60_000,
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    },
  );
}

export async function bridgeEnterprisePoolBatch(
  input: EnterprisePoolBridgeBatchInput,
  deps: EnterprisePoolBridgeBatchDeps = {},
) {
  const authorize = deps.authorize ?? authorizeBridgeAdmin;
  const { user } = await authorize();
  const parsed = enterprisePoolBridgeBatchSchema.safeParse(input);
  if (!parsed.success) {
    throw new ActionError("企业档案转入批次参数无效");
  }

  const scanLimit = Math.min(1000, Math.max(200, parsed.data.limit * 5));
  const snapshot = await (
    deps.loadSnapshot ?? loadSnapshot
  )(parsed.data.filters, scanLimit);
  const blockedPhoneKeys = await (
    deps.loadBlockedPhoneKeys ?? loadBlockedPhoneKeys
  )([...new Set(snapshot.candidates.flatMap((row) => row.phones))]);
  const eligible = snapshot.candidates.filter(
    (candidate) =>
      classifyEnterpriseBridgeCandidate({
        phones: candidate.phones,
        blockedPhoneKeys,
      }).eligible,
  );
  const selected = eligible.slice(0, parsed.data.limit);
  const blockedCount = snapshot.candidates.length - eligible.length;

  if (selected.length === 0) {
    return {
      ok: true as const,
      createdCount: 0,
      clientCount: 0,
      leadCount: 0,
      phoneCount: 0,
      skippedCount: blockedCount,
      hasMoreCandidates:
        snapshot.filteredUnlinkedCount > snapshot.candidates.length,
    };
  }

  const executeBatch = deps.executeBatch ?? executeEnterprisePoolBridgeBatch;
  let result: EnterprisePoolBridgeBatchResult;
  try {
    result = await executeBatch({
      actorId: user.id,
      candidates: selected,
      filters: parsed.data.filters,
      operationId: parsed.data.operationId,
      now: new Date(),
    });
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new ActionError(
        "部分企业已被其他管理员转入，请刷新后重试",
      );
    }
    throw error;
  }

  const revalidate = deps.revalidate ?? revalidatePath;
  revalidate("/crm/pool");
  revalidate("/admin/crm-pool-source");
  return {
    ok: true as const,
    ...result,
    skippedCount: result.skippedCount + blockedCount,
    hasMoreCandidates:
      snapshot.filteredUnlinkedCount > snapshot.candidates.length ||
      eligible.length > selected.length,
  };
}
