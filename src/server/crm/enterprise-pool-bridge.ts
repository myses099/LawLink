import { Prisma } from "@prisma/client";
import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import { decryptEnterpriseContact } from "@/lib/enterprise/contact-crypto";
import { prisma } from "@/lib/prisma";
import { requireCrmSession } from "@/lib/crm/session";
import { requireEnterpriseImportAdmin } from "@/server/enterprise/access";
import {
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

export type EnterprisePoolBridgeFilters = z.infer<
  typeof enterprisePoolBridgeFiltersSchema
>;
export type EnterprisePoolBridgePreviewInput = z.input<
  typeof previewSchema
>;

type BridgeAdmin = {
  user: { id: string };
};

type CandidateSnapshot = {
  totalUnlinkedCount: number;
  filteredUnlinkedCount: number;
  candidates: EnterprisePoolBridgeCandidate[];
};

export type EnterprisePoolBridgePreviewDeps = {
  authorize?: () => Promise<BridgeAdmin>;
  loadSnapshot?: (
    filters: EnterprisePoolBridgeFilters,
    scanLimit: number,
  ) => Promise<CandidateSnapshot>;
  loadBlockedPhoneKeys?: (phones: string[]) => Promise<Set<string>>;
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

function candidateFilterSql(filters: EnterprisePoolBridgeFilters) {
  const conditions: Prisma.Sql[] = [unlinkedEnterpriseSql()];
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
  const [totalUnlinkedCount, filteredUnlinkedCount, ids] =
    await Promise.all([
      countUnlinked(),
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
      unifiedSocialCreditCodeLast4: true,
      phones: {
        orderBy: [{ kind: "desc" }, { sourceIndex: "asc" }, { id: "asc" }],
        select: {
          encryptedValue: true,
        },
      },
    },
  });
  const rowById = new Map(rows.map((row) => [row.id, row]));

  return {
    totalUnlinkedCount,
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
  const { deriveDialPhoneKey } = await import("@/lib/crm/dialer/phone");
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
    filteredUnlinkedCount: snapshot.filteredUnlinkedCount,
    scannedCount: snapshot.candidates.length,
    scanLimit,
  };
}
