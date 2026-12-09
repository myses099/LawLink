// @vitest-environment node
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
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
import {
  ackDialCommand,
  completeDialCommand,
  getNextDialCommand,
  progressDialCommand,
  recoverStaleActiveDialCommand,
} from "@/server/crm/dialer/commands";
import { hashDialDeviceToken } from "@/server/crm/dialer/devices";
import { createDialerCommandHooks } from "@/server/crm/dialer/hooks";
import { recordDialBusinessResult } from "@/server/crm/dialer/outcomes";
import {
  endDialSession,
  resumeDialSession,
  startDialSession,
} from "@/server/crm/dialer/sessions";

const configuredUrl =
  process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
const isolatedSchema = /^crm_dialer_test_[a-z0-9_]+$/;
const NOW = new Date("2099-12-07T15:00:00+08:00");
let prisma: PrismaClient;

function validateDatabaseUrl(value: string) {
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "CRM_DIALER_TEST_DATABASE_URL 无效";
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    return "外呼端到端测试只允许 PostgreSQL";
  }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    return "外呼端到端测试只允许本地 PostgreSQL";
  }
  if (!isolatedSchema.test(parsed.searchParams.get("schema") ?? "")) {
    return "外呼端到端测试必须使用隔离 schema";
  }
  return null;
}

const configurationError = validateDatabaseUrl(configuredUrl);
if (configuredUrl && configurationError) {
  throw new Error(configurationError);
}

async function createActor(label: string) {
  const marker = randomUUID();
  return prisma.user.create({
    data: {
      name: `${label}${marker}`,
      email: `dialer-e2e-${marker}@example.invalid`,
      passwordHash: "TEST_ONLY",
      role: "CLIENT_ADVISOR",
    },
    select: { id: true },
  });
}

async function createDevice(userId: string, name: string) {
  const token = `dialer-e2e-${randomUUID()}-${randomUUID()}`;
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
  phoneType?: "MOBILE" | "LANDLINE";
}) {
  const marker = randomUUID();
  const client = await prisma.client.create({
    data: {
      id: `dialer-e2e-client-${marker}`,
      name: `${input.name}-${marker}`,
      type: "COMPANY",
      idNumberBlind: `dialer-e2e-blind-${marker}`,
    },
    select: { id: true, name: true },
  });
  const lead = await prisma.salesLead.create({
    data: {
      clientId: client.id,
      title: `外呼端到端机会-${marker}`,
      createdById: input.actorId,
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
      phoneType: input.phoneType ?? "MOBILE",
      role: "CONTACT",
      source: "DIALER_E2E_TEST",
      sourceConfidence: 70,
      autoDialAllowed:
        (input.phoneType ?? "MOBILE") === "MOBILE",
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

async function isolatePoolLead(
  actorId: string,
  leadId: string,
) {
  await prisma.salesLead.updateMany({
    where: {
      poolStatus: "POOL",
      id: { not: leadId },
    },
    data: {
      poolStatus: "OWNED",
      ownerId: actorId,
      poolEnteredAt: null,
    },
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

async function beginSession(
  actorId: string,
  device: { id: string; token: string },
) {
  await startDialSession(prisma, {
    actorId,
    deviceId: device.id,
    now: NOW,
  });
}

async function nextCommand(
  device: { id: string; token: string },
) {
  const result = await getNextDialCommand(prisma, {
    deviceId: device.id,
    token: device.token,
    maxWaitMs: 0,
    now: () => NOW,
  });
  return result?.command ?? null;
}

describe.skipIf(!configuredUrl)(
  "电脑控制安卓外呼一期 PostgreSQL 端到端",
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
      await resetSweepState();
    });

    it("完成 60 秒通话内标记、领取、跟进和恢复闭环", async () => {
      const actor = await createActor("端到端销售");
      const device = await createDevice(actor.id, "端到端外呼手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "端到端客户",
        phone: "13900002001",
      });
      await isolatePoolLead(actor.id, candidate.lead.id);
      await beginSession(actor.id, device);
      const command = await nextCommand(device);
      if (!command) throw new Error("未取得外呼指令");
      expect(command.clientId).toBe(candidate.client.id);
      expect(command.phone).toBe("13900002001");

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
        hooks: createDialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "PROGRESS",
        progressSeconds: 60,
        now: new Date(NOW.getTime() + 60_000),
        hooks: createDialerCommandHooks(),
      });
      const earlyResult = await recordDialBusinessResult(prisma, {
        actorId: actor.id,
        commandId: command.id,
        result: "WECHAT_ADDED",
        now: new Date(NOW.getTime() + 60_500),
      });
      expect(earlyResult.changed).toBe(true);
      expect(earlyResult.sessionStatus).toBe("PAUSED_WECHAT");
      const recoverable = await nextCommand(device);
      expect(recoverable?.id).toBe(command.id);

      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 75_000),
        now: new Date(NOW.getTime() + 75_000),
        hooks: createDialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "CONNECTED",
        startedAt: NOW,
        endedAt: new Date(NOW.getTime() + 75_000),
        durationSeconds: 75,
        now: new Date(NOW.getTime() + 75_000),
        hooks: createDialerCommandHooks(),
      });

      const [lead, followUp, session, block, attempt] =
        await Promise.all([
          prisma.salesLead.findUniqueOrThrow({
            where: { id: candidate.lead.id },
            select: {
              ownerId: true,
              poolStatus: true,
              stage: true,
            },
          }),
          prisma.clientFollowUp.findFirstOrThrow({
            where: { salesLeadId: candidate.lead.id },
            select: { assigneeId: true, dueAt: true },
          }),
          prisma.crmDialSession.findUniqueOrThrow({
            where: { id: command.sessionId },
            select: {
              status: true,
              processedCount: true,
              connectedCount: true,
              wechatCount: true,
            },
          }),
          prisma.crmDialBlock.findUniqueOrThrow({
            where: {
              scope_scopeKey_reason: {
                scope: "COMPANY",
                scopeKey: candidate.companyKey,
                reason: "WECHAT_ADDED",
              },
            },
            select: { type: true, expiresAt: true },
          }),
          prisma.crmDialAttempt.findUniqueOrThrow({
            where: { commandId: command.id },
            select: {
              id: true,
              technicalResult: true,
              businessResult: true,
              durationSeconds: true,
              endedAt: true,
            },
          }),
        ]);
      expect(lead).toEqual({
        ownerId: actor.id,
        poolStatus: "OWNED",
        stage: "CONTACTED",
      });
      expect(followUp.assigneeId).toBe(actor.id);
      expect(followUp.dueAt.getTime()).toBe(
        new Date(NOW.getTime() + 75_000 + 3 * 86_400_000).getTime(),
      );
      expect(session).toEqual({
        status: "PAUSED_WECHAT",
        processedCount: 1,
        connectedCount: 1,
        wechatCount: 1,
      });
      expect(block.type).toBe("TEMPORARY");
      expect(block.expiresAt?.getTime()).toBe(
        new Date(
          NOW.getTime() + 60_500 + 14 * 86_400_000,
        ).getTime(),
      );
      expect(attempt).toMatchObject({
        technicalResult: "CONNECTED",
        businessResult: "WECHAT_ADDED",
        durationSeconds: 75,
        endedAt: new Date(NOW.getTime() + 75_000),
      });

      const auditRows = await prisma.auditLog.findMany({
        where: {
          OR: [
            { targetType: "CrmDialCommand", targetId: command.id },
            {
              targetType: "CrmDialAttempt",
              targetId: attempt.id,
            },
          ],
        },
        select: { detail: true },
      });
      expect(JSON.stringify(auditRows)).not.toContain(
        "13900002001",
      );

      await prisma.crmDialDevice.update({
        where: { id: device.id },
        data: {
          lastHeartbeatAt: new Date(NOW.getTime() + 75_000),
        },
      });
      const resumed = await resumeDialSession(prisma, {
        actorId: actor.id,
        sessionId: command.sessionId,
        now: new Date(NOW.getTime() + 76_000),
      });
      expect(resumed.status).toBe("ACTIVE");
      const ended = await endDialSession(prisma, {
        actorId: actor.id,
        sessionId: command.sessionId,
        now: new Date(NOW.getTime() + 77_000),
      });
      expect(ended.status).toBe("ENDED");
    }, 30_000);

    it("无通话记录权限的长通话保持 UNKNOWN 且不自动暂停", async () => {
      const actor = await createActor("基础模式销售");
      const device = await createDevice(actor.id, "基础模式手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "基础模式企业",
        phone: "13900002003",
      });
      await isolatePoolLead(actor.id, candidate.lead.id);
      await beginSession(actor.id, device);
      const command = await nextCommand(device);
      if (!command) throw new Error("未取得基础模式外呼指令");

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
        hooks: createDialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        durationSeconds: 75,
        endedAt: new Date(NOW.getTime() + 75_000),
        now: new Date(NOW.getTime() + 75_000),
        hooks: createDialerCommandHooks(),
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true, wechatCount: true },
        }),
      ).toEqual({ status: "ACTIVE", wechatCount: 0 });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: command.id },
        }),
      ).toBeNull();

      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "UNKNOWN",
        startedAt: NOW,
        endedAt: new Date(NOW.getTime() + 75_000),
        durationSeconds: 75,
        now: new Date(NOW.getTime() + 75_000),
        hooks: createDialerCommandHooks(),
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true, wechatCount: true },
        }),
      ).toEqual({ status: "ACTIVE", wechatCount: 0 });
      expect(
        await prisma.crmDialAttempt.findUniqueOrThrow({
          where: { commandId: command.id },
          select: {
            technicalResult: true,
            durationSeconds: true,
          },
        }),
      ).toEqual({
        technicalResult: "UNKNOWN",
        durationSeconds: 75,
      });
    }, 30_000);

    it("断网补传使用客户端真实时长，不因服务端接收延迟误暂停", async () => {
      const actor = await createActor("补传计时销售");
      const device = await createDevice(actor.id, "补传计时手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "补传计时企业",
        phone: "13900002004",
      });
      await isolatePoolLead(actor.id, candidate.lead.id);
      await beginSession(actor.id, device);
      const command = await nextCommand(device);
      if (!command) throw new Error("未取得补传计时外呼指令");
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
        hooks: createDialerCommandHooks(),
      });
      const realEndedAt = new Date(
        NOW.getTime() + 20_000,
      );
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: realEndedAt,
        now: realEndedAt,
        hooks: createDialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "CONNECTED",
        startedAt: NOW,
        endedAt: realEndedAt,
        durationSeconds: 20,
        now: new Date(NOW.getTime() + 80_000),
        hooks: createDialerCommandHooks(),
      });

      expect(
        await prisma.crmDialAttempt.findUniqueOrThrow({
          where: { commandId: command.id },
          select: {
            technicalResult: true,
            endedAt: true,
            durationSeconds: true,
          },
        }),
      ).toEqual({
        technicalResult: "CONNECTED",
        endedAt: realEndedAt,
        durationSeconds: 20,
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true },
        }),
      ).toEqual({ status: "ACTIVE" });
    }, 30_000);

    it("设备掉线后重新心跳会收敛悬挂指令并暂停会话", async () => {
      const actor = await createActor("掉线恢复销售");
      const device = await createDevice(actor.id, "掉线恢复手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "掉线恢复企业",
        phone: "13900002005",
      });
      await isolatePoolLead(actor.id, candidate.lead.id);
      await beginSession(actor.id, device);
      const command = await nextCommand(device);
      if (!command) throw new Error("未取得掉线恢复外呼指令");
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
        hooks: createDialerCommandHooks(),
      });
      await prisma.crmDialDevice.update({
        where: { id: device.id },
        data: {
          lastHeartbeatAt: new Date(
            NOW.getTime() - 3 * 60_000,
          ),
        },
      });

      await expect(
        recoverStaleActiveDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          activeCommandId: command.id,
          now: NOW,
          hooks: createDialerCommandHooks(),
        }),
      ).resolves.toBeNull();
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: command.id },
          select: { status: true },
        }),
      ).toEqual({ status: "DIALING" });

      const realEndedAt = new Date(
        NOW.getTime() + 30_000,
      );
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: realEndedAt,
        now: realEndedAt,
        hooks: createDialerCommandHooks(),
      });
      const recoveryNow = new Date(
        NOW.getTime() + 3 * 60_000,
      );
      const recovered = await recoverStaleActiveDialCommand(
        prisma,
        {
          deviceId: device.id,
          token: device.token,
          now: recoveryNow,
          hooks: createDialerCommandHooks(),
        },
      );
      expect(recovered?.command.id).toBe(command.id);
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: command.id },
          select: { status: true, failureCode: true },
        }),
      ).toEqual({
        status: "COMPLETED",
        failureCode: "DEVICE_RECONNECT_TIMEOUT",
      });
      expect(
        await prisma.crmDialAttempt.findUniqueOrThrow({
          where: { commandId: command.id },
          select: {
            technicalResult: true,
            endedAt: true,
            durationSeconds: true,
          },
        }),
      ).toEqual({
        technicalResult: "FAILED",
        endedAt: realEndedAt,
        durationSeconds: 0,
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: {
            status: true,
            pauseReason: true,
            currentCommandId: true,
          },
        }),
      ).toEqual({
        status: "PAUSED",
        pauseReason: "DEVICE_OFFLINE",
        currentCommandId: null,
      });
      expect(
        await prisma.crmCompanyLease.count({
          where: { commandId: command.id },
        }),
      ).toBe(0);
    }, 30_000);

    it("固话不会进入自动外呼候选", async () => {
      const actor = await createActor("固话测试销售");
      const device = await createDevice(actor.id, "固话测试手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "只有固话的企业",
        phone: "01088886666",
        phoneType: "LANDLINE",
      });
      await isolatePoolLead(actor.id, candidate.lead.id);
      await beginSession(actor.id, device);
      await expect(nextCommand(device)).resolves.toBeNull();
    }, 20_000);

    it("设备令牌不能确认另一账号的外呼指令", async () => {
      const actorA = await createActor("越权测试销售甲");
      const deviceA = await createDevice(actorA.id, "越权测试手机甲");
      const candidateA = await createCandidate({
        actorId: actorA.id,
        name: "越权测试企业甲",
        phone: "13900002002",
      });
      await isolatePoolLead(actorA.id, candidateA.lead.id);
      await beginSession(actorA.id, deviceA);
      const commandA = await nextCommand(deviceA);
      if (!commandA) throw new Error("未取得甲的外呼指令");

      const actorB = await createActor("越权测试销售乙");
      const deviceB = await createDevice(actorB.id, "越权测试手机乙");
      await expect(
        ackDialCommand(prisma, {
          deviceId: deviceB.id,
          token: deviceB.token,
          commandId: commandA.id,
          now: NOW,
        }),
      ).rejects.toThrow("无权操作其他设备或账号的外呼指令");
    }, 20_000);
  },
);
