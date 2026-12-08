// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient, type UserRole } from "@prisma/client";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { DIAL_SETUP_FAILURE_CODES } from "@/lib/crm/dialer/setup-failure";
import { createDialerCommandHooks } from "@/server/crm/dialer/hooks";
import {
  ackDialCommand,
  completeDialCommand,
  getNextDialCommand,
  progressDialCommand,
} from "@/server/crm/dialer/commands";
import {
  createDialDevicePairingCode,
  exchangeDialDevicePairingCode,
  hashDialDeviceToken,
  parseDialPairingQrPayload,
  recordDialDeviceHeartbeat,
  revokeDialDevice,
} from "@/server/crm/dialer/devices";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;
const isolatedSchema = /^crm_dialer_test_[a-z0-9_]+$/;

function databaseUrlFailure(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼指令测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼指令测试只允许本地 PostgreSQL";
  }
  const schema = parsed.searchParams.get("schema") ?? "";
  if (!isolatedSchema.test(schema)) {
    return "外呼指令测试必须使用 crm_dialer_test_ 前缀的隔离 schema";
  }
  if (
    productionMarker.test(parsed.hostname) ||
    productionMarker.test(schema)
  ) {
    return "外呼指令测试 schema 含生产标记";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) {
  throw new Error(configFailure);
}

const NOW = new Date("2099-12-07T11:00:00+08:00");
const PAIRING_TOKEN = "ABCD2345EFGH6789JKLMNPQR";
const EXPIRING_PAIRING_TOKEN = "2345EFGH6789JKLMNPQRABCD";
const WRITE_ONLY_PAIRING_TOKEN = "EFGH6789JKLMNPQRABCD2345";
let prisma: PrismaClient;

async function createActor(input: {
  role?: UserRole;
  roleDefinitionId?: string | null;
} = {}) {
  const marker = randomUUID();
  return prisma.user.create({
    data: {
      name: `外呼指令测试${marker}`,
      email: `dialer-command-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: input.role ?? "CLIENT_ADVISOR",
      roleDefinitionId: input.roleDefinitionId ?? null,
    },
    select: { id: true },
  });
}

async function createCustomCrmRole(
  permissions = [
    { permissionKey: "crm.read", scope: "OWN" },
    { permissionKey: "crm.write", scope: "OWN" },
  ],
) {
  const marker = randomUUID();
  return prisma.roleDefinition.create({
    data: {
      name: `外呼测试角色${marker}`,
      normalizedName: `外呼测试角色${marker}`,
      permissions: {
        create: permissions,
      },
    },
    select: { id: true },
  });
}

async function createDevice(input: {
  userId: string;
  name: string;
}) {
  const token = `token-${randomUUID()}-${randomUUID()}`;
  const device = await prisma.crmDialDevice.create({
    data: {
      userId: input.userId,
      name: input.name,
      tokenHash: hashDialDeviceToken(token),
      appVersion: "1.0.0",
    },
    select: { id: true, userId: true },
  });
  return { ...device, token };
}

async function createSession(input: {
  userId: string;
  deviceId: string;
}) {
  return prisma.crmDialSession.create({
    data: {
      startedById: input.userId,
      deviceId: input.deviceId,
      status: "ACTIVE",
    },
    select: { id: true },
  });
}

async function expectAllDeviceApisRejected(input: {
  deviceId: string;
  token: string;
  commandId: string;
}) {
  await expect(
    recordDialDeviceHeartbeat(prisma, {
      deviceId: input.deviceId,
      token: input.token,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
  await expect(
    getNextDialCommand(prisma, {
      deviceId: input.deviceId,
      token: input.token,
      maxWaitMs: 0,
      now: () => NOW,
    }),
  ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
  await expect(
    ackDialCommand(prisma, {
      deviceId: input.deviceId,
      token: input.token,
      commandId: input.commandId,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
  await expect(
    progressDialCommand(prisma, {
      deviceId: input.deviceId,
      token: input.token,
      commandId: input.commandId,
      event: "DIALING",
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
  await expect(
    completeDialCommand(prisma, {
      deviceId: input.deviceId,
      token: input.token,
      commandId: input.commandId,
      technicalResult: "CONNECTED",
      durationSeconds: 10,
      now: NOW,
    }),
  ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
}

async function createPoolCandidate(input: {
  actorId: string;
  name: string;
  phone: string;
  legalRep?: string | null;
  archiveLegalRepresentative?: string | null;
}) {
  const enterpriseArchive =
    input.archiveLegalRepresentative === undefined
      ? null
      : await prisma.enterpriseArchive.create({
          data: {
            name: input.name,
            normalizedName: input.name.toLocaleLowerCase("zh-CN"),
            unifiedSocialCreditCodeEncrypted: `encrypted-${randomUUID()}`,
            unifiedSocialCreditCodeBlind: `${randomUUID()}${randomUUID()}`
              .replaceAll("-", ""),
            unifiedSocialCreditCodeLast4: "0000",
            legalRepresentative:
              input.archiveLegalRepresentative,
            sourceType: "MANUAL",
          },
          select: { id: true },
        });
  const client = await prisma.client.create({
    data: {
      name: input.name,
      type: "COMPANY",
      idNumberBlind: `blind-${randomUUID()}`,
      legalRep: input.legalRep,
      enterpriseArchiveId: enterpriseArchive?.id,
    },
    select: { id: true, name: true },
  });
  const lead = await prisma.salesLead.create({
    data: {
      clientId: client.id,
      title: `外呼指令-${randomUUID()}`,
      createdById: input.actorId,
      ownerId: null,
      poolStatus: "POOL",
      poolEnteredAt: new Date(NOW.getTime() - 86_400_000),
      closedAt: null,
    },
    select: { id: true },
  });
  const phoneKey = deriveDialPhoneKey(input.phone);
  if (!phoneKey) throw new Error("测试号码无法生成盲索引");
  const phone = await prisma.crmPhoneNumber.create({
    data: {
      clientId: client.id,
      companyKey: companyKeyFromClientId(client.id),
      phoneKey,
      normalizedPhone: input.phone,
      phoneLast4: input.phone.slice(-4),
      phoneType: "MOBILE",
      role: "DECISION_MAKER",
      source: "INTEGRATION_TEST",
      sourceConfidence: 90,
      isPrimary: true,
      autoDialAllowed: true,
      active: true,
    },
    select: { id: true, phoneKey: true, phoneLast4: true },
  });
  return {
    client,
    enterpriseArchive,
    lead,
    phone,
    companyKey: companyKeyFromClientId(client.id),
  };
}

function mobile(suffix: string) {
  return `138${Date.now().toString().slice(-7)}${suffix}`;
}

describe.skipIf(!configuredUrl)(
  "外呼设备与指令隔离 PostgreSQL",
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

    beforeEach(async () => {
      const isolationActor = await createActor();
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: isolationActor.id,
          ownerAssignedAt: NOW,
          poolEnteredAt: null,
        },
      });
      await prisma.crmDialSettings.update({
        where: { id: "default" },
        data: {
          sweepRoundNumber: 1,
          sweepRoundStartedAt: NOW,
          sweepCursorSortKey: null,
          sweepCursorClientId: null,
        },
      });
    });

    it("同一企业被两台设备并发轮询时只能生成一个 lease 和指令", async () => {
      const actorA = await createActor();
      const actorB = await createActor();
      const deviceA = await createDevice({
        userId: actorA.id,
        name: "并发设备甲",
      });
      const deviceB = await createDevice({
        userId: actorB.id,
        name: "并发设备乙",
      });
      await createSession({
        userId: actorA.id,
        deviceId: deviceA.id,
      });
      await createSession({
        userId: actorB.id,
        deviceId: deviceB.id,
      });
      const candidate = await createPoolCandidate({
        actorId: actorA.id,
        name: `并发争抢企业-${randomUUID()}`,
        phone: mobile("1"),
      });

      const results = await Promise.all([
        getNextDialCommand(prisma, {
          deviceId: deviceA.id,
          token: deviceA.token,
          maxWaitMs: 0,
          now: () => NOW,
        }),
        getNextDialCommand(prisma, {
          deviceId: deviceB.id,
          token: deviceB.token,
          maxWaitMs: 0,
          now: () => NOW,
        }),
      ]);

      expect(
        results.filter((result) => result !== null),
      ).toHaveLength(1);
      expect(
        await prisma.crmCompanyLease.count({
          where: { companyKey: candidate.companyKey },
        }),
      ).toBe(1);
      expect(
        await prisma.crmDialCommand.count({
          where: { clientId: candidate.client.id },
        }),
      ).toBe(1);
    }, 30_000);

    it("重复 next 返回同一 active 指令，到期 PENDING 自动过期并释放 lease", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "重复轮询设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      const candidate = await createPoolCandidate({
        actorId: actor.id,
        name: `重复轮询企业-${randomUUID()}`,
        phone: mobile("2"),
      });

      const first = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      expect(first?.command).toMatchObject({
        status: "PENDING",
        phone: expect.any(String),
      });
      expect(first?.command.phone).toMatch(/^1\d{10}$/);
      expect(first?.command.expiresAt).toEqual(
        new Date(NOW.getTime() + 30_000),
      );

      const duplicate = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      expect(duplicate?.command.id).toBe(first?.command.id);
      expect(
        await prisma.crmDialCommand.count({
          where: {
            deviceId: device.id,
            clientId: candidate.client.id,
          },
        }),
      ).toBe(1);

      const commandId = first!.command.id;
      await prisma.crmDialCommand.update({
        where: { id: commandId },
        data: { expiresAt: new Date(NOW.getTime() - 1) },
      });
      await expect(
        ackDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "COMMAND_EXPIRED" });

      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: commandId },
          select: { status: true },
        }),
      ).toEqual({ status: "EXPIRED" });
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId },
        }),
      ).toBeNull();
    }, 30_000);

    it("创建指令时固化客户法定代表人且历史指令不随客户更新", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "法人快照优先设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      const candidate = await createPoolCandidate({
        actorId: actor.id,
        name: `法人优先企业-${randomUUID()}`,
        phone: mobile("2"),
        legalRep: " 客户法人 ",
        archiveLegalRepresentative: "档案法人",
      });

      const first = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });

      expect(first?.command.legalRepresentative).toBe("客户法人");
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: first!.command.id },
          select: { legalRepresentativeSnapshot: true },
        }),
      ).toEqual({ legalRepresentativeSnapshot: "客户法人" });

      await prisma.client.update({
        where: { id: candidate.client.id },
        data: { legalRep: "新客户法人" },
      });
      await prisma.enterpriseArchive.update({
        where: { id: candidate.enterpriseArchive!.id },
        data: { legalRepresentative: "新档案法人" },
      });

      const duplicate = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      expect(duplicate?.command.id).toBe(first?.command.id);
      expect(duplicate?.command.legalRepresentative).toBe(
        "客户法人",
      );
    }, 30_000);

    it("客户法定代表人缺失时指令回退企业档案快照", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "法人档案回退设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `法人回退企业-${randomUUID()}`,
        phone: mobile("3"),
        legalRep: null,
        archiveLegalRepresentative: " 档案法人 ",
      });

      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });

      expect(next?.command.legalRepresentative).toBe(
        "档案法人",
      );
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: next!.command.id },
          select: { legalRepresentativeSnapshot: true },
        }),
      ).toEqual({ legalRepresentativeSnapshot: "档案法人" });
    }, 30_000);

    it("状态推进幂等，跳步拒绝，完成后释放唯一企业 lease", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "状态机设备",
      });
      const dialSession = await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `状态机企业-${randomUUID()}`,
        phone: mobile("3"),
      });

      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const commandId = next!.command.id;

      const acked = await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        now: NOW,
      });
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        event: "DIALING",
        progressSeconds: 0,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        event: "PROGRESS",
        progressSeconds: 60,
        now: NOW,
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: dialSession.id },
          select: { status: true },
        }),
      ).toEqual({ status: "ACTIVE" });

      await expect(
        completeDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId,
          technicalResult: "CONNECTED",
          durationSeconds: 20,
          now: NOW,
        }),
      ).rejects.toMatchObject({
        code: "ILLEGAL_COMMAND_TRANSITION",
        status: 409,
      });

      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        event: "CALL_ENDED",
        progressSeconds: 65,
        now: NOW,
      });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId },
        }),
      ).toBeNull();
      const completed = await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        technicalResult: "CONNECTED",
        durationSeconds: 65,
        now: NOW,
      });
      const duplicate = await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        technicalResult: "CONNECTED",
        durationSeconds: 65,
        now: NOW,
      });

      expect(acked.command.phone).toBe(
        `${next!.command.phone.slice(0, 3)}****${next!.command.phoneLast4}`,
      );
      expect(acked.command.phone).not.toBe(next!.command.phone);
      expect(completed.command.status).toBe("COMPLETED");
      expect(duplicate.command.status).toBe("COMPLETED");
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId },
        }),
      ).toBeNull();
    }, 30_000);

    it("ACTION_CALL 启动失败可从 RECEIVED 或 DIALING 直接完成", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "拨号失败设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `启动失败企业-${randomUUID()}`,
        phone: mobile("9"),
      });

      const receivedNext = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const receivedCommandId = receivedNext!.command.id;
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: receivedCommandId,
        now: NOW,
      });
      const failedFromReceived = await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: receivedCommandId,
        technicalResult: "FAILED",
        failureCode: "ACTION_CALL_START_FAILED",
        now: NOW,
      });

      expect(failedFromReceived.command).toMatchObject({
        status: "COMPLETED",
        failureCode: "ACTION_CALL_START_FAILED",
      });
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId: receivedCommandId },
        }),
      ).toBeNull();

      await createPoolCandidate({
        actorId: actor.id,
        name: `拨号中失败企业-${randomUUID()}`,
        phone: mobile("0"),
      });
      const dialingNext = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const dialingCommandId = dialingNext!.command.id;
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: dialingCommandId,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: dialingCommandId,
        event: "DIALING",
        now: NOW,
      });
      const failedFromDialing = await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: dialingCommandId,
        technicalResult: "FAILED",
        now: NOW,
      });

      expect(failedFromDialing.command.status).toBe("COMPLETED");
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId: dialingCommandId },
        }),
      ).toBeNull();
    }, 30_000);

    it.each(DIAL_SETUP_FAILURE_CODES)(
      "电话启动失败 %s 自动暂停会话并阻止后续指令",
      async (failureCode) => {
        const actor = await createActor();
        const device = await createDevice({
          userId: actor.id,
          name: `电话启动失败设备-${failureCode}`,
        });
        const session = await createSession({
          userId: actor.id,
          deviceId: device.id,
        });
        await createPoolCandidate({
          actorId: actor.id,
          name: `电话启动失败甲-${failureCode}-${randomUUID()}`,
          phone: mobile("1"),
        });
        await createPoolCandidate({
          actorId: actor.id,
          name: `电话启动失败乙-${failureCode}-${randomUUID()}`,
          phone: mobile("2"),
        });

        const next = await getNextDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          maxWaitMs: 0,
          now: () => NOW,
        });
        const command = next!.command;
        await ackDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: command.id,
          now: NOW,
        });
        const completed = await completeDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: command.id,
          technicalResult: "FAILED",
          durationSeconds: 0,
          failureCode,
          now: NOW,
          hooks: createDialerCommandHooks(),
        });

        expect(completed.command).toMatchObject({
          status: "COMPLETED",
          failureCode,
        });
        expect(
          await prisma.crmDialSession.findUniqueOrThrow({
            where: { id: session.id },
            select: {
              status: true,
              pauseReason: true,
              currentCommandId: true,
            },
          }),
        ).toEqual({
          status: "PAUSED",
          pauseReason: "DEVICE_CALL_SETUP_FAILED",
          currentCommandId: null,
        });
        expect(
          await getNextDialCommand(prisma, {
            deviceId: device.id,
            token: device.token,
            maxWaitMs: 0,
            now: () => NOW,
          }),
        ).toBeNull();
      },
      30_000,
    );

    it("普通拨号失败不误暂停会话", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "普通失败设备",
      });
      const session = await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `普通失败企业-${randomUUID()}`,
        phone: mobile("3"),
      });
      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const command = next!.command;
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        now: NOW,
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "FAILED",
        failureCode: "DIAL_FAILED",
        now: NOW,
        hooks: createDialerCommandHooks(),
      });

      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: session.id },
          select: { status: true, pauseReason: true },
        }),
      ).toEqual({
        status: "ACTIVE",
        pauseReason: null,
      });
    }, 30_000);

    it("配对码一次性且过期失效，设备令牌只保存哈希", async () => {
      const actor = await createActor();
      const pairing = await createDialDevicePairingCode(prisma, {
        userId: actor.id,
        now: NOW,
        generateCode: () => PAIRING_TOKEN,
      });
      const exchanged = await exchangeDialDevicePairingCode(prisma, {
        code: parseDialPairingQrPayload(pairing.qrPayload),
        deviceName: "配对手机",
        fingerprintHash: "a".repeat(64),
        platform: "ANDROID",
        appVersion: "1.0.0",
        now: NOW,
        generateToken: () =>
          "pairing-device-token-with-enough-randomness",
      });

      const stored = await prisma.crmDialDevice.findUniqueOrThrow({
        where: { id: exchanged.device.id },
        select: { tokenHash: true },
      });
      expect(stored.tokenHash).toBe(
        hashDialDeviceToken(exchanged.token),
      );
      expect(stored.tokenHash).not.toBe(exchanged.token);
      await expect(
        exchangeDialDevicePairingCode(prisma, {
          code: parseDialPairingQrPayload(pairing.qrPayload),
          deviceName: "重复兑换手机",
          fingerprintHash: "a".repeat(64),
          platform: "ANDROID",
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "INVALID_PAIRING_CODE" });

      const expiring = await createDialDevicePairingCode(
        prisma,
        {
          userId: actor.id,
          now: NOW,
          generateCode: () => EXPIRING_PAIRING_TOKEN,
        },
      );
      await expect(
        exchangeDialDevicePairingCode(prisma, {
          code: parseDialPairingQrPayload(expiring.qrPayload),
          deviceName: "过期手机",
          fingerprintHash: "b".repeat(64),
          platform: "ANDROID",
          now: new Date(
            expiring.expiresAt.getTime() + 1,
          ),
        }),
      ).rejects.toMatchObject({ code: "INVALID_PAIRING_CODE" });
    }, 30_000);

    it("只有 crm.write 没有 crm.read 的用户不能兑换配对码", async () => {
      const role = await createCustomCrmRole([
        { permissionKey: "crm.write", scope: "OWN" },
      ]);
      const actor = await createActor({
        role: "CUSTOM",
        roleDefinitionId: role.id,
      });
      const pairing = await createDialDevicePairingCode(prisma, {
        userId: actor.id,
        now: NOW,
        generateCode: () => WRITE_ONLY_PAIRING_TOKEN,
      });

      await expect(
        exchangeDialDevicePairingCode(prisma, {
          code: parseDialPairingQrPayload(pairing.qrPayload),
          deviceName: "写权限手机",
          fingerprintHash: "c".repeat(64),
          platform: "ANDROID",
          now: NOW,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_PAIRING_CODE",
        status: 400,
      });
    }, 30_000);

    it("伪造、错用户和撤销设备均无法心跳或操作指令", async () => {
      const owner = await createActor();
      const other = await createActor();
      const ownerDevice = await createDevice({
        userId: owner.id,
        name: "所有者设备",
      });
      const otherDevice = await createDevice({
        userId: other.id,
        name: "其他用户设备",
      });
      await createSession({
        userId: owner.id,
        deviceId: ownerDevice.id,
      });

      await expect(
        recordDialDeviceHeartbeat(prisma, {
          deviceId: "missing-device",
          token: ownerDevice.token,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
      await expect(
        recordDialDeviceHeartbeat(prisma, {
          deviceId: ownerDevice.id,
          token: "forged-token",
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "INVALID_DEVICE" });

      await createPoolCandidate({
        actorId: owner.id,
        name: `错设备企业-${randomUUID()}`,
        phone: mobile("4"),
      });
      const next = await getNextDialCommand(prisma, {
        deviceId: ownerDevice.id,
        token: ownerDevice.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      await expect(
        ackDialCommand(prisma, {
          deviceId: otherDevice.id,
          token: otherDevice.token,
          commandId: next!.command.id,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        revokeDialDevice(prisma, {
          deviceId: ownerDevice.id,
          byUserId: other.id,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await revokeDialDevice(prisma, {
        deviceId: ownerDevice.id,
        byUserId: owner.id,
        now: NOW,
      });
      await expect(
        recordDialDeviceHeartbeat(prisma, {
          deviceId: ownerDevice.id,
          token: ownerDevice.token,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
      await expect(
        getNextDialCommand(prisma, {
          deviceId: ownerDevice.id,
          token: ownerDevice.token,
          maxWaitMs: 0,
          now: () => NOW,
        }),
      ).rejects.toMatchObject({ code: "INVALID_DEVICE" });
    }, 30_000);

    it("撤销 crm.write 后五类设备 API 都立即拒绝", async () => {
      const role = await createCustomCrmRole();
      const actor = await createActor({
        role: "CUSTOM",
        roleDefinitionId: role.id,
      });
      const device = await createDevice({
        userId: actor.id,
        name: "权限撤权设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `撤权企业-${randomUUID()}`,
        phone: mobile("5"),
      });
      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const commandId = next!.command.id;

      await prisma.rolePermission.delete({
        where: {
          roleId_permissionKey: {
            roleId: role.id,
            permissionKey: "crm.write",
          },
        },
      });

      await expectAllDeviceApisRejected({
        deviceId: device.id,
        token: device.token,
        commandId,
      });
    }, 30_000);

    it("撤销 crm.read 后五类设备 API 都立即拒绝", async () => {
      const role = await createCustomCrmRole();
      const actor = await createActor({
        role: "CUSTOM",
        roleDefinitionId: role.id,
      });
      const device = await createDevice({
        userId: actor.id,
        name: "撤销读权限设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `撤销读权限企业-${randomUUID()}`,
        phone: mobile("8"),
      });
      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const commandId = next!.command.id;

      await prisma.rolePermission.delete({
        where: {
          roleId_permissionKey: {
            roleId: role.id,
            permissionKey: "crm.read",
          },
        },
      });

      await expectAllDeviceApisRejected({
        deviceId: device.id,
        token: device.token,
        commandId,
      });
    }, 30_000);

    it("next 只允许 ACTIVE 会话，结束会话拒绝所有指令转换", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "会话状态设备",
      });
      const session = await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `会话状态企业-${randomUUID()}`,
        phone: mobile("6"),
      });
      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const commandId = next!.command.id;

      await prisma.crmDialSession.update({
        where: { id: session.id },
        data: { status: "PAUSED" },
      });
      await expect(
        getNextDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          maxWaitMs: 0,
          now: () => NOW,
        }),
      ).resolves.toBeNull();
      await expect(
        ackDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId,
          now: NOW,
        }),
      ).rejects.toMatchObject({
        code: "ILLEGAL_COMMAND_TRANSITION",
      });

      await prisma.crmDialSession.update({
        where: { id: session.id },
        data: { status: "ACTIVE" },
      });
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        now: NOW,
      });
      await prisma.crmDialSession.update({
        where: { id: session.id },
        data: { status: "ENDED", endedAt: NOW },
      });

      for (const transition of [
        () =>
          ackDialCommand(prisma, {
            deviceId: device.id,
            token: device.token,
            commandId,
            now: NOW,
          }),
        () =>
          progressDialCommand(prisma, {
            deviceId: device.id,
            token: device.token,
            commandId,
            event: "DIALING",
            now: NOW,
          }),
        () =>
          completeDialCommand(prisma, {
            deviceId: device.id,
            token: device.token,
            commandId,
            technicalResult: "CONNECTED",
            durationSeconds: 10,
            now: NOW,
          }),
      ]) {
        await expect(transition()).rejects.toMatchObject({
          code: "ILLEGAL_COMMAND_TRANSITION",
        });
      }
    }, 30_000);

    it("非终态指令的 lease 到期后不得被清理释放", async () => {
      const actor = await createActor();
      const device = await createDevice({
        userId: actor.id,
        name: "活动 lease 设备",
      });
      await createSession({
        userId: actor.id,
        deviceId: device.id,
      });
      await createPoolCandidate({
        actorId: actor.id,
        name: `活动 lease 企业-${randomUUID()}`,
        phone: mobile("7"),
      });
      const next = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      const commandId = next!.command.id;
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId,
        now: NOW,
      });
      const command = await prisma.crmDialCommand.findUniqueOrThrow({
        where: { id: commandId },
        select: { expiresAt: true },
      });
      await prisma.crmCompanyLease.update({
        where: { commandId },
        data: { expiresAt: command.expiresAt },
      });

      const duplicate = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => new Date(command.expiresAt.getTime() + 1),
      });

      expect(duplicate?.command.id).toBe(commandId);
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId },
        }),
      ).not.toBeNull();
    }, 30_000);
  },
  40_000,
);
