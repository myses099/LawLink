// @vitest-environment node
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import {
  backfillPermanentDialBlocks,
  hasActivePermanentDialBlock,
  repairPermanentDialBlock,
  syncPermanentDialBlocks,
  syncPermanentDialBlocksForIntake,
  syncPermanentDialBlocksForMatter,
  syncPermanentDialBlocksForSalesLeadWon,
} from "@/server/crm/dialer/blocks";
import {
  hasFuzzyCompanyDialConflict,
} from "@/server/crm/dialer/company-conflicts";
import {
  backfillCrmPhoneInventory,
  syncPhoneInventoryForClient,
} from "@/server/crm/dialer/phone-inventory";
import {
  runCrmDialBackfillOrdered,
} from "@/server/crm/dialer/backfill";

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
const execFileAsync = promisify(execFile);

function suffix() {
  return randomBytes(5).toString("hex");
}

async function createUser(input: {
  systemRole?: "NONE" | "SUPER_ADMIN";
}) {
  const marker = suffix();
  return prisma.user.create({
    data: {
      name: `外呼测试用户${marker}`,
      email: `dialer-${marker}@test.invalid`,
      passwordHash: "synthetic-test-password",
      role: "CLIENT_ADVISOR",
      systemRole: input.systemRole ?? "NONE",
      active: true,
    },
    select: { id: true },
  });
}

async function createClient(input: {
  label: string;
  name?: string;
  phone?: string | null;
  idNumberBlind?: string | null;
  idType?: "USCC" | null;
  deletedAt?: Date | null;
}) {
  return prisma.client.create({
    data: {
      name: input.name ?? `${input.label}-${suffix()}`,
      type: "COMPANY",
      idType: input.idType === null ? null : (input.idType ?? "USCC"),
      idNumberBlind: input.idNumberBlind ?? `blind-${suffix()}`,
      phone: input.phone ?? null,
      deletedAt: input.deletedAt ?? null,
    },
    select: { id: true, name: true },
  });
}

async function createContact(input: {
  clientId: string;
  phone: string;
  isPrimary?: boolean;
}) {
  return prisma.contact.create({
    data: {
      clientId: input.clientId,
      name: `联系人-${suffix()}`,
      phone: input.phone,
      isPrimary: input.isPrimary ?? false,
    },
    select: { id: true },
  });
}

async function createLead(input: {
  clientId: string;
  createdById: string;
  contactPhone: string;
  stage?: "NEW" | "CONVERTED";
}) {
  return prisma.salesLead.create({
    data: {
      clientId: input.clientId,
      title: `销售机会-${suffix()}`,
      createdById: input.createdById,
      ownerId: input.createdById,
      contactPhone: input.contactPhone,
      stage: input.stage ?? "NEW",
      poolStatus: input.stage === "CONVERTED" ? "CLOSED" : "OWNED",
      closedAt:
        input.stage === "CONVERTED" ? new Date() : null,
    },
    select: { id: true },
  });
}

beforeAll(async () => {
  if (postgresConfig.mode !== "run") return;
  process.env.STORAGE_ENCRYPTION_KEY =
    Buffer.alloc(32, 29).toString("base64");
  prisma = new PrismaClient({
    datasources: { db: { url: postgresConfig.url } },
  });
  const [schema] = await prisma.$queryRawUnsafe<
    Array<{ schema: string }>
  >('SELECT current_schema() AS "schema"');
  expect(schema?.schema).toBe(postgresConfig.schema);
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
  describe("CRM 外呼 PostgreSQL 测试环境守卫", () => {
    it("CI 专用测试数据库配置有效", () => {
      throw new Error(postgresConfig.reason);
    });
  });
}

describe.skipIf(postgresConfig.mode !== "run")(
  "CRM 外呼号码库存与永久禁呼 PostgreSQL 集成",
  () => {
    it("从三个业务来源同步手机库存，座机只保留库存", async () => {
      const actor = await createUser({});
      const client = await createClient({
        label: "号码库存企业",
        phone: "13800001001",
      });
      await createContact({
        clientId: client.id,
        phone: "0571-88886666",
        isPrimary: true,
      });
      await createLead({
        clientId: client.id,
        createdById: actor.id,
        contactPhone: "13900001002",
      });

      await syncPhoneInventoryForClient(prisma, client.id);
      const inventoryUpdatedAtBefore = new Map(
        (
          await prisma.crmPhoneNumber.findMany({
            where: { clientId: client.id },
            select: { phoneKey: true, updatedAt: true },
          })
        ).map((row) => [row.phoneKey, row.updatedAt.getTime()]),
      );
      const repeatedInventory = await syncPhoneInventoryForClient(
        prisma,
        client.id,
      );
      expect(repeatedInventory).toMatchObject({
        created: 0,
        updated: 0,
        deactivated: 0,
      });
      expect(
        new Map(
          (
            await prisma.crmPhoneNumber.findMany({
              where: { clientId: client.id },
              select: { phoneKey: true, updatedAt: true },
            })
          ).map((row) => [
            row.phoneKey,
            row.updatedAt.getTime(),
          ]),
        ),
      ).toEqual(inventoryUpdatedAtBefore);
      const rows = await prisma.crmPhoneNumber.findMany({
        where: { clientId: client.id },
        orderBy: { normalizedPhone: "asc" },
      });

      expect(rows).toHaveLength(3);
      expect(
        rows.find((row) => row.phoneType === "MOBILE"),
      ).toMatchObject({ autoDialAllowed: true, active: true });
      expect(
        rows.find((row) => row.phoneType === "LANDLINE"),
      ).toMatchObject({
        autoDialAllowed: false,
        active: true,
      });
    });

    it("收案同步公司别名键和精确手机号，模糊同名不永久禁呼", async () => {
      const actor = await createUser({});
      const sharedUsccBlind = `uscc-${suffix()}`;
      const source = await createClient({
        label: "信用代码主档案",
        phone: "13800002001",
        idNumberBlind: sharedUsccBlind,
      });
      const alias = await createClient({
        label: "信用代码别名档案",
        phone: "13800002002",
        idNumberBlind: sharedUsccBlind,
        idType: null,
      });
      const sameName = await createClient({
        label: source.name,
        phone: "13800002003",
        idNumberBlind: `other-${suffix()}`,
      });
      const crossCompanyPhone = "13900002004";
      await createContact({
        clientId: alias.id,
        phone: crossCompanyPhone,
      });
      await createContact({
        clientId: sameName.id,
        phone: crossCompanyPhone,
      });

      const intake = await prisma.intake.create({
        data: {
          title: `永久禁呼收案-${suffix()}`,
          clientId: source.id,
          contactPhone: "13700002005",
          createdById: actor.id,
          ownerUserId: actor.id,
          status: "INTAKE",
        },
        select: { id: true },
      });

      await prisma.$transaction((tx) =>
        syncPermanentDialBlocksForIntake(tx, {
          intakeId: intake.id,
          createdById: actor.id,
        }),
      );

      for (const target of [source, alias]) {
        expect(
          await hasActivePermanentDialBlock(prisma, {
            companyKey: companyKeyFromClientId(target.id),
          }),
        ).toBe(true);
      }
      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey: companyKeyFromClientId(sameName.id),
        }),
      ).toBe(false);

      const crossPhoneKey = deriveDialPhoneKey(crossCompanyPhone);
      expect(crossPhoneKey).not.toBeNull();
      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey: companyKeyFromClientId(sameName.id),
          phoneKey: crossPhoneKey!,
        }),
      ).toBe(true);

      const sourceCompanyKey = companyKeyFromClientId(source.id);
      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey: sourceCompanyKey,
          phoneKey: deriveDialPhoneKey("13600009999")!,
        }),
      ).toBe(true);
    });

    it("归一企业名相同但确定主体不同时只返回停呼冲突", async () => {
      const sharedUsccBlind = `uscc-fuzzy-${suffix()}`;
      const source = await createClient({
        label: "模糊名称源",
        name: "广东星河科技（深圳）有限公司",
        idNumberBlind: sharedUsccBlind,
        phone: "13800002501",
      });
      const differentSubject = await createClient({
        label: "不同主体",
        name: "广东星河科技有限公司",
        idNumberBlind: `other-fuzzy-${suffix()}`,
        phone: "13800002502",
      });
      const sameSubjectAlias = await createClient({
        label: "同主体别名",
        name: "广东星河科技有限公司",
        idNumberBlind: sharedUsccBlind,
        idType: null,
        phone: "13800002503",
      });

      await expect(
        hasFuzzyCompanyDialConflict(source.id, prisma),
      ).resolves.toBe(true);
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: {
              in: [
                companyKeyFromClientId(source.id),
                companyKeyFromClientId(differentSubject.id),
                companyKeyFromClientId(sameSubjectAlias.id),
              ],
            },
          },
        }),
      ).toBe(0);

      await prisma.client.update({
        where: { id: differentSubject.id },
        data: {
          idType: null,
          idNumberBlind: sharedUsccBlind,
        },
      });
      await expect(
        hasFuzzyCompanyDialConflict(source.id, prisma),
      ).resolves.toBe(false);
    });

    it("USCC alias 查询使用 idNumberBlind 前导复合索引", async () => {
      const plan = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          'SET LOCAL enable_seqscan = off',
        );
        return tx.$queryRawUnsafe<Array<Record<string, unknown>>>(
          `EXPLAIN (FORMAT JSON)
           SELECT "id"
           FROM "Client"
           WHERE "idNumberBlind" = 'index-plan-test'
             AND "type" IN ('COMPANY', 'ORGANIZATION')`,
        );
      });
      expect(JSON.stringify(plan)).toContain(
        "Client_idNumberBlind_type_idx",
      );
    });

    it("案件和成交入口创建永久公司 block，重复同步保持幂等", async () => {
      const actor = await createUser({});
      const matterClient = await createClient({
        label: "正式案件企业",
        phone: "13800003001",
      });
      const wonClient = await createClient({
        label: "成交企业",
        phone: "13800003002",
      });
      const matter = await prisma.matter.create({
        data: {
          internalCode: `MATTER-${suffix()}`,
          title: `正式案件-${suffix()}`,
          primaryClientId: matterClient.id,
          ownerId: actor.id,
          clientLinks: {
            create: {
              clientId: matterClient.id,
              isPrimary: true,
            },
          },
          parties: {
            create: {
              role: "CLIENT_PARTY",
              name: matterClient.name,
              phone: "13600003003",
              partyType: "COMPANY",
              enterpriseSocialCode: null,
            },
          },
        },
        select: { id: true },
      });
      const wonLead = await createLead({
        clientId: wonClient.id,
        createdById: actor.id,
        contactPhone: "13500003004",
        stage: "CONVERTED",
      });

      await prisma.$transaction(async (tx) => {
        await syncPermanentDialBlocksForMatter(tx, {
          matterId: matter.id,
          createdById: actor.id,
        });
        await syncPermanentDialBlocksForMatter(tx, {
          matterId: matter.id,
          createdById: actor.id,
        });
        await syncPermanentDialBlocksForSalesLeadWon(tx, {
          salesLeadId: wonLead.id,
          createdById: actor.id,
        });
        await syncPermanentDialBlocksForSalesLeadWon(tx, {
          salesLeadId: wonLead.id,
          createdById: actor.id,
        });
      });
      const matterBlockBeforeRepeat =
        await prisma.crmDialBlock.findUniqueOrThrow({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: companyKeyFromClientId(matterClient.id),
              reason: "CASE_EXISTS",
            },
          },
          select: {
            sourceId: true,
            updatedAt: true,
          },
        });
      const repeatedMatter = await syncPermanentDialBlocksForMatter(
        prisma,
        {
          matterId: matter.id,
          createdById: actor.id,
        },
      );
      expect(repeatedMatter).toMatchObject({
        created: 0,
        updated: 0,
        upgraded: 0,
        revived: 0,
      });
      expect(
        await prisma.crmDialBlock.findUniqueOrThrow({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: companyKeyFromClientId(matterClient.id),
              reason: "CASE_EXISTS",
            },
          },
          select: {
            sourceId: true,
            updatedAt: true,
          },
        }),
      ).toEqual(matterBlockBeforeRepeat);

      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(matterClient.id),
            reason: "CASE_EXISTS",
            type: "PERMANENT",
          },
        }),
      ).toBe(1);
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(wonClient.id),
            reason: "DEAL_WON",
            type: "PERMANENT",
          },
        }),
      ).toBe(1);
    });

    it("永久 block 会覆盖同原因临时 block", async () => {
      const actor = await createUser({});
      const client = await createClient({
        label: "临时升级企业",
        phone: "13800004001",
      });
      const companyKey = companyKeyFromClientId(client.id);
      const lead = await createLead({
        clientId: client.id,
        createdById: actor.id,
        contactPhone: "13700004002",
        stage: "CONVERTED",
      });
      await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKey,
          type: "TEMPORARY",
          reason: "DEAL_WON",
          effectiveFrom: new Date(Date.now() - 1_000),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });

      await syncPermanentDialBlocksForSalesLeadWon(prisma, {
        salesLeadId: lead.id,
        createdById: actor.id,
      });

      expect(
        await prisma.crmDialBlock.findUnique({
          where: {
            scope_scopeKey_reason: {
              scope: "COMPANY",
              scopeKey: companyKey,
              reason: "DEAL_WON",
            },
          },
          select: { type: true, expiresAt: true },
        }),
      ).toEqual({ type: "PERMANENT", expiresAt: null });
      expect(
        await hasActivePermanentDialBlock(prisma, {
          companyKey,
        }),
      ).toBe(true);
    });

    it("cleared 永久 block 会被新事件 revive 并更新真实来源", async () => {
      const firstActor = await createUser({
        systemRole: "SUPER_ADMIN",
      });
      const secondActor = await createUser({
        systemRole: "SUPER_ADMIN",
      });
      const client = await createClient({
        label: "复活禁呼企业",
      });
      const companyKey = companyKeyFromClientId(client.id);

      const first = await syncPermanentDialBlocks(prisma, {
        clientIds: [client.id],
        reason: "INTAKE_EXISTS",
        sourceType: "Intake",
        sourceId: "intake-first",
        createdById: firstActor.id,
      });
      expect(first).toMatchObject({
        created: 1,
        updated: 0,
        upgraded: 0,
        revived: 0,
      });
      const block = await prisma.crmDialBlock.findUniqueOrThrow({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey: companyKey,
            reason: "INTAKE_EXISTS",
          },
        },
        select: {
          id: true,
          effectiveFrom: true,
          updatedAt: true,
        },
      });
      await repairPermanentDialBlock(prisma, {
        blockId: block.id,
        actorId: firstActor.id,
        reason: "误判纠正",
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const sameSource = await syncPermanentDialBlocks(prisma, {
        clientIds: [client.id],
        reason: "INTAKE_EXISTS",
        sourceType: "Intake",
        sourceId: "intake-first",
        createdById: firstActor.id,
      });
      expect(sameSource).toMatchObject({
        created: 0,
        updated: 0,
        upgraded: 0,
        revived: 0,
      });
      expect(
        await prisma.crmDialBlock.findUniqueOrThrow({
          where: { id: block.id },
          select: { clearedAt: true, sourceId: true },
        }),
      ).toMatchObject({
        sourceId: "intake-first",
      });
      expect(
        (
          await prisma.crmDialBlock.findUniqueOrThrow({
            where: { id: block.id },
            select: { clearedAt: true },
          })
        ).clearedAt,
      ).not.toBeNull();

      const revived = await syncPermanentDialBlocks(prisma, {
        clientIds: [client.id],
        reason: "INTAKE_EXISTS",
        sourceType: "Intake",
        sourceId: "intake-reopened",
        createdById: secondActor.id,
      });
      expect(revived).toMatchObject({
        created: 0,
        updated: 1,
        upgraded: 0,
        revived: 1,
      });
      const afterRevive =
        await prisma.crmDialBlock.findUniqueOrThrow({
          where: { id: block.id },
          select: {
            clearedAt: true,
            clearedById: true,
            sourceType: true,
            sourceId: true,
            createdById: true,
            effectiveFrom: true,
            updatedAt: true,
          },
        });
      expect(afterRevive).toMatchObject({
        clearedAt: null,
        clearedById: null,
        sourceType: "Intake",
        sourceId: "intake-reopened",
        createdById: secondActor.id,
      });
      expect(afterRevive.effectiveFrom.getTime()).toBeGreaterThan(
        block.effectiveFrom.getTime(),
      );
      expect(afterRevive.updatedAt.getTime()).toBeGreaterThan(
        block.updatedAt.getTime(),
      );

      const updated = await syncPermanentDialBlocks(prisma, {
        clientIds: [client.id],
        reason: "INTAKE_EXISTS",
        sourceType: "Intake",
        sourceId: "intake-latest",
        createdById: firstActor.id,
      });
      expect(updated).toMatchObject({
        created: 0,
        updated: 1,
        upgraded: 0,
        revived: 0,
      });
      expect(
        await prisma.crmDialBlock.findUniqueOrThrow({
          where: { id: block.id },
          select: {
            sourceId: true,
            createdById: true,
          },
        }),
      ).toEqual({
        sourceId: "intake-latest",
        createdById: firstActor.id,
      });
    });

    it("只有在职超级管理员能纠正永久 block，并原子写审计", async () => {
      const sales = await createUser({});
      const admin = await createUser({ systemRole: "SUPER_ADMIN" });
      const client = await createClient({
        label: "纠正审计企业",
        phone: "13800005001",
      });
      const companyKey = companyKeyFromClientId(client.id);
      const block = await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKey,
          type: "PERMANENT",
          reason: "INTAKE_EXISTS",
          sourceType: "Intake",
          sourceId: `intake-${suffix()}`,
          createdById: admin.id,
        },
        select: { id: true },
      });

      await expect(
        repairPermanentDialBlock(prisma, {
          blockId: block.id,
          actorId: sales.id,
          reason: "普通销售误操作",
        }),
      ).rejects.toThrow("仅在职系统超级管理员");

      await repairPermanentDialBlock(prisma, {
        blockId: block.id,
        actorId: admin.id,
        reason: "已核实为错误匹配",
      });

      const repaired = await prisma.crmDialBlock.findUniqueOrThrow({
        where: { id: block.id },
        select: {
          clearedAt: true,
          clearedById: true,
          clearReason: true,
        },
      });
      expect(repaired.clearedAt).toBeInstanceOf(Date);
      expect(repaired.clearedById).toBe(admin.id);
      expect(repaired.clearReason).toBe("已核实为错误匹配");

      const audit = await prisma.auditLog.findFirst({
        where: {
          userId: admin.id,
          action: "CRM_DIAL_BLOCK_REPAIR",
          targetType: "CrmDialBlock",
          targetId: block.id,
        },
        select: { detail: true },
      });
      expect(audit).not.toBeNull();
      expect(JSON.stringify(audit?.detail)).not.toContain("13800005001");
    });

    it("并发纠正同一永久 block 时只有条件更新成功者写审计", async () => {
      const firstAdmin = await createUser({
        systemRole: "SUPER_ADMIN",
      });
      const secondAdmin = await createUser({
        systemRole: "SUPER_ADMIN",
      });
      const client = await createClient({
        label: "并发纠正企业",
      });
      const block = await prisma.crmDialBlock.create({
        data: {
          scope: "COMPANY",
          scopeKey: companyKeyFromClientId(client.id),
          type: "PERMANENT",
          reason: "INTAKE_EXISTS",
          effectiveFrom: new Date(Date.now() - 1_000),
          createdById: firstAdmin.id,
        },
        select: { id: true },
      });
      const marker = suffix();
      const functionName = `crm_dialer_slow_repair_${marker}`;
      const triggerName = `${functionName}_trigger`;
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION "${functionName}"()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          PERFORM pg_sleep(0.2);
          RETURN NEW;
        END;
        $$
      `);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER "${triggerName}"
        BEFORE UPDATE ON "CrmDialBlock"
        FOR EACH ROW
        EXECUTE FUNCTION "${functionName}"()
      `);
      let results;
      try {
        results = await Promise.allSettled([
          repairPermanentDialBlock(prisma, {
            blockId: block.id,
            actorId: firstAdmin.id,
            reason: "第一位管理员确认错误",
          }),
          repairPermanentDialBlock(prisma, {
            blockId: block.id,
            actorId: secondAdmin.id,
            reason: "第二位管理员确认错误",
          }),
        ]);
      } finally {
        await prisma.$executeRawUnsafe(
          `DROP TRIGGER IF EXISTS "${triggerName}" ON "CrmDialBlock"`,
        );
        await prisma.$executeRawUnsafe(
          `DROP FUNCTION IF EXISTS "${functionName}"()`,
        );
      }
      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      expect(
        results.filter((result) => result.status === "rejected"),
      ).toHaveLength(1);
      expect(
        await prisma.auditLog.count({
          where: {
            action: "CRM_DIAL_BLOCK_REPAIR",
            targetType: "CrmDialBlock",
            targetId: block.id,
          },
        }),
      ).toBe(1);
    });

    it("回填 dry-run 不写数据，apply 仅允许在职超级管理员分批提交", async () => {
      const sales = await createUser({});
      const admin = await createUser({ systemRole: "SUPER_ADMIN" });
      const client = await createClient({
        label: "回填保护企业",
        phone: "13800006001",
      });
      await prisma.intake.create({
        data: {
          title: `回填收案-${suffix()}`,
          clientId: client.id,
          contactPhone: "13700006002",
          createdById: admin.id,
          ownerUserId: admin.id,
          status: "INTAKE",
        },
      });

      const dryRun = await runCrmDialBackfillOrdered({
        backfillPermanentBlocks: () =>
          backfillPermanentDialBlocks(prisma, {
            dryRun: true,
            batchSize: 25,
          }),
        backfillInventory: () =>
          backfillCrmPhoneInventory(prisma, {
            dryRun: true,
            batchSize: 25,
          }),
      });
      const inventoryDryRun = dryRun.inventory;
      const blocksDryRun = dryRun.blocks;
      expect(inventoryDryRun.applied).toBe(false);
      expect(blocksDryRun.applied).toBe(false);
      expect(
        await prisma.crmPhoneNumber.count({
          where: { clientId: client.id },
        }),
      ).toBe(0);
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(client.id),
          },
        }),
      ).toBe(0);

      await expect(
        backfillPermanentDialBlocks(prisma, {
          dryRun: false,
          batchSize: 25,
          actorId: sales.id,
        }),
      ).rejects.toThrow("在职超级管理员");

      const applied = await runCrmDialBackfillOrdered({
        backfillPermanentBlocks: () =>
          backfillPermanentDialBlocks(prisma, {
            dryRun: false,
            batchSize: 25,
            actorId: admin.id,
          }),
        backfillInventory: () =>
          backfillCrmPhoneInventory(prisma, {
            dryRun: false,
            batchSize: 25,
          }),
      });
      const blocksApplied = applied.blocks;
      expect(blocksApplied.applied).toBe(true);
      expect(
        await prisma.crmPhoneNumber.count({
          where: { clientId: client.id },
        }),
      ).toBeGreaterThan(0);
      expect(
        await prisma.crmDialBlock.count({
          where: {
            scope: "COMPANY",
            scopeKey: companyKeyFromClientId(client.id),
            reason: "INTAKE_EXISTS",
            type: "PERMANENT",
          },
        }),
      ).toBe(1);
    });

    it("回填统计按唯一 block 数量而不是来源扫描次数", async () => {
      const before = await backfillPermanentDialBlocks(prisma, {
        dryRun: true,
        batchSize: 100,
      });
      const client = await createClient({
        label: "唯一 block 统计企业",
      });
      const actor = await createUser({});
      for (const index of [1, 2]) {
        await prisma.intake.create({
          data: {
            title: `唯一统计收案${index}-${suffix()}`,
            clientId: client.id,
            contactPhone: "13700006102",
            createdById: actor.id,
            ownerUserId: actor.id,
            status: "INTAKE",
          },
        });
      }
      const after = await backfillPermanentDialBlocks(prisma, {
        dryRun: true,
        batchSize: 100,
      });
      expect(
        after.companyBlocksPlanned - before.companyBlocksPlanned,
      ).toBe(1);
      expect(
        after.phoneBlocksPlanned - before.phoneBlocksPlanned,
      ).toBe(1);
    });

    it("回填脚本可连接隔离 schema 执行 dry-run 且只输出汇总", async () => {
      const result = await execFileAsync(
        process.execPath,
        [
          path.join(
            process.cwd(),
            "node_modules/tsx/dist/cli.mjs",
          ),
          "scripts/backfill-crm-dial-blocks.ts",
          "--dry-run",
          "--batch-size",
          "25",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            NODE_ENV: "test",
            CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION: "1",
          },
          windowsHide: true,
          timeout: 30_000,
        },
      );
      const output = JSON.parse(result.stdout) as {
        mode: string;
        inventory: { applied: boolean };
        blocks: { applied: boolean };
      };
      expect(output.mode).toBe("dry-run");
      expect(output.inventory.applied).toBe(false);
      expect(output.blocks.applied).toBe(false);
      expect(result.stdout).not.toMatch(/postgres(?:ql)?:\/\//i);
      expect(result.stdout).not.toMatch(/1380000\d{4}/);
    });
  },
);
