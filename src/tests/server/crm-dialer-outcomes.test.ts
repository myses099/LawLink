import { describe, expect, it, vi } from "vitest";

const dialerMocks = vi.hoisted(() => ({
  syncPermanentDialBlocks: vi.fn(),
}));

vi.mock("@/server/crm/dialer/blocks", () => ({
  syncPermanentDialBlocks:
    dialerMocks.syncPermanentDialBlocks,
}));

import {
  applyDialCompletionTx,
  isConnectedDialResult,
} from "@/server/crm/dialer/attempts";
import {
  resolveDialLegalRepresentativeSnapshot,
} from "@/server/crm/dialer/commands";
import {
  dialBusinessResultEffect,
  markDialAttemptDecisionMaker,
  recordDialBusinessResult,
} from "@/server/crm/dialer/outcomes";
import { setDialLeadIntentLevel } from "@/server/crm/dialer/intent";

describe("外呼结果映射", () => {
  const settings = {
    wechatBlockDays: 14,
    refusalBlockDays: 90,
  };

  it("已加微信停呼企业 14 天，明确拒绝停呼 90 天", () => {
    expect(
      dialBusinessResultEffect("WECHAT_ADDED", settings),
    ).toEqual({
      kind: "TEMPORARY_COMPANY",
      days: 14,
    });
    expect(
      dialBusinessResultEffect(
        "EXPLICIT_REFUSAL",
        settings,
      ),
    ).toEqual({
      kind: "TEMPORARY_COMPANY",
      days: 90,
    });
  });

  it("投诉永久停呼并结束会话，普通跟进不创建禁呼", () => {
    expect(
      dialBusinessResultEffect("COMPLAINT", settings),
    ).toEqual({
      kind: "PERMANENT_COMPANY",
    });
    expect(
      dialBusinessResultEffect("FOLLOW_UP", settings),
    ).toEqual({ kind: "NONE" });
  });

  it("只有接通结果触发客户领取，未接和短通话保持公海", () => {
    expect(isConnectedDialResult("CONNECTED")).toBe(true);
    expect(isConnectedDialResult("SHORT_CALL")).toBe(false);
  });

  it("通话完成后保留 60 秒内已标记的业务结果并补齐最终时长", async () => {
    const now = new Date("2026-12-07T03:02:00.000Z");
    const attemptUpdate = vi.fn().mockResolvedValue({
      id: "attempt-a",
    });
    const sessionUpdate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "client-a" }]),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          sessionId: "session-a",
          requestedById: "actor-a",
          clientId: "client-a",
          salesLeadId: "lead-a",
          phoneNumberId: "phone-a",
          companyKey: "company-a",
          phoneKey: "phone-key-a",
          phoneLast4: "0001",
          phoneRoleSnapshot: "CONTACT",
          operationId: "operation-a",
          dialingAt: new Date(now.getTime() - 75_000),
          callEndedAt: now,
          session: { id: "session-a", status: "PAUSED_WECHAT" },
          salesLead: {
            id: "lead-a",
            revision: 2,
            poolStatus: "OWNED",
            ownerId: "actor-a",
            closedAt: null,
            stage: "CONTACTED",
          },
        }),
      },
      crmDialAttempt: {
        findUnique: vi.fn().mockResolvedValue({
          id: "attempt-a",
          resultRecordedAt: new Date(now.getTime() - 15_000),
          technicalResult: "CONNECTED",
          endedAt: null,
          reachedDecisionMaker: true,
        }),
        update: attemptUpdate,
      },
      crmPhoneNumber: { update: vi.fn() },
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          defaultFollowUpDays: 3,
          wechatPauseSeconds: 60,
        }),
      },
      salesLead: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findUnique: vi.fn().mockResolvedValue({
          closedAt: null,
          ownerId: "actor-b",
        }),
      },
      salesLeadOwnershipEvent: { create: vi.fn() },
      clientFollowUp: { create: vi.fn() },
      clientActivity: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      },
      crmDialSession: { update: sessionUpdate },
      auditLog: { create: vi.fn() },
    };

    await applyDialCompletionTx(tx as never, {
      commandId: "command-a",
      technicalResult: "CONNECTED",
      now,
    });

    expect(attemptUpdate).toHaveBeenCalledWith({
      where: { id: "attempt-a" },
      data: expect.objectContaining({
        technicalResult: "CONNECTED",
        durationSeconds: 75,
        endedAt: now,
        reachedDecisionMaker: true,
      }),
      select: { id: true },
    });
    expect(
      sessionUpdate.mock.calls[0]?.[0]?.data,
    ).not.toHaveProperty("status");
  });

  it("有效拨号完成后客户未标记等级时默认 D", async () => {
    const now = new Date("2026-12-07T03:02:30.000Z");
    const salesLeadUpdate = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn(),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          sessionId: "session-a",
          requestedById: "actor-a",
          clientId: "client-a",
          salesLeadId: "lead-a",
          phoneNumberId: "phone-a",
          companyKey: "company-a",
          phoneKey: "phone-key-a",
          phoneLast4: "0001",
          phoneRoleSnapshot: "CONTACT",
          operationId: "operation-a",
          dialingAt: new Date(now.getTime() - 20_000),
          callEndedAt: now,
          session: { id: "session-a", status: "ACTIVE" },
          salesLead: {
            id: "lead-a",
            revision: 2,
            poolStatus: "POOL",
            ownerId: null,
            closedAt: null,
            stage: "NEW",
          },
        }),
      },
      crmDialAttempt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "attempt-a" }),
      },
      crmPhoneNumber: { update: vi.fn() },
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          defaultFollowUpDays: 3,
          wechatPauseSeconds: 60,
        }),
      },
      salesLead: {
        updateMany: salesLeadUpdate,
      },
      crmDialSession: { update: vi.fn() },
      auditLog: { create: vi.fn() },
    };

    await applyDialCompletionTx(tx as never, {
      commandId: "command-a",
      technicalResult: "NO_ANSWER",
      startedAt: new Date(now.getTime() - 20_000),
      endedAt: now,
      durationSeconds: 0,
      now,
    });

    expect(salesLeadUpdate).toHaveBeenCalledWith({
      where: {
        id: "lead-a",
        intentLevel: null,
        closedAt: null,
      },
      data: {
        intentLevel: "D",
        revision: { increment: 1 },
      },
    });
  });

  it("通话中投诉在最终完成时才结束会话，避免孤儿指令", async () => {
    const now = new Date("2026-12-07T03:03:00.000Z");
    const sessionUpdate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "client-a" }]),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          sessionId: "session-a",
          requestedById: "actor-a",
          clientId: "client-a",
          salesLeadId: "lead-a",
          phoneNumberId: "phone-a",
          companyKey: "company-a",
          phoneKey: "phone-key-a",
          phoneLast4: "0001",
          phoneRoleSnapshot: "CONTACT",
          operationId: "operation-a",
          dialingAt: new Date(now.getTime() - 70_000),
          callEndedAt: now,
          session: { id: "session-a", status: "PAUSED" },
          salesLead: {
            id: "lead-a",
            revision: 2,
            poolStatus: "OWNED",
            ownerId: "actor-a",
            closedAt: null,
            stage: "CONTACTED",
          },
        }),
      },
      crmDialAttempt: {
        findUnique: vi.fn().mockResolvedValue({
          id: "attempt-a",
          resultRecordedAt: new Date(now.getTime() - 10_000),
          technicalResult: "CONNECTED",
          businessResult: "COMPLAINT",
          endedAt: null,
          reachedDecisionMaker: false,
        }),
        update: vi.fn().mockResolvedValue({ id: "attempt-a" }),
      },
      crmPhoneNumber: { update: vi.fn() },
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          defaultFollowUpDays: 3,
          wechatPauseSeconds: 60,
        }),
      },
      salesLead: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findUnique: vi.fn().mockResolvedValue({
          closedAt: null,
          ownerId: "actor-b",
        }),
      },
      salesLeadOwnershipEvent: { create: vi.fn() },
      clientFollowUp: { create: vi.fn() },
      clientActivity: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      },
      crmDialSession: { update: sessionUpdate },
      auditLog: { create: vi.fn() },
    };

    await applyDialCompletionTx(tx as never, {
      commandId: "command-a",
      technicalResult: "CONNECTED",
      now,
    });

    expect(sessionUpdate).toHaveBeenCalledWith({
      where: { id: "session-a" },
      data: expect.objectContaining({
        status: "ENDED",
        endedAt: now,
        currentCommandId: null,
      }),
    });
  });

  it("通话中记录投诉只暂停会话，保留当前指令等待手机完成", async () => {
    const now = new Date("2026-12-07T03:04:00.000Z");
    const sessionUpdate = vi.fn();
    const pendingCancel = vi.fn();
    const leaseDelete = vi.fn();
    dialerMocks.syncPermanentDialBlocks.mockResolvedValue({
      companyKeys: ["company-a"],
      phoneKeys: ["phone-key-a"],
    });
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          requestedById: "actor-a",
          sessionId: "session-a",
          clientId: "client-a",
          companyKey: "company-a",
          status: "DIALING",
          phoneNumber: { normalizedPhone: "13800000001" },
          session: { status: "PAUSED_WECHAT" },
          attempt: {
            id: "attempt-a",
            technicalResult: "CONNECTED",
            businessResult: null,
            resultRecordedAt: null,
            reachedDecisionMaker: false,
          },
        }),
        updateMany: pendingCancel,
      },
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          wechatBlockDays: 14,
          refusalBlockDays: 90,
        }),
      },
      crmDialAttempt: {
        update: vi.fn().mockResolvedValue({ id: "attempt-a" }),
      },
      crmDialSession: { update: sessionUpdate },
      crmCompanyLease: { deleteMany: leaseDelete },
      auditLog: { create: vi.fn() },
    };
    const prisma = {
      $transaction: (callback: (client: typeof tx) => unknown) =>
        callback(tx),
    };

    await expect(
      recordDialBusinessResult(prisma as never, {
        actorId: "actor-a",
        commandId: "command-a",
        result: "COMPLAINT",
        now,
      }),
    ).resolves.toMatchObject({
      changed: true,
      sessionStatus: "PAUSED",
    });
    expect(sessionUpdate).toHaveBeenCalledWith({
      where: { id: "session-a" },
      data: expect.objectContaining({
        status: "PAUSED",
        pauseReason: "COMPLAINT",
      }),
    });
    expect(sessionUpdate.mock.calls[0]?.[0]?.data).not.toHaveProperty(
      "endedAt",
    );
    expect(pendingCancel).not.toHaveBeenCalled();
    expect(leaseDelete).not.toHaveBeenCalled();
    expect(
      dialerMocks.syncPermanentDialBlocks,
    ).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        reason: "COMPLAINT",
        clientIds: ["client-a"],
        phoneValues: ["13800000001"],
      }),
    );
  });

  function decisionMakerPrisma(command: {
    requestedById: string;
    sessionStatus: string;
    technicalResult: string | null;
    reachedDecisionMaker: boolean;
  }) {
    const attemptUpdate = vi.fn();
    const phoneUpdate = vi.fn();
    const auditCreate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          requestedById: command.requestedById,
          phoneNumberId: "phone-a",
          session: { status: command.sessionStatus },
          attempt: {
            id: "attempt-a",
            technicalResult: command.technicalResult,
            reachedDecisionMaker:
              command.reachedDecisionMaker,
          },
        }),
      },
      crmDialAttempt: { update: attemptUpdate },
      crmPhoneNumber: { update: phoneUpdate },
      auditLog: { create: auditCreate },
    };
    return {
      prisma: {
        $transaction: (callback: (client: typeof tx) => unknown) =>
          callback(tx),
      },
      attemptUpdate,
      phoneUpdate,
      auditCreate,
    };
  }

  it("负责人标记校验销售归属和会话状态", async () => {
    const otherOwner = decisionMakerPrisma({
      requestedById: "actor-b",
      sessionStatus: "ACTIVE",
      technicalResult: "CONNECTED",
      reachedDecisionMaker: false,
    });
    await expect(
      markDialAttemptDecisionMaker(otherOwner.prisma as never, {
        actorId: "actor-a",
        commandId: "command-a",
      }),
    ).rejects.toThrow("无权标记其他销售的通话结果");

    const ended = decisionMakerPrisma({
      requestedById: "actor-a",
      sessionStatus: "ENDED",
      technicalResult: "CONNECTED",
      reachedDecisionMaker: false,
    });
    await expect(
      markDialAttemptDecisionMaker(ended.prisma as never, {
        actorId: "actor-a",
        commandId: "command-a",
      }),
    ).rejects.toThrow("外呼会话已结束");
    expect(ended.attemptUpdate).not.toHaveBeenCalled();
    expect(ended.phoneUpdate).not.toHaveBeenCalled();
    expect(ended.auditCreate).not.toHaveBeenCalled();
  });

  it("负责人标记幂等且不改写最终完成时间", async () => {
    const done = decisionMakerPrisma({
      requestedById: "actor-a",
      sessionStatus: "ACTIVE",
      technicalResult: "CONNECTED",
      reachedDecisionMaker: true,
    });
    await expect(
      markDialAttemptDecisionMaker(done.prisma as never, {
        actorId: "actor-a",
        commandId: "command-a",
      }),
    ).resolves.toMatchObject({ changed: false });
    expect(done.attemptUpdate).not.toHaveBeenCalled();

    const pending = decisionMakerPrisma({
      requestedById: "actor-a",
      sessionStatus: "PAUSED_WECHAT",
      technicalResult: "CONNECTED",
      reachedDecisionMaker: false,
    });
    await expect(
      markDialAttemptDecisionMaker(pending.prisma as never, {
        actorId: "actor-a",
        commandId: "command-a",
      }),
    ).resolves.toMatchObject({ changed: true });
    expect(pending.attemptUpdate).toHaveBeenCalledWith({
      where: { id: "attempt-a" },
      data: { reachedDecisionMaker: true },
    });
  });

  it("只有外呼发起销售可以覆盖客户 A/B/C/D 等级", async () => {
    const update = vi.fn().mockResolvedValue({ id: "lead-a" });
    const tx = {
      $executeRaw: vi.fn(),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          requestedById: "actor-a",
          salesLead: {
            id: "lead-a",
            intentLevel: "D",
            closedAt: null,
          },
        }),
      },
      salesLead: {
        update,
      },
      auditLog: { create: vi.fn() },
    };
    const prisma = {
      $transaction: (callback: (client: typeof tx) => unknown) =>
        callback(tx),
    };

    await expect(
      setDialLeadIntentLevel(prisma as never, {
        actorId: "actor-b",
        commandId: "command-a",
        intentLevel: "A",
      }),
    ).rejects.toThrow("只能标记本人外呼的客户等级");
    expect(update).not.toHaveBeenCalled();

    await expect(
      setDialLeadIntentLevel(prisma as never, {
        actorId: "actor-a",
        commandId: "command-a",
        intentLevel: "A",
      }),
    ).resolves.toEqual({
      changed: true,
      intentLevel: "A",
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "lead-a" },
      data: {
        intentLevel: "A",
        revision: { increment: 1 },
      },
    });
  });

  it("接通事务内客户被转走时只完成通话，不再写跟进或活动", async () => {
    const now = new Date("2026-12-07T03:00:20.000Z");
    const clientFollowUpCreate = vi.fn();
    const clientActivityCreate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "client-a" }]),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          sessionId: "session-a",
          requestedById: "actor-a",
          clientId: "client-a",
          salesLeadId: "lead-a",
          phoneNumberId: "phone-a",
          companyKey: "company-a",
          phoneKey: "phone-key-a",
          phoneLast4: "0001",
          phoneRoleSnapshot: "CONTACT",
          operationId: "operation-a",
          dialingAt: new Date(now.getTime() - 20_000),
          callEndedAt: now,
          session: { id: "session-a", status: "ACTIVE" },
          salesLead: {
            id: "lead-a",
            revision: 2,
            poolStatus: "OWNED",
            ownerId: "actor-a",
            closedAt: null,
            stage: "CONTACTED",
          },
        }),
      },
      crmDialAttempt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "attempt-a" }),
      },
      crmPhoneNumber: { update: vi.fn() },
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          defaultFollowUpDays: 3,
          wechatPauseSeconds: 60,
        }),
      },
      salesLead: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        findUnique: vi.fn().mockResolvedValue({
          closedAt: null,
          ownerId: "actor-b",
        }),
      },
      salesLeadOwnershipEvent: { create: vi.fn() },
      clientFollowUp: { create: clientFollowUpCreate },
      clientActivity: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: clientActivityCreate,
      },
      crmDialSession: { update: vi.fn() },
      auditLog: { create: vi.fn() },
    };

    await expect(
      applyDialCompletionTx(tx as never, {
        commandId: "command-a",
        technicalResult: "CONNECTED",
        now,
      }),
    ).resolves.toMatchObject({
      conflict: "OTHER_OWNER",
      claimed: false,
    });
    expect(clientFollowUpCreate).not.toHaveBeenCalled();
    expect(clientActivityCreate).not.toHaveBeenCalled();
  });

  it("销售达到持有上限时接通通话保持公海且不归属", async () => {
    const now = new Date("2026-12-07T03:00:20.000Z");
    const salesLeadUpdate = vi.fn();
    const clientFollowUpCreate = vi.fn();
    const clientActivityCreate = vi.fn();
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "client-a" }]),
      crmDialCommand: {
        findUnique: vi.fn().mockResolvedValue({
          id: "command-a",
          sessionId: "session-a",
          requestedById: "actor-a",
          clientId: "client-a",
          salesLeadId: "lead-a",
          phoneNumberId: "phone-a",
          companyKey: "company-a",
          phoneKey: "phone-key-a",
          phoneLast4: "0001",
          phoneRoleSnapshot: "CONTACT",
          operationId: "operation-a",
          dialingAt: new Date(now.getTime() - 20_000),
          callEndedAt: now,
          session: { id: "session-a", status: "ACTIVE" },
          salesLead: {
            id: "lead-a",
            revision: 2,
            poolStatus: "POOL",
            ownerId: null,
            closedAt: null,
            stage: "NEW",
          },
        }),
      },
      crmDialAttempt: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({ id: "attempt-a" }),
      },
      crmPhoneNumber: { update: vi.fn() },
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          defaultFollowUpDays: 3,
          wechatPauseSeconds: 60,
        }),
      },
      leadPoolRule: {
        findUnique: vi.fn().mockResolvedValue({
          version: 1,
          firstFollowUpHours: 24,
          maxActiveLeads: 1,
          dailySelfClaimLimit: 1000,
          claimCooldownHours: 24,
          maxFutureFollowUpDays: 30,
        }),
      },
      salesLead: {
        count: vi.fn().mockResolvedValue(1),
        updateMany: salesLeadUpdate,
        findUnique: vi.fn(),
      },
      salesLeadOwnershipEvent: { create: vi.fn() },
      clientFollowUp: { create: clientFollowUpCreate },
      clientActivity: {
        findFirst: vi.fn(),
        create: clientActivityCreate,
      },
      crmDialSession: { update: vi.fn() },
      auditLog: { create: vi.fn() },
    };

    await expect(
      applyDialCompletionTx(tx as never, {
        commandId: "command-a",
        technicalResult: "CONNECTED",
        now,
      }),
    ).resolves.toMatchObject({
      conflict: "CAPACITY",
      claimed: false,
      followUpAt: null,
    });
    expect(salesLeadUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          ownerId: "actor-a",
        }),
      }),
    );
    expect(clientFollowUpCreate).not.toHaveBeenCalled();
    expect(clientActivityCreate).not.toHaveBeenCalled();
  });
});

describe("外呼法定代表人快照", () => {
  it("客户登记法定代表人优先于企业档案", () => {
    expect(
      resolveDialLegalRepresentativeSnapshot({
        clientLegalRep: " 客户法人 ",
        archiveLegalRepresentative: "档案法人",
      }),
    ).toBe("客户法人");
  });

  it("客户缺失时回退企业档案并去除首尾空白", () => {
    expect(
      resolveDialLegalRepresentativeSnapshot({
        clientLegalRep: "   ",
        archiveLegalRepresentative: " 档案法人 ",
      }),
    ).toBe("档案法人");
  });

  it("客户与企业档案均缺失时返回 null", () => {
    expect(
      resolveDialLegalRepresentativeSnapshot({
        clientLegalRep: null,
        archiveLegalRepresentative: "",
      }),
    ).toBeNull();
  });

  it("法定代表人快照限制为一百个字符", () => {
    expect(
      resolveDialLegalRepresentativeSnapshot({
        clientLegalRep: ` ${"法".repeat(101)} `,
        archiveLegalRepresentative: null,
      }),
    ).toBe("法".repeat(100));
  });
});
