// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    clientFollowUp: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    salesLead: {
      update: vi.fn(),
    },
    notification: {
      findFirst: vi.fn(),
      create: vi.fn(),
    },
    auditLog: {
      create: vi.fn(),
    },
  };
  const prisma = {
    $transaction: vi.fn(),
  };
  return {
    tx,
    prisma,
    requireCrmManagementSession: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/crm/management", () => ({
  requireCrmManagementSession: mocks.requireCrmManagementSession,
}));

import { sendCrmFollowUpReminder } from "@/server/crm/follow-up-reminders";

const MANAGER_ID = "manager-1";
const FOLLOW_UP_ID = "follow-up-1";
const LEAD_ID = "lead-1";
const CLIENT_ID = "client-1";
const ASSIGNEE_ID = "owner-1";
const NOW = new Date("2026-12-06T10:00:00+08:00");
const OVERDUE_AT = new Date("2026-12-06T09:00:00+08:00");

type RawSql = {
  text: string;
  values: unknown[];
};

function followUp(overrides: Record<string, unknown> = {}) {
  return {
    id: FOLLOW_UP_ID,
    salesLeadId: LEAD_ID,
    assigneeId: ASSIGNEE_ID,
    title: "电话回访",
    dueAt: OVERDUE_AT,
    status: "PENDING",
    salesLead: {
      id: LEAD_ID,
      title: "张女士合同纠纷咨询",
      client: {
        id: CLIENT_ID,
        name: "张女士",
      },
    },
    assignee: {
      id: ASSIGNEE_ID,
      name: "销售甲",
      active: true,
    },
    ...overrides,
  };
}

describe("CRM 主管手动催办", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    mocks.requireCrmManagementSession.mockResolvedValue({
      user: { id: MANAGER_ID },
    });
    mocks.prisma.$transaction.mockImplementation(async (callback) =>
      callback(mocks.tx),
    );
    mocks.tx.$queryRaw.mockResolvedValue(null);
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(followUp());
    mocks.tx.notification.findFirst.mockResolvedValue(null);
    mocks.tx.notification.create.mockResolvedValue({});
    mocks.tx.auditLog.create.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("管理者催办逾期待办时创建高优先级通知和审计", async () => {
    await expect(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ).resolves.toEqual({ ok: true });

    expect(mocks.requireCrmManagementSession).toHaveBeenCalledOnce();
    expect(mocks.tx.clientFollowUp.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: FOLLOW_UP_ID },
      }),
    );
    const lockSql = mocks.tx.$queryRaw.mock.calls[0]?.[0] as RawSql;
    expect(lockSql.text).toContain(
      "SELECT pg_advisory_xact_lock(hashtext(",
    );
    expect(lockSql.text).not.toContain(FOLLOW_UP_ID);
    expect(lockSql.values).toContain(FOLLOW_UP_ID);
    expect(mocks.tx.notification.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          refType: "CrmFollowUpManualReminder",
          refId: FOLLOW_UP_ID,
          createdAt: {
            gte: new Date(NOW.getTime() - 60 * 60 * 1000),
          },
        },
      }),
    );
    expect(mocks.tx.notification.create).toHaveBeenCalledWith({
      data: {
        userId: ASSIGNEE_ID,
        type: "SYSTEM",
        priority: "HIGH",
        title: "主管催办：客户跟进",
        content: "张女士：电话回访",
        href: `/crm/leads/${LEAD_ID}`,
        refType: "CrmFollowUpManualReminder",
        refId: FOLLOW_UP_ID,
      },
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: MANAGER_ID,
        action: "CRM_FOLLOW_UP_REMIND",
        targetType: "SalesLead",
        targetId: LEAD_ID,
        detail: {
          followUpId: FOLLOW_UP_ID,
          assigneeId: ASSIGNEE_ID,
          dueAt: OVERDUE_AT.toISOString(),
          priority: "HIGH",
        },
      }),
    });
    expect(mocks.tx.clientFollowUp.update).not.toHaveBeenCalled();
    expect(mocks.tx.salesLead.update).not.toHaveBeenCalled();
  });

  it("在确认待办 PENDING 后、一小时去重前获取事务级锁", async () => {
    const events: string[] = [];
    mocks.tx.clientFollowUp.findUnique.mockImplementation(async () => {
      events.push("status");
      return followUp();
    });
    mocks.tx.$queryRaw.mockImplementation(async () => {
      events.push("lock");
      return null;
    });
    mocks.tx.notification.findFirst.mockImplementation(async () => {
      events.push("dedupe");
      return null;
    });

    await sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID });

    expect(events.slice(0, 3)).toEqual(["status", "lock", "dedupe"]);
  });

  it("并发催办由 advisory lock 串行化，仅首个请求写入通知", async () => {
    let lockHeld = false;
    let lockAttempts = 0;
    const lockWaiters: Array<() => void> = [];
    let releaseFirstAttempt: (() => void) | undefined;
    const firstAttemptCanProceed = new Promise<void>((resolve) => {
      releaseFirstAttempt = resolve;
    });
    const notifications: unknown[] = [];

    mocks.prisma.$transaction.mockImplementation(async (callback) => {
      try {
        return await callback(mocks.tx);
      } finally {
        lockHeld = false;
        lockWaiters.shift()?.();
      }
    });
    mocks.tx.$queryRaw.mockImplementation(async () => {
      lockAttempts += 1;
      if (lockAttempts === 1) {
        lockHeld = true;
        await firstAttemptCanProceed;
        return null;
      }

      releaseFirstAttempt?.();
      if (lockHeld) {
        await new Promise<void>((resolve) => {
          lockWaiters.push(resolve);
        });
      }
      lockHeld = true;
      return null;
    });
    mocks.tx.notification.findFirst.mockImplementation(async () =>
      notifications.length > 0 ? { id: "notification-1" } : null,
    );
    mocks.tx.notification.create.mockImplementation(async ({ data }) => {
      notifications.push(data);
      return {};
    });

    const results = await Promise.allSettled([
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ]);

    expect(lockAttempts).toBe(2);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter(
        (result) =>
          result.status === "rejected" &&
          String(result.reason).includes(
            "该跟进任务一小时内已催办，请稍后再试",
          ),
      ),
    ).toHaveLength(1);
    expect(mocks.tx.notification.create).toHaveBeenCalledOnce();
    expect(mocks.tx.auditLog.create).toHaveBeenCalledOnce();
  });

  it("未逾期待办使用普通优先级", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUp({ dueAt: new Date("2026-12-07T09:00:00+08:00") }),
    );

    await sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID });

    expect(mocks.tx.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        priority: "NORMAL",
      }),
    });
    expect(mocks.tx.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        detail: expect.objectContaining({
          priority: "NORMAL",
        }),
      }),
    });
  });

  it("已完成的待办拒绝催办且不写通知或审计", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUp({ status: "DONE" }),
    );

    await expect(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ).rejects.toThrow("跟进任务不存在或已处理");

    expect(mocks.tx.$queryRaw).not.toHaveBeenCalled();
    expect(mocks.tx.notification.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("同一待办一小时内重复催办时拒绝再次写入", async () => {
    mocks.tx.notification.findFirst.mockResolvedValue({
      id: "notification-1",
    });

    await expect(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ).rejects.toThrow("该跟进任务一小时内已催办，请稍后再试");

    expect(mocks.tx.notification.create).not.toHaveBeenCalled();
    expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("管理权限校验失败时不读取待办或开启事务", async () => {
    mocks.requireCrmManagementSession.mockRejectedValue(
      new Error("仅客户经营管理者可访问团队管理"),
    );

    await expect(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ).rejects.toThrow("仅客户经营管理者可访问团队管理");

    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
  });
});
