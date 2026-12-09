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
import { createDialerCommandHooks } from "@/server/crm/dialer/hooks";
import {
  ackDialCommand,
  completeDialCommand,
  getNextDialCommand,
  progressDialCommand,
} from "@/server/crm/dialer/commands";
import {
  hashDialDeviceToken,
  revokeDialDevice,
} from "@/server/crm/dialer/devices";
import {
  markDialAttemptDecisionMaker,
  recordDialBusinessResult,
} from "@/server/crm/dialer/outcomes";
import {
  controlDeviceDialSession,
  endDialSession,
  getDeviceDialSessionStatus,
  pauseDialSession,
  resumeDialSession,
  startDialSession,
} from "@/server/crm/dialer/sessions";
import { lockDialerStateTx } from "@/server/crm/dialer/locks";
import { syncPermanentDialBlocks } from "@/server/crm/dialer/blocks";

const configuredUrl = process.env.CRM_DIALER_TEST_DATABASE_URL?.trim() ?? "";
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

const NOW = new Date("2099-12-07T11:00:00+08:00");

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
  role?: "DECISION_MAKER" | "CONTACT";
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
      role: input.role ?? "CONTACT",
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

    it("设备 token 只能查看和控制自己账号的会话", async () => {
      const actor = await createActor();
      const other = await createActor();
      const device = await createDevice(actor.id, "本人会话手机");
      const otherDevice = await createDevice(
        other.id,
        "他人会话手机",
      );
      const session = await startDialSession(prisma, {
        actorId: actor.id,
        deviceId: device.id,
        now: NOW,
      });

      await expect(
        getDeviceDialSessionStatus(prisma, {
          token: otherDevice.token,
          now: NOW,
        }),
      ).resolves.toEqual({ session: null, deviceOnline: true });
      await expect(
        controlDeviceDialSession(prisma, {
          token: otherDevice.token,
          action: "pause",
          now: NOW,
        }),
      ).resolves.toEqual({ session: null });
      await expect(
        prisma.crmDialSession.findUniqueOrThrow({
          where: { id: session.id },
          select: { status: true, pauseReason: true },
        }),
      ).resolves.toEqual({
        status: "ACTIVE",
        pauseReason: null,
      });

      await expect(
        getDeviceDialSessionStatus(prisma, {
          token: device.token,
          now: NOW,
        }),
      ).resolves.toEqual({
        deviceOnline: true,
        session: {
          status: "ACTIVE",
          pauseReason: null,
          currentCommandId: null,
        },
      });
      await expect(
        controlDeviceDialSession(prisma, {
          token: device.token,
          action: "pause",
          now: NOW,
        }),
      ).resolves.toEqual({
        session: {
          status: "PAUSED",
          pauseReason: "MANUAL_PAUSE",
          currentCommandId: null,
        },
      });
      await expect(
        controlDeviceDialSession(prisma, {
          token: device.token,
          action: "resume",
          now: NOW,
        }),
      ).resolves.toEqual({
        session: {
          status: "ACTIVE",
          pauseReason: null,
          currentCommandId: null,
        },
      });
      await expect(
        getDeviceDialSessionStatus(prisma, {
          token: otherDevice.token,
          now: NOW,
        }),
      ).resolves.toEqual({ session: null, deviceOnline: true });
    });

    it("同一销售的新设备不能读取或控制旧设备撤销后的暂停会话", async () => {
      const actor = await createActor();
      const oldDevice = await createDevice(
        actor.id,
        "旧会话手机",
      );
      const oldSession = await startDialSession(prisma, {
        actorId: actor.id,
        deviceId: oldDevice.id,
        now: NOW,
      });

      await revokeDialDevice(prisma, {
        deviceId: oldDevice.id,
        byUserId: actor.id,
        revocationReason: "TEST_REPLACE_DEVICE",
        now: NOW,
      });
      const newDevice = await createDevice(
        actor.id,
        "新会话手机",
      );

      await expect(
        getDeviceDialSessionStatus(prisma, {
          token: newDevice.token,
          now: NOW,
        }),
      ).resolves.toEqual({ session: null, deviceOnline: true });
      await expect(
        controlDeviceDialSession(prisma, {
          token: newDevice.token,
          action: "pause",
          now: NOW,
        }),
      ).resolves.toEqual({ session: null });
      await expect(
        getDeviceDialSessionStatus(prisma, {
          token: oldDevice.token,
          now: NOW,
        }),
      ).rejects.toMatchObject({
        code: "INVALID_DEVICE",
        status: 401,
      });
      const newSession = await startDialSession(prisma, {
        actorId: actor.id,
        deviceId: newDevice.id,
        now: new Date(NOW.getTime() + 1_000),
      });
      expect(newSession).toMatchObject({
        deviceId: newDevice.id,
        status: "ACTIVE",
      });
      await expect(
        getDeviceDialSessionStatus(prisma, {
          token: newDevice.token,
          now: NOW,
        }),
      ).resolves.toEqual({
        deviceOnline: true,
        session: {
          status: "ACTIVE",
          pauseReason: null,
          currentCommandId: null,
        },
      });
      await expect(
        prisma.crmDialSession.findUniqueOrThrow({
          where: { id: oldSession.id },
          select: {
            deviceId: true,
            status: true,
            pauseReason: true,
          },
        }),
      ).resolves.toEqual({
        deviceId: oldDevice.id,
        status: "PAUSED",
        pauseReason: "DEVICE_REVOKED",
      });
      await expect(
        prisma.crmDialSession.findUniqueOrThrow({
          where: { id: newSession.id },
          select: {
            deviceId: true,
            status: true,
            endedAt: true,
          },
        }),
      ).resolves.toEqual({
        deviceId: newDevice.id,
        status: "ACTIVE",
        endedAt: null,
      });
    });

    it("同一设备并发启动只保留一个开放会话", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "并发启动手机");

      const results = await Promise.all([
        startDialSession(prisma, {
          actorId: actor.id,
          deviceId: device.id,
          now: NOW,
        }),
        startDialSession(prisma, {
          actorId: actor.id,
          deviceId: device.id,
          now: NOW,
        }),
      ]);

      expect(results[0].id).toBe(results[1].id);
      expect(results[0]).toMatchObject({
        deviceId: device.id,
        status: "ACTIVE",
      });
      expect(
        await prisma.crmDialSession.count({
          where: {
            startedById: actor.id,
            deviceId: device.id,
            endedAt: null,
            status: {
              in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"],
            },
          },
        }),
      ).toBe(1);
    });

    it("Serializable 并发暂停不产生 500 或部分写入", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "并发暂停手机");
      const session = await startDialSession(prisma, {
        actorId: actor.id,
        deviceId: device.id,
        now: NOW,
      });

      const results = await Promise.allSettled([
        controlDeviceDialSession(prisma, {
          token: device.token,
          action: "pause",
          now: NOW,
        }),
        controlDeviceDialSession(prisma, {
          token: device.token,
          action: "pause",
          now: NOW,
        }),
      ]);

      for (const result of results) {
        if (result.status === "fulfilled") {
          expect(result.value.session?.status).toBe("PAUSED");
        } else {
          expect(result.reason).toMatchObject({
            name: "DialerApiError",
            code: "SESSION_CONFLICT",
            status: 409,
            retryable: true,
          });
        }
      }
      expect(
        results.some((result) => result.status === "fulfilled"),
      ).toBe(true);
      await expect(
        prisma.crmDialSession.findUniqueOrThrow({
          where: { id: session.id },
          select: {
            status: true,
            pauseReason: true,
            currentCommandId: true,
          },
        }),
      ).resolves.toEqual({
        status: "PAUSED",
        pauseReason: "MANUAL_PAUSE",
        currentCommandId: null,
      });
      expect(
        await prisma.auditLog.count({
          where: {
            action: "CRM_DIAL_SESSION_PAUSE",
            targetType: "CrmDialSession",
            targetId: session.id,
          },
        }),
      ).toBe(1);
    });

    it("设备长轮询持有全局锁时，暂停仍通过会话行优先完成", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "锁竞争暂停手机");
      const session = await startDialSession(prisma, {
        actorId: actor.id,
        deviceId: device.id,
        now: NOW,
      });

      let releaseLock = () => {};
      let markLocked = () => {};
      const lockHeld = new Promise<void>((resolve) => {
        markLocked = resolve;
      });
      const release = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await lockDialerStateTx(tx);
          markLocked();
          await release;
        },
        { timeout: 10_000 },
      );

      await lockHeld;
      try {
        await expect(
          pauseDialSession(prisma, {
            actorId: actor.id,
            sessionId: session.id,
            pauseReason: "全局锁竞争下的高优先级暂停",
            now: new Date(NOW.getTime() + 1_000),
          }),
        ).resolves.toMatchObject({ status: "PAUSED" });
      } finally {
        releaseLock();
        await holder;
      }
    }, 15_000);

    it("通话进行中禁止结束会话，避免遗留活动指令和提前释放企业锁", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "通话中结束手机");
      await createCandidate({
        actorId: actor.id,
        name: "通话中企业",
        phone: "13900001006",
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
        hooks: createDialerCommandHooks(),
      });

      await expect(
        endDialSession(prisma, {
          actorId: actor.id,
          sessionId: command.sessionId,
          now: NOW,
        }),
      ).rejects.toThrow("当前通话尚未结束");
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: command.id },
          select: { status: true },
        }),
      ).toEqual({ status: "DIALING" });
      expect(
        await prisma.crmCompanyLease.count({
          where: { commandId: command.id },
        }),
      ).toBe(1);

      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        now: NOW,
        hooks: createDialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "FAILED",
        failureCode: "DEVICE_CALL_FAILED",
        now: NOW,
        hooks: createDialerCommandHooks(),
      });
      await expect(
        endDialSession(prisma, {
          actorId: actor.id,
          sessionId: command.sessionId,
          now: NOW,
        }),
      ).resolves.toMatchObject({ status: "ENDED" });
    }, 30_000);

    it("指令定向过期和撤销设备都会清除当前指令指针", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "指针清理手机");
      await createCandidate({
        actorId: actor.id,
        name: "指针清理企业甲",
        phone: "13900001011",
      });
      const expiredCommand = await getCommand(actor.id, device);
      await prisma.crmDialCommand.update({
        where: { id: expiredCommand.id },
        data: { expiresAt: new Date(NOW.getTime() - 1) },
      });
      await expect(
        ackDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: expiredCommand.id,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "COMMAND_EXPIRED" });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: expiredCommand.sessionId },
          select: { currentCommandId: true },
        }),
      ).toEqual({ currentCommandId: null });

      await endDialSession(prisma, {
        actorId: actor.id,
        sessionId: expiredCommand.sessionId,
        now: NOW,
      });
      await resetSweepState();
      await createCandidate({
        actorId: actor.id,
        name: "指针清理企业乙",
        phone: "13900001012",
      });
      const activeCommand = await getCommand(actor.id, device);
      await revokeDialDevice(prisma, {
        deviceId: device.id,
        byUserId: actor.id,
        now: NOW,
      });
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: activeCommand.id },
          select: { status: true },
        }),
      ).toEqual({ status: "CANCELED" });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: activeCommand.sessionId },
          select: {
            status: true,
            currentCommandId: true,
          },
        }),
      ).toEqual({
        status: "PAUSED",
        currentCommandId: null,
      });
    }, 30_000);

    it("未接释放企业锁并保留公海机会，接通后领取客户并创建三天跟进", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "结果状态手机");
      const missed = await createCandidate({
        actorId: actor.id,
        name: "未接企业",
        phone: "13900001001",
      });
      const missedCommand = await getCommand(actor.id, device);
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: missedCommand.sessionId },
          select: { currentCommandId: true },
        }),
      ).toEqual({ currentCommandId: missedCommand.id });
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
        hooks: createDialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: missedCommand.id,
        event: "CALL_ENDED",
        endedAt: NOW,
        now: NOW,
        hooks: createDialerCommandHooks(),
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
        hooks: createDialerCommandHooks(),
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
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: missedCommand.sessionId },
          select: { currentCommandId: true },
        }),
      ).toEqual({ currentCommandId: null });
      await expect(
        recordDialBusinessResult(prisma, {
          actorId: actor.id,
          commandId: missedCommand.id,
          result: "WECHAT_ADDED",
          now: NOW,
        }),
      ).rejects.toThrow("仅已接通的通话可以标记业务结果");

      await endDialSession(prisma, {
        actorId: actor.id,
        sessionId: missedCommand.sessionId,
        now: NOW,
      });
      await resetSweepState();
      const connected = await createCandidate({
        actorId: actor.id,
        name: "接通企业",
        phone: "13900001002",
        role: "DECISION_MAKER",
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
        hooks: createDialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: connectedCommand.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 20_000),
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: connectedCommand.id,
        technicalResult: "CONNECTED",
        startedAt: new Date(NOW.getTime() + 86_400_000),
        endedAt: new Date(NOW.getTime() + 86_400_000),
        durationSeconds: 86_400,
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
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
        nextFollowUpAt: new Date(NOW.getTime() + 20_000 + 3 * 86_400_000),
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
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: connectedCommand.id },
          select: { reachedDecisionMaker: true },
        }),
      ).toEqual({ reachedDecisionMaker: true });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: connectedCommand.id },
          select: { endedAt: true, durationSeconds: true },
        }),
      ).toEqual({
        endedAt: new Date(NOW.getTime() + 20_000),
        durationSeconds: 20,
      });
      expect(
        await prisma.clientActivity.findFirst({
          where: { salesLeadId: connected.lead.id },
          select: { summary: true },
        }),
      ).toEqual({
        summary: "已联系负责人号码（尾号 1002）",
      });
    }, 30_000);

    it("通话期间被他人领取不会阻断完成，同销售提前领取仍补接通记录", async () => {
      const actor = await createActor();
      const other = await createActor();
      const device = await createDevice(actor.id, "领取冲突手机");
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          poolEnteredAt: null,
        },
      });

      const taken = await createCandidate({
        actorId: actor.id,
        name: "他人已领取企业",
        phone: "13900001007",
      });
      const takenCommand = await getCommand(actor.id, device);
      expect(takenCommand.clientId).toBe(taken.client.id);
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: takenCommand.id,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: takenCommand.id,
        event: "DIALING",
        now: NOW,
        hooks: createDialerCommandHooks(),
      });
      await prisma.salesLead.update({
        where: { id: taken.lead.id },
        data: {
          ownerId: other.id,
          ownerAssignedAt: NOW,
          poolStatus: "OWNED",
          poolEnteredAt: null,
          revision: { increment: 1 },
        },
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: takenCommand.id,
        event: "CALL_ENDED",
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
      });
      await expect(
        completeDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: takenCommand.id,
          technicalResult: "CONNECTED",
          now: new Date(NOW.getTime() + 20_000),
          hooks: createDialerCommandHooks(),
        }),
      ).resolves.toMatchObject({
        command: { status: "COMPLETED" },
      });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: takenCommand.id },
          select: { technicalResult: true },
        }),
      ).toEqual({ technicalResult: "CONNECTED" });
      expect(
        await prisma.salesLead.findUniqueOrThrow({
          where: { id: taken.lead.id },
          select: { ownerId: true },
        }),
      ).toEqual({ ownerId: other.id });
      expect(
        await prisma.clientFollowUp.count({
          where: { salesLeadId: taken.lead.id },
        }),
      ).toBe(0);
      expect(
        await prisma.clientActivity.count({
          where: { salesLeadId: taken.lead.id },
        }),
      ).toBe(0);

      await endDialSession(prisma, {
        actorId: actor.id,
        sessionId: takenCommand.sessionId,
        now: new Date(NOW.getTime() + 21_000),
      });
      await resetSweepState();
      const preowned = await createCandidate({
        actorId: actor.id,
        name: "同销售提前领取企业",
        phone: "13900001008",
      });
      const preownedCommand = await getCommand(actor.id, device);
      expect(preownedCommand.clientId).toBe(preowned.client.id);
      await ackDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: preownedCommand.id,
        now: NOW,
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: preownedCommand.id,
        event: "DIALING",
        now: NOW,
        hooks: createDialerCommandHooks(),
      });
      await prisma.salesLead.update({
        where: { id: preowned.lead.id },
        data: {
          ownerId: actor.id,
          ownerAssignedAt: NOW,
          poolStatus: "OWNED",
          poolEnteredAt: null,
          revision: { increment: 1 },
        },
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: preownedCommand.id,
        event: "CALL_ENDED",
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: preownedCommand.id,
        technicalResult: "CONNECTED",
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
      });
      expect(
        await prisma.clientFollowUp.count({
          where: { salesLeadId: preowned.lead.id },
        }),
      ).toBe(1);
      expect(
        await prisma.clientActivity.count({
          where: { salesLeadId: preowned.lead.id },
        }),
      ).toBe(1);
      await markDialAttemptDecisionMaker(prisma, {
        actorId: actor.id,
        commandId: preownedCommand.id,
      });
      await expect(
        markDialAttemptDecisionMaker(prisma, {
          actorId: actor.id,
          commandId: preownedCommand.id,
        }),
      ).resolves.toMatchObject({ changed: false });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: preownedCommand.id },
          select: { id: true, reachedDecisionMaker: true },
        }),
      ).toMatchObject({ reachedDecisionMaker: true });
      const decisionMakerAttempt =
        await prisma.crmDialAttempt.findUniqueOrThrow({
          where: { commandId: preownedCommand.id },
          select: { id: true },
        });
      expect(
        await prisma.auditLog.count({
          where: {
            action: "CRM_DIAL_DECISION_MAKER",
            targetId: decisionMakerAttempt.id,
          },
        }),
      ).toBe(1);
      expect(
        await prisma.crmPhoneNumber.findUniqueOrThrow({
          where: { id: preowned.phone.id },
          select: { role: true, sourceConfidence: true },
        }),
      ).toEqual({
        role: "DECISION_MAKER",
        sourceConfidence: 95,
      });
      await endDialSession(prisma, {
        actorId: actor.id,
        sessionId: preownedCommand.sessionId,
        now: new Date(NOW.getTime() + 21_000),
      });
      await expect(
        recordDialBusinessResult(prisma, {
          actorId: actor.id,
          commandId: preownedCommand.id,
          result: "OTHER",
          now: new Date(NOW.getTime() + 22_000),
        }),
      ).rejects.toThrow("外呼会话已结束");
    }, 30_000);

    it("60 秒仅提示人工确认，明确标记后才暂停并停呼 14 天", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "微信暂停手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "微信企业",
        phone: "13900001003",
        role: "DECISION_MAKER",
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
        hooks: createDialerCommandHooks(),
      });
      for (let index = 0; index < 2; index += 1) {
        await progressDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: command.id,
          event: "PROGRESS",
          progressSeconds: 60,
          now: new Date(NOW.getTime() + 60_000),
          hooks: createDialerCommandHooks(),
        });
      }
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

      const early = await recordDialBusinessResult(prisma, {
        actorId: actor.id,
        commandId: command.id,
        result: "WECHAT_ADDED",
        now: new Date(NOW.getTime() + 60_500),
      });
      expect(early.changed).toBe(true);
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true, wechatCount: true },
        }),
      ).toEqual({ status: "PAUSED_WECHAT", wechatCount: 1 });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: command.id },
          select: {
            technicalResult: true,
            endedAt: true,
          },
        }),
      ).toEqual({
        technicalResult: null,
        endedAt: null,
      });
      await expect(
        resumeDialSession(prisma, {
          actorId: actor.id,
          sessionId: command.sessionId,
          now: new Date(NOW.getTime() + 60_500),
        }),
      ).rejects.toThrow("当前通话尚未结束");

      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 60_000),
        now: new Date(NOW.getTime() + 60_000),
        hooks: createDialerCommandHooks(),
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
        hooks: createDialerCommandHooks(),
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
      expect(first.changed).toBe(false);
      expect(duplicate.changed).toBe(false);
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: command.id },
          select: {
            technicalResult: true,
            businessResult: true,
            reachedDecisionMaker: true,
          },
        }),
      ).toEqual({
        technicalResult: "CONNECTED",
        businessResult: "WECHAT_ADDED",
        reachedDecisionMaker: true,
      });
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
        new Date(NOW.getTime() + 60_500 + 14 * 86_400_000).getTime(),
      );
    }, 30_000);

    it("满 60 秒人工确认暂未加微信后保持暂停", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "暂未加微信手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "暂未加微信企业",
        phone: "13900001999",
      });
      await prisma.salesLead.updateMany({
        where: {
          poolStatus: "POOL",
          id: { not: candidate.lead.id },
        },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          poolEnteredAt: null,
        },
      });
      const command = await getCommand(actor.id, device);
      expect(command.clientId).toBe(candidate.client.id);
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
      await recordDialBusinessResult(prisma, {
        actorId: actor.id,
        commandId: command.id,
        result: "FOLLOW_UP",
        now: new Date(NOW.getTime() + 60_500),
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true, pauseReason: true },
        }),
      ).toEqual({
        status: "PAUSED",
        pauseReason: "WECHAT_NOT_ADDED",
      });

      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        endedAt: new Date(NOW.getTime() + 65_000),
        now: new Date(NOW.getTime() + 65_000),
        hooks: createDialerCommandHooks(),
      });
      await completeDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        technicalResult: "CONNECTED",
        startedAt: NOW,
        endedAt: new Date(NOW.getTime() + 65_000),
        durationSeconds: 65,
        now: new Date(NOW.getTime() + 65_000),
        hooks: createDialerCommandHooks(),
      });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: command.sessionId },
          select: { status: true, pauseReason: true },
        }),
      ).toEqual({
        status: "PAUSED",
        pauseReason: "WECHAT_NOT_ADDED",
      });
      expect(
        await prisma.crmDialAttempt.findUniqueOrThrow({
          where: { commandId: command.id },
          select: {
            technicalResult: true,
            businessResult: true,
          },
        }),
      ).toEqual({
        technicalResult: "CONNECTED",
        businessResult: "FOLLOW_UP",
      });
    }, 30_000);

    it("投诉永久停呼企业与精确号码并结束会话", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "投诉停呼手机");
      const candidate = await createCandidate({
        actorId: actor.id,
        name: "投诉企业",
        phone: "13900001004",
      });
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL", id: { not: candidate.lead.id } },
        data: {
          poolStatus: "OWNED",
          ownerId: actor.id,
          poolEnteredAt: null,
        },
      });
      const command = await getCommand(actor.id, device);
      expect(command.clientId).toBe(candidate.client.id);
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
        endedAt: new Date(NOW.getTime() + 20_000),
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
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
        hooks: createDialerCommandHooks(),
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
          (block) => block.scope === "PHONE" && block.scopeKey.length === 64,
        ),
      ).toBe(true);
    }, 30_000);

    it("永久号码禁呼会取消其他企业的待拨指令并暂停其会话", async () => {
      const actorA = await createActor();
      const actorB = await createActor();
      const deviceA = await createDevice(actorA.id, "永久禁呼设备甲");
      const deviceB = await createDevice(actorB.id, "永久禁呼设备乙");
      const sharedPhone = "13900001005";
      await prisma.salesLead.updateMany({
        where: { poolStatus: "POOL" },
        data: {
          poolStatus: "OWNED",
          ownerId: actorA.id,
          poolEnteredAt: null,
        },
      });
      await createCandidate({
        actorId: actorA.id,
        name: "共享号码企业甲",
        phone: sharedPhone,
      });
      await createCandidate({
        actorId: actorB.id,
        name: "共享号码企业乙",
        phone: sharedPhone,
      });
      const commandA = await getCommand(actorA.id, deviceA);
      const commandB = await getCommand(actorB.id, deviceB);
      expect(commandA.phone).toBe(sharedPhone);
      expect(commandB.phone).toBe(sharedPhone);

      await syncPermanentDialBlocks(prisma, {
        phoneValues: [sharedPhone],
        reason: "COMPLAINT",
        sourceType: "INTEGRATION_TEST",
        sourceId: `shared-phone-${randomUUID()}`,
        createdById: actorA.id,
      });

      const canceled = await prisma.crmDialCommand.findMany({
        where: { id: { in: [commandA.id, commandB.id] } },
        select: { status: true },
      });
      expect(canceled).toHaveLength(2);
      expect(canceled.every((command) => command.status === "CANCELED")).toBe(
        true,
      );
      expect(
        await prisma.crmCompanyLease.count({
          where: {
            commandId: { in: [commandA.id, commandB.id] },
          },
        }),
      ).toBe(0);
      const paused = await prisma.crmDialSession.findMany({
        where: {
          id: {
            in: [commandA.sessionId, commandB.sessionId],
          },
        },
        select: { status: true },
      });
      expect(paused).toHaveLength(2);
      expect(paused.every((session) => session.status === "PAUSED")).toBe(true);
    }, 30_000);

    it("已解除的永久禁呼再次同步时不会取消新的待拨指令", async () => {
      const firstActor = await createActor();
      const firstDevice = await createDevice(firstActor.id, "解除禁呼设备甲");
      const phone = "13900001010";
      const firstCandidate = await createCandidate({
        actorId: firstActor.id,
        name: "解除禁呼企业甲",
        phone,
      });
      const firstCommand = await getCommand(firstActor.id, firstDevice);
      expect(firstCommand.phone).toBe(phone);
      const sourceId = `clear-${randomUUID()}`;
      await syncPermanentDialBlocks(prisma, {
        phoneValues: [phone],
        reason: "COMPLAINT",
        sourceType: "INTEGRATION_TEST",
        sourceId,
        createdById: firstActor.id,
      });
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: firstCommand.id },
          select: { status: true },
        }),
      ).toEqual({ status: "CANCELED" });
      await prisma.crmDialBlock.updateMany({
        where: {
          scope: "PHONE",
          scopeKey: (
            await prisma.crmPhoneNumber.findFirstOrThrow({
              where: { clientId: firstCandidate.client.id },
              select: { phoneKey: true },
            })
          ).phoneKey,
          reason: "COMPLAINT",
        },
        data: {
          clearedAt: NOW,
          clearReason: "测试解除",
        },
      });

      const secondActor = await createActor();
      const secondDevice = await createDevice(secondActor.id, "解除禁呼设备乙");
      await resetSweepState();
      await createCandidate({
        actorId: secondActor.id,
        name: "解除禁呼企业乙",
        phone,
      });
      const secondCommand = await getCommand(secondActor.id, secondDevice);
      expect(secondCommand.phone).toBe(phone);
      await syncPermanentDialBlocks(prisma, {
        phoneValues: [phone],
        reason: "COMPLAINT",
        sourceType: "INTEGRATION_TEST",
        sourceId,
        createdById: firstActor.id,
      });
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: secondCommand.id },
          select: { status: true },
        }),
      ).toEqual({ status: "PENDING" });
      expect(
        await prisma.crmDialSession.findUniqueOrThrow({
          where: { id: secondCommand.sessionId },
          select: { status: true },
        }),
      ).toEqual({ status: "ACTIVE" });
      expect(
        await prisma.crmCompanyLease.count({
          where: { commandId: secondCommand.id },
        }),
      ).toBe(1);
    }, 30_000);

    it("完成通话与会话结束并发时不死锁且指令最终收口", async () => {
      const actor = await createActor();
      const device = await createDevice(actor.id, "并发收口手机");
      await createCandidate({
        actorId: actor.id,
        name: "并发收口企业",
        phone: "13900001009",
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
        hooks: createDialerCommandHooks(),
      });
      await progressDialCommand(prisma, {
        deviceId: device.id,
        token: device.token,
        commandId: command.id,
        event: "CALL_ENDED",
        now: new Date(NOW.getTime() + 20_000),
        hooks: createDialerCommandHooks(),
      });

      const results = await Promise.allSettled([
        completeDialCommand(prisma, {
          deviceId: device.id,
          token: device.token,
          commandId: command.id,
          technicalResult: "CONNECTED",
          now: new Date(NOW.getTime() + 20_000),
          hooks: createDialerCommandHooks(),
        }),
        endDialSession(prisma, {
          actorId: actor.id,
          sessionId: command.sessionId,
          now: new Date(NOW.getTime() + 20_000),
        }),
      ]);
      const [completion, end] = results;
      expect(completion.status).toBe("fulfilled");
      if (end.status === "rejected") {
        expect(String(end.reason)).toContain("当前通话尚未结束");
        expect(String(end.reason)).not.toMatch(/deadlock|P2034|serialization/i);
      }
      expect(
        await prisma.crmDialCommand.findUniqueOrThrow({
          where: { id: command.id },
          select: { status: true },
        }),
      ).toEqual({ status: "COMPLETED" });
      expect(
        await prisma.crmDialAttempt.findUnique({
          where: { commandId: command.id },
          select: { technicalResult: true },
        }),
      ).toEqual({ technicalResult: "CONNECTED" });
      expect(
        await prisma.crmCompanyLease.count({
          where: { commandId: command.id },
        }),
      ).toBe(0);
    }, 30_000);
  },
  90_000,
);
