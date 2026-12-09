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
    return "外呼轮转测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼轮转测试只允许本地 PostgreSQL";
  }
  if (!isolatedSchema.test(parsed.searchParams.get("schema") ?? "")) {
    return "外呼轮转测试必须使用隔离 schema";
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
      name: `外呼轮转测试${marker}`,
      email: `dialer-pagination-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: "CLIENT_ADVISOR",
    },
    select: { id: true },
  });
}

async function createDevice(userId: string, name: string) {
  const token = `pagination-${randomUUID()}-${randomUUID()}`;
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

async function createPoolCandidate(input: {
  actorId: string;
  name: string;
  phoneType: "MOBILE" | "LANDLINE";
  phone: string;
  poolEnteredAt: Date;
}) {
  const marker = randomUUID();
  const client = await prisma.client.create({
    data: {
      name: input.name,
      type: "COMPANY",
      idNumberBlind: `blind-${marker}`,
    },
    select: { id: true },
  });
  const lead = await prisma.salesLead.create({
    data: {
      clientId: client.id,
      title: `轮转机会-${marker}`,
      createdById: input.actorId,
      ownerId: null,
      poolStatus: "POOL",
      poolEnteredAt: input.poolEnteredAt,
      closedAt: null,
    },
    select: { id: true },
  });
  const phoneKey = deriveDialPhoneKey(input.phone);
  if (!phoneKey) throw new Error("测试号码无法生成盲索引");
  await prisma.crmPhoneNumber.create({
    data: {
      clientId: client.id,
      companyKey: companyKeyFromClientId(client.id),
      phoneKey,
      normalizedPhone: input.phone,
      phoneLast4: input.phone.slice(-4),
      phoneType: input.phoneType,
      role: "CONTACT",
      source: "INTEGRATION_TEST",
      sourceConfidence: 70,
      autoDialAllowed: input.phoneType === "MOBILE",
      active: true,
    },
  });
  return { clientId: client.id, leadId: lead.id };
}

async function createLargeCandidateWindow(actorId: string) {
  const base = NOW.getTime() - 86_400_000;
  const records = Array.from({ length: 201 }, (_, index) => {
    const clientId = `rotation-client-${randomUUID()}`;
    const leadId = `rotation-lead-${randomUUID()}`;
    return {
      index,
      clientId,
      leadId,
      poolEnteredAt: new Date(base + index * 1_000),
      phoneType: index < 200 ? "LANDLINE" : "MOBILE",
      phone: index < 200 ? "01012345678" : "13900000999",
    } as const;
  });

  await prisma.client.createMany({
    data: records.map((record) => ({
      id: record.clientId,
      name: `轮转企业-${record.index}`,
      type: "COMPANY",
      idNumberBlind: `blind-${record.clientId}`,
    })),
  });
  await prisma.salesLead.createMany({
    data: records.map((record) => ({
      id: record.leadId,
      clientId: record.clientId,
      title: `轮转机会-${record.index}`,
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
        id: `rotation-phone-${randomUUID()}`,
        clientId: record.clientId,
        companyKey: companyKeyFromClientId(record.clientId),
        phoneKey,
        normalizedPhone: record.phone,
        phoneLast4: record.phone.slice(-4),
        phoneType: record.phoneType,
        role: "CONTACT" as const,
        source: "INTEGRATION_TEST",
        sourceConfidence: 70,
        autoDialAllowed: record.phoneType === "MOBILE",
        active: true,
      };
    }),
  });

  return records;
}

describe.skipIf(!configuredUrl)(
  "外呼清理与候选轮转 PostgreSQL",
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

    it("设备 A 离线后本轮不回退，轮末才从下一轮重新取得同企业", async () => {
      await resetSweepState();
      const actorA = await createActor();
      const actorB = await createActor();
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actorA.id,
          ownerAssignedAt: NOW,
          poolEnteredAt: null,
        },
      });
      const deviceA = await createDevice(actorA.id, "离线设备 A");
      const deviceB = await createDevice(actorB.id, "在线设备 B");
      await createSession(actorA.id, deviceA.id);
      await createSession(actorB.id, deviceB.id);
      const candidate = await createPoolCandidate({
        actorId: actorA.id,
        name: `离线占锁企业-${randomUUID()}`,
        phoneType: "MOBILE",
        phone: `138${Date.now().toString().slice(-8)}`,
        poolEnteredAt: NOW,
      });

      const first = await getNextDialCommand(prisma, {
        deviceId: deviceA.id,
        token: deviceA.token,
        maxWaitMs: 0,
        now: () => NOW,
      });
      expect(first?.command.clientId).toBe(candidate.clientId);

      const second = await getNextDialCommand(prisma, {
        deviceId: deviceB.id,
        token: deviceB.token,
        maxWaitMs: 0,
        now: () => new Date(NOW.getTime() + 31_000),
      });

      expect(second).toBeNull();
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: first!.command.id },
          select: { status: true },
        }),
      ).toEqual({ status: "EXPIRED" });
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId: first!.command.id },
        }),
      ).toBeNull();

      const nextRound = await getNextDialCommand(prisma, {
        deviceId: deviceB.id,
        token: deviceB.token,
        maxWaitMs: 0,
        now: () => new Date(NOW.getTime() + 32_000),
      });
      expect(nextRound?.command.clientId).toBe(candidate.clientId);
    }, 30_000);

    it("超过 200 条首批全淘汰时轮转到后页，最终全淘汰后安全结束", async () => {
      await resetSweepState();
      const actor = await createActor();
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          ownerAssignedAt: NOW,
          poolEnteredAt: null,
        },
      });
      const device = await createDevice(actor.id, "轮转设备");
      await createSession(actor.id, device.id);
      const records = await createLargeCandidateWindow(actor.id);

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
      expect(selected?.command.phone).toBe("13900000999");

      await prisma.$transaction(async (tx) => {
        await tx.crmDialCommand.update({
          where: { id: selected!.command.id },
          data: { status: "COMPLETED", completedAt: NOW },
        });
        await tx.crmCompanyLease.deleteMany({
          where: { commandId: selected!.command.id },
        });
        await tx.crmPhoneNumber.updateMany({
          where: {
            clientId: {
              in: records.map((record) => record.clientId),
            },
          },
          data: { active: false, autoDialAllowed: false },
        });
      });

      await expect(
        getNextDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          maxWaitMs: 0,
          candidateLeadLimit: 200,
          now: () => new Date(NOW.getTime() + 1_000),
        }),
      ).resolves.toBeNull();
    }, 60_000);
  },
  60_000,
);
