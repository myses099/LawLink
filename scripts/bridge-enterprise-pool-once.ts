import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { sealIdNumber } from "@/lib/clients/id-number-crypto";
import { normalizeIdNumber } from "@/lib/clients/identity";
import {
  classifyDialPhone,
  deriveDialPhoneKey,
} from "@/lib/crm/dialer/phone";
import {
  inferSourceCategory,
  normalizeSourceName,
} from "@/lib/crm/source";
import {
  decryptEnterpriseContact,
  decryptEnterpriseUscc,
} from "@/lib/enterprise/contact-crypto";
import { normalizeDialableContactPhone } from "@/lib/enterprise/contact-phone";
import { prisma } from "@/lib/prisma";
import { auditTx } from "@/server/audit";
import { syncPhoneInventoryForClientTx } from "@/server/crm/dialer/phone-inventory";

type Candidate = {
  id: string;
  name: string;
  legalRepresentative: string | null;
  province: string | null;
  city: string | null;
  district: string | null;
  industry: string | null;
  registeredAddress: string | null;
  unifiedSocialCreditCodeEncrypted: string;
  phones: string[];
};

function parseLimit(value: string | undefined) {
  const parsed = Number(value ?? "100");
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("--limit 必须是 1 到 100 之间的整数");
  }
  return parsed;
}

function normalizedPhone(phones: string[]) {
  const preferred =
    phones.find((phone) => classifyDialPhone(phone) === "MOBILE") ??
    phones[0];
  return preferred
    ? normalizeDialableContactPhone(preferred)
    : null;
}

function leadSummary(candidate: Candidate) {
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

async function loadCandidates(): Promise<Candidate[]> {
  const ids = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT ea."id"
    FROM "EnterpriseArchive" ea
    WHERE ea."deletedAt" IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "Client" c
        WHERE c."deletedAt" IS NULL
          AND (
            c."enterpriseArchiveId" = ea."id"
            OR (
              c."idType" = 'USCC'::"ClientIdType"
              AND c."idNumberBlind" = ea."unifiedSocialCreditCodeBlind"
            )
          )
      )
    ORDER BY ea."lastImportedAt" DESC, ea."id" ASC
    LIMIT 1000
  `);
  if (ids.length === 0) return [];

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
      registeredAddress: true,
      unifiedSocialCreditCodeEncrypted: true,
      phones: {
        orderBy: [{ kind: "asc" }, { sourceIndex: "asc" }, { id: "asc" }],
        select: { encryptedValue: true },
      },
    },
  });
  const rowById = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap(({ id }): Candidate[] => {
    const row = rowById.get(id);
    if (!row) return [];
    return [
      {
        id: row.id,
        name: row.name,
        legalRepresentative: row.legalRepresentative,
        province: row.province,
        city: row.city,
        district: row.district,
        industry: row.industry,
        registeredAddress: row.registeredAddress,
        unifiedSocialCreditCodeEncrypted:
          row.unifiedSocialCreditCodeEncrypted,
        phones: row.phones.flatMap((phone) => {
          try {
            return [
              decryptEnterpriseContact(
                "PHONE",
                phone.encryptedValue,
              ),
            ];
          } catch {
            return [];
          }
        }),
      },
    ];
  });
}

async function blockedPhoneKeys(phones: string[]) {
  const keys = [
    ...new Set(
      phones.flatMap((phone) => {
        const key = deriveDialPhoneKey(phone);
        return key ? [key] : [];
      }),
    ),
  ];
  if (keys.length === 0) return new Set<string>();
  const rows = await prisma.crmDialBlock.findMany({
    where: {
      scope: "PHONE",
      type: "PERMANENT",
      clearedAt: null,
      effectiveFrom: { lte: new Date() },
      scopeKey: { in: keys },
    },
    select: { scopeKey: true },
  });
  return new Set(rows.map((row) => row.scopeKey));
}

async function main() {
  const limitArgument = process.argv
    .find((argument) => argument.startsWith("--limit="))
    ?.split("=", 2)[1];
  const limit = parseLimit(limitArgument);
  const [admin, totalUnlinked, candidates] = await Promise.all([
    prisma.user.findFirst({
      where: { active: true, systemRole: "SUPER_ADMIN" },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    }),
    prisma.enterpriseArchive.count({
      where: {
        deletedAt: null,
        clients: { none: { deletedAt: null } },
      },
    }),
    loadCandidates(),
  ]);
  if (!admin) throw new Error("未找到在职系统超级管理员");

  const blocked = await blockedPhoneKeys(
    [...new Set(candidates.flatMap((row) => row.phones))],
  );
  const eligible = candidates.filter(
    (candidate) =>
      !candidate.phones.some((phone) => {
        const key = deriveDialPhoneKey(phone);
        return key ? blocked.has(key) : false;
      }),
  );
  const selected = eligible.slice(0, limit);
  if (selected.length === 0) {
    console.log(
      JSON.stringify({
        ok: true,
        createdCount: 0,
        reason: "NO_ELIGIBLE_ENTERPRISE",
        totalUnlinked,
        scannedCount: candidates.length,
        blockedCount: candidates.length - eligible.length,
      }),
    );
    return;
  }

  const operationId = randomUUID();
  const sourceName = "爱企查";
  const result = await prisma.$transaction(
    async (tx) => {
      const source = await tx.clientSource.upsert({
        where: {
          normalizedName: normalizeSourceName(sourceName),
        },
        create: {
          name: sourceName,
          normalizedName: normalizeSourceName(sourceName),
          category: inferSourceCategory(sourceName),
          createdById: admin.id,
        },
        update: { active: true },
      });
      const created: Array<{
        enterpriseArchiveId: string;
        clientId: string;
        leadId: string;
      }> = [];
      let phoneCount = 0;
      for (const candidate of selected) {
        const uscc = normalizeIdNumber(
          decryptEnterpriseUscc(
            candidate.unifiedSocialCreditCodeEncrypted,
          ),
        );
        if (!uscc) {
          throw new Error(`企业档案 ${candidate.name} 的信用代码无效`);
        }
        const phone = normalizedPhone(candidate.phones);
        const client = await tx.client.create({
          data: {
            name: candidate.name,
            type: "COMPANY",
            idType: "USCC",
            ...sealIdNumber(uscc),
            enterpriseArchiveId: candidate.id,
            legalRep: candidate.legalRepresentative,
            address: candidate.registeredAddress,
            industry: candidate.industry,
            phone: phone || null,
            source: sourceName,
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
            contactPhone: phone || null,
            ownerId: null,
            createdById: admin.id,
            sourceId: source.id,
            stage: "NEW",
            poolStatus: "POOL",
            poolEnteredAt: new Date(),
          },
          select: { id: true },
        });
        await tx.salesLeadOwnershipEvent.create({
          data: {
            salesLeadId: lead.id,
            action: "RECLAIM",
            fromOwnerId: null,
            toOwnerId: null,
            actorId: admin.id,
            reason: "企业档案转入公海",
          },
        });
        const inventory = await syncPhoneInventoryForClientTx(
          tx,
          client.id,
        );
        phoneCount += inventory.planned;
        created.push({
          enterpriseArchiveId: candidate.id,
          clientId: client.id,
          leadId: lead.id,
        });
      }
      await auditTx(tx, {
        userId: admin.id,
        action: "CRM_ENTERPRISE_POOL_BRIDGE_BATCH",
        targetType: "EnterpriseArchive",
        targetId: operationId,
        detail: {
          operationId,
          createdCount: created.length,
          phoneCount,
          created,
          runner: "bridge-enterprise-pool-once",
        },
      });
      return { created, phoneCount };
    },
    {
      timeout: 60_000,
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    },
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        operationId,
        totalUnlinked,
        scannedCount: candidates.length,
        blockedCount: candidates.length - eligible.length,
        createdCount: result.created.length,
        phoneCount: result.phoneCount,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
