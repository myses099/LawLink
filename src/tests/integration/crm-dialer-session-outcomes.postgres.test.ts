// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";
import { dialerCommandHooks } from "@/server/crm/dialer/actions";
import {
  ackDialCommand,
  completeDialCommand,
  getNextDialCommand,
  progressDialCommand,
} from "@/server/crm/dialer/commands";
import { hashDialDeviceToken } from "@/server/crm/dialer/devices";
import { recordDialBusinessResult } from "@/server/crm/dialer/outcomes";
import {
  endDialSession,
  pauseDialSession,
  resumeDialSession,
  startDialSession,
} from "@/server/crm/dialer/sessions";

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
    return "外呼状态机测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼状态机测试只允许本地 PostgreSQL";
  }
  if (!isolatedSchema.test(parsed.searchParams.get("schema") ?? "")) {
    return "外呼状态机测试必须使用隔离 schema";
  }
  return null;
}

const configFailure = databaseUrlFailure(configuredUrl);
if (configuredUrl && configFailure) throw new Error(configFailure);

const NOW = new Date("2026-12-07T11:00:00+08:00");

async function createActor() {
  const marker = randomUUID();
  return prisma.user.create({
    data: {
      name: `外呼状态机测试${marker}`,
      email: `dialer-outcome-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: "CLIENT_ADVISOR",
    },
    select: { id: true },
  });
}

async function createDevice(userId: string, name: string) {
  const token = `session-outcome-${randomUUID()}-${randomUUID()}`;
  const device = await prisma.crmDialDevice.create({
    data: {
      userId,
      name,
      tokenHash: hashDialDeviceToken(token),
      online: true,
      lastHeartbeatAt: NOW,
    },
    select: { id: true },
  });
  return { id: device.id, token };
}

async function createCandidate(input: {
  actorId: string;
  name: string;
  phone: string;
}) {
  const marker = randomUUID();
  const client = await prisma.client.create({
    data: {
      id: `outcome-client-${marker}`,
      name: `${input.name}-${marker}`,
      type: "COMPANY",
      idNumberBlind: `blind-${marker}`,
    },
    select: { id: true, name: true },
  });
  const lead = await prisma.salesLead.create({
    data: {
      clientId: client.id,
      title: `外呼状态机机会-${marker}`,
      createdById: input.actorId,
      ownerId: null,
      poolStatus: "POOL",
      poolEnteredAt: new Date(NOW.getTime() - 86_400_000),
      closedAt: null,
      stage: "NEW",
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
      role: "CONTACT",
      source: "INTEGRATION_TEST",
      sourceConfidence: 70,
      autoDialAllowed: true,
      active: true,
    },
    select: { id: true },
  });
  return {
    client,
    lead,
    phone,
    companyKey: companyKeyFromClientId(client.id),
  };
}

async function getCommand(
  actorId: string,
  device: { id: string; token: string },
) {
  await startDialSession(prisma, {
    actorId,
    deviceId: device.id,
    now: NOW,
  });
  const next = await getNextDialCommand(prisma, {
    deviceId: device.id,
    token: device.token,
    maxWaitMs: 0,
    now: () => NOW,
  });
  if (!next) throw new Error("测试未取得外呼指令");
  return next.command;
}

describe.skipIf(!configuredUrl)(
  "外呼会话与结果状态机 PostgreSQL",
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

    it("会话开始、暂停、恢复、结束均校验设备归属", async () => {
      const actor = await createActor();
      const other = await createActor();
      const device = await createDevice(actor.id, "会话控制手机");
      const session = await startDialSession(prisma, {
        actorId: actor.id,
        deviceId: device.id,
        now: NOW,
      });
      expect(session.status).toBe("ACTIVE");

      await expect(
        pauseDialSession(prisma, {
          actorId: other.id,
          sessionId: session.id,
          now: NOW,
        }),
      ).rejects.toThrow("无权操作其他销售的外呼会话");

      await expect(
        pauseDialSession(prisma, {
          actorId: actor.id,
          sessionId: session.id,
          now: NOW,
        }),
      ).resolves.toMatchObject({ status: "PAUSED" });
      await prisma.crmDialDevice.update({
        where: { id: device.id },
        data: {
          lastHeartbeatAt: new Date(NOW.getTime() - 120_000),
        },
      });
      await expect(
        resumeDialSession(prisma, {
          actorId: actor.id,
          sessionId: session.id,
          now: NOW,
        }),
      ).rejects.toThrow("外呼手机当前离线");
      await prisma.crmDialDevice.update({
        where: { id: device.id },
        data: { lastHeartbeatAt: NOW },
      });
      await expect(
        resumeDialSession(prisma, {
          actorId: actor.id,
          sessionId: session.id,
          now: NOW,
        }),
      ).resolves.toMatchObject({ status: "ACTIVE" });
      await expect(
        endDialSession(prisma, {
          actorId: actor.id,
          sessionId: session.id,
          now: NOW,
        }),
      ).resolves.toMatchObject({ status: "ENDED" });
    });

    it("未接释放企业锁并保留公海机会，接通后领取客户并创建三天跟进", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "结果状态手机");
      const missed = await createCandidate({
        actorId: actor.id,
        name: "未接企业",
        phone: "13900001001",
      });
      const missedCommand = await getCommand(actor.id, device);
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: missedCommand.id,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: missedCommand.id,
        event: "DIALING",
        now: NOW,
        hooks: await dialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: missedCommand.id,
        event: "CALL_ENDED",
        endedAt: NOW,
        now: NOW,
        hooks: await dialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: missedCommand.id,
        technicalResult: "NO_ANSWER",
        startedAt: NOW,
        endedAt: NOW,
        durationSeconds: 0,
        now: NOW,
        hooks: await dialerCommandHooks(),
      });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: missedCommand.id },
          select: { technicalResult: true },
        }),
      ).toEqual({ technicalResult: "NO_ANSWER" });
      expect(
        await prisma.salesLead.findUniqueOrThrow({
          where: { id: missed.lead.id },
          select: { poolStatus: true, ownerId: true },
        }),
      ).toEqual({ poolStatus: "POOL", ownerId: null });
      expect(
        await prisma.crmCompanyLease.findUnique({
          where: { commandId: missedCommand.id },
        }),
      ).toBeNull();

      await endDialSession(prisma, {
        actorId: actor.id,
        sessionId: missedCommand.sessionId,
        now: NOW,
      });
      const connected = await createCandidate({
        actorId: actor.id,
        name: "接通企业",
        phone: "13900001002",
      });
      const connectedCommand = await getCommand(actor.id, device);
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: connectedCommand.id,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: connectedCommand.id,
        event: "DIALING",
        now: NOW,
        hooks: await dialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: connectedCommand.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 20_000),
        now: new Date(NOW.getTime() + 20_000),
        hooks: await dialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: connectedCommand.id,
        technicalResult: "CONNECTED",
        startedAt: NOW,
        endedAt: new Date(NOW.getTime() + 20_000),
        durationSeconds: 20,
        now: new Date(NOW.getTime() + 20_000),
        hooks: await dialerCommandHooks(),
      });

      const lead = await prisma.salesLead.findUniqueOrThrow({
        where: { id: connected.lead.id },
        select: {
          ownerId: true,
          poolStatus: true,
          nextFollowUpAt: true,
        },
      });
      expect(lead).toMatchObject({
        ownerId: actor.id,
        poolStatus: "OWNED",
        nextFollowUpAt: new Date(
          NOW.getTime() + 20_000 + 3 * 86_400_000,
        ),
      });
      expect(
        await prisma.clientFollowUp.count({
          where: { salesLeadId: connected.lead.id },
        }),
      ).toBe(1);
      expect(
        await prisma.clientActivity.count({
          where: { salesLeadId: connected.lead.id },
        }),
      ).toBe(1);
    }, 30_000);

    it("60 秒暂停幂等，已加微信企业停呼 14 天", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "微信暂停手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "微信企业",
        phone: "13900001003",
      });
      const command = await getCommand(actor.id, device);
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "DIALING",
        now: NOW,
        hooks: await dialerCommandHooks(),
      });
      for (let index = 0; index < 2; index += 1) {
        await progressDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: command.id,
          event: "PROGRESS",
          progressSeconds: 60,
          now: new Date(NOW.getTime() + 60_000),
          hooks: await dialerCommandHooks(),
        });
      }
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true, wechatCount: true },
        }),
      ).toEqual({ status: "PAUSED_WECHAT", wechatCount: 1 });

      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 60_000),
        now: new Date(NOW.getTime() + 60_000),
        hooks: await dialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "CONNECTED",
        startedAt: NOW,
        endedAt: new Date(NOW.getTime() + 60_000),
        durationSeconds: 60,
        now: new Date(NOW.getTime() + 60_000),
        hooks: await dialerCommandHooks(),
      });
      const otherActor = await createActor();
      await expect(
        recordDialBusinessResult(prisma, {
          actorId: otherActor.id,
          commandId: command.id,
          result: "WECHAT_ADDED",
          now: new Date(NOW.getTime() + 61_000),
        }),
      ).rejects.toThrow("无权标记其他销售的通话结果");
      const first = await recordDialBusinessResult(prisma, {
        actorId: actor.id,
        commandId: command.id,
        result: "WECHAT_ADDED",
        now: new Date(NOW.getTime() + 61_000),
      });
      const duplicate = await recordDialBusinessResult(prisma, {
        actorId: actor.id,
        commandId: command.id,
        result: "WECHAT_ADDED",
        now: new Date(NOW.getTime() + 62_000),
      });
      expect(first.changed).toBe(true);
      expect(duplicate.changed).toBe(false);
      const block = await prisma.crmDialBlock.findUniqueOrThrow({
        where: {
          scope_scopeKey_reason: {
            scope: "COMPANY",
            scopeKey: candidate.companyKey,
            reason: "WECHAT_ADDED",
          },
        },
        select: { type: true, expiresAt: true },
      });
      expect(block.type).toBe("TEMPORARY");
      expect(block.expiresAt?.getTime()).toBe(
        new Date(NOW.getTime() + 61_000 + 14 * 86_400_000).getTime(),
      );
    }, 30_000);

    it("投诉永久停呼企业与精确号码并结束会话", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "投诉停呼手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "投诉企业",
        phone: "13900001004",
      });
      const command = await getCommand(actor.id, device);
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "DIALING",
        now: NOW,
        hooks: await dialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 20_000),
        now: new Date(NOW.getTime() + 20_000),
        hooks: await dialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "CONNECTED",
        startedAt: NOW,
        endedAt: new Date(NOW.getTime() + 20_000),
        durationSeconds: 20,
        now: new Date(NOW.getTime() + 20_000),
        hooks: await dialerCommandHooks(),
      });

      await recordDialBusinessResult(prisma, {
        actorId: actor.id,
        commandId: command.id,
        result: "COMPLAINT",
        now: new Date(NOW.getTime() + 21_000),
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true },
        }),
      ).toEqual({ status: "ENDED" });
      const permanent = await prisma.crmDialBlock.findMany({
        where: {
          reason: "COMPLAINT",
          type: "PERMANENT",
          clearedAt: null,
        },
        select: { scope: true, scopeKey: true },
      });
      expect(permanent).toEqual(
        expect.arrayContaining([
          {
            scope: "COMPANY",
            scopeKey: candidate.companyKey,
          },
        ]),
      );
      expect(
        permanent.some(
          (block) =>
            block.scope === "PHONE" &&
            block.scopeKey.length === 64,
        ),
      ).toBe(true);
    }, 30_000);
  },
  90_000,
);
