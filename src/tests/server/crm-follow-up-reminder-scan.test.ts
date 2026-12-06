// @vitest-environment node
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    notification: { createMany: vi.fn() },
  };
  const db = {
    $transaction: vi.fn(),
    clientFollowUp: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
  };
  return {
    db,
    tx,
    audit: vi.fn(),
    auditStrict: vi.fn(),
    resolveRoleUser: vi.fn(),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks.db }));
vi.mock("@/server/audit", () => ({
  audit: mocks.audit,
  auditStrict: mocks.auditStrict,
}));
vi.mock("@/lib/roles/service", () => ({
  resolveRoleUser: mocks.resolveRoleUser,
}));

import { scanCrmFollowUpReminders } from "@/server/cron/jobs/scan-crm-follow-up-reminders";

const AM_NOW = new Date("2026-12-06T09:15:00+08:00");
const PM_NOW = new Date("2026-12-06T18:00:00+08:00");
const OVERDUE_AT = new Date("2026-12-05T09:00:00+08:00");
const TODAY_AT = new Date("2026-12-06T16:00:00+08:00");
const TOMORROW_AT = new Date("2026-12-07T10:00:00+08:00");
const ASSIGNEE_A = "cmassignee000000000000001";
const ASSIGNEE_B = "cmassignee000000000000002";
const MANAGER = "cmmanager000000000000001";
const MANAGER_INACTIVE = "cmmanager000000000000002";
const MANAGER_READ_ONLY = "cmmanager000000000000003";

type CandidateRow = { id: string; assigneeId: string };
type LockedUser = { id: string; active: boolean; role: string };
type RawSql = { text: string; values: unknown[] };
type ValidTaskRow = {
  followUpId: string;
  dueAt: Date;
  clientId: string;
  clientName: string;
};
type OverdueTaskRow = {
  followUpId: string;
  dueAt: Date;
  ownerId: string | null;
  assigneeId: string;
};

let lockedUsers: Map<string, LockedUser>;
let roleUsers: Map<string, Record<string, unknown>>;
let validTasksByUser: Map<string, ValidTaskRow[]>;
let overdueTasksByUser: Map<string, OverdueTaskRow[]>;
let rawSqlCalls: RawSql[];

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

function setLockedUser(
  id: string,
  active = true,
  role = "CLIENT_ADVISOR",
) {
  lockedUsers.set(id, { id, active, role });
}

function setRole(
  id: string,
  roleUser: Record<string, unknown>,
) {
  roleUsers.set(id, roleUser);
}

function validTask(
  clientName: string,
  dueAt = OVERDUE_AT,
  overrides: Partial<ValidTaskRow> = {},
): ValidTaskRow {
  return {
    followUpId: `followup-${clientName}`,
    dueAt,
    clientId: `client-${clientName}`,
    clientName,
    ...overrides,
  };
}

function overdueTask(
  assigneeId: string,
  ownerId: string | null,
  followUpId = `overdue-${assigneeId}-${ownerId ?? "none"}`,
): OverdueTaskRow {
  return {
    followUpId,
    dueAt: OVERDUE_AT,
    ownerId,
    assigneeId,
  };
}

function candidate(
  id: string,
  assigneeId = ASSIGNEE_A,
): CandidateRow {
  return { id, assigneeId };
}

function setCandidatePages(...pages: CandidateRow[][]) {
  let pageIndex = 0;
  mocks.db.clientFollowUp.findMany.mockImplementation(
    async () => pages[pageIndex++] ?? [],
  );
}

function allNotificationData() {
  return mocks.tx.notification.createMany.mock.calls.flatMap(
    ([args]) => args.data,
  ) as Array<Record<string, unknown>>;
}

function bulletLines(content: unknown) {
  return String(content)
    .split("\n")
    .filter((line) => line.startsWith("· "));
}

describe("CRM 客户跟进自动到期提醒扫描", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lockedUsers = new Map();
    roleUsers = new Map();
    validTasksByUser = new Map();
    overdueTasksByUser = new Map();
    rawSqlCalls = [];

    mocks.db.clientFollowUp.findMany.mockResolvedValue([]);
    mocks.db.user.findMany.mockResolvedValue([]);
    mocks.db.$transaction.mockImplementation(
      async (callback: (tx: typeof mocks.tx) => unknown) =>
        callback(mocks.tx),
    );
    mocks.tx.$queryRaw.mockImplementation(
      async (query: {
        text?: string;
        values?: unknown[];
      }) => {
        const text = String(query.text ?? "");
        const values = query.values ?? [];
        rawSqlCalls.push({ text, values });

        if (text.includes('FROM "User"')) {
          const userId = String(values.at(-1));
          const user = lockedUsers.get(userId);
          return user ? [user] : [];
        }

        const userId = String(values.at(-1));
        if (text.includes('l."ownerId" = f."assigneeId"')) {
          return validTasksByUser.get(userId) ?? [];
        }
        return overdueTasksByUser.get(userId) ?? [];
      },
    );

    const createdIds = new Set<string>();
    mocks.tx.notification.createMany.mockImplementation(
      async (args: { data: Array<{ id: string }> }) => {
        const fresh = args.data.filter(
          (row) => !createdIds.has(row.id),
        );
        for (const row of fresh) createdIds.add(row.id);
        return { count: fresh.length };
      },
    );

    mocks.resolveRoleUser.mockImplementation(
      async (userId: string, role: string) =>
        roleUsers.get(userId) ??
        resolvedRole(role, {
          enabled: role !== "CUSTOM",
        }),
    );
    mocks.audit.mockResolvedValue(undefined);
    mocks.auditStrict.mockResolvedValue(undefined);
  });

  it("只从锁后有效任务生成员工摘要，异常任务不进入通知正文", async () => {
    const candidates = [
      ...Array.from({ length: 8 }, (_, index) =>
        candidate(`candidate-a-${index}`),
      ),
      candidate("candidate-b-1", ASSIGNEE_B),
      candidate("candidate-b-2", ASSIGNEE_B),
    ];
    setCandidatePages(candidates);
    setLockedUser(ASSIGNEE_A, true, "CLIENT_ADVISOR");
    setLockedUser(ASSIGNEE_B, false, "CLIENT_ADVISOR");
    setRole(ASSIGNEE_A, resolvedRole("CLIENT_ADVISOR"));
    setRole(ASSIGNEE_B, resolvedRole("CLIENT_ADVISOR"));
    validTasksByUser.set(ASSIGNEE_A, [
      ...Array.from({ length: 6 }, (_, index) =>
        validTask(`有效逾期客户${index + 1}`),
      ),
      validTask("有效今日客户", TODAY_AT),
      validTask("有效明日客户", TOMORROW_AT),
    ]);
    overdueTasksByUser.set(ASSIGNEE_A, [
      overdueTask(ASSIGNEE_A, ASSIGNEE_B, "transferred-a"),
    ]);
    validTasksByUser.set(ASSIGNEE_B, [
      validTask("停用员工客户"),
    ]);
    overdueTasksByUser.set(ASSIGNEE_B, [
      overdueTask(ASSIGNEE_B, ASSIGNEE_B, "inactive-b"),
    ]);

    const result = await scanCrmFollowUpReminders(AM_NOW);

    expect(result).toEqual({
      scanned: 10,
      eligible: 8,
      employeeDigests: 3,
      managerDigests: 0,
    });
    const discoveryCall =
      mocks.db.clientFollowUp.findMany.mock.calls[0][0];
    expect(discoveryCall).toMatchObject({
      where: {
        status: "PENDING",
        dueAt: { lt: new Date("2026-12-08T00:00:00+08:00") },
        salesLead: {
          closedAt: null,
          poolStatus: { in: ["OWNED", "WARNING"] },
        },
      },
      select: { id: true, assigneeId: true },
      orderBy: { id: "asc" },
      take: 500,
    });
    expect(discoveryCall.select).not.toHaveProperty("salesLead");

    const serialized = JSON.stringify(allNotificationData());
    expect(serialized).toContain("有效逾期客户1");
    expect(serialized).toContain("有效今日客户");
    expect(serialized).not.toContain("停用员工客户");
    expect(serialized).not.toContain("transferred-a");
    const overdue = allNotificationData().find((row) =>
      String(row.title).includes("逾期"),
    );
    expect(bulletLines(overdue?.content)).toHaveLength(5);
    expect(mocks.auditStrict).toHaveBeenCalledWith({
      userId: null,
      action: "CRM_FOLLOW_UP_REMINDER_SCAN",
      targetType: "Cron",
      targetId: "crm-follow-up-reminders",
      detail: {
        scanned: 10,
        eligible: 8,
        employeeDigests: 3,
        managerDigests: 0,
      },
    });
  });

  it("AM/PM 使用独立 ID、refId 和文案，晚间能看到上午后的数据变化", async () => {
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      candidate("candidate-a"),
    ]);
    setLockedUser(ASSIGNEE_A);
    setRole(ASSIGNEE_A, resolvedRole("CLIENT_ADVISOR"));
    validTasksByUser.set(ASSIGNEE_A, [
      validTask("上午客户", OVERDUE_AT, {
        followUpId: "am-followup",
        clientId: "am-client",
      }),
    ]);
    overdueTasksByUser.set(ASSIGNEE_A, [
      overdueTask(ASSIGNEE_A, ASSIGNEE_A, "am-overdue"),
    ]);

    const firstAm = await scanCrmFollowUpReminders(AM_NOW);
    const secondAm = await scanCrmFollowUpReminders(AM_NOW);
    validTasksByUser.set(ASSIGNEE_A, [
      validTask("晚间新增客户", OVERDUE_AT, {
        followUpId: "pm-followup",
        clientId: "pm-client",
      }),
    ]);
    const pm = await scanCrmFollowUpReminders(PM_NOW);

    expect(firstAm.employeeDigests).toBe(1);
    expect(secondAm.employeeDigests).toBe(0);
    expect(pm.employeeDigests).toBe(1);

    const employeeRows = [
      ...new Map(
        allNotificationData()
          .filter(
            (row) => row.refType === "CrmFollowUpEmployeeDigest",
          )
          .map((row) => [String(row.id), row]),
      ).values(),
    ];
    expect(employeeRows).toHaveLength(2);
    const amRow = employeeRows.find((row) =>
      String(row.title).includes("AM"),
    );
    const pmRow = employeeRows.find((row) =>
      String(row.title).includes("PM"),
    );
    expect(amRow?.refId).toBe("2026-12-06:AM:OVERDUE");
    expect(pmRow?.refId).toBe("2026-12-06:PM:OVERDUE");
    expect(amRow?.id).not.toBe(pmRow?.id);
    expect(String(amRow?.content)).toContain("上午客户");
    expect(String(pmRow?.content)).toContain("晚间新增客户");
    expect(String(pmRow?.content)).toContain("PM");
  });

  it("事务先锁账号和任务，再按完成、转交、关闭后的最新结果聚合", async () => {
    setCandidatePages([
      candidate("initial-valid"),
      candidate("initial-completed"),
      candidate("initial-transferred"),
      candidate("initial-closed"),
    ]);
    setLockedUser(ASSIGNEE_A);
    setRole(ASSIGNEE_A, resolvedRole("CLIENT_ADVISOR"));
    validTasksByUser.set(ASSIGNEE_A, [
      validTask("锁后有效客户", TODAY_AT, {
        followUpId: "latest-valid",
      }),
    ]);
    overdueTasksByUser.set(ASSIGNEE_A, [
      overdueTask(ASSIGNEE_A, ASSIGNEE_B, "latest-transferred"),
    ]);

    const result = await scanCrmFollowUpReminders(AM_NOW);

    expect(result).toMatchObject({
      scanned: 4,
      eligible: 1,
      employeeDigests: 1,
    });
    expect(mocks.db.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      {
        isolationLevel: "ReadCommitted",
        timeout: 15_000,
      },
    );
    const userLock = rawSqlCalls.find((call) =>
      call.text.includes('FROM "User"'),
    );
    expect(userLock?.text).toContain("FOR SHARE");
    expect(userLock?.values).toContain(ASSIGNEE_A);

    const validLock = rawSqlCalls.find((call) =>
      call.text.includes('l."ownerId" = f."assigneeId"'),
    );
    expect(validLock?.text).toContain('f."status" = \'PENDING\'');
    expect(validLock?.text).toContain(
      'l."closedAt" IS NULL',
    );
    expect(validLock?.text).toContain(
      'l."poolStatus" IN (\'OWNED\', \'WARNING\')',
    );
    expect(validLock?.text).toMatch(/FOR SHARE OF f,\s*l/);
    expect(validLock?.values).toContain(ASSIGNEE_A);

    const anomalyLock = rawSqlCalls.find(
      (call) =>
        call.text.includes('FROM "ClientFollowUp"') &&
        !call.text.includes('l."ownerId" = f."assigneeId"'),
    );
    expect(anomalyLock?.text).toContain('l."closedAt" IS NULL');
    expect(anomalyLock?.text).toContain(
      'l."poolStatus" IN (\'OWNED\', \'WARNING\')',
    );
    expect(anomalyLock?.text).toMatch(/FOR SHARE OF f,\s*l/);
    expect(anomalyLock?.values).toContain(ASSIGNEE_A);

    const serialized = JSON.stringify(allNotificationData());
    expect(serialized).toContain("锁后有效客户");
    expect(serialized).not.toContain("initial-completed");
    expect(serialized).not.toContain("initial-transferred");
    expect(serialized).not.toContain("initial-closed");
  });

  it.each([
    {
      label: "扫描中途账号停用",
      active: false,
      role: "CLIENT_ADVISOR",
      roleUser: resolvedRole("CLIENT_ADVISOR"),
    },
    {
      label: "扫描中途失去 CRM 读取权限",
      active: true,
      role: "FINANCE",
      roleUser: resolvedRole("FINANCE"),
    },
    {
      label: "扫描中途失去 CRM 写入权限",
      active: true,
      role: "CUSTOM",
      roleUser: resolvedRole("CUSTOM", {
        rolePermissions: [
          { permissionKey: "crm.read", scope: "OWN" },
        ],
      }),
    },
  ])("$label时不向员工发送锁后任务", async ({ active, role, roleUser }) => {
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      candidate("candidate-a"),
    ]);
    setLockedUser(ASSIGNEE_A, active, role);
    setRole(ASSIGNEE_A, roleUser);
    validTasksByUser.set(ASSIGNEE_A, [validTask("锁后客户")]);
    overdueTasksByUser.set(ASSIGNEE_A, [
      overdueTask(ASSIGNEE_A, ASSIGNEE_A, "locked-overdue"),
    ]);

    const result = await scanCrmFollowUpReminders(AM_NOW);

    expect(result).toMatchObject({
      scanned: 1,
      eligible: 0,
      employeeDigests: 0,
      managerDigests: 0,
    });
    expect(
      allNotificationData().filter(
        (row) => row.refType === "CrmFollowUpEmployeeDigest",
      ),
    ).toHaveLength(0);
    expect(mocks.db.user.findMany).toHaveBeenCalled();
  });

  it("异常逾期在有效逾期为零时仍生成脱敏管理者升级", async () => {
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      candidate("candidate-a"),
    ]);
    mocks.db.user.findMany.mockResolvedValue([
      { id: MANAGER, role: "PRINCIPAL_LAWYER" },
      { id: MANAGER_INACTIVE, role: "PRINCIPAL_LAWYER" },
      { id: MANAGER_READ_ONLY, role: "CUSTOM" },
    ]);
    setLockedUser(ASSIGNEE_A, true, "FINANCE");
    setRole(ASSIGNEE_A, resolvedRole("FINANCE"));
    setLockedUser(MANAGER, true, "PRINCIPAL_LAWYER");
    setRole(MANAGER, resolvedRole("PRINCIPAL_LAWYER"));
    setLockedUser(
      MANAGER_INACTIVE,
      false,
      "PRINCIPAL_LAWYER",
    );
    setRole(
      MANAGER_INACTIVE,
      resolvedRole("PRINCIPAL_LAWYER"),
    );
    setLockedUser(MANAGER_READ_ONLY, true, "CUSTOM");
    setRole(
      MANAGER_READ_ONLY,
      resolvedRole("CUSTOM", {
        rolePermissions: [
          { permissionKey: "crm.read", scope: "ALL" },
        ],
      }),
    );
    validTasksByUser.set(ASSIGNEE_A, [
      validTask("不得泄露的客户"),
    ]);
    overdueTasksByUser.set(ASSIGNEE_A, [
      overdueTask(ASSIGNEE_A, ASSIGNEE_A, "anomaly-only"),
    ]);

    const result = await scanCrmFollowUpReminders(AM_NOW);

    expect(result).toMatchObject({
      eligible: 0,
      employeeDigests: 0,
      managerDigests: 1,
    });
    const managerRows = allNotificationData().filter(
      (row) => row.refType === "CrmFollowUpManagerDigest",
    );
    expect(managerRows).toHaveLength(1);
    expect(managerRows[0]).toMatchObject({
      userId: MANAGER,
      href: "/crm/team#crm-team-exceptions",
      refId: `2026-12-06:AM:${MANAGER}`,
    });
    expect(String(managerRows[0].title)).toContain("AM");
    expect(String(managerRows[0].content)).toContain("AM");
    expect(String(managerRows[0].content)).toContain(
      "有效逾期 0 项，异常跟进 1 项，涉及 1 名员工",
    );
    expect(String(managerRows[0].content)).not.toContain(
      "不得泄露的客户",
    );
    expect(String(managerRows[0].id)).toMatch(
      /^crm_followup_manager_[a-f0-9]{64}$/,
    );
  });

  it("今日和明日异常也计入管理者升级，不只统计逾期", async () => {
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      candidate("candidate-a"),
    ]);
    mocks.db.user.findMany.mockResolvedValue([
      { id: MANAGER, role: "PRINCIPAL_LAWYER" },
    ]);
    setLockedUser(ASSIGNEE_A, false, "CLIENT_ADVISOR");
    setRole(ASSIGNEE_A, resolvedRole("CLIENT_ADVISOR"));
    setLockedUser(MANAGER, true, "PRINCIPAL_LAWYER");
    setRole(MANAGER, resolvedRole("PRINCIPAL_LAWYER"));
    overdueTasksByUser.set(ASSIGNEE_A, [
      overdueTask(ASSIGNEE_A, ASSIGNEE_A, "today-anomaly"),
      {
        ...overdueTask(
          ASSIGNEE_A,
          ASSIGNEE_A,
          "tomorrow-anomaly",
        ),
        dueAt: TODAY_AT,
      },
      {
        ...overdueTask(
          ASSIGNEE_A,
          ASSIGNEE_A,
          "day-after-tomorrow-anomaly",
        ),
        dueAt: TOMORROW_AT,
      },
    ]);

    const result = await scanCrmFollowUpReminders(AM_NOW);

    expect(result.managerDigests).toBe(1);
    const managerRow = allNotificationData().find(
      (row) => row.refType === "CrmFollowUpManagerDigest",
    );
    expect(String(managerRow?.content)).toContain(
      "有效逾期 0 项，异常跟进 3 项，涉及 1 名员工",
    );
  });

  it("扫描失败保留 cause，并写脱敏阶段与错误码审计", async () => {
    const original = Object.assign(
      new Error("权限查询失败：张女士"),
      { code: "ROLE_LOOKUP_FAILED" },
    );
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      candidate("candidate-a"),
    ]);
    setLockedUser(ASSIGNEE_A);
    mocks.resolveRoleUser.mockRejectedValue(original);

    const caught = (await scanCrmFollowUpReminders(AM_NOW).catch(
      (error: unknown) => error,
    )) as Error & {
      cause?: unknown;
      stage?: string;
      errorCode?: string;
    };

    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).toBe("客户跟进提醒扫描失败");
    expect(caught.message).not.toContain("张女士");
    expect(caught.cause).toBe(original);
    expect(caught.stage).toBe("RECIPIENT_PERMISSION");
    expect(caught.errorCode).toBe("ROLE_LOOKUP_FAILED");
    expect(mocks.audit).toHaveBeenCalledWith({
      userId: null,
      action: "CRM_FOLLOW_UP_REMINDER_SCAN_FAILED",
      targetType: "Cron",
      targetId: "crm-follow-up-reminders",
      detail: {
        stage: "RECIPIENT_PERMISSION",
        errorCode: "ROLE_LOOKUP_FAILED",
      },
    });
    expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain(
      "张女士",
    );
    expect(mocks.tx.notification.createMany).not.toHaveBeenCalled();
    expect(mocks.auditStrict).not.toHaveBeenCalled();
  });

  it("成功审计严格写入失败时使整个 cron 失败", async () => {
    const auditFailure = Object.assign(
      new Error("审计写入失败：张女士"),
      { code: "AUDIT_WRITE_FAILED" },
    );
    mocks.db.clientFollowUp.findMany.mockResolvedValue([
      candidate("candidate-a"),
    ]);
    setLockedUser(ASSIGNEE_A);
    setRole(ASSIGNEE_A, resolvedRole("CLIENT_ADVISOR"));
    validTasksByUser.set(ASSIGNEE_A, [
      validTask("有效客户", TODAY_AT),
    ]);
    mocks.auditStrict.mockRejectedValue(auditFailure);

    const caught = (await scanCrmFollowUpReminders(AM_NOW).catch(
      (error: unknown) => error,
    )) as Error & {
      cause?: unknown;
      stage?: string;
      errorCode?: string;
    };

    expect(caught.cause).toBe(auditFailure);
    expect(caught.stage).toBe("SUCCESS_AUDIT");
    expect(caught.errorCode).toBe("AUDIT_WRITE_FAILED");
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "CRM_FOLLOW_UP_REMINDER_SCAN_FAILED",
        detail: {
          stage: "SUCCESS_AUDIT",
          errorCode: "AUDIT_WRITE_FAILED",
        },
      }),
    );
  });

  it("候选发现每次最多读取 500 条，并用 id 游标读取下一批", async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) =>
      candidate(`batch-${String(index).padStart(4, "0")}`),
    );
    const secondPage = [candidate("batch-0500")];
    setCandidatePages(firstPage, secondPage);
    setLockedUser(ASSIGNEE_A);
    setRole(ASSIGNEE_A, resolvedRole("CLIENT_ADVISOR"));

    const result = await scanCrmFollowUpReminders(AM_NOW);

    expect(result).toMatchObject({
      scanned: 501,
      eligible: 0,
      employeeDigests: 0,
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
      select: { id: true, assigneeId: true },
      orderBy: { id: "asc" },
      take: 500,
    });
    expect(firstCall[0].where.id).toBeUndefined();
    expect(secondCall[0]).toMatchObject({
      where: { id: { gt: "batch-0499" } },
      select: { id: true, assigneeId: true },
      orderBy: { id: "asc" },
      take: 500,
    });
  });

  it("为提醒扫描增加 ClientFollowUp 与 SalesLead 复合索引迁移", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    const migration = readFileSync(
      "prisma/concurrent-indexes/20261206-crm-team-followup.sql",
      "utf8",
    );

    expect(schema).toContain("@@index([status, dueAt])");
    expect(schema).toContain(
      "@@index([poolStatus, closedAt, ownerId])",
    );
    expect(migration).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "ClientFollowUp_status_dueAt_idx"',
    );
    expect(migration).toContain(
      'ON "ClientFollowUp"("status", "dueAt")',
    );
    expect(migration).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "SalesLead_poolStatus_closedAt_ownerId_idx"',
    );
    expect(migration).toContain(
      'ON "SalesLead"("poolStatus", "closedAt", "ownerId")',
    );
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
    expect(
      scheduler.match(/runCrmFollowUpReminderScan,/g),
    ).toHaveLength(2);
    expect(scheduler).toMatch(
      /const scheduledJobCount\s*=\s*10\s*\+/,
    );
  });
});
