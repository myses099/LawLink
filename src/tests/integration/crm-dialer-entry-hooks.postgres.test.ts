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
import { hasActivePermanentDialBlock } from "@/server/crm/dialer/blocks";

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
  return prisma.enterpriseArchive.create({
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
