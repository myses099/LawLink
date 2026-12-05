// @vitest-environment node
import { randomBytes, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { sealIdNumber } from "@/lib/clients/id-number-crypto";
import { sealEnterpriseUscc } from "@/lib/enterprise/contact-crypto";

const auth = vi.hoisted(() => ({
  userId: "",
}));

vi.mock("server-only", () => ({}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth/session", () => ({
  requireSession: vi.fn(async () => ({
    user: {
      id: auth.userId,
      role: "PRINCIPAL_LAWYER",
      systemRole: "SUPER_ADMIN",
      rolePermissions: [],
      managerAuthorized: true,
    },
  })),
}));

vi.mock("@/lib/crm/session", () => ({
  requireCrmSession: vi.fn(async () => ({
    scope: "ALL",
    session: {
      user: {
        id: auth.userId,
        role: "PRINCIPAL_LAWYER",
        systemRole: "SUPER_ADMIN",
        rolePermissions: [],
        managerAuthorized: true,
      },
    },
  })),
}));

vi.mock("@/server/enterprise/access", () => ({
  requireEnterpriseSession: vi.fn(async () => ({})),
}));

vi.mock("@/lib/approvals/service", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/approvals/service")
    >();
  return {
    ...actual,
    approvalSettings: vi.fn(async () => ({ enabled: false })),
  };
});

import { matterCategoryLabel, matterStatusLabel } from "@/lib/enums";
import {
  addContact,
  createClient,
  deleteContact,
  softDeleteClient,
  updateClient,
} from "@/server/clients/actions";
import { mergeClients } from "@/server/clients/dedup";
import { createSalesCustomerWithLead } from "@/server/crm/customer-entry/create";
import { createMatter } from "@/server/matters/actions";
import { commitMatterImportAction } from "@/server/imports/actions";
import {
  backfillPermanentDialBlocks,
  hasActivePermanentDialBlock,
  repairPermanentDialBlock,
  syncPermanentDialBlocks,
  syncPermanentDialBlocksForMatter,
} from "@/server/crm/dialer/blocks";
import {
  backfillCrmPhoneInventory,
  syncPhoneInventoryForClient,
} from "@/server/crm/dialer/phone-inventory";
import {
  reconcileClientDialState,
} from "@/server/crm/dialer/reconciliation";

type PostgresConfig =
  | { mode: "run"; url: string; schema: string }
  | { mode: "skip"; reason: string }
  | { mode: "fail"; reason: string };

const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;
const isolatedSchema = /^crm_dialer_test_[a-z0-9_]+$/;

function resolvePostgresConfig(
  env: NodeJS.ProcessEnv,
): PostgresConfig {
  const configured = env.CRM_DIALER_TEST_DATABASE_URL?.trim();
  const ci = env.CI === "true" || env.CI === "1";
  if (!configured) {
    return ci
      ? {
          mode: "fail",
          reason:
            "CI 必须设置 CRM_DIALER_TEST_DATABASE_URL，禁止回退通用 DATABASE_URL",
        }
      : {
          mode: "skip",
          reason: "本地未设置 CRM_DIALER_TEST_DATABASE_URL",
        };
  }

  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    return { mode: "fail", reason: "CRM 外呼测试数据库 URL 无效" };
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return { mode: "fail", reason: "CRM 外呼测试数据库必须是 PostgreSQL" };
  }
  const databaseName = decodeURIComponent(
    parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "",
  );
  const schema = parsed.searchParams.get("schema") ?? "";
  if (
    productionMarker.test(parsed.hostname) ||
    productionMarker.test(databaseName) ||
    productionMarker.test(schema)
  ) {
    return {
      mode: "fail",
      reason: "测试数据库含 production/prod/live/shared 标记",
    };
  }
  if (!isolatedSchema.test(schema) || schema === "public") {
    return {
      mode: "fail",
      reason: "必须使用 crm_dialer_test_ 前缀的隔离 schema",
    };
  }
  return { mode: "run", url: configured, schema };
}

const postgresConfig = resolvePostgresConfig(process.env);
let prisma: PrismaClient;

function suffix() {
  return randomBytes(5).toString("hex");
}

function cuid() {
  return `c${randomBytes(12).toString("hex")}`;
}

function sleep(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function createUser() {
  const marker = suffix();
  return prisma.user.create({
    data: {
      name: `外呼入口测试${marker}`,
      email: `dialer-entry-${marker}@test.invalid`,
      passwordHash: "synthetic-test-password",
      role: "PRINCIPAL_LAWYER",
      systemRole: "SUPER_ADMIN",
      active: true,
    },
    select: { id: true },
  });
}

async function createDirectClient(input: {
  name?: string;
  phone?: string;
}) {
  return prisma.client.create({
    data: {
      id: cuid(),
      name: input.name ?? `直接客户${suffix()}`,
      type: "COMPANY",
      phone: input.phone ?? null,
      cooperationStatus: "POTENTIAL",
    },
    select: { id: true, name: true },
  });
}

async function createEnterpriseArchive() {
  const marker = suffix().toUpperCase();
  const uscc = `91440300MA5${marker}`.slice(0, 18);
  const sealed = sealEnterpriseUscc(uscc);
  const archive = await prisma.enterpriseArchive.create({
    data: {
      id: cuid(),
      name: `外呼企业档案${marker}`,
      normalizedName: `外呼企业档案${marker}`,
      unifiedSocialCreditCodeEncrypted: sealed.encryptedValue,
      unifiedSocialCreditCodeBlind: sealed.blindIndex,
      unifiedSocialCreditCodeLast4: sealed.last4,
      registrationStatus: "存续",
      sourceType: "MANUAL",
    },
    select: { id: true, name: true },
  });
  return {
    ...archive,
    clientBlind: sealIdNumber(uscc).idNumberBlind,
  };
}

async function createInventoryInsertFailure(
  marker: string,
  phoneLast4: string,
) {
  const functionName = `crm_dialer_fail_insert_${marker}`;
  const triggerName = `${functionName}_trigger`;
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION "${functionName}"()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF NEW."phoneLast4" = '${phoneLast4}' THEN
        RAISE EXCEPTION 'synthetic insert inventory failure';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER "${triggerName}"
    BEFORE INSERT ON "CrmPhoneNumber"
    FOR EACH ROW
    EXECUTE FUNCTION "${functionName}"()
  `);
  return async () => {
    await prisma.$executeRawUnsafe(
      `DROP TRIGGER IF EXISTS "${triggerName}" ON "CrmPhoneNumber"`,
    );
    await prisma.$executeRawUnsafe(
      `DROP FUNCTION IF EXISTS "${functionName}"()`,
    );
  };
}

async function createInventoryUpdateFailure(
  marker: string,
  clientId: string,
) {
  const functionName = `crm_dialer_fail_update_${marker}`;
  const triggerName = `${functionName}_trigger`;
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION "${functionName}"()
    RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF NEW."clientId" = '${clientId}' THEN
        RAISE EXCEPTION 'synthetic update inventory failure';
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER "${triggerName}"
    BEFORE UPDATE ON "CrmPhoneNumber"
    FOR EACH ROW
    EXECUTE FUNCTION "${functionName}"()
  `);
  return async () => {
    await prisma.$executeRawUnsafe(
      `DROP TRIGGER IF EXISTS "${triggerName}" ON "CrmPhoneNumber"`,
    );
    await prisma.$executeRawUnsafe(
      `DROP FUNCTION IF EXISTS "${functionName}"()`,
    );
  };
}

beforeAll(async () => {
  if (postgresConfig.mode !== "run") return;
  process.env.STORAGE_ENCRYPTION_KEY =
    Buffer.alloc(32, 31).toString("base64");
  prisma = new PrismaClient({
    datasources: { db: { url: postgresConfig.url } },
  });
  const [schema] = await prisma.$queryRawUnsafe<
    Array<{ schema: string }>
  >('SELECT current_schema() AS "schema"');
  expect(schema?.schema).toBe(postgresConfig.schema);
  auth.userId = (await createUser()).id;
});

afterAll(async () => {
  if (!prisma) return;
  try {
    if (postgresConfig.mode !== "run") return;
    if (!isolatedSchema.test(postgresConfig.schema)) {
      throw new Error("拒绝清理非专用 CRM 外呼测试 schema");
    }
    await prisma.$executeRawUnsafe(
      `DROP SCHEMA "${postgresConfig.schema}" CASCADE`,
    );
  } finally {
    await prisma.$disconnect();
  }
}, 120_000);

if (postgresConfig.mode === "fail") {
  describe("CRM 外呼写入口 PostgreSQL 环境守卫", () => {
    it("CI 专用测试数据库配置有效", () => {
      throw new Error(postgresConfig.reason);
    });
  });
}

describe.skipIf(postgresConfig.mode !== "run")(
  "CRM 外呼号码库存与建案写入口",
  () => {
    it("客户和联系人新增或修改后同步手机及座机库存", async () => {
      const created = await createClient({
        name: `库存入口企业${suffix()}`,
        type: "COMPANY",
        phone: "13800007001",
        cooperationStatus: "POTENTIAL",
        tags: [],
        contacts: [
          {
            name: "座机联系人",
            phone: "0571-88887777",
            isPrimary: true,
          },
        ],
      });

      let rows = await prisma.crmPhoneNumber.findMany({
        where: { clientId: created.id },
      });
      expect(
        rows.find((row) => row.normalizedPhone === "13800007001"),
      ).toMatchObject({
        phoneType: "MOBILE",
        autoDialAllowed: true,
        active: true,
      });
      expect(
        rows.find((row) => row.phoneType === "LANDLINE"),
      ).toMatchObject({
        autoDialAllowed: false,
        active: true,
      });

      await updateClient({
        id: created.id,
        name: `库存入口企业${suffix()}`,
        type: "COMPANY",
        phone: "13900007002",
        cooperationStatus: "POTENTIAL",
        tags: [],
        contacts: [
          {
            name: "新座机联系人",
            phone: "0571-88888888",
            isPrimary: true,
          },
        ],
      });

      rows = await prisma.crmPhoneNumber.findMany({
        where: { clientId: created.id },
      });
      expect(
        rows.find((row) => row.normalizedPhone === "13800007001"),
      ).toMatchObject({
        autoDialAllowed: false,
        active: false,
      });
      expect(
        rows.find((row) => row.normalizedPhone === "13900007002"),
      ).toMatchObject({
        phoneType: "MOBILE",
        autoDialAllowed: true,
        active: true,
      });
      expect(
        rows.find((row) => row.normalizedPhone === "057188888888"),
      ).toMatchObject({
        phoneType: "LANDLINE",
        autoDialAllowed: false,
        active: true,
      });

      const addedContact = await addContact(created.id, {
        name: "新增手机联系人",
        phone: "13600007003",
        isPrimary: false,
      });
      expect(
        await prisma.crmPhoneNumber.findFirst({
          where: {
            clientId: created.id,
            normalizedPhone: "13600007003",
          },
          select: {
            phoneType: true,
            autoDialAllowed: true,
            active: true,
          },
        }),
      ).toMatchObject({
        phoneType: "MOBILE",
        autoDialAllowed: true,
        active: true,
      });

      await deleteContact(addedContact.id);
      expect(
        await prisma.crmPhoneNumber.findFirst({
          where: {
            clientId: created.id,
            normalizedPhone: "13600007003",
          },
          select: {
            phoneType: true,
            autoDialAllowed: true,
            active: true,
          },
        }),
      ).toMatchObject({
        phoneType: "MOBILE",
        autoDialAllowed: false,
        active: false,
      });

      await softDeleteClient(created.id);
      expect(
        await prisma.crmPhoneNumber.count({
          where: { clientId: created.id, active: true },
        }),
      ).toBe(0);
    });

    it("客户及联系人写入口在库存失败时完整回滚", async () => {
      const createName = `回滚客户${suffix()}`;
      const cleanupInsert = await createInventoryInsertFailure(
        suffix(),
        "7601",
      );
      try {
        await expect(
          createClient({
            name: createName,
            type: "COMPANY",
            phone: "13800007601",
            cooperationStatus: "POTENTIAL",
            tags: [],
            contacts: [],
          }),
        ).rejects.toThrow("synthetic insert inventory failure");
      } finally {
        await cleanupInsert();
      }
      expect(
        await prisma.client.count({ where: { name: createName } }),
      ).toBe(0);

      const client = await createClient({
        name: `联系人回滚客户${suffix()}`,
        type: "COMPANY",
        phone: "13800007600",
        cooperationStatus: "POTENTIAL",
        tags: [],
        contacts: [],
      });

      const contact = await prisma.contact.create({
        data: {
          clientId: client.id,
          name: "回滚联系人",
          phone: "13900007602",
        },
        select: { id: true },
      });
      await syncPhoneInventoryForClient(prisma, client.id);
      const cleanupUpdate = await createInventoryUpdateFailure(
        suffix(),
        client.id,
      );
      try {
        await expect(deleteContact(contact.id)).rejects.toThrow(
          "synthetic update inventory failure",
        );
      } finally {
        await cleanupUpdate();
      }
      expect(
        await prisma.contact.count({ where: { id: contact.id } }),
      ).toBe(1);

      const cleanupAdd = await createInventoryInsertFailure(
        suffix(),
        "7603",
      );
      try {
        await expect(
          addContact(client.id, {
            name: "失败新增联系人",
            phone: "13600007603",
            isPrimary: false,
          }),
        ).rejects.toThrow("synthetic insert inventory failure");
      } finally {
        await cleanupAdd();
      }
      expect(
        await prisma.contact.count({
          where: {
            clientId: client.id,
            name: "失败新增联系人",
          },
        }),
      ).toBe(0);

      const cleanupDelete = await createInventoryUpdateFailure(
        suffix(),
        client.id,
      );
      try {
        await expect(softDeleteClient(client.id)).rejects.toThrow(
          "synthetic update inventory failure",
        );
      } finally {
        await cleanupDelete();
      }
      expect(
        await prisma.client.findUniqueOrThrow({
          where: { id: client.id },
          select: { deletedAt: true },
        }),
      ).toEqual({ deletedAt: null });
    });

    it("customer-entry 创建 NEW Lead 并更新 OWNED 联系人快照时刷新库存", async () => {
      const enterprise = await createEnterpriseArchive();
      const first = await createSalesCustomerWithLead({
        kind: "ENTERPRISE",
        enterpriseArchiveId: enterprise.id,
        contactName: "首次联系人",
        contactPhone: "13800007101",
        operationId: randomUUID(),
        lead: {
          title: "首次销售机会",
        },
      });

      expect(
        await prisma.crmPhoneNumber.findFirst({
          where: {
            clientId: first.clientId,
            normalizedPhone: "13800007101",
          },
          select: {
            phoneType: true,
            autoDialAllowed: true,
            active: true,
          },
        }),
      ).toMatchObject({
        phoneType: "MOBILE",
        autoDialAllowed: true,
        active: true,
      });

      const second = await createSalesCustomerWithLead({
        kind: "ENTERPRISE",
        enterpriseArchiveId: enterprise.id,
        contactName: "更新后联系人",
        contactPhone: "0571-88887101",
        operationId: randomUUID(),
        lead: {
          title: "再次联系",
        },
      });
      expect(second).toMatchObject({
        clientId: first.clientId,
        leadId: first.leadId,
        createdLead: false,
      });
      expect(
        await prisma.crmPhoneNumber.findFirst({
          where: {
            clientId: first.clientId,
            normalizedPhone: "057188887101",
          },
          select: {
            phoneType: true,
            autoDialAllowed: true,
            active: true,
          },
        }),
      ).toMatchObject({
        phoneType: "LANDLINE",
        autoDialAllowed: false,
        active: true,
      });
    });

    it("customer-entry 新建企业客户时传播同 USCC alias 的永久 block", async () => {
      const enterprise = await createEnterpriseArchive();
      const alias = await createDirectClient({});
      await prisma.client.update({
        where: { id: alias.id },
        data: {
          idType: null,
          idNumberBlind: enterprise.clientBlind,
        },
      });
      const aliasKey = companyKeyFromClientId(alias.id);
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: aliasKey,
          type: "PERMANENT",
          reason: "COMPLAINT",
          sourceType: "Complaint",
          sourceId: `alias-complaint-${suffix()}`,
        },
      });

      const created = await createSalesCustomerWithLead({
        kind: "ENTERPRISE",
        enterpriseArchiveId: enterprise.id,
        contactName: "别名企业联系人",
        contactPhone: "13800007111",
        operationId: randomUUID(),
        lead: {
          title: "别名企业新建机会",
        },
      });

      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey: companyKeyFromClientId(created.clientId),
        }),
      ).toBe(true);
      expect(
        await prisma.crmPhoneNumber.findFirst({
          where: {
            clientId: created.clientId,
            normalizedPhone: "13800007111",
          },
          select: { active: true },
        }),
      ).toEqual({ active: true });
    });

    it("客户合并迁移联系人后刷新保留和停用客户的号码库存", async () => {
      const keep = await createClient({
        name: `合并保留客户${suffix()}`,
        type: "COMPANY",
        phone: "13800007401",
        cooperationStatus: "POTENTIAL",
        tags: [],
        contacts: [],
      });
      const merged = await createClient({
        name: `合并停用客户${suffix()}`,
        type: "COMPANY",
        phone: "13800007402",
        cooperationStatus: "POTENTIAL",
        tags: [],
        contacts: [
          {
            name: "迁移联系人",
            phone: "13900007403",
            isPrimary: true,
          },
        ],
      });
      const mergedCompanyKey = companyKeyFromClientId(merged.id);
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: mergedCompanyKey,
          type: "PERMANENT",
          reason: "COMPLAINT",
          sourceType: "SalesLead",
          sourceId: `legacy-${suffix()}`,
        },
      });
      await prisma.intake.create({
        data: {
          title: `合并前收案${suffix()}`,
          clientId: merged.id,
          createdById: auth.userId,
          ownerUserId: auth.userId,
          status: "INTAKE",
        },
      });
      await prisma.salesLead.create({
        data: {
          clientId: merged.id,
          title: `合并前成交机会${suffix()}`,
          createdById: auth.userId,
          ownerId: auth.userId,
          contactPhone: "13500007404",
          stage: "CONVERTED",
          poolStatus: "CLOSED",
          closedAt: new Date(),
        },
      });

      await mergeClients({
        keepId: keep.id,
        mergeId: merged.id,
        basis: "集成测试确认同一主体",
      });

      const keptRows = await prisma.crmPhoneNumber.findMany({
        where: { clientId: keep.id },
        select: {
          normalizedPhone: true,
          active: true,
          autoDialAllowed: true,
        },
      });
      expect(
        keptRows.find(
          (row) => row.normalizedPhone === "13900007403",
        ),
      ).toMatchObject({
        active: true,
        autoDialAllowed: true,
      });
      expect(
        await prisma.crmPhoneNumber.count({
          where: { clientId: merged.id, active: true },
        }),
      ).toBe(0);
      const keepCompanyKey = companyKeyFromClientId(keep.id);
      expect(
        await prisma.crmDialBlock.findUnique({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: keepCompanyKey,
              reason: "COMPLAINT",
            },
          },
          select: { type: true, clearedAt: true },
        }),
      ).toEqual({ type: "PERMANENT", clearedAt: null });
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: keepCompanyKey,
            reason: "DEAL_WON",
            type: "PERMANENT",
            clearedAt: null,
          },
        }),
      ).toBe(1);
      expect(
        await prisma.crmDialBlock.findUnique({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: mergedCompanyKey,
              reason: "COMPLAINT",
            },
          },
          select: { clearedAt: true },
        }),
      ).not.toEqual({ clearedAt: null });
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: keepCompanyKey,
            reason: "INTAKE_EXISTS",
            type: "PERMANENT",
            clearedAt: null,
          },
        }),
      ).toBe(1);
    });

    it("合并临时 block 时忽略过期源并保留更晚的到期时间", async () => {
      const blockExpiry = (offsetSeconds: number) =>
        new Date(Date.now() + offsetSeconds * 1_000);

      const laterSourceKeep = await createDirectClient({});
      const laterSourceMerged = await createDirectClient({});
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKeyFromClientId(laterSourceKeep.id),
          type: "TEMPORARY",
          reason: "WECHAT_ADDED",
          effectiveFrom: new Date(Date.now() - 1_000),
          expiresAt: blockExpiry(60),
        },
      });
      const laterSourceExpiry = blockExpiry(3_600);
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKeyFromClientId(laterSourceMerged.id),
          type: "TEMPORARY",
          reason: "WECHAT_ADDED",
          effectiveFrom: new Date(Date.now() - 2_000),
          expiresAt: laterSourceExpiry,
        },
      });
      await mergeClients({
        keepId: laterSourceKeep.id,
        mergeId: laterSourceMerged.id,
        basis: "临时 block 取更严格到期时间",
      });
      expect(
        await prisma.crmDialBlock.findUnique({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: companyKeyFromClientId(laterSourceKeep.id),
              reason: "WECHAT_ADDED",
            },
          },
          select: { expiresAt: true },
        }),
      ).toEqual({ expiresAt: laterSourceExpiry });

      const laterTargetKeep = await createDirectClient({});
      const laterTargetMerged = await createDirectClient({});
      const laterTargetExpiry = blockExpiry(7_200);
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKeyFromClientId(laterTargetKeep.id),
          type: "TEMPORARY",
          reason: "WECHAT_ADDED",
          effectiveFrom: new Date(Date.now() - 1_000),
          expiresAt: laterTargetExpiry,
        },
      });
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKeyFromClientId(laterTargetMerged.id),
          type: "TEMPORARY",
          reason: "WECHAT_ADDED",
          effectiveFrom: new Date(Date.now() - 2_000),
          expiresAt: blockExpiry(60),
        },
      });
      await mergeClients({
        keepId: laterTargetKeep.id,
        mergeId: laterTargetMerged.id,
        basis: "保留目标更长临时 block",
      });
      expect(
        await prisma.crmDialBlock.findUnique({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: companyKeyFromClientId(laterTargetKeep.id),
              reason: "WECHAT_ADDED",
            },
          },
          select: { expiresAt: true },
        }),
      ).toEqual({ expiresAt: laterTargetExpiry });

      const expiredKeep = await createDirectClient({});
      const expiredMerged = await createDirectClient({});
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKeyFromClientId(expiredMerged.id),
          type: "TEMPORARY",
          reason: "EXPLICIT_REFUSAL",
          effectiveFrom: new Date(Date.now() - 3_600_000),
          expiresAt: new Date(Date.now() - 1_000),
        },
      });
      await mergeClients({
        keepId: expiredKeep.id,
        mergeId: expiredMerged.id,
        basis: "过期临时 block 不迁移",
      });
      expect(
        await prisma.crmDialBlock.findUnique({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: companyKeyFromClientId(expiredKeep.id),
              reason: "EXPLICIT_REFUSAL",
            },
          },
          select: { id: true },
        }),
      ).toBeNull();
    });

    it(
      "较大客户关联集合的合并不会触发默认 5 秒事务超时",
      async () => {
        const keep = await createDirectClient({});
        const merged = await createDirectClient({});
        const matterIds = Array.from(
          { length: 600 },
          () => cuid(),
        );
        const marker = suffix();
        await prisma.matter.createMany({
          data: matterIds.map((id, index) => ({
            id,
            internalCode: `BULK-${marker}-${index}`,
            title: `批量合并案件${index}`,
            ownerId: auth.userId,
            primaryClientId: merged.id,
          })),
        });
        await prisma.matterClient.createMany({
          data: matterIds.map((matterId) => ({
            matterId,
            clientId: merged.id,
            isPrimary: true,
          })),
        });

        const functionName = `crm_dialer_slow_merge_${marker}`;
        const triggerName = `${functionName}_trigger`;
        await prisma.$executeRawUnsafe(`
          CREATE OR REPLACE FUNCTION "${functionName}"()
          RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            PERFORM pg_sleep(0.02);
            RETURN NEW;
          END;
          $$
        `);
        await prisma.$executeRawUnsafe(`
          CREATE TRIGGER "${triggerName}"
          BEFORE UPDATE ON "MatterClient"
          FOR EACH ROW
          EXECUTE FUNCTION "${functionName}"()
        `);
        try {
          await mergeClients({
            keepId: keep.id,
            mergeId: merged.id,
            basis: "大批量客户关联合并",
          });
        } finally {
          await prisma.$executeRawUnsafe(
            `DROP TRIGGER IF EXISTS "${triggerName}" ON "MatterClient"`,
          );
          await prisma.$executeRawUnsafe(
            `DROP FUNCTION IF EXISTS "${functionName}"()`,
          );
        }

        expect(
          await prisma.matterClient.count({
            where: {
              clientId: keep.id,
              matterId: { in: matterIds },
            },
          }),
        ).toBe(matterIds.length);
        expect(
          await prisma.matterClient.count({
            where: {
              clientId: merged.id,
              matterId: { in: matterIds },
            },
          }),
        ).toBe(0);
      },
      60_000,
    );

    it("reconcile 先提交永久 block，再允许写入 inventory", async () => {
      const client = await createDirectClient({
        phone: "13800007551",
      });
      await prisma.intake.create({
        data: {
          title: `补正前收案${suffix()}`,
          clientId: client.id,
          contactPhone: "13900007552",
          createdById: auth.userId,
          ownerUserId: auth.userId,
          status: "NEEDS_REVISION",
        },
      });
      const companyKey = companyKeyFromClientId(client.id);
      const marker = suffix();
      const functionName = `crm_dialer_require_block_${marker}`;
      const triggerName = `${functionName}_trigger`;
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "${functionName}"()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1
            FROM "CrmDialBlock"
            WHERE "scope" = 'COMPANY'
              AND "scopeKey" = '${companyKey}'
              AND "reason" = 'INTAKE_EXISTS'
              AND "clearedAt" IS NULL
          ) THEN
            RAISE EXCEPTION 'inventory opened before permanent block';
          END IF;
          RETURN NEW;
        END;
        $$
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER "${triggerName}"
        BEFORE INSERT ON "CrmPhoneNumber"
        FOR EACH ROW
        EXECUTE FUNCTION "${functionName}"()
      `);
      try {
        await prisma.$transaction((tx) =>
          reconcileClientDialState(tx, {
            clientId: client.id,
            createdById: auth.userId,
          }),
        );
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS "${triggerName}" ON "CrmPhoneNumber"`,
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS "${functionName}"()`,
        );
      }

      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKey,
            reason: "INTAKE_EXISTS",
            clearedAt: null,
          },
        }),
      ).toBe(1);
      expect(
        await prisma.crmPhoneNumber.count({
          where: { clientId: client.id, active: true },
        }),
      ).toBeGreaterThan(0);
    });

    it("同来源的 cleared 永久 block 在 reconcile 和 backfill 中保持 cleared", async () => {
      const admin = await createUser();
      const client = await createDirectClient({});
      await prisma.intake.create({
        data: {
          title: `保持解除收案${suffix()}`,
          clientId: client.id,
          contactPhone: "13600007571",
          createdById: auth.userId,
          ownerUserId: auth.userId,
          status: "NEEDS_REVISION",
        },
        select: { id: true },
      });
      await prisma.$transaction((tx) =>
        reconcileClientDialState(tx, {
          clientId: client.id,
          createdById: auth.userId,
        }),
      );
      const block = await prisma.crmDialBlock.findUniqueOrThrow({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(client.id),
            reason: "INTAKE_EXISTS",
          },
        },
        select: { id: true },
      });
      await repairPermanentDialBlock(prisma, {
        blockId: block.id,
        actorId: admin.id,
        reason: "同来源重跑保持解除",
      });
      await prisma.$transaction((tx) =>
        reconcileClientDialState(tx, {
          clientId: client.id,
          createdById: auth.userId,
        }),
      );
      expect(
        (
          await prisma.crmDialBlock.findUniqueOrThrow({
            where: { id: block.id },
            select: { clearedAt: true, sourceId: true },
          })
        ).clearedAt,
      ).not.toBeNull();

      const backfillClient = await createDirectClient({});
      await prisma.intake.create({
        data: {
          title: `保持解除回填收案${suffix()}`,
          clientId: backfillClient.id,
          contactPhone: "13600007572",
          createdById: auth.userId,
          ownerUserId: auth.userId,
          status: "INTAKE",
        },
      });
      await backfillPermanentDialBlocks(prisma, {
        dryRun: false,
        batchSize: 100,
        actorId: admin.id,
      });
      const backfillBlock = await prisma.crmDialBlock.findUniqueOrThrow({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(backfillClient.id),
            reason: "INTAKE_EXISTS",
          },
        },
        select: { id: true },
      });
      await repairPermanentDialBlock(prisma, {
        blockId: backfillBlock.id,
        actorId: admin.id,
        reason: "回填同来源保持解除",
      });
      await backfillPermanentDialBlocks(prisma, {
        dryRun: false,
        batchSize: 100,
        actorId: admin.id,
      });
      expect(
        (
          await prisma.crmDialBlock.findUniqueOrThrow({
            where: { id: backfillBlock.id },
            select: { clearedAt: true, sourceId: true },
          })
        ).clearedAt,
      ).not.toBeNull();
    }, 30_000);

    it("库存同步等待客户行锁，并发新增联系人不会互相停用", async () => {
      const client = await createDirectClient({
        phone: "13800007501",
      });
      await syncPhoneInventoryForClient(prisma, client.id);

      let markLocked: () => void = () => undefined;
      let releaseLock: () => void = () => undefined;
      const lockAcquired = new Promise<void>((resolve) => {
        markLocked = resolve;
      });
      const holdLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const holder = prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "Client" WHERE "id" = $1 FOR UPDATE',
          client.id,
        );
        markLocked();
        await holdLock;
      });

      await lockAcquired;
      let syncSettled = false;
      const waitingSync = prisma
        .$transaction((tx) =>
          syncPhoneInventoryForClient(tx, client.id),
        )
        .then(() => {
          syncSettled = true;
        });
      await sleep(150);
      expect(syncSettled).toBe(false);
      releaseLock();
      await Promise.all([holder, waitingSync]);

      await Promise.all([
        addContact(client.id, {
          name: "并发联系人甲",
          phone: "13900007502",
          isPrimary: false,
        }),
        addContact(client.id, {
          name: "并发联系人乙",
          phone: "13600007503",
          isPrimary: false,
        }),
      ]);

      const activePhones = await prisma.crmPhoneNumber.findMany({
        where: { clientId: client.id, active: true },
        select: { normalizedPhone: true },
      });
      expect(
        activePhones.map((row) => row.normalizedPhone).sort(),
      ).toEqual(
        ["13600007503", "13800007501", "13900007502"].sort(),
      );
    });

    it("deleteContact 与客户合并并发时按最新 clientId 清理库存", async () => {
      const keep = await createDirectClient({});
      const merged = await createDirectClient({});
      const phone = "13700007504";
      const contact = await prisma.contact.create({
        data: {
          clientId: merged.id,
          name: "并发合并联系人",
          phone,
        },
        select: { id: true },
      });
      await syncPhoneInventoryForClient(prisma, merged.id);

      let markLocked: () => void = () => undefined;
      let releaseLock: () => void = () => undefined;
      const lockAcquired = new Promise<void>((resolve) => {
        markLocked = resolve;
      });
      const holdLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const contactHolder = prisma.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(
          'SELECT "id" FROM "Contact" WHERE "id" = $1 FOR UPDATE',
          contact.id,
        );
        markLocked();
        await holdLock;
      });
      await lockAcquired;

      const mergePromise = mergeClients({
        keepId: keep.id,
        mergeId: merged.id,
        basis: "联系人删除与客户合并并发",
      });
      await sleep(100);
      const deletePromise = deleteContact(contact.id);
      releaseLock();

      const [holderResult, mergeResult, deleteResult] =
        await Promise.allSettled([
          contactHolder,
          mergePromise,
          deletePromise,
        ]);
      expect(holderResult.status).toBe("fulfilled");
      expect(mergeResult.status).toBe("fulfilled");
      if (deleteResult.status === "rejected") {
        throw deleteResult.reason;
      }
      expect(
        await prisma.crmPhoneNumber.count({
          where: {
            normalizedPhone: phone,
            active: true,
          },
        }),
      ).toBe(0);
    });

    it("reconcile 与 matter 路径交叉并发不产生 40P01", async () => {
      const client = await createDirectClient({
        phone: "13800007561",
      });
      const matter = await prisma.matter.create({
        data: {
          internalCode: `LOCK-MATTER-${suffix()}`,
          title: `交叉锁顺序案件${suffix()}`,
          primaryClientId: client.id,
          ownerId: auth.userId,
          clientLinks: {
            create: {
              clientId: client.id,
              isPrimary: true,
            },
          },
          parties: {
            create: {
              role: "CLIENT_PARTY",
              name: client.name,
              phone: "13900007562",
              partyType: "COMPANY",
            },
          },
        },
        select: { id: true },
      });

      const results = await Promise.allSettled([
        prisma.$transaction(
          (tx) =>
            reconcileClientDialState(tx, {
              clientId: client.id,
              createdById: auth.userId,
            }),
          { timeout: 20_000 },
        ),
        prisma.$transaction(
          async (tx) => {
            await syncPermanentDialBlocksForMatter(tx, {
              matterId: matter.id,
              createdById: auth.userId,
            });
            await syncPhoneInventoryForClient(tx, client.id);
          },
          { timeout: 20_000 },
        ),
      ]);

      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(client.id),
            reason: {
              in: ["INTAKE_EXISTS", "CASE_EXISTS"],
            },
            type: "PERMANENT",
            clearedAt: null,
          },
        }),
      ).toBe(1);
    });

    it("先永久 block 后补改 USCC，新 alias 客户仍被阻塞", async () => {
      const primary = await createDirectClient({});
      const uscc = `91440300MA5${suffix().toUpperCase()}`.slice(0, 18);
      const sealed = sealIdNumber(uscc);
      await prisma.client.update({
        where: { id: primary.id },
        data: {
          idType: "USCC",
          idNumber: sealed.idNumber,
          idNumberBlind: sealed.idNumberBlind,
        },
      });
      const alias = await createDirectClient({});
      const old = sealIdNumber(
        `91440300OL${suffix().toUpperCase()}`.slice(0, 18),
      );
      await prisma.client.update({
        where: { id: alias.id },
        data: {
          idType: null,
          idNumber: old.idNumber,
          idNumberBlind: old.idNumberBlind,
        },
      });

      await syncPermanentDialBlocks(prisma, {
        clientIds: [primary.id],
        reason: "COMPLAINT",
        sourceType: "Complaint",
        sourceId: `complaint-${suffix()}`,
        createdById: auth.userId,
      });
      await prisma.client.update({
        where: { id: alias.id },
        data: {
          idType: null,
          idNumber: sealed.idNumber,
          idNumberBlind: sealed.idNumberBlind,
        },
      });
      await prisma.$transaction((tx) =>
        reconcileClientDialState(tx, {
          clientId: alias.id,
          createdById: auth.userId,
        }),
      );

      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey: companyKeyFromClientId(alias.id),
        }),
      ).toBe(true);
    });

    it("101 客户回填中途失败后保留已提交库存，修复触发器后可续跑", async () => {
      const prefix = `cbackfill${suffix()}`;
      const ids = Array.from(
        { length: 101 },
        (_, index) => `${prefix}${String(index).padStart(3, "0")}`,
      );
      await prisma.client.createMany({
        data: ids.map((id, index) => ({
          id,
          name: `回填批次客户${index}`,
          type: "COMPANY",
          phone: `138${String(index).padStart(8, "0")}`,
          cooperationStatus: "POTENTIAL",
        })),
      });

      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "crm_dialer_fail_inventory"()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          IF NEW."phoneLast4" = '0099' THEN
            RAISE EXCEPTION 'synthetic inventory failure';
          END IF;
          RETURN NEW;
        END;
        $$
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER "crm_dialer_fail_inventory_trigger"
        BEFORE INSERT ON "CrmPhoneNumber"
        FOR EACH ROW
        EXECUTE FUNCTION "crm_dialer_fail_inventory"()
      `);

      try {
        await expect(
          backfillCrmPhoneInventory(prisma, {
            dryRun: false,
            batchSize: 100,
          }),
        ).rejects.toThrow("synthetic inventory failure");
      } finally {
        await prisma.$executeRawUnsafe(
          'DROP TRIGGER IF EXISTS "crm_dialer_fail_inventory_trigger" ON "CrmPhoneNumber"',
        );
        await prisma.$executeRawUnsafe(
          'DROP FUNCTION IF EXISTS "crm_dialer_fail_inventory"()',
        );
      }

      const afterFailure = await prisma.crmPhoneNumber.count({
        where: { clientId: { in: ids } },
      });
      expect(afterFailure).toBeGreaterThan(0);
      expect(afterFailure).toBeLessThan(ids.length);

      await backfillCrmPhoneInventory(prisma, {
        dryRun: false,
        batchSize: 100,
      });
      expect(
        await prisma.crmPhoneNumber.count({
          where: { clientId: { in: ids } },
        }),
      ).toBe(ids.length);
    });

    it("直接建案在事务内同步 CASE_EXISTS 永久 block", async () => {
      const client = await createDirectClient({
        phone: "13800007201",
      });
      const result = await createMatter({
        title: `直接建案${suffix()}`,
        category: "CIVIL_COMMERCIAL",
        clientIds: [client.id],
        parties: [],
        firstProcedure: {
          type: "FIRST_INSTANCE",
        },
      });

      expect(result.ok).toBe(true);
      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey: companyKeyFromClientId(client.id),
        }),
      ).toBe(true);
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(client.id),
            reason: "CASE_EXISTS",
            type: "PERMANENT",
          },
        }),
      ).toBe(1);
    });

    it("批量导入建案提交前同步 CASE_EXISTS 永久 block", async () => {
      const marker = suffix();
      const result = await commitMatterImportAction({
        rows: [
          {
            rowNo: 2,
            raw: {
              clientName: `导入建案客户${marker}`,
              clientIdNumber: `91440300${marker.toUpperCase()}A`,
              clientType: "企业",
              clientPhone: "13800007301",
              opposingName: `导入相对方${marker}`,
              opposingIdNumber: `440300${marker.toUpperCase()}B`,
              opposingType: "个人",
              category: matterCategoryLabel.CIVIL_COMMERCIAL,
              status: matterStatusLabel.IN_PROGRESS,
            },
          },
        ],
      });
      expect(result.failed).toEqual([]);
      expect(result.succeeded).toHaveLength(1);
      const matter = await prisma.matter.findUniqueOrThrow({
        where: {
          internalCode: result.succeeded[0]!.internalCode,
        },
        select: { primaryClientId: true },
      });
      expect(matter.primaryClientId).not.toBeNull();
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(
              matter.primaryClientId!,
            ),
            reason: "CASE_EXISTS",
            type: "PERMANENT",
          },
        }),
      ).toBe(1);
    });
  },
);
