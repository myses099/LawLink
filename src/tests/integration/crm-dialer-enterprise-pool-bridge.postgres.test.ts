// @vitest-environment node

import { randomBytes, randomUUID } from "node:crypto";
import {
  PrismaClient,
  type UserRole,
} from "@prisma/client";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import {
  sealEnterpriseContact,
  sealEnterpriseUscc,
} from "@/lib/enterprise/contact-crypto";
import {
  bridgeEnterprisePoolBatch,
  previewEnterprisePoolBridge,
} from "@/server/crm/enterprise-pool-bridge";
import { runEnterprisePoolAutoSync } from "@/server/crm/enterprise-pool-auto-sync";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const databaseUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const canRun = Boolean(databaseUrl);
const usccAlphabet = "0123456789ABCDEFGHJKLMNPQRTUWXY";

let prisma: PrismaClient;
let actorId: string;

function syntheticUscc() {
  const random = Array.from(randomBytes(16), (byte) =>
    usccAlphabet[byte % usccAlphabet.length],
  ).join("");
  return `91${random}`;
}

async function createUser(role: UserRole) {
  const suffix = randomUUID();
  return prisma.user.create({
    data: {
      name: `企业桥接测试${suffix.slice(0, 6)}`,
      email: `enterprise-pool-bridge-${suffix}@example.test`,
      passwordHash: "integration-test-only",
      role,
      systemRole: "SUPER_ADMIN",
    },
    select: { id: true },
  });
}

async function createEnterprise(input: {
  name: string;
  uscc: string;
  phones: string[];
}) {
  const sealedUscc = sealEnterpriseUscc(input.uscc);
  const enterprise = await prisma.enterpriseArchive.create({
    data: {
      name: input.name,
      normalizedName: input.name.toLowerCase(),
      unifiedSocialCreditCodeEncrypted: sealedUscc.encryptedValue,
      unifiedSocialCreditCodeBlind: sealedUscc.blindIndex,
      unifiedSocialCreditCodeLast4: sealedUscc.last4,
      legalRepresentative: "测试法人",
      registrationStatus: "存续",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      registeredAddress: "杭州市西湖区测试路1号",
      industry: "科技",
      sourceType: "AIQICHA_ENTERPRISE_EXPORT",
      sourceFileSha256: "a".repeat(64),
      sourceRowNumber: 1,
    },
    select: {
      id: true,
      name: true,
    },
  });
  await prisma.enterprisePhone.createMany({
    data: input.phones.map((phone, index) => {
      const sealed = sealEnterpriseContact("PHONE", phone);
      return {
        enterpriseId: enterprise.id,
        encryptedValue: sealed.encryptedValue,
        blindIndex: sealed.blindIndex,
        last4: sealed.last4,
        kind:
          index === 0
            ? ("PRIMARY" as const)
            : ("OTHER" as const),
        sourceIndex: index,
        isSourceManaged: true,
        sourceRowNumber: 1,
      };
    }),
  });
  return enterprise;
}

beforeAll(async () => {
  if (!canRun) return;
  prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });
  actorId = (await createUser("PRINCIPAL_LAWYER")).id;
});

afterAll(async () => {
  await prisma?.$disconnect();
});

describe.skipIf(!canRun)("企业档案转公海 PostgreSQL", () => {
  it("预览排除已有客户和永久禁呼，并事务化生成公海客户", async () => {
    const eligible = await createEnterprise({
      name: `可转入科技${randomUUID().slice(0, 6)}`,
      uscc: syntheticUscc(),
      phones: ["13800138000", "0571-88886666"],
    });
    const linked = await createEnterprise({
      name: `已有客户企业${randomUUID().slice(0, 6)}`,
      uscc: syntheticUscc(),
      phones: [],
    });
    const blocked = await createEnterprise({
      name: `永久禁呼企业${randomUUID().slice(0, 6)}`,
      uscc: syntheticUscc(),
      phones: ["13900139000"],
    });

    await prisma.client.create({
      data: {
        name: linked.name,
        type: "COMPANY",
        enterpriseArchiveId: linked.id,
        cooperationStatus: "POTENTIAL",
      },
    });
    await prisma.crmDialBlock.create({
      data: {
        scope: "PHONE",
        scopeKey: deriveDialPhoneKey("13900139000")!,
        type: "PERMANENT",
        reason: "COMPLAINT",
        effectiveFrom: new Date("2026-12-01T00:00:00+08:00"),
        sourceType: "IntegrationTest",
        sourceId: blocked.id,
        createdById: actorId,
      },
    });

    const authorize = async () => ({ user: { id: actorId } });
    const preview = await previewEnterprisePoolBridge(
      {
        quantity: 100,
        filters: { sort: "NEWEST", region: "杭州" },
      },
      { authorize },
    );
    expect(preview).toMatchObject({
      ok: true,
      linkedCustomerCount: 1,
      blockedCount: 1,
      availableCount: 1,
    });
    expect(preview.sample[0]?.name).toBe(eligible.name);

    const result = await bridgeEnterprisePoolBatch(
      {
        limit: 100,
        filters: { sort: "NEWEST", region: "杭州" },
        operationId: randomUUID(),
      },
      { authorize },
    );
    expect(result).toMatchObject({
      ok: true,
      createdCount: 1,
      skippedCount: 1,
    });

    const client = await prisma.client.findFirstOrThrow({
      where: { enterpriseArchiveId: eligible.id },
      select: {
        id: true,
        type: true,
        source: true,
        salesLeads: {
          select: {
            ownerId: true,
            poolStatus: true,
            stage: true,
          },
        },
        dialPhoneNumbers: {
          select: {
            normalizedPhone: true,
            phoneType: true,
            autoDialAllowed: true,
            source: true,
          },
        },
      },
    });
    expect(client).toMatchObject({
      type: "COMPANY",
      source: "爱企查",
      salesLeads: [
        {
          ownerId: null,
          poolStatus: "POOL",
          stage: "NEW",
        },
      ],
    });
    expect(client.dialPhoneNumbers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          normalizedPhone: "13800138000",
          phoneType: "MOBILE",
          autoDialAllowed: true,
          source: "CLIENT",
        }),
        expect.objectContaining({
          normalizedPhone: "057188886666",
          phoneType: "LANDLINE",
          autoDialAllowed: false,
          source: "ENTERPRISE",
        }),
      ]),
    );
    expect(
      await prisma.client.count({
        where: { enterpriseArchiveId: linked.id },
      }),
    ).toBe(1);
    expect(
      await prisma.salesLead.count({
        where: {
          client: { enterpriseArchiveId: blocked.id },
        },
      }),
    ).toBe(0);
    expect(
      await prisma.salesLeadOwnershipEvent.count({
        where: {
          action: "RECLAIM",
          reason: "企业档案转入公海",
          actorId,
        },
      }),
    ).toBe(1);
    expect(
      await prisma.auditLog.count({
        where: {
          action: "CRM_ENTERPRISE_POOL_BRIDGE_BATCH",
          userId: actorId,
        },
      }),
    ).toBe(1);
  });

  it("自动同步使用数据库锁并继续补齐后续候选", async () => {
    const first = await createEnterprise({
      name: `自动同步甲${randomUUID().slice(0, 6)}`,
      uscc: syntheticUscc(),
      phones: ["13700137000"],
    });
    const second = await createEnterprise({
      name: `自动同步乙${randomUUID().slice(0, 6)}`,
      uscc: syntheticUscc(),
      phones: [],
    });

    const result = await runEnterprisePoolAutoSync({ maxBatches: 2 });
    expect(result).toMatchObject({
      ok: true,
      skipped: false,
      batches: 1,
      createdCount: 2,
      clientCount: 2,
      leadCount: 2,
    });
    expect(
      await prisma.client.count({
        where: {
          enterpriseArchiveId: { in: [first.id, second.id] },
          deletedAt: null,
        },
      }),
    ).toBe(2);
    expect(
      await prisma.salesLead.count({
        where: {
          client: {
            enterpriseArchiveId: { in: [first.id, second.id] },
          },
          poolStatus: "POOL",
          ownerId: null,
          closedAt: null,
        },
      }),
    ).toBe(2);
  });
});
