// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { getNextDialCommand } from "@/server/crm/dialer/commands";
import { hashDialDeviceToken } from "@/server/crm/dialer/devices";
import { queryDialSweepPage } from "@/server/crm/dialer/sweep";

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
    return "外呼连续取指令测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼连续取指令测试只允许本地 PostgreSQL";
  }
  if (!isolatedSchema.test(parsed.searchParams.get("schema") ?? "")) {
    return "外呼连续取指令测试必须使用隔离 schema";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) throw new Error(configFailure);

const NOW = new Date("2099-12-07T09:00:00+08:00");

async function createDeviceAndSession(userId: string) {
  const token = `global-order-${randomUUID()}-${randomUUID()}`;
  const device = await prisma.crmDialDevice.create({
    data: {
      userId,
      name: "全局排序测试手机",
      tokenHash: hashDialDeviceToken(token),
    },
    select: { id: true },
  });
  await prisma.crmDialSession.create({
    data: {
      startedById: userId,
      deviceId: device.id,
      status: "ACTIVE",
      startedAt: NOW,
    },
  });
  return { deviceId: device.id, token };
}

async function finishCommandWithoutAttempt(commandId: string) {
  await prisma.crmDialCommand.update({
    where: { id: commandId },
    data: {
      status: "COMPLETED",
      completedAt: NOW,
    },
  });
  await prisma.crmCompanyLease.deleteMany({
    where: { commandId },
  });
}

async function finishCommandWithNoAnswer(input: {
  commandId: string;
  actorId: string;
  now: Date;
}) {
  await prisma.$transaction(async (tx) => {
    const command = await tx.crmDialCommand.findUniqueOrThrow({
      where: { id: input.commandId },
      select: {
        companyKey: true,
        phoneKey: true,
      },
    });
    await tx.crmDialAttempt.create({
      data: {
        commandId: input.commandId,
        companyKey: command.companyKey,
        phoneKey: command.phoneKey,
        technicalResult: "NO_ANSWER",
        startedAt: input.now,
        endedAt: input.now,
        durationSeconds: 0,
        operatorId: input.actorId,
      },
    });
    await tx.crmDialCommand.update({
      where: { id: input.commandId },
      data: {
        status: "COMPLETED",
        completedAt: input.now,
      },
    });
    await tx.crmCompanyLease.deleteMany({
      where: { commandId: input.commandId },
    });
  });
}

describe.skipIf(!configuredUrl)(
  "外呼连续取指令的全局游标",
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

    it("选过甲后即使重启会话也继续乙，全部企业轮完才回到甲次优号码", async () => {
      await prisma.crmDialSettings.update({
        where: { id: "default" },
        data: {
          sweepRoundNumber: 1,
          sweepRoundStartedAt: NOW,
          sweepCursorSortKey: null,
          sweepCursorClientId: null,
        },
      });
      const marker = randomUUID();
      const actor = await prisma.user.create({
        data: {
          name: `连续取指令测试${marker}`,
          email: `dialer-order-command-${marker}@example.invalid`,
          passwordHash: "TEST_ONLY",
          role: "CLIENT_ADVISOR",
        },
        select: { id: true },
      });
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          ownerAssignedAt: NOW,
          poolEnteredAt: null,
        },
      });
      const clientA = await prisma.client.create({
        data: {
          id: `order-command-a-${marker}`,
          name: `连续取指令甲-${marker}`,
          type: "COMPANY",
          idNumberBlind: `blind-a-${marker}`,
        },
        select: { id: true },
      });
      const clientB = await prisma.client.create({
        data: {
          id: `order-command-b-${marker}`,
          name: `连续取指令乙-${marker}`,
          type: "COMPANY",
          idNumberBlind: `blind-b-${marker}`,
        },
        select: { id: true },
      });
      await prisma.salesLead.createMany({
        data: [clientA.id, clientB.id].map((clientId, index) => ({
          id: `order-command-lead-${marker}-${index}`,
          clientId,
          title: `连续取指令机会-${index}`,
          createdById: actor.id,
          ownerId: null,
          poolStatus: "POOL",
          poolEnteredAt: new Date(NOW.getTime() - 86_400_000 + index),
          closedAt: null,
        })),
      });
      const phones = [
        {
          clientId: clientA.id,
          phone: "13900001111",
          sourceConfidence: 90,
        },
        {
          clientId: clientB.id,
          phone: "13900002222",
          sourceConfidence: 80,
        },
        {
          clientId: clientA.id,
          phone: "13900003333",
          sourceConfidence: 70,
        },
      ];
      await prisma.crmPhoneNumber.createMany({
        data: phones.map((item) => {
          const phoneKey = deriveDialPhoneKey(item.phone);
          if (!phoneKey) throw new Error("测试号码无法生成盲索引");
          return {
            id: `order-command-phone-${marker}-${item.phone}`,
            clientId: item.clientId,
            companyKey: companyKeyFromClientId(item.clientId),
            phoneKey,
            normalizedPhone: item.phone,
            phoneLast4: item.phone.slice(-4),
            phoneType: "MOBILE" as const,
            role: "CONTACT" as const,
            source: "INTEGRATION_TEST",
            sourceConfidence: item.sourceConfidence,
            isPrimary: false,
            autoDialAllowed: true,
            active: true,
          };
        }),
      });
      const device = await createDeviceAndSession(actor.id);

      const first = await getNextDialCommand(prisma, {
        deviceId: device.deviceId,
        token: device.token,
        maxWaitMs: 0,
        candidateLeadLimit: 2,
        now: () => NOW,
      });
      expect(first?.command.phone).toBe("13900001111");
      await finishCommandWithNoAnswer({
        commandId: first!.command.id,
        actorId: actor.id,
        now: NOW,
      });

      const sweepState =
        await prisma.crmDialSettings.findUniqueOrThrow({
          where: { id: "default" },
          select: {
            sweepRoundNumber: true,
            sweepCursorSortKey: true,
            sweepCursorClientId: true,
          },
        });
      const nextPage = await queryDialSweepPage(prisma, {
        now: NOW,
        state: {
          roundNumber: sweepState.sweepRoundNumber,
          cursorSortKey: sweepState.sweepCursorSortKey,
          cursorClientId: sweepState.sweepCursorClientId,
        },
        companyLimit: 2,
      });
      expect(nextPage.candidate?.clientId).toBe(clientB.id);

      await prisma.crmDialSession.updateMany({
        where: {
          deviceId: device.deviceId,
          status: "ACTIVE",
        },
        data: {
          status: "ENDED",
          endedAt: NOW,
        },
      });
      await prisma.crmDialSession.create({
        data: {
          startedById: actor.id,
          deviceId: device.deviceId,
          status: "ACTIVE",
          startedAt: NOW,
        },
      });

      const second = await getNextDialCommand(prisma, {
        deviceId: device.deviceId,
        token: device.token,
        maxWaitMs: 0,
        candidateLeadLimit: 2,
        now: () => NOW,
      });
      expect(second?.command.phone).toBe("13900002222");
      expect(second?.command.phone).not.toBe("13900003333");
      await finishCommandWithoutAttempt(second!.command.id);

      await expect(
        getNextDialCommand(prisma, {
          deviceId: device.deviceId,
          token: device.token,
          maxWaitMs: 0,
          candidateLeadLimit: 2,
          now: () => NOW,
        }),
      ).resolves.toBeNull();

      const nextRound = await getNextDialCommand(prisma, {
        deviceId: device.deviceId,
        token: device.token,
        maxWaitMs: 0,
        candidateLeadLimit: 2,
        now: () => new Date(NOW.getTime() + 61 * 60_000),
      });
      expect(nextRound?.command.phone).toBe("13900003333");
    }, 60_000);
  },
  60_000,
);
