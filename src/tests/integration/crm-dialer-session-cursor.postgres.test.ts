// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { getNextDialCommand } from "@/server/crm/dialer/commands";
import { hashDialDeviceToken } from "@/server/crm/dialer/devices";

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
    return "外呼游标测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼游标测试只允许本地 PostgreSQL";
  }
  if (!isolatedSchema.test(parsed.searchParams.get("schema") ?? "")) {
    return "外呼游标测试必须使用隔离 schema";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) throw new Error(configFailure);

const NOW = new Date("2099-12-07T11:00:00+08:00");

async function createActor() {
  const marker = randomUUID();
  return prisma.user.create({
    data: {
      name: `外呼游标测试${marker}`,
      email: `dialer-cursor-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: "CLIENT_ADVISOR",
    },
    select: { id: true },
  });
}

async function createDevice(userId: string, name: string) {
  const token = `cursor-${randomUUID()}-${randomUUID()}`;
  const device = await prisma.crmDialDevice.create({
    data: {
      userId,
      name,
      tokenHash: hashDialDeviceToken(token),
    },
    select: { id: true },
  });
  return { id: device.id, token };
}

async function createSession(userId: string, deviceId: string) {
  return prisma.crmDialSession.create({
    data: {
      startedById: userId,
      deviceId,
      status: "ACTIVE",
    },
    select: { id: true },
  });
}

async function resetSweepState() {
  await prisma.crmDialSettings.update({
    where: { id: "default" },
    data: {
      sweepRoundNumber: 1,
      sweepRoundStartedAt: NOW,
      sweepCursorSortKey: null,
      sweepCursorClientId: null,
    },
  });
}

async function createCursorWindow(actorId: string) {
  const base = NOW.getTime() - 86_400_000;
  const records = Array.from({ length: 2_601 }, (_, index) => {
    const clientId = `cursor-client-${randomUUID()}`;
    const leadId = `cursor-lead-${randomUUID()}`;
    return {
      index,
      clientId,
      leadId,
      poolEnteredAt: new Date(base + index),
      phoneType: index < 2_600 ? "LANDLINE" : "MOBILE",
      phone: index < 2_600 ? "01012345678" : "13900000888",
    } as const;
  });

  await prisma.client.createMany({
    data: records.map((record) => ({
      id: record.clientId,
      name: `游标企业-${record.index}`,
      type: "COMPANY",
      idNumberBlind: `blind-${record.clientId}`,
    })),
  });
  await prisma.salesLead.createMany({
    data: records.map((record) => ({
      id: record.leadId,
      clientId: record.clientId,
      title: `游标机会-${record.index}`,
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
        id: `cursor-phone-${randomUUID()}`,
        clientId: record.clientId,
        companyKey: companyKeyFromClientId(record.clientId),
        phoneKey,
        normalizedPhone: record.phone,
        phoneLast4: record.phone.slice(-4),
        phoneType: record.phoneType,
        role:
          record.index < 2_600
            ? ("DECISION_MAKER" as const)
            : ("CONTACT" as const),
        source: "INTEGRATION_TEST",
        sourceConfidence:
          record.index < 2_600 ? 90 : 70,
        autoDialAllowed: record.phoneType === "MOBILE",
        active: true,
      };
    }),
  });
  return records;
}

async function createExpiredPrefix(input: {
  actorId: string;
  deviceId: string;
  sessionId: string;
}) {
  const marker = randomUUID();
  const records = Array.from({ length: 100 }, (_, index) => {
    const clientId = `expired-client-${marker}-${index}`;
    const leadId = `expired-lead-${marker}-${index}`;
    const commandId = `expired-command-${marker}-${index}`;
    const phoneKey = deriveDialPhoneKey("13900000666");
    if (!phoneKey) throw new Error("测试号码无法生成盲索引");
    return {
      clientId,
      leadId,
      commandId,
      phoneId: `expired-phone-${marker}-${index}`,
      phoneKey,
      companyKey: companyKeyFromClientId(clientId),
    };
  });

  await prisma.client.createMany({
    data: records.map((record, index) => ({
      id: record.clientId,
      name: `过期前缀企业-${index}`,
      type: "COMPANY",
      idNumberBlind: `blind-${record.clientId}`,
    })),
  });
  await prisma.salesLead.createMany({
    data: records.map((record, index) => ({
      id: record.leadId,
      clientId: record.clientId,
      title: `过期前缀机会-${index}`,
      createdById: input.actorId,
      ownerId: input.actorId,
      poolStatus: "OWNED",
      poolEnteredAt: null,
      closedAt: null,
    })),
  });
  await prisma.crmPhoneNumber.createMany({
    data: records.map((record) => ({
      id: record.phoneId,
      clientId: record.clientId,
      companyKey: record.companyKey,
      phoneKey: record.phoneKey,
      normalizedPhone: "13900000666",
      phoneLast4: "0666",
      phoneType: "MOBILE",
      role: "CONTACT",
      source: "INTEGRATION_TEST",
      autoDialAllowed: true,
      active: true,
    })),
  });
  await prisma.crmDialCommand.createMany({
    data: records.map((record, index) => ({
      id: record.commandId,
      sessionId: input.sessionId,
      deviceId: input.deviceId,
      requestedById: input.actorId,
      clientId: record.clientId,
      salesLeadId: record.leadId,
      phoneNumberId: record.phoneId,
      clientNameSnapshot: `过期前缀企业-${index}`,
      companyKey: record.companyKey,
      phoneKey: record.phoneKey,
      phoneType: "MOBILE",
      phoneRoleSnapshot: "CONTACT",
      phoneLast4: "0666",
      status: "PENDING",
      operationId: `expired-operation-${marker}-${index}`,
      expiresAt: new Date(NOW.getTime() - 60_000),
    })),
  });
  await prisma.crmCompanyLease.createMany({
    data: records.map((record, index) => ({
      id: `expired-lease-${marker}-${index}`,
      companyKey: record.companyKey,
      sessionId: input.sessionId,
      commandId: record.commandId,
      expiresAt: new Date(NOW.getTime() - 30_000),
    })),
  });
}

describe.skipIf(!configuredUrl)(
  "全局外呼轮次与当前设备过期指令 PostgreSQL",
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

    it("2600 条无效前缀后继续向后命中第 2601 条，轮末才进入下一轮", async () => {
      await resetSweepState();
      const actor = await createActor();
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          poolEnteredAt: null,
        },
      });
      const device = await createDevice(actor.id, "持久游标设备");
      await createSession(actor.id, device.id);
      const records = await createCursorWindow(actor.id);

      await expect(
        getNextDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          maxWaitMs: 0,
          candidateLeadLimit: 200,
          now: () => NOW,
        }),
      ).resolves.toBeNull();
      expect(
        await prisma.crmDialSettings.findUniqueOrThrow({
          where: { id: "default" },
          select: {
            sweepCursorSortKey: true,
            sweepCursorClientId: true,
          },
        }),
      ).toEqual({
        sweepCursorSortKey: expect.any(String),
        sweepCursorClientId: expect.any(String),
      });

      const selected = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        candidateLeadLimit: 200,
        now: () => NOW,
      });
      expect(selected?.command.clientId).toBe(
        records.at(-1)?.clientId,
      );
      expect(
        await prisma.crmDialSettings.findUniqueOrThrow({
          where: { id: "default" },
          select: {
            sweepCursorSortKey: true,
            sweepCursorClientId: true,
          },
        }),
      ).toEqual({
        sweepCursorSortKey: expect.any(String),
        sweepCursorClientId: expect.any(String),
      });

      await prisma.crmDialCommand.update({
        where: { id: selected!.command.id },
        data: {
          status: "COMPLETED",
          completedAt: NOW,
        },
      });
      await prisma.crmCompanyLease.deleteMany({
        where: { commandId: selected!.command.id },
      });
      await expect(
        getNextDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          maxWaitMs: 0,
          candidateLeadLimit: 200,
          now: () => NOW,
        }),
      ).resolves.toBeNull();
      expect(
        await prisma.crmDialSettings.findUniqueOrThrow({
          where: { id: "default" },
          select: {
            sweepRoundNumber: true,
            sweepCursorSortKey: true,
            sweepCursorClientId: true,
          },
        }),
      ).toEqual({
        sweepRoundNumber: 2,
        sweepCursorSortKey: null,
        sweepCursorClientId: null,
      });
      await prisma.salesLead.updateMany({
        where: {
          clientId: {
            in: records.map((record) => record.clientId),
          },
        },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          poolEnteredAt: null,
        },
      });
    }, 90_000);

    it("当前设备过期 PENDING 不在全局首批时仍定向过期并接管企业", async () => {
      await resetSweepState();
      const bulkActor = await createActor();
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: bulkActor.id,
          poolEnteredAt: null,
        },
      });
      const bulkDevice = await createDevice(
        bulkActor.id,
        "过期前缀设备",
      );
      const bulkSession = await createSession(
        bulkActor.id,
        bulkDevice.id,
      );
      await createExpiredPrefix({
        actorId: bulkActor.id,
        deviceId: bulkDevice.id,
        sessionId: bulkSession.id,
      });

      const actor = await createActor();
      const device = await createDevice(actor.id, "当前设备");
      await createSession(actor.id, device.id);
      const marker = randomUUID();
      const clientId = `target-client-${marker}`;
      const leadId = `target-lead-${marker}`;
      const phoneId = `target-phone-${marker}`;
      const phoneKey = deriveDialPhoneKey("13900000777");
      if (!phoneKey) throw new Error("测试号码无法生成盲索引");
      const companyKey = companyKeyFromClientId(clientId);
      await prisma.client.create({
        data: {
          id: clientId,
          name: `当前设备过期企业-${marker}`,
          type: "COMPANY",
          idNumberBlind: `blind-${clientId}`,
        },
      });
      await prisma.salesLead.create({
        data: {
          id: leadId,
          clientId,
          title: `当前设备过期机会-${marker}`,
          createdById: actor.id,
          ownerId: null,
          poolStatus: "POOL",
          poolEnteredAt: NOW,
          closedAt: null,
        },
      });
      await prisma.crmPhoneNumber.create({
        data: {
          id: phoneId,
          clientId,
          companyKey,
          phoneKey,
          normalizedPhone: "13900000777",
          phoneLast4: "0777",
          phoneType: "MOBILE",
          role: "CONTACT",
          source: "INTEGRATION_TEST",
          sourceConfidence: 70,
          autoDialAllowed: true,
          active: true,
        },
      });
      const expiredCommand = await prisma.crmDialCommand.create({
        data: {
          sessionId: (await prisma.crmDialSession.findFirstOrThrow({
            where: {
              deviceId: device.id,
              startedById: actor.id,
            },
            select: { id: true },
          })).id,
          deviceId: device.id,
          requestedById: actor.id,
          clientId,
          salesLeadId: leadId,
          phoneNumberId: phoneId,
          clientNameSnapshot: `当前设备过期企业-${marker}`,
          companyKey,
          phoneKey,
          phoneType: "MOBILE",
          phoneRoleSnapshot: "CONTACT",
          phoneLast4: "0777",
          status: "PENDING",
          operationId: `target-expired-${marker}`,
          expiresAt: new Date(NOW.getTime() - 1_000),
        },
        select: { id: true },
      });
      await prisma.crmCompanyLease.create({
        data: {
          companyKey,
          sessionId: (await prisma.crmDialSession.findFirstOrThrow({
            where: {
              deviceId: device.id,
              startedById: actor.id,
            },
            select: { id: true },
          })).id,
          commandId: expiredCommand.id,
          expiresAt: new Date(NOW.getTime() + 10_000),
        },
      });

      const selected = await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });

      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: expiredCommand.id },
          select: { status: true },
        }),
      ).toEqual({ status: "EXPIRED" });
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId: expiredCommand.id },
        }),
      ).toBeNull();
      expect(
        await prisma.salesLead.findUniqueOrThrow({
          where: { id: leadId },
          select: {
            poolStatus: true,
            closedAt: true,
            client: {
              select: {
                deletedAt: true,
                dialPhoneNumbers: {
                  select: {
                    active: true,
                    autoDialAllowed: true,
                    phoneType: true,
                  },
                },
              },
            },
          },
        }),
      ).toMatchObject({
        poolStatus: "POOL",
        closedAt: null,
        client: {
          deletedAt: null,
          dialPhoneNumbers: [
            {
              active: true,
              autoDialAllowed: true,
              phoneType: "MOBILE",
            },
          ],
        },
      });
      expect(selected?.command.id).not.toBe(expiredCommand.id);
      expect(selected?.command.clientId).toBe(clientId);
    }, 60_000);

    it("首轮没有候选时不重复推进轮次", async () => {
      await resetSweepState();
      const actor = await createActor();
      const device = await createDevice(actor.id, "无变化游标设备");
      await createSession(actor.id, device.id);
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          poolEnteredAt: null,
        },
      });
      const before = await prisma.crmDialSettings.findUniqueOrThrow({
        where: { id: "default" },
        select: {
          sweepRoundNumber: true,
          sweepCursorSortKey: true,
          sweepCursorClientId: true,
          updatedAt: true,
        },
      });

      await getNextDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        maxWaitMs: 0,
        now: () => NOW,
      });

      const after = await prisma.crmDialSettings.findUniqueOrThrow({
        where: { id: "default" },
        select: {
          sweepRoundNumber: true,
          sweepCursorSortKey: true,
          sweepCursorClientId: true,
          updatedAt: true,
        },
      });
      expect(after).toEqual(before);
      expect(after.updatedAt).toEqual(before.updatedAt);
    }, 30_000);
  },
  90_000,
);
