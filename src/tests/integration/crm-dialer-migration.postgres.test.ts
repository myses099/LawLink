// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import {
  ClientType,
  CrmPhoneRole,
  CrmPhoneType,
  PrismaClient,
} from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;

function databaseUrlFailure(value: string) {
  if (!value) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼迁移测试必须使用 PostgreSQL URL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼迁移测试只允许本地 PostgreSQL";
  }
  const schema = parsed.searchParams.get("schema") ?? "";
  if (!/^crm_dialer_test_[a-z0-9_]+$/.test(schema)) {
    return "外呼迁移测试必须使用 crm_dialer_test_ 前缀的隔离 schema";
  }
  if (productionMarker.test(schema)) {
    return "外呼迁移测试 schema 含生产标记";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) {
  throw new Error(configFailure);
}

const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");

type Fixtures = {
  users: { first: string; second: string };
  clients: { first: string; second: string };
  contacts: { first: string; second: string };
  leads: { first: string; second: string };
  devices: { first: string; second: string };
  sessions: { first: string; second: string; third: string };
  commands: {
    first: string;
    second: string;
    third: string;
    fourth: string;
  };
  phones: {
    first: string;
    second: string;
    third: string;
    fourth: string;
  };
  attempts: { first: string };
  phoneKeys: {
    first: string;
    second: string;
    third: string;
    fourth: string;
  };
  leases: { first: string; second: string };
  companyKeys: {
    first: string;
    second: string;
    third: string;
    fourth: string;
    unrelated: string;
  };
};

let prisma: PrismaClient;
let fixtures: Fixtures;

class ConstraintNotEnforcedError extends Error {}

async function copyRowWithOverrides(
  tableName: string,
  sourceId: string,
  overrides: Record<string, string>,
) {
  const sql = `
    WITH row_source AS (
      SELECT *
      FROM "${tableName}"
      WHERE "id" = $1
    )
    INSERT INTO "${tableName}"
    SELECT (
      jsonb_populate_record(
        NULL::"${tableName}",
        to_jsonb(row_source) || $2::jsonb
      )
    ).*
    FROM row_source
  `;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(sql, sourceId, JSON.stringify(overrides));
    throw new ConstraintNotEnforcedError(
      `${tableName} 接受了跨主体组合`,
    );
  });
}

async function expectDatabaseRejection(
  tableName: string,
  sourceId: string,
  overrides: Record<string, string>,
) {
  let rejection: unknown;
  try {
    await copyRowWithOverrides(tableName, sourceId, overrides);
  } catch (error) {
    if (!(error instanceof ConstraintNotEnforcedError)) {
      rejection = error;
    }
  }

  if (!rejection) {
    throw new Error(`${tableName} 接受了跨主体组合`);
  }
  assertDatabaseConstraintRejection(rejection, tableName);
}

function assertDatabaseConstraintRejection(
  rejection: unknown,
  label: string,
  expectedSqlState = "23503",
) {
  if (
    typeof rejection !== "object" ||
    rejection === null ||
    !("code" in rejection) ||
    rejection.code !== "P2010" ||
    !("message" in rejection) ||
    typeof rejection.message !== "string" ||
    !rejection.message.includes(
      `Code: \`${expectedSqlState}\``,
    )
  ) {
    const detail =
      typeof rejection === "object" &&
      rejection !== null &&
      "message" in rejection
        ? String(rejection.message)
        : String(rejection);
    throw new Error(
      `${label} 未以 SQLSTATE ${expectedSqlState} 拒绝：${detail}`,
    );
  }
}

async function expectDatabaseUpdateRejection(
  label: string,
  sql: string,
  values: unknown[],
  expectedSqlState = "23503",
) {
  let rejection: unknown;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(sql, ...values);
      throw new ConstraintNotEnforcedError(
        `${label} 接受了跨主体更新`,
      );
    });
  } catch (error) {
    if (!(error instanceof ConstraintNotEnforcedError)) {
      rejection = error;
    }
  }

  if (!rejection) {
    throw new Error(`${label} 接受了跨主体更新`);
  }
  assertDatabaseConstraintRejection(
    rejection,
    label,
    expectedSqlState,
  );
}

describe.skipIf(!configuredUrl)(
  "外呼迁移的跨主体数据库约束",
  () => {
    beforeAll(async () => {
      prisma = new PrismaClient({
        datasources: { db: { url: configuredUrl } },
      });

      const runId = randomUUID();
      const [firstUser, secondUser] = await Promise.all([
        prisma.user.create({
          data: {
            name: "外呼迁移测试甲",
            email: `dialer-migration-${runId}-a@example.invalid`,
            passwordHash: "TEST_ONLY",
          },
        }),
        prisma.user.create({
          data: {
            name: "外呼迁移测试乙",
            email: `dialer-migration-${runId}-b@example.invalid`,
            passwordHash: "TEST_ONLY",
          },
        }),
      ]);
      const [firstClient, secondClient] = await Promise.all([
        prisma.client.create({
          data: { name: "外呼测试企业甲", type: ClientType.COMPANY },
        }),
        prisma.client.create({
          data: { name: "外呼测试企业乙", type: ClientType.COMPANY },
        }),
      ]);
      const [firstContact, secondContact] = await Promise.all([
        prisma.contact.create({
          data: { clientId: firstClient.id, name: "联系人甲" },
        }),
        prisma.contact.create({
          data: { clientId: secondClient.id, name: "联系人乙" },
        }),
      ]);
      const [firstLead, secondLead] = await Promise.all([
        prisma.salesLead.create({
          data: {
            clientId: firstClient.id,
            title: "外呼机会甲",
            ownerId: firstUser.id,
            createdById: firstUser.id,
          },
        }),
        prisma.salesLead.create({
          data: {
            clientId: secondClient.id,
            title: "外呼机会乙",
            ownerId: secondUser.id,
            createdById: secondUser.id,
          },
        }),
      ]);
      const [firstDevice, secondDevice] = await Promise.all([
        prisma.crmDialDevice.create({
          data: {
            userId: firstUser.id,
            name: "测试设备甲",
            tokenHash: hash(`device-a-${runId}`),
          },
        }),
        prisma.crmDialDevice.create({
          data: {
            userId: secondUser.id,
            name: "测试设备乙",
            tokenHash: hash(`device-b-${runId}`),
          },
        }),
      ]);
      const [firstSession, secondSession, thirdSession] = await Promise.all([
        prisma.crmDialSession.create({
          data: {
            startedById: firstUser.id,
            deviceId: firstDevice.id,
          },
        }),
        prisma.crmDialSession.create({
          data: {
            startedById: secondUser.id,
            deviceId: secondDevice.id,
          },
        }),
        prisma.crmDialSession.create({
          data: {
            startedById: secondUser.id,
            deviceId: secondDevice.id,
          },
        }),
      ]);
      const companyKeys = {
        first: hash(`company-a-${runId}`),
        second: hash(`company-b-${runId}`),
        third: hash(`company-c-${runId}`),
        fourth: hash(`company-d-${runId}`),
        unrelated: hash(`company-unrelated-${runId}`),
      };
      const [firstPhone, secondPhone, thirdPhone, fourthPhone] =
        await Promise.all([
        prisma.crmPhoneNumber.create({
          data: {
            clientId: firstClient.id,
            contactId: firstContact.id,
            companyKey: companyKeys.first,
            phoneKey: hash(`phone-a-${runId}`),
            normalizedPhone: "13800000001",
            phoneLast4: "0001",
            phoneType: CrmPhoneType.MOBILE,
            role: CrmPhoneRole.CONTACT,
            source: "INTEGRATION_TEST",
          },
        }),
        prisma.crmPhoneNumber.create({
          data: {
            clientId: secondClient.id,
            contactId: secondContact.id,
            companyKey: companyKeys.second,
            phoneKey: hash(`phone-b-${runId}`),
            normalizedPhone: "13800000002",
            phoneLast4: "0002",
            phoneType: CrmPhoneType.MOBILE,
            role: CrmPhoneRole.CONTACT,
            source: "INTEGRATION_TEST",
          },
        }),
        prisma.crmPhoneNumber.create({
          data: {
            clientId: secondClient.id,
            contactId: secondContact.id,
            companyKey: companyKeys.third,
            phoneKey: hash(`phone-c-${runId}`),
            normalizedPhone: "13800000003",
            phoneLast4: "0003",
            phoneType: CrmPhoneType.MOBILE,
            role: CrmPhoneRole.CONTACT,
            source: "INTEGRATION_TEST",
          },
        }),
        prisma.crmPhoneNumber.create({
          data: {
            clientId: secondClient.id,
            contactId: secondContact.id,
            companyKey: companyKeys.fourth,
            phoneKey: hash(`phone-d-${runId}`),
            normalizedPhone: "13800000004",
            phoneLast4: "0004",
            phoneType: CrmPhoneType.MOBILE,
            role: CrmPhoneRole.CONTACT,
            source: "INTEGRATION_TEST",
          },
        }),
      ]);
      const expiresAt = new Date(Date.now() + 5 * 60_000);
      const [firstCommand, secondCommand, thirdCommand, fourthCommand] =
        await Promise.all([
        prisma.crmDialCommand.create({
          data: {
            sessionId: firstSession.id,
            deviceId: firstDevice.id,
            requestedById: firstUser.id,
            clientId: firstClient.id,
            salesLeadId: firstLead.id,
            phoneNumberId: firstPhone.id,
            clientNameSnapshot: firstClient.name,
            salesLeadTitleSnapshot: firstLead.title,
            contactNameSnapshot: firstContact.name,
            companyKey: companyKeys.first,
            phoneKey: firstPhone.phoneKey,
            phoneType: CrmPhoneType.MOBILE,
            phoneRoleSnapshot: CrmPhoneRole.CONTACT,
            phoneLast4: firstPhone.phoneLast4,
            operationId: `operation-a-${runId}`,
            expiresAt,
          },
        }),
        prisma.crmDialCommand.create({
          data: {
            sessionId: secondSession.id,
            deviceId: secondDevice.id,
            requestedById: secondUser.id,
            clientId: secondClient.id,
            salesLeadId: secondLead.id,
            phoneNumberId: secondPhone.id,
            clientNameSnapshot: secondClient.name,
            salesLeadTitleSnapshot: secondLead.title,
            contactNameSnapshot: secondContact.name,
            companyKey: companyKeys.second,
            phoneKey: secondPhone.phoneKey,
            phoneType: CrmPhoneType.MOBILE,
            phoneRoleSnapshot: CrmPhoneRole.CONTACT,
            phoneLast4: secondPhone.phoneLast4,
            operationId: `operation-b-${runId}`,
            expiresAt,
          },
        }),
        prisma.crmDialCommand.create({
          data: {
            sessionId: secondSession.id,
            deviceId: secondDevice.id,
            requestedById: secondUser.id,
            clientId: secondClient.id,
            salesLeadId: secondLead.id,
            phoneNumberId: thirdPhone.id,
            clientNameSnapshot: secondClient.name,
            salesLeadTitleSnapshot: secondLead.title,
            contactNameSnapshot: secondContact.name,
            companyKey: companyKeys.third,
            phoneKey: thirdPhone.phoneKey,
            phoneType: CrmPhoneType.MOBILE,
            phoneRoleSnapshot: CrmPhoneRole.CONTACT,
            phoneLast4: thirdPhone.phoneLast4,
            operationId: `operation-c-${runId}`,
            expiresAt,
          },
        }),
        prisma.crmDialCommand.create({
          data: {
            sessionId: secondSession.id,
            deviceId: secondDevice.id,
            requestedById: secondUser.id,
            clientId: secondClient.id,
            salesLeadId: secondLead.id,
            phoneNumberId: fourthPhone.id,
            clientNameSnapshot: secondClient.name,
            salesLeadTitleSnapshot: secondLead.title,
            contactNameSnapshot: secondContact.name,
            companyKey: companyKeys.fourth,
            phoneKey: fourthPhone.phoneKey,
            phoneType: CrmPhoneType.MOBILE,
            phoneRoleSnapshot: CrmPhoneRole.CONTACT,
            phoneLast4: fourthPhone.phoneLast4,
            operationId: `operation-d-${runId}`,
            expiresAt,
          },
        }),
      ]);
      const firstAttempt = await prisma.crmDialAttempt.create({
        data: {
          commandId: thirdCommand.id,
          companyKey: thirdCommand.companyKey,
          phoneKey: thirdCommand.phoneKey,
          operatorId: secondUser.id,
          eventOperationId: `attempt-a-${runId}`,
        },
      });
      await prisma.crmDialSession.update({
        where: { id: secondSession.id },
        data: { currentCommandId: thirdCommand.id },
      });
      const [firstLease, secondLease] = await Promise.all([
        prisma.crmCompanyLease.create({
          data: {
            companyKey: companyKeys.first,
            sessionId: firstSession.id,
            commandId: firstCommand.id,
            expiresAt,
          },
        }),
        prisma.crmCompanyLease.create({
          data: {
            companyKey: companyKeys.second,
            sessionId: secondSession.id,
            commandId: secondCommand.id,
            expiresAt,
          },
        }),
      ]);

      fixtures = {
        users: { first: firstUser.id, second: secondUser.id },
        clients: { first: firstClient.id, second: secondClient.id },
        contacts: { first: firstContact.id, second: secondContact.id },
        leads: { first: firstLead.id, second: secondLead.id },
        devices: { first: firstDevice.id, second: secondDevice.id },
        sessions: {
          first: firstSession.id,
          second: secondSession.id,
          third: thirdSession.id,
        },
        commands: {
          first: firstCommand.id,
          second: secondCommand.id,
          third: thirdCommand.id,
          fourth: fourthCommand.id,
        },
        phones: {
          first: firstPhone.id,
          second: secondPhone.id,
          third: thirdPhone.id,
          fourth: fourthPhone.id,
        },
        attempts: { first: firstAttempt.id },
        phoneKeys: {
          first: firstPhone.phoneKey,
          second: secondPhone.phoneKey,
          third: thirdPhone.phoneKey,
          fourth: fourthPhone.phoneKey,
        },
        leases: { first: firstLease.id, second: secondLease.id },
        companyKeys,
      };
    });

    afterAll(async () => {
      await prisma?.$disconnect();
    });

    it("拒绝 command.sessionId 与 deviceId 跨会话组合", async () => {
      await expectDatabaseRejection("CrmDialCommand", fixtures.commands.second, {
        id: randomUUID(),
        operationId: `invalid-session-${randomUUID()}`,
        sessionId: fixtures.sessions.first,
      });
    });

    it("拒绝 command.salesLeadId 与 clientId 跨主体组合", async () => {
      await expectDatabaseRejection("CrmDialCommand", fixtures.commands.second, {
        id: randomUUID(),
        operationId: `invalid-lead-${randomUUID()}`,
        salesLeadId: fixtures.leads.first,
      });
    });

    it("拒绝 command.phoneNumberId 与 clientId 跨主体组合", async () => {
      await expectDatabaseRejection("CrmDialCommand", fixtures.commands.second, {
        id: randomUUID(),
        operationId: `invalid-phone-${randomUUID()}`,
        phoneNumberId: fixtures.phones.first,
      });
    });

    it("拒绝 CrmPhoneNumber.contactId 与 clientId 跨主体组合", async () => {
      await expectDatabaseRejection("CrmPhoneNumber", fixtures.phones.second, {
        id: randomUUID(),
        phoneKey: hash(`invalid-contact-${randomUUID()}`),
        normalizedPhone: "13800000003",
        contactId: fixtures.contacts.first,
      });
    });

    it("拒绝 lease.companyKey 与 command 不一致", async () => {
      await expectDatabaseRejection("CrmCompanyLease", fixtures.leases.second, {
        id: randomUUID(),
        commandId: fixtures.commands.third,
        companyKey: fixtures.companyKeys.unrelated,
      });
    });

    it("拒绝 lease.sessionId 与 command 不一致", async () => {
      await expectDatabaseRejection("CrmCompanyLease", fixtures.leases.second, {
        id: randomUUID(),
        commandId: fixtures.commands.third,
        companyKey: fixtures.companyKeys.third,
        sessionId: fixtures.sessions.first,
      });
    });

    it("拒绝 lease.commandId 指向不同会话或企业", async () => {
      await expectDatabaseRejection("CrmCompanyLease", fixtures.leases.second, {
        id: randomUUID(),
        companyKey: fixtures.companyKeys.third,
        commandId: fixtures.commands.fourth,
      });
    });

    it("设备配对码 operationId 跨用户也保持全局唯一", async () => {
      const operationId = `pair-global-${randomUUID()}`;
      await prisma.crmOperationReceipt.create({
        data: {
          operationId,
          actorId: fixtures.users.first,
          action: "CRM_DIAL_DEVICE_PAIR",
          targetId: fixtures.users.first,
          payloadHash: hash(`pair-payload-${operationId}`),
          status: "PENDING",
          expiresAt: new Date(Date.now() + 60_000),
        },
      });

      await expectDatabaseUpdateRejection(
        "CrmOperationReceipt dial pairing global operationId",
        `INSERT INTO "CrmOperationReceipt" (
          "id", "operationId", "actorId", "action", "targetId",
          "payloadHash", "status", "expiresAt", "createdAt"
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [
          randomUUID(),
          operationId,
          fixtures.users.second,
          "CRM_DIAL_DEVICE_PAIR",
          fixtures.users.second,
          hash(`other-payload-${operationId}`),
          "PENDING",
          new Date(Date.now() + 60_000),
        ],
        "23505",
      );
    });

    it("PENDING 截止时间和设备配对码部分索引已在数据库生效", async () => {
      const indexes = await prisma.$queryRaw<
        Array<{ indexname: string; indexdef: string }>
      >`
        SELECT "indexname", "indexdef"
        FROM "pg_indexes"
        WHERE "schemaname" = current_schema()
          AND "indexname" IN (
            'CrmDialCommand_pending_expiresAt_idx',
            'CrmOperationReceipt_dial_pair_operationId_key'
          )
        ORDER BY "indexname"
      `;

      expect(indexes).toEqual([
        expect.objectContaining({
          indexname: "CrmDialCommand_pending_expiresAt_idx",
          indexdef: expect.stringContaining(
            `WHERE (status = 'PENDING'::"CrmDialCommandStatus")`,
          ),
        }),
        expect.objectContaining({
          indexname:
            "CrmOperationReceipt_dial_pair_operationId_key",
          indexdef: expect.stringContaining(
            `WHERE (action = 'CRM_DIAL_DEVICE_PAIR'::text)`,
          ),
        }),
      ]);
    });

    it("会话 candidateOffset 列、默认值和非负约束已生效", async () => {
      const columns = await prisma.$queryRaw<
        Array<{
          column_default: string | null;
          is_nullable: string;
        }>
      >`
        SELECT "column_default", "is_nullable"
        FROM "information_schema"."columns"
        WHERE "table_schema" = current_schema()
          AND "table_name" = 'CrmDialSession'
          AND "column_name" = 'candidateOffset'
      `;
      const constraints = await prisma.$queryRaw<
        Array<{ definition: string }>
      >`
        SELECT pg_get_constraintdef(constraint_row."oid") AS "definition"
        FROM "pg_constraint" AS constraint_row
        WHERE constraint_row."conrelid" =
          '"CrmDialSession"'::regclass
          AND constraint_row."conname" =
            'CrmDialSession_candidate_offset_nonnegative'
      `;

      expect(columns).toEqual([
        {
          column_default: "0",
          is_nullable: "NO",
        },
      ]);
      expect(constraints).toEqual([
        {
          definition: `CHECK (("candidateOffset" >= 0))`,
        },
      ]);
    });

    it("拒绝把指令超时改成非 30 秒", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialSettings.commandTimeoutSeconds",
        'UPDATE "CrmDialSettings" SET "commandTimeoutSeconds" = $1 WHERE "id" = $2',
        [31, "default"],
        "23514",
      );
    });

    it("拒绝企业租约短于指令超时加安全余量", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialSettings.companyLeaseSeconds",
        'UPDATE "CrmDialSettings" SET "companyLeaseSeconds" = $1 WHERE "id" = $2',
        [59, "default"],
        "23514",
      );
    });

    it("拒绝 lease 截止时间早于关联 command", async () => {
      const command = await prisma.crmDialCommand.findUniqueOrThrow({
        where: { id: fixtures.commands.second },
        select: { expiresAt: true },
      });
      await expectDatabaseUpdateRejection(
        "CrmCompanyLease.expiresAt",
        'UPDATE "CrmCompanyLease" SET "expiresAt" = $2 WHERE "id" = $1',
        [
          fixtures.leases.second,
          new Date(command.expiresAt.getTime() - 1_000),
        ],
        "23514",
      );
    });

    it("拒绝插入截止时间早于关联 command 的新 lease", async () => {
      const command = await prisma.crmDialCommand.findUniqueOrThrow({
        where: { id: fixtures.commands.third },
        select: { expiresAt: true, sessionId: true, companyKey: true },
      });
      await expectDatabaseUpdateRejection(
        "CrmCompanyLease.insert expiresAt",
        `INSERT INTO "CrmCompanyLease" (
          "id", "companyKey", "sessionId", "commandId",
          "expiresAt", "createdAt", "updatedAt"
        ) VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
        [
          randomUUID(),
          command.companyKey,
          command.sessionId,
          fixtures.commands.third,
          new Date(command.expiresAt.getTime() - 1_000),
        ],
        "23514",
      );
    });

    it("拒绝把 command 截止时间延长到 lease 之后", async () => {
      const lease = await prisma.crmCompanyLease.findUniqueOrThrow({
        where: { id: fixtures.leases.second },
        select: { expiresAt: true },
      });
      await expectDatabaseUpdateRejection(
        "CrmDialCommand.expiresAt",
        'UPDATE "CrmDialCommand" SET "expiresAt" = $2 WHERE "id" = $1',
        [
          fixtures.commands.second,
          new Date(lease.expiresAt.getTime() + 1_000),
        ],
        "23514",
      );
    });

    it("拒绝新 command 的 companyKey 与 phone 不一致", async () => {
      await expectDatabaseRejection("CrmDialCommand", fixtures.commands.third, {
        id: randomUUID(),
        operationId: `invalid-company-${randomUUID()}`,
        companyKey: fixtures.companyKeys.unrelated,
      });
    });

    it("拒绝新 command 的 phoneKey 与 phone 不一致", async () => {
      await expectDatabaseRejection("CrmDialCommand", fixtures.commands.third, {
        id: randomUUID(),
        operationId: `invalid-phone-key-${randomUUID()}`,
        phoneKey: hash(`invalid-command-phone-key-${randomUUID()}`),
      });
    });

    it("拒绝更新 phone.companyKey 破坏已有 command 引用", async () => {
      await expectDatabaseUpdateRejection(
        "CrmPhoneNumber",
        'UPDATE "CrmPhoneNumber" SET "companyKey" = $2 WHERE "id" = $1',
        [fixtures.phones.second, fixtures.companyKeys.unrelated],
      );
    });

    it("拒绝更新 phone.phoneKey 破坏已有 command 引用", async () => {
      await expectDatabaseUpdateRejection(
        "CrmPhoneNumber",
        'UPDATE "CrmPhoneNumber" SET "phoneKey" = $2 WHERE "id" = $1',
        [
          fixtures.phones.second,
          hash(`invalid-phone-number-key-${randomUUID()}`),
        ],
      );
    });

    it("拒绝更新 command.companyKey 破坏已有 attempt 引用", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialCommand",
        'UPDATE "CrmDialCommand" SET "companyKey" = $2 WHERE "id" = $1',
        [fixtures.commands.third, fixtures.companyKeys.unrelated],
      );
    });

    it("拒绝更新 command.phoneKey 破坏已有 attempt 引用", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialCommand",
        'UPDATE "CrmDialCommand" SET "phoneKey" = $2 WHERE "id" = $1',
        [
          fixtures.commands.third,
          hash(`invalid-command-phone-${randomUUID()}`),
        ],
      );
    });

    it("拒绝新 attempt 的 companyKey 与 command 不一致", async () => {
      await expectDatabaseRejection("CrmDialAttempt", fixtures.attempts.first, {
        id: randomUUID(),
        commandId: fixtures.commands.fourth,
        eventOperationId: `invalid-attempt-company-${randomUUID()}`,
        companyKey: fixtures.companyKeys.unrelated,
        phoneKey: fixtures.phoneKeys.fourth,
      });
    });

    it("拒绝新 attempt 的 phoneKey 与 command 不一致", async () => {
      await expectDatabaseRejection("CrmDialAttempt", fixtures.attempts.first, {
        id: randomUUID(),
        commandId: fixtures.commands.fourth,
        eventOperationId: `invalid-attempt-phone-${randomUUID()}`,
        companyKey: fixtures.companyKeys.fourth,
        phoneKey: hash(`invalid-attempt-phone-${randomUUID()}`),
      });
    });

    it("拒绝更新 attempt.companyKey 与 command 不一致", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialAttempt",
        'UPDATE "CrmDialAttempt" SET "companyKey" = $2 WHERE "id" = $1',
        [fixtures.attempts.first, fixtures.companyKeys.unrelated],
      );
    });

    it("拒绝更新 attempt.phoneKey 与 command 不一致", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialAttempt",
        'UPDATE "CrmDialAttempt" SET "phoneKey" = $2 WHERE "id" = $1',
        [
          fixtures.attempts.first,
          hash(`invalid-attempt-phone-${randomUUID()}`),
        ],
      );
    });

    it("拒绝新 session 的 currentCommandId 指向其他会话", async () => {
      await expectDatabaseRejection("CrmDialSession", fixtures.sessions.second, {
        id: randomUUID(),
        currentCommandId: fixtures.commands.first,
      });
    });

    it("拒绝更新 session.currentCommandId 指向其他会话", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialSession",
        'UPDATE "CrmDialSession" SET "currentCommandId" = $2 WHERE "id" = $1',
        [fixtures.sessions.second, fixtures.commands.first],
      );
    });

    it("拒绝更新 command 的会话和设备破坏 session 当前指针", async () => {
      await expectDatabaseUpdateRejection(
        "CrmDialCommand",
        'UPDATE "CrmDialCommand" SET "sessionId" = $2, "deviceId" = $3 WHERE "id" = $1',
        [
          fixtures.commands.third,
          fixtures.sessions.third,
          fixtures.devices.second,
        ],
      );
    });

    it("phone companyKey 更新会等待 command 的 FOR SHARE 并在提交后拒绝", async () => {
      let markLocked: () => void = () => undefined;
      let releaseLock: () => void = () => undefined;
      const lockAcquired = new Promise<void>((resolve) => {
        markLocked = resolve;
      });
      const holdLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });

      const firstTransaction = prisma
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              'UPDATE "CrmDialCommand" SET "companyKey" = "companyKey" WHERE "id" = $1',
              fixtures.commands.second,
            );
            markLocked();
            await holdLock;
          },
          { timeout: 10_000 },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );

      await lockAcquired;
      let secondSettled = false;
      const secondTransaction = prisma
        .$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(
              'UPDATE "CrmPhoneNumber" SET "companyKey" = $2 WHERE "id" = $1',
              fixtures.phones.second,
              fixtures.companyKeys.unrelated,
            );
          },
          { timeout: 10_000 },
        )
        .then(
          () => {
            secondSettled = true;
            return null;
          },
          (error: unknown) => {
            secondSettled = true;
            return error;
          },
        );

      await new Promise((resolve) => setTimeout(resolve, 200));
      const blockedBeforeCommit = !secondSettled;
      releaseLock();
      const firstError = await firstTransaction;
      const rejection = await secondTransaction;

      expect(firstError).toBeNull();
      expect(blockedBeforeCommit).toBe(true);
      if (!rejection) {
        throw new Error("CrmPhoneNumber 并发更新未被拒绝");
      }
      assertDatabaseConstraintRejection(
        rejection,
        "CrmPhoneNumber 并发更新",
      );
    });
  },
  30_000,
);
