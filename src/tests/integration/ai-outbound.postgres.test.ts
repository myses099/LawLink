// @vitest-environment node
import { randomUUID } from "node:crypto";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { AiOutboundLeadCandidate } from "@/lib/crm/ai-outbound/mapper";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { importAiOutboundLeadInTransaction } from "@/server/crm/ai-outbound/importer";

vi.mock("server-only", () => ({}));

const databaseUrl = process.env.TEST_DATABASE_URL?.trim() ?? "";
const databaseName = (() => {
  try {
    return decodeURIComponent(
      new URL(databaseUrl).pathname.replace(/^\/+/, "").split("/")[0] ??
        "",
    );
  } catch {
    return "";
  }
})();
const canRun =
  /^postgres(ql)?:/.test(databaseUrl) &&
  /(^|[-_])(test|ci|integration)([-_]|$)/i.test(databaseName);

let prisma: PrismaClient;

beforeAll(() => {
  process.env.STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 13).toString(
    "base64",
  );
  if (!canRun) return;
  prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
});

afterAll(async () => {
  await prisma?.$disconnect();
});

const marker = "AI_OUTBOUND_INTEGRATION_ROLLBACK";

async function withRollback(
  run: (tx: Prisma.TransactionClient) => Promise<void>,
) {
  try {
    await prisma.$transaction(
      async (tx) => {
        await run(tx);
        throw new Error(marker);
      },
      { timeout: 60_000 },
    );
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(marker)) {
      throw error;
    }
  }
}

async function createUser(tx: Prisma.TransactionClient) {
  const suffix = randomUUID();
  return tx.user.create({
    data: {
      name: `AI外呼测试用户${suffix}`,
      email: `ai-outbound-${suffix}@example.test`,
      passwordHash: "integration-test",
    },
    select: { id: true },
  });
}

function candidate(
  recordId: string,
  phone = "17798336333",
): AiOutboundLeadCandidate {
  return {
    provider: "telrobot",
    externalTaskId: "task-1",
    externalRecordId: recordId,
    externalTaskName: "企业客户邀约",
    phone,
    phoneKey: deriveDialPhoneKey(phone)!,
    phoneLast4: phone.slice(-4),
    intentLevel: "B",
    intentionTag: "B级（可能有意向）",
    summary:
      "客户确认有案件且金额较大；通话时长 50 秒；AI标签：有案件、金额较大",
    tags: ["有案件", "金额较大"],
    callStartedAt: new Date("2026-12-10T07:20:28.000Z"),
    callAnsweredAt: new Date("2026-12-10T07:20:35.000Z"),
    durationMs: 49_940,
    title: "AI外呼B级意向 · 6333",
    sourceName: "AI外呼 / 企业客户邀约",
  };
}

describe.skipIf(!canRun)("AI 外呼导入 PostgreSQL", () => {
  it("新客户只创建一套客户、公海线索和活动，重复同步不重复", async () => {
    await withRollback(async (tx) => {
      const user = await createUser(tx);
      const lead = candidate(`record-${randomUUID()}`);
      const first = await importAiOutboundLeadInTransaction(tx, {
        actorId: user.id,
        lead,
        now: new Date("2026-12-10T09:00:00.000Z"),
      });
      expect(first.status).toBe("IMPORTED");
      if (first.status !== "IMPORTED") throw new Error("not imported");

      const second = await importAiOutboundLeadInTransaction(tx, {
        actorId: user.id,
        lead,
        now: new Date("2026-12-10T09:01:00.000Z"),
      });
      expect(second).toMatchObject({
        status: "ALREADY_IMPORTED",
        clientId: first.clientId,
        salesLeadId: first.salesLeadId,
        activityId: first.activityId,
      });

      expect(
        await tx.client.count({
          where: { id: first.clientId },
        }),
      ).toBe(1);
      expect(
        await tx.salesLead.count({
          where: {
            id: first.salesLeadId,
            poolStatus: "POOL",
            ownerId: null,
            intentLevel: "B",
          },
        }),
      ).toBe(1);
      expect(
        await tx.clientActivity.count({
          where: { salesLeadId: first.salesLeadId },
        }),
      ).toBe(1);
      expect(
        await tx.aiOutboundLeadRecord.count({
          where: { externalRecordId: lead.externalRecordId },
        }),
      ).toBe(1);
    });
  });

  it("已有销售跟进时只追加活动，不改变负责人", async () => {
    await withRollback(async (tx) => {
      const user = await createUser(tx);
      const phone = "18800001234";
      const client = await tx.client.create({
        data: {
          name: "已有客户",
          type: "INDIVIDUAL",
          phone,
          tags: [],
        },
      });
      const existingLead = await tx.salesLead.create({
        data: {
          clientId: client.id,
          title: "已有跟进",
          contactPhone: phone,
          ownerId: user.id,
          createdById: user.id,
          poolStatus: "OWNED",
        },
      });

      const result = await importAiOutboundLeadInTransaction(tx, {
        actorId: user.id,
        lead: candidate(`record-${randomUUID()}`, phone),
        now: new Date("2026-12-10T09:00:00.000Z"),
      });
      expect(result).toMatchObject({
        status: "IMPORTED",
        createdClient: false,
        createdLead: false,
        clientId: client.id,
        salesLeadId: existingLead.id,
      });
      const saved = await tx.salesLead.findUniqueOrThrow({
        where: { id: existingLead.id },
        select: { ownerId: true, poolStatus: true, intentLevel: true },
      });
      expect(saved).toEqual({
        ownerId: user.id,
        poolStatus: "OWNED",
        intentLevel: "B",
      });
      expect(
        await tx.clientActivity.count({
          where: { salesLeadId: existingLead.id },
        }),
      ).toBe(1);
    });
  });

  it("永久禁呼号码不入公海", async () => {
    await withRollback(async (tx) => {
      const user = await createUser(tx);
      const lead = candidate(`record-${randomUUID()}`);
      await tx.crmDialBlock.create({
        data: {
          scope: "PHONE",
          scopeKey: lead.phoneKey,
          type: "PERMANENT",
          reason: "DATA_ERROR",
          createdById: user.id,
        },
      });
      const result = await importAiOutboundLeadInTransaction(tx, {
        actorId: user.id,
        lead,
        now: new Date("2026-12-10T09:00:00.000Z"),
      });
      expect(result).toEqual({
        status: "SKIPPED",
        code: "PERMANENT_BLOCK",
        message: "号码已永久禁呼",
      });
      expect(
        await tx.salesLead.count({
          where: { contactPhone: lead.phone },
        }),
      ).toBe(0);
    });
  });
});
