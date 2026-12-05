import { describe, expect, it, vi } from "vitest";
import {
  applyDialCompletionTx,
  isConnectedDialResult,
} from "@/server/crm/dialer/attempts";
import {
  dialBusinessResultEffect,
} from "@/server/crm/dialer/outcomes";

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
});
