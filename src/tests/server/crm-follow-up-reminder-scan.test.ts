// @vitest-environment node
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const db = {
    clientFollowUp: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    notification: { createMany: vi.fn() },
  };
  return {
    db,
    audit: vi.fn(),
    resolveRoleUser: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.db }));
vi.mock("@/server/audit", () => ({ audit: mocks.audit }));
vi.mock("@/lib/roles/service", () => ({
  resolveRoleUser: mocks.resolveRoleUser,
}));

import { scanCrmFollowUpReminders } from "@/server/cron/jobs/scan-crm-follow-up-reminders";

const NOW = new Date("2026-12-06T10:00:00+08:00");
const ASSIGNEE_A = "cmassignee000000000000001";
const ASSIGNEE_B = "cmassignee000000000000002";
const MANAGER_PRINCIPAL = "cmmanager000000000000001";
const MANAGER_CUSTOM = "cmmanager000000000000002";
const MANAGER_AUTHORIZED = "cmmanager000000000000003";
const MANAGER_NO_ANALYTICS = "cmmanager000000000000004";
const MANAGER_DISABLED = "cmmanager000000000000005";

type FollowUpRow = ReturnType<typeof followUp>;

function followUp(overrides: Record<string, unknown> = {}) {
  const assigneeId =
    typeof overrides.assigneeId === "string"
      ? overrides.assigneeId
      : ASSIGNEE_A;
  const salesLeadOverrides =
    typeof overrides.salesLead === "object" && overrides.salesLead
      ? (overrides.salesLead as Record<string, unknown>)
      : {};
  const assigneeOverrides =
    typeof overrides.assignee === "object" && overrides.assignee
      ? (overrides.assignee as Record<string, unknown>)
      : {};
  const clientOverrides =
    typeof salesLeadOverrides.client === "object" &&
    salesLeadOverrides.client
      ? (salesLeadOverrides.client as Record<string, unknown>)
      : {};
  const rowOverrides = { ...overrides };
  delete rowOverrides.salesLead;
  delete rowOverrides.assignee;

  return {
    id: "cmfollowup000000000000001",
    salesLeadId: "cmlead0000000000000000001",
    assigneeId,
    status: "PENDING",
    dueAt: new Date("2026-12-05T09:00:00+08:00"),
    salesLead: {
      id: "cmlead0000000000000000001",
      title: "合同咨询",
      ownerId: assigneeId,
      closedAt: null,
      poolStatus: "OWNED",
      ...salesLeadOverrides,
      client: {
        id: "cmclient00000000000000001",
        name: "张女士",
        ...clientOverrides,
      },
    },
    assignee: {
      id: assigneeId,
      active: true,
      role: "CLIENT_ADVISOR",
      ...assigneeOverrides,
    },
    ...rowOverrides,
  };
}

function resolvedRole(
  role: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    role,
    enabled: true,
    rolePermissions: [],
    managerAuthorized: false,
    ...overrides,
  };
}

function allScopeGrants() {
  return [
    { permissionKey: "crm.read", scope: "ALL" },
    { permissionKey: "crm.analytics", scope: "ALL" },
  ];
}

function setFollowUpPages(...pages: FollowUpRow[][]) {
  let pageIndex = 0;
  mocks.db.clientFollowUp.findMany.mockImplementation(
    async () => pages[pageIndex++] ?? [],
  );
}

function allNotificationData() {
  return mocks.db.notification.createMany.mock.calls.flatMap(
    ([args]) => args.data,
  ) as Array<Record<string, unknown>>;
}

function bulletLines(content: unknown) {
  return String(content)
    .split("\n")
    .filter((line) => line.startsWith("· "));
}

describe("CRM 客户跟自动到期提醒扫描", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.db.clientFollowUp.findMany.mockResolvedValue([]);
    mocks.db.user.findMany.mockResolvedValue([]);
    mocks.resolveRoleUser.mockImplementation(
      async (userId: string, role: string) => {
        if (role === "CUSTOM") {
          return resolvedRole(role, { enabled: false });
        }
        return resolvedRole(role);
      },
    );

    const createdIds = new Set<string>();
    mocks.db.notification.createMany.mockImplementation(
      async (args: { data: Array<{ id: string }> }) => {
        const fresh = args.data.filter((row) => !createdIds.has(row.id));
        for (const row of fresh) createdIds.add(row.id);
        return { count: fresh.length };
      },
    );
    mocks.audit.mockResolvedValue(undefined);
  });

  it("只保留状态、机会、负责人和接收人当前资格全部有效的跟进", async () => {
    const rows = [
      followUp({
        id: "valid-owned",
        salesLead: { client: { id: "client-valid-owned", name: "有效甲" } },
      }),
      followUp({
        id: "valid-warning",
        dueAt: new Date("2026-12-06T09:00:00+08:00"),
        salesLead: {
          poolStatus: "WARNING",
          client: { id: "client-valid-warning", name: "有效乙" },
        },
      }),
      followUp({
        id: "closed",
        salesLead: {
          closedAt: new Date("2026-12-05T10:00:00+08:00"),
          client: { id: "client-closed", name: "已关闭客户" },
        },
      }),
      followUp({
        id: "pool",
        salesLead: {
          poolStatus: "POOL",
          client: { id: "client-pool", name: "公海客户" },
        },
      }),
      followUp({
        id: "owner-mismatch",
        salesLead: {
          ownerId: ASSIGNEE_B,
          client: { id: "client-owner", name: "错配客户" },
        },
      }),
      followUp({
        id: "inactive",
        assignee: { active: false },
        salesLead: {
          client: { id: "client-inactive", name: "停用客户" },
        },
      }),
      followUp({
        id: "role-disabled",
        assignee: { role: "CUSTOM" },
        salesLead: {
          client: { id: "client-role", name: "失效角色客户" },
        },
      }),
      followUp({
        id: "no-crm-read",
        assignee: { role: "FINANCE" },
        salesLead: {
          client: { id: "client-finance", name: "无权限客户" },
        },
      }),
      followUp({
        id: "different-stage",
        dueAt: new Date("2026-12-08T09:00:00+08:00"),
        salesLead: {
          client: { id: "client-later", name: "后日客户" },
        },
      }),
      followUp({
        id: "not-pending",
        status: "DONE",
        salesLead: {
          client: { id: "client-done", name: "已完成客户" },
        },
      }),
    ];
    setFollowUpPages(rows);
    mocks.resolveRoleUser.mockImplementation(
      async (userId: string, role: string) => {
        if (userId === "role-disabled") {
          return resolvedRole("CUSTOM", { enabled: false });
        }
        return resolvedRole(role);
      },
    );

    const result = await scanCrmFollowUpReminders(NOW);

    expect(result).toEqual({
      scanned: rows.length,
      eligible: 2,
      employeeDigests: 2,
      managerDigests: 0,
    });
    const serialized = JSON.stringify(allNotificationData());
    expect(serialized).toContain("有效甲");
    expect(serialized).toContain("有效乙");
    for (const forbidden of [
      "已关闭客户",
      "公海客户",
      "错配客户",
      "停用客户",
      "失效角色客户",
      "无权限客户",
      "后日客户",
      "已完成客户",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(mocks.audit).toHaveBeenCalledWith({
      userId: null,
      action: "CRM_FOLLOW_UP_REMINDER_SCAN",
      targetType: "Cron",
      targetId: "crm-follow-up-reminders",
      detail: {
        scanned: rows.length,
        eligible: 2,
        employeeDigests: 2,
        managerDigests: 0,
      },
    });
  });

  it("按员工和阶段合并摘要，正文最多列出五个客户", async () => {
    const rows = Array.from({ length: 6 }, (_, index) =>
      followUp({
        id: `overdue-${index}`,
        salesLead: {
          client: {
            id: `client-overdue-${index}`,
            name: `逾期客户${index + 1}`,
          },
        },
      }),
    );
    rows.push(
      followUp({
        id: "today-1",
        dueAt: new Date("2026-12-06T16:00:00+08:00"),
        salesLead: {
          client: { id: "client-today", name: "今日客户" },
        },
      }),
    );
    setFollowUpPages(rows);

    const result = await scanCrmFollowUpReminders(NOW);

    expect(result).toMatchObject({
      scanned: 7,
      eligible: 7,
      employeeDigests: 2,
      managerDigests: 0,
    });
    const notifications = allNotificationData();
    const overdue = notifications.find((row) =>
      String(row.title).includes("逾期"),
    );
    const today = notifications.find((row) =>
      String(row.title).includes("今日"),
    );
    expect(overdue).toMatchObject({
      userId: ASSIGNEE_A,
      href: "/crm/follow-ups",
      refType: "CrmFollowUpEmployeeDigest",
    });
    expect(String(overdue?.title)).toContain("6");
    expect(bulletLines(overdue?.content)).toHaveLength(5);
    expect(bulletLines(today?.content)).toHaveLength(1);
    expect(today?.href).toBe("/crm/follow-ups");
  });

  it("存在有效逾期任务时向当前具备双 ALL 权限的管理者各生成一条升级", async () => {
    setFollowUpPages(
      Array.from({ length: 6 }, (_, index) =>
        followUp({
          id: `overdue-manager-${index}`,
          salesLead: {
            client: {
              id: `client-manager-${index}`,
              name: `升级客户${index + 1}`,
            },
          },
        }),
      ),
    );
    mocks.db.user.findMany.mockResolvedValue([
      { id: MANAGER_PRINCIPAL, role: "PRINCIPAL_LAWYER" },
      { id: MANAGER_CUSTOM, role: "CUSTOM" },
      { id: MANAGER_AUTHORIZED, role: "LAWYER" },
      { id: MANAGER_NO_ANALYTICS, role: "CUSTOM" },
      { id: MANAGER_DISABLED, role: "CUSTOM" },
    ]);
    mocks.resolveRoleUser.mockImplementation(
      async (userId: string, role: string) => {
        if (userId === ASSIGNEE_A || userId === ASSIGNEE_B) {
          return resolvedRole(role);
        }
        if (userId === MANAGER_PRINCIPAL) {
          return resolvedRole("PRINCIPAL_LAWYER");
        }
        if (userId === MANAGER_CUSTOM) {
          return resolvedRole("CUSTOM", {
            rolePermissions: allScopeGrants(),
          });
        }
        if (userId === MANAGER_AUTHORIZED) {
          return resolvedRole("LAWYER", { managerAuthorized: true });
        }
        if (userId === MANAGER_NO_ANALYTICS) {
          return resolvedRole("CUSTOM", {
            rolePermissions: [
              { permissionKey: "crm.read", scope: "ALL" },
            ],
          });
        }
        return resolvedRole("CUSTOM", { enabled: false });
      },
    );

    const result = await scanCrmFollowUpReminders(NOW);

    expect(result.managerDigests).toBe(3);
    expect(mocks.db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { active: true },
        select: { id: true, role: true },
        orderBy: { id: "asc" },
        take: 500,
      }),
    );
    const managerRows = allNotificationData().filter(
      (row) => row.refType === "CrmFollowUpManagerDigest",
    );
    expect(managerRows).toHaveLength(3);
    expect(new Set(managerRows.map((row) => row.userId))).toEqual(
      new Set([
        MANAGER_PRINCIPAL,
        MANAGER_CUSTOM,
        MANAGER_AUTHORIZED,
      ]),
    );
    for (const row of managerRows) {
      expect(row.href).toBe("/crm/team");
      expect(bulletLines(row.content)).toHaveLength(5);
      expect(String(row.id)).toMatch(/^crm_followup_manager_[a-f0-9]{64}$/);
    }
  });

  it("使用确定性 Notification.id 和 skipDuplicates，同日重扫及并发重扫均不重复", async () => {
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      followUp({
        id: "dedupe",
        salesLead: {
          client: { id: "client-dedupe", name: "去重客户" },
        },
      }),
    ]);

    const first = await scanCrmFollowUpReminders(NOW);
    const second = await scanCrmFollowUpReminders(NOW);

    expect(first.employeeDigests).toBe(1);
    expect(second.employeeDigests).toBe(0);
    const calls = mocks.db.notification.createMany.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [args] of calls) {
      expect(args.skipDuplicates).toBe(true);
    }
    const employeeRows = allNotificationData().filter(
      (row) => row.refType === "CrmFollowUpEmployeeDigest",
    );
    expect(employeeRows).toHaveLength(2);
    expect(employeeRows[0].id).toBe(employeeRows[1].id);
    expect(String(employeeRows[0].id)).toMatch(
      /^crm_followup_employee_[a-f0-9]{64}$/,
    );

    await scanCrmFollowUpReminders(
      new Date("2026-12-07T10:00:00+08:00"),
    );
    const nextDay = allNotificationData()
      .filter((row) => row.refType === "CrmFollowUpEmployeeDigest")
      .at(-1);
    expect(nextDay?.id).not.toBe(employeeRows[0].id);
  });

  it("每次最多读取 500 条，并使用 id 游标读取下一批", async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) =>
      followUp({
        id: `batch-${String(index).padStart(4, "0")}`,
        dueAt: new Date("2026-12-07T09:00:00+08:00"),
        salesLead: {
          client: { id: "client-batch", name: "批次客户" },
        },
      }),
    );
    const secondPage = [
      followUp({
        id: "batch-500",
        dueAt: new Date("2026-12-07T10:00:00+08:00"),
        salesLead: {
          client: { id: "client-batch", name: "批次客户" },
        },
      }),
    ];
    setFollowUpPages(firstPage, secondPage);

    const result = await scanCrmFollowUpReminders(NOW);

    expect(result).toMatchObject({
      scanned: 501,
      eligible: 501,
      employeeDigests: 1,
      managerDigests: 0,
    });
    expect(mocks.db.clientFollowUp.findMany).toHaveBeenCalledTimes(2);
    const [firstCall, secondCall] =
      mocks.db.clientFollowUp.findMany.mock.calls;
    expect(firstCall[0]).toMatchObject({
      where: {
        status: "PENDING",
        dueAt: { lt: new Date("2026-12-08T00:00:00+08:00") },
        salesLead: {
          closedAt: null,
          poolStatus: { in: ["OWNED", "WARNING"] },
        },
      },
      orderBy: { id: "asc" },
      take: 500,
    });
    expect(firstCall[0].where.id).toBeUndefined();
    expect(secondCall[0]).toMatchObject({
      where: {
        id: { gt: "batch-0499" },
      },
      orderBy: { id: "asc" },
      take: 500,
    });
  });

  it("扫描失败时抛出脱敏错误且不创建通知或成功审计", async () => {
    setFollowUpPages([
      followUp({
        salesLead: {
          client: { id: "client-secret", name: "张女士" },
        },
      }),
    ]);
    mocks.resolveRoleUser.mockRejectedValue(
      new Error("权限查询失败：张女士"),
    );

    const caught = await scanCrmFollowUpReminders(NOW).catch(
      (error: unknown) => error,
    );

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("客户跟进提醒扫描失败");
    expect((caught as Error).message).not.toContain("张女士");
    expect(mocks.db.notification.createMany).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("调度器用两个独立计划在上海 09:15 和 18:00 执行同一扫描", () => {
    const scheduler = readFileSync(
      "src/server/cron/scheduler.ts",
      "utf8",
    );

    expect(scheduler).toContain(
      'from "./jobs/scan-crm-follow-up-reminders"',
    );
    expect(scheduler).toContain('"15 9 * * *"');
    expect(scheduler).toContain('"0 18 * * *"');
    expect(scheduler).not.toContain('"15 9,18 * * *"');
    expect(scheduler).toContain(
      '"CRM_FOLLOW_UP_REMINDER_SCAN_FAILED_CRON"',
    );
    expect(scheduler).toContain("scanCrmFollowUpReminders()");
    expect(scheduler).toContain("{ timezone: TIMEZONE }");
    expect(
      scheduler.match(/runCrmFollowUpReminderScan,/g),
    ).toHaveLength(2);
    expect(scheduler).toMatch(
      /const scheduledJobCount\s*=\s*10\s*\+/,
    );
  });
});
