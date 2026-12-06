// @vitest-environment node
import { readFileSync } from "node:fs";
import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionError } from "@/lib/action-error";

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
    resolveRoleUser: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/crm/management", () => ({
  requireCrmManagementSession: mocks.requireCrmManagementSession,
}));
vi.mock("@/lib/roles/service", () => ({
  resolveRoleUser: mocks.resolveRoleUser,
}));

import { sendCrmFollowUpReminder } from "@/server/crm/follow-up-reminders";

const MANAGER_ID = "cmmanager0000000000000001";
const FOLLOW_UP_ID = "cmfollowup000000000000001";
const LEAD_ID = "cmlead0000000000000000001";
const CLIENT_ID = "cmclient00000000000000001";
const ASSIGNEE_ID = "cmassignee000000000000001";
const OTHER_USER_ID = "cmotheruser00000000000001";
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
      ownerId: ASSIGNEE_ID,
      closedAt: null,
      poolStatus: "OWNED",
      client: {
        id: CLIENT_ID,
        name: "张女士",
      },
    },
    assignee: {
      id: ASSIGNEE_ID,
      active: true,
      role: "CLIENT_ADVISOR",
    },
    ...overrides,
  };
}

function followUpWithLead(overrides: Record<string, unknown>) {
  const base = followUp();
  return {
    ...base,
    salesLead: {
      ...base.salesLead,
      ...overrides,
    },
  };
}

function followUpWithAssignee(overrides: Record<string, unknown>) {
  const base = followUp();
  return {
    ...base,
    assignee: {
      ...base.assignee,
      ...overrides,
    },
  };
}

function resolvedRole(overrides: Record<string, unknown> = {}) {
  return {
    role: "CLIENT_ADVISOR",
    enabled: true,
    rolePermissions: [],
    managerAuthorized: false,
    ...overrides,
  };
}

function rawSqlAt(index: number): RawSql {
  return mocks.tx.$queryRaw.mock.calls[index][0] as RawSql;
}

function mockLockQueries(
  options: {
    onQuery?: (kind: "advisory" | "follow-up" | "sales-lead") => void;
    followUpRow?: Record<string, unknown> | null;
    salesLeadRow?: Record<string, unknown> | null;
  } = {},
) {
  mocks.tx.$queryRaw.mockImplementation(async (query: RawSql) => {
    if (query.text.includes("pg_advisory_xact_lock")) {
      options.onQuery?.("advisory");
      return null;
    }
    if (query.text.includes('FROM "ClientFollowUp"')) {
      options.onQuery?.("follow-up");
      return options.followUpRow === null
        ? []
        : [
            options.followUpRow ?? {
              id: FOLLOW_UP_ID,
              salesLeadId: LEAD_ID,
            },
          ];
    }
    if (query.text.includes('FROM "SalesLead"')) {
      options.onQuery?.("sales-lead");
      return options.salesLeadRow === null
        ? []
        : [options.salesLeadRow ?? { id: LEAD_ID }];
    }
    return [];
  });
}

async function expectBlockedWithoutCustomerLeak(
  operation: Promise<unknown>,
) {
  const caught = await operation.catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(ActionError);
  expect((caught as Error).message).toBe(
    "该跟进任务当前不可催办，请刷新后重试",
  );
  expect((caught as Error).message).not.toContain("张女士");
  expect(mocks.tx.notification.create).not.toHaveBeenCalled();
  expect(mocks.tx.auditLog.create).not.toHaveBeenCalled();
}

describe("CRM 主管手动催办", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    mocks.requireCrmManagementSession.mockResolvedValue({
      user: { id: MANAGER_ID },
    });
    mocks.resolveRoleUser.mockResolvedValue(resolvedRole());
    mocks.prisma.$transaction.mockImplementation(
      async (callback, options) => callback(mocks.tx, options),
    );
    mockLockQueries();
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(followUp());
    mocks.tx.notification.findFirst.mockResolvedValue(null);
    mocks.tx.notification.create.mockResolvedValue({});
    mocks.tx.auditLog.create.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    undefined,
    null,
    {},
    { followUpId: "not-a-cuid" },
    { followUpId: FOLLOW_UP_ID, unexpected: true },
  ])("非法输入统一返回业务错误：%j", async (input) => {
    const caught = await sendCrmFollowUpReminder(input).catch(
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(ActionError);
    expect((caught as Error).message).toBe("跟进任务编号无效");
    expect(mocks.requireCrmManagementSession).not.toHaveBeenCalled();
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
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

  it("管理者催办逾期待办时创建高优先级通知和审计", async () => {
    await expect(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ).resolves.toEqual({ ok: true });

    expect(mocks.requireCrmManagementSession).toHaveBeenCalledOnce();
    expect(mocks.prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 15_000,
      },
    );

    expect(mocks.tx.$queryRaw).toHaveBeenCalledTimes(3);
    const advisorySql = rawSqlAt(0);
    const followUpLockSql = rawSqlAt(1);
    const salesLeadLockSql = rawSqlAt(2);
    expect(advisorySql.text).toContain("pg_advisory_xact_lock(");
    expect(advisorySql.text).toContain("hashtextextended(");
    expect(advisorySql.text).toContain('SELECT 1 AS "locked"');
    expect(advisorySql.text).toContain(
      "'lawlink:crm:follow-up-reminder:v1:' ||",
    );
    expect(advisorySql.text).not.toContain(FOLLOW_UP_ID);
    expect(advisorySql.values).toContain(FOLLOW_UP_ID);
    expect(followUpLockSql.text).toContain('FROM "ClientFollowUp"');
    expect(followUpLockSql.text).toContain("FOR UPDATE");
    expect(followUpLockSql.values).toContain(FOLLOW_UP_ID);
    expect(salesLeadLockSql.text).toContain('FROM "SalesLead"');
    expect(salesLeadLockSql.text).toContain("FOR UPDATE");
    expect(salesLeadLockSql.values).toContain(LEAD_ID);

    expect(mocks.tx.clientFollowUp.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: FOLLOW_UP_ID },
      }),
    );
    expect(mocks.resolveRoleUser).toHaveBeenCalledWith(
      ASSIGNEE_ID,
      "CLIENT_ADVISOR",
      mocks.tx,
    );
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

  it("锁顺序为 advisory、待办行、机会行，随后复读并去重", async () => {
    const events: string[] = [];
    mockLockQueries({
      onQuery: (kind) => events.push(kind),
    });
    mocks.tx.clientFollowUp.findUnique.mockImplementation(async () => {
      events.push("refresh");
      return followUp();
    });
    mocks.tx.notification.findFirst.mockImplementation(async () => {
      events.push("dedupe");
      return null;
    });

    await sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID });

    expect(events).toEqual([
      "advisory",
      "follow-up",
      "sales-lead",
      "refresh",
      "dedupe",
    ]);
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

  it("WARNING 状态且负责人一致时允许催办", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUpWithLead({ poolStatus: "WARNING" }),
    );

    await expect(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    ).resolves.toEqual({ ok: true });
  });

  it("已完成的待办拒绝催办", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUp({ status: "DONE" }),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
  });

  it("锁定的待办行不存在时拒绝，且不继续锁机会", async () => {
    mockLockQueries({ followUpRow: null });

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );

    expect(mocks.tx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(mocks.tx.clientFollowUp.findUnique).not.toHaveBeenCalled();
  });

  it("接收人已停用时拒绝催办", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUpWithAssignee({ active: false }),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
  });

  it("接收人实时岗位失效时拒绝催办", async () => {
    mocks.resolveRoleUser.mockResolvedValue(
      resolvedRole({ enabled: false }),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
  });

  it("接收人没有当前 CRM 读取权限时拒绝催办", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUpWithAssignee({ role: "FINANCE" }),
    );
    mocks.resolveRoleUser.mockResolvedValue(
      resolvedRole({ role: "FINANCE" }),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
  });

  it("接收人只有 CRM 读取但没有写入权限时拒绝催办", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUpWithAssignee({ role: "CUSTOM" }),
    );
    mocks.resolveRoleUser.mockResolvedValue(
      resolvedRole({
        role: "CUSTOM",
        rolePermissions: [
          { permissionKey: "crm.read", scope: "OWN" },
        ],
      }),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
  });

  it("销售机会已关闭时拒绝催办", async () => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUpWithLead({
        closedAt: new Date("2026-12-06T09:30:00+08:00"),
        poolStatus: "CLOSED",
      }),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
  });

  it.each([
    {
      label: "机会进入公海",
      lead: { ownerId: null, poolStatus: "POOL" },
    },
    {
      label: "机会已转移给其他负责人",
      lead: { ownerId: OTHER_USER_ID, poolStatus: "OWNED" },
    },
  ])("$label时拒绝催办", async ({ lead }) => {
    mocks.tx.clientFollowUp.findUnique.mockResolvedValue(
      followUpWithLead(lead),
    );

    await expectBlockedWithoutCustomerLeak(
      sendCrmFollowUpReminder({ followUpId: FOLLOW_UP_ID }),
    );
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

  it("Notification 增加按引用对象和时间的索引及迁移", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    const migration = readFileSync(
      "prisma/migrations/20261206060000_crm_followup_reminder_notification_lock/migration.sql",
      "utf8",
    );

    expect(schema).toContain("@@index([refType, refId, createdAt])");
    expect(migration).toContain(
      'CREATE INDEX "Notification_refType_refId_createdAt_idx"',
    );
    expect(migration).toContain(
      'ON "Notification"("refType", "refId", "createdAt")',
    );
  });
});
