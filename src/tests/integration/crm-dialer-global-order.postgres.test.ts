// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { queryDialCandidates } from "@/server/crm/dialer/candidates";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const isolatedSchema = /^crm_dialer_test_[a-z0-9_]+$/;
let prisma: PrismaClient;

function databaseUrlFailure(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼排序测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼排序测试只允许本地 PostgreSQL";
  }
  if (!isolatedSchema.test(parsed.searchParams.get("schema") ?? "")) {
    return "外呼排序测试必须使用隔离 schema";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) throw new Error(configFailure);

const NOW = new Date("2026-12-07T11:00:00+08:00");

async function createActor() {
  const marker = randomUUID();
  return prisma.user.create({
    data: {
      name: `外呼排序测试${marker}`,
      email: `dialer-order-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: "CLIENT_ADVISOR",
    },
    select: { id: true },
  });
}

async function createOrderedCandidates(actorId: string) {
  const base = NOW.getTime() - 86_400_000;
  const records = Array.from({ length: 401 }, (_, index) => {
    const clientId = `order-client-${randomUUID()}`;
    const leadId = `order-lead-${randomUUID()}`;
    return {
      index,
      clientId,
      leadId,
      role: index === 400 ? "DECISION_MAKER" : "CONTACT",
      poolEnteredAt: new Date(base + index),
      phone: `13${index % 10}${String(10_000_000 + index).slice(-8)}`,
    } as const;
  });

  await prisma.client.createMany({
    data: records.map((record) => ({
      id: record.clientId,
      name: `排序企业-${record.index}`,
      type: "COMPANY",
      idNumberBlind: `blind-${record.clientId}`,
    })),
  });
  await prisma.salesLead.createMany({
    data: records.map((record) => ({
      id: record.leadId,
      clientId: record.clientId,
      title: `排序机会-${record.index}`,
      createdById: actorId,
      ownerId: null,
      poolStatus: "POOL",
      poolEnteredAt: record.poolEnteredAt,
      closedAt: null,
    })),
  });
  await prisma.crmPhoneNumber.createMany({
    data: records.map((record) => {
      const phoneKey = deriveDialPhoneKey(record.phone);
      if (!phoneKey) throw new Error("测试号码无法生成盲索引");
      return {
        id: `order-phone-${randomUUID()}`,
        clientId: record.clientId,
        companyKey: companyKeyFromClientId(record.clientId),
        phoneKey,
        normalizedPhone: record.phone,
        phoneLast4: record.phone.slice(-4),
        phoneType: "MOBILE" as const,
        role: record.role,
        source: "INTEGRATION_TEST",
        sourceConfidence: 70,
        isPrimary: false,
        autoDialAllowed: true,
        active: true,
      };
    }),
  });
  return records;
}

describe.skipIf(!configuredUrl)(
  "外呼候选全局排序与 keyset PostgreSQL",
  () => {
    beforeAll(async () => {
      prisma = new PrismaClient({
        datasources: { db: { url: configuredUrl } },
      });
      await prisma.crmDialSettings.upsert({
        where: { id: "default" },
        update: {},
        create: { id: "default" },
      });
    });

    afterAll(async () => {
      await prisma?.$disconnect();
    });

    it("两页都有候选时后插入的负责人仍全局排在联系人之前", async () => {
      const actor = await createActor();
      const records = await createOrderedCandidates(actor.id);

      const firstPage = await queryDialCandidates(prisma, {
        now: NOW,
        leadLimit: 200,
        cursor: null,
      });

      expect(firstPage.candidates).toHaveLength(200);
      expect(firstPage.candidates[0]?.role).toBe(
        "DECISION_MAKER",
      );
      expect(firstPage.candidates[0]?.clientId).toBe(
        records.at(-1)?.clientId,
      );
      expect(firstPage.nextCursor).not.toBeNull();

      const secondPage = await queryDialCandidates(prisma, {
        now: NOW,
        leadLimit: 200,
        cursor: firstPage.nextCursor,
      });
      expect(secondPage.candidates.length).toBeGreaterThan(0);
      expect(
        secondPage.candidates.every(
          (candidate) => candidate.role === "CONTACT",
        ),
      ).toBe(true);
    }, 60_000);
  },
  60_000,
);
