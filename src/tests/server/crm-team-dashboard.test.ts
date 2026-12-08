// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireCrmManagementSession: vi.fn(),
  listCrmOwnerOptions: vi.fn(),
  prisma: {
    salesLead: {
      groupBy: vi.fn(),
    },
    clientFollowUp: {
      findMany: vi.fn(),
    },
    clientActivity: {
      groupBy: vi.fn(),
    },
    $queryRaw: vi.fn(),
  },
  resolveRoleUser: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/crm/management", () => ({
  requireCrmManagementSession: mocks.requireCrmManagementSession,
}));
vi.mock("@/server/crm/owners", () => ({
  listCrmOwnerOptions: mocks.listCrmOwnerOptions,
}));
vi.mock("@/lib/roles/service", () => ({
  resolveRoleUser: mocks.resolveRoleUser,
}));

import { getCrmTeamDashboard } from "@/server/crm/team";

const OWNER_A = "owner-a";
const OWNER_B = "owner-b";
const OWNER_C = "owner-c";

type RawSql = {
  text: string;
  values: unknown[];
};

function range() {
  return {
    from: "2026-12-01T00:00:00+08:00",
    to: "2026-12-07T00:00:00+08:00",
  };
}

function owner(id: string, name: string) {
  return { id, name };
}

function metric(input: {
  ownerId: string;
  overdueCount?: number;
  dueTodayCount?: number;
}) {
  return {
    ownerId: input.ownerId,
    overdueCount: input.overdueCount ?? 0,
    dueTodayCount: input.dueTodayCount ?? 0,
  };
}

function riskMetric(input: {
  ownerId: string;
  kind: "STALE" | "POOL_WARNING";
  count: number;
}) {
  return {
    ownerId: input.ownerId,
    riskKind: input.kind,
    count: input.count,
  };
}

function leadRisk(input: {
  kind: "STALE" | "POOL_WARNING";
  leadId: string;
  clientName: string;
  ownerId?: string;
  ownerName?: string;
  intentLevel?: "A" | "B" | "C" | "D" | null;
  lastEffectiveFollowUpAt?: Date | null;
  nextFollowUpAt?: Date | null;
  ownerAssignedAt?: Date | null;
  riskAt?: Date | null;
  kindTotal?: number;
}) {
  return {
    kind: input.kind,
    leadId: input.leadId,
    clientName: input.clientName,
    ownerId: input.ownerId ?? OWNER_A,
    ownerName: input.ownerName ?? "销售甲",
    intentLevel: input.intentLevel ?? null,
    lastEffectiveFollowUpAt:
      input.lastEffectiveFollowUpAt ?? null,
    nextFollowUpAt: input.nextFollowUpAt ?? null,
    ownerAssignedAt: input.ownerAssignedAt ?? null,
    riskAt:
      input.riskAt === undefined
        ? input.lastEffectiveFollowUpAt ??
          input.ownerAssignedAt ??
          new Date("2026-12-03T02:00:00.000Z")
        : input.riskAt,
    kindTotal: input.kindTotal ?? 1,
  };
}

function exceptionRow(input: {
  id: string;
  dueAt: string;
  assigneeId: string;
  assigneeName: string;
  assigneeActive?: boolean;
  assigneeRole?: string;
  ownerId: string | null;
  ownerName: string | null;
  clientName: string;
}) {
  return {
    id: input.id,
    salesLeadId: `lead-${input.id}`,
    assigneeId: input.assigneeId,
    title: "待处理跟进",
    dueAt: new Date(input.dueAt),
    status: "PENDING",
    assignee: {
      id: input.assigneeId,
      name: input.assigneeName,
      active: input.assigneeActive ?? true,
      role: input.assigneeRole ?? "CLIENT_ADVISOR",
    },
    salesLead: {
      ownerId: input.ownerId,
      owner: input.ownerName ? { name: input.ownerName } : null,
      client: { name: input.clientName },
    },
  };
}

function warningRow(input: {
  id: string;
  ownerId: string;
  ownerName: string;
  dueAt: string;
  clientName: string;
  stage: "OVERDUE" | "TODAY" | "UPCOMING";
  stageTotal?: number;
  intentLevel?: "A" | "B" | "C" | "D" | null;
  type?: "CALL" | "WECHAT" | "MEETING" | "OFFICE_VISIT" | "MATERIAL" | "OTHER";
}) {
  return {
    id: input.id,
    ownerId: input.ownerId,
    ownerName: input.ownerName,
    followUpType: input.type ?? "CALL",
    followUpTitle: `${input.clientName}跟进`,
    dueAt: new Date(input.dueAt),
    leadId: `lead-${input.id}`,
    intentLevel: input.intentLevel ?? null,
    clientName: input.clientName,
    stage: input.stage,
    stageTotal: input.stageTotal ?? 1,
  };
}

function rawSqlAt(index: number): RawSql {
  return mocks.prisma.$queryRaw.mock.calls[index][0] as RawSql;
}

function mockRawQueries(input: {
  metrics?: ReturnType<typeof metric>[];
  warnings?: ReturnType<typeof warningRow>[];
  riskMetrics?: ReturnType<typeof riskMetric>[];
  risks?: ReturnType<typeof leadRisk>[];
}) {
  mocks.prisma.$queryRaw.mockImplementation(async (query: RawSql) => {
    if (
      query.text.includes('"riskAt"') &&
      query.text.includes("ROW_NUMBER()")
    ) {
      return input.risks ?? [];
    }
    if (query.text.includes('AS "riskKind"')) {
      return input.riskMetrics ?? [];
    }
    if (query.text.includes("COUNT(*) FILTER")) {
      return input.metrics ?? [];
    }
    return input.warnings ?? [];
  });
}

function setExceptionPages(
  ...pages: ReturnType<typeof exceptionRow>[][]
) {
  mocks.prisma.clientFollowUp.findMany.mockImplementation(
    async () => pages.shift() ?? [],
  );
}

function rawQuery(marker: string): RawSql {
  const call = mocks.prisma.$queryRaw.mock.calls.find(([query]) =>
    (query as RawSql).text.includes(marker),
  );
  if (!call) throw new Error(`未找到包含 ${marker} 的 SQL`);
  return call[0] as RawSql;
}

describe("CRM 团队数据聚合", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T10:00:00+08:00"));
    vi.clearAllMocks();
    mocks.requireCrmManagementSession.mockResolvedValue({
      user: {
        id: "manager-1",
        role: "PRINCIPAL_LAWYER",
        rolePermissions: [],
        managerAuthorized: false,
      },
    });
    mocks.listCrmOwnerOptions.mockResolvedValue([
      owner(OWNER_A, "销售甲"),
      owner(OWNER_B, "销售乙"),
    ]);
    mocks.prisma.salesLead.groupBy.mockResolvedValue([]);
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([]);
    mocks.prisma.clientActivity.groupBy.mockResolvedValue([]);
    mocks.resolveRoleUser.mockImplementation(
      async (_userId: string, role: string) => ({
        role,
        enabled: true,
        rolePermissions: [],
        managerAuthorized: false,
      }),
    );
    mockRawQueries({});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("用数据库聚合指标，并返回两名员工与预约到所数据", async () => {
    mocks.prisma.salesLead.groupBy.mockResolvedValue([
      { ownerId: OWNER_A, intentLevel: "A", _count: { _all: 2 } },
      { ownerId: OWNER_A, intentLevel: "B", _count: { _all: 1 } },
      { ownerId: OWNER_B, intentLevel: "C", _count: { _all: 3 } },
    ]);
    mockRawQueries({
      metrics: [
        metric({
          ownerId: OWNER_A,
          overdueCount: 1,
          dueTodayCount: 1,
        }),
        metric({ ownerId: OWNER_B, dueTodayCount: 1 }),
      ],
    });
    mocks.prisma.clientActivity.groupBy.mockImplementation(
      async (args: { where?: { outcome?: string } }) =>
        args.where?.outcome === "VISIT_BOOKED"
          ? [{ createdById: OWNER_A, _count: { _all: 1 } }]
          : [
              { createdById: OWNER_A, _count: { _all: 4 } },
              { createdById: OWNER_B, _count: { _all: 2 } },
            ],
    );

    const result = await getCrmTeamDashboard(range());

    expect(result.members).toEqual([
      {
        ownerId: OWNER_A,
        ownerName: "销售甲",
        activeLeadCount: 3,
        intentCounts: { A: 2, B: 1, C: 0, D: 0 },
        dueTodayCount: 1,
        overdueCount: 1,
        communicationCount: 4,
        visitBookedCount: 1,
        staleLeadCount: 0,
        poolWarningLeadCount: 0,
      },
      {
        ownerId: OWNER_B,
        ownerName: "销售乙",
        activeLeadCount: 3,
        intentCounts: { A: 0, B: 0, C: 3, D: 0 },
        dueTodayCount: 1,
        overdueCount: 0,
        communicationCount: 2,
        visitBookedCount: 0,
        staleLeadCount: 0,
        poolWarningLeadCount: 0,
      },
    ]);
    expect(result.summary).toEqual({
      memberCount: 2,
      activeLeadCount: 6,
      intentCounts: { A: 2, B: 1, C: 3, D: 0 },
      dueTodayCount: 2,
      overdueCount: 1,
      communicationCount: 6,
      visitBookedCount: 1,
      staleLeadCount: 0,
      poolWarningLeadCount: 0,
    });
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(4);
    expect(rawQuery("COUNT(*) FILTER").text).toContain(
      "COUNT(*) FILTER",
    );
    expect(mocks.requireCrmManagementSession).toHaveBeenCalledOnce();
    expect(mocks.listCrmOwnerOptions).toHaveBeenCalledOnce();
  });

  it("两个待办查询都排除负责人不一致、已关闭和已回公海的陈旧待办", async () => {
    await getCrmTeamDashboard(range());

    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(4);
    for (const query of [
      rawQuery("COUNT(*) FILTER"),
      rawQuery("ROW_NUMBER() OVER"),
    ]) {
      expect(query.text).toContain('followup."status" = \'PENDING\'');
      expect(query.text).toContain(
        'lead."ownerId" = followup."assigneeId"',
      );
      expect(query.text).toContain('lead."closedAt" IS NULL');
      expect(query.text).toContain(
        'lead."poolStatus" IN (\'OWNED\', \'WARNING\')',
      );
    }
  });

  it("预警明细用窗口函数限制每位员工每个阶段，不设全局 LIMIT", async () => {
    await getCrmTeamDashboard(range());

    const detailSql = rawQuery("ROW_NUMBER() OVER");
    const warningWindowEnd = new Date("2026-12-08T15:59:59.999Z");
    expect(detailSql.text).toContain('followup."dueAt" <=');
    expect(detailSql.text).toContain("ROW_NUMBER() OVER");
    expect(detailSql.text).toContain(
      'PARTITION BY eligible."ownerId", eligible."stage"',
    );
    expect(detailSql.text).toContain('"rowNumber" <=');
    expect(detailSql.text).not.toContain("LIMIT");
    expect(detailSql.values).toContainEqual(warningWindowEnd);
    expect(detailSql.values).toContain(20);
  });

  it("预警按逾期、今日、接下来排序且不再暴露 clientId", async () => {
    mockRawQueries({
      warnings: [
        warningRow({
          id: "upcoming",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "下周客户",
          stage: "UPCOMING",
          intentLevel: "C",
          type: "WECHAT",
          dueAt: "2026-12-08T09:00:00+08:00",
        }),
        warningRow({
          id: "overdue",
          ownerId: OWNER_B,
          ownerName: "销售乙",
          clientName: "逾期客户",
          stage: "OVERDUE",
          intentLevel: "A",
          dueAt: "2026-12-05T09:00:00+08:00",
        }),
        warningRow({
          id: "today",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "今日客户",
          stage: "TODAY",
          intentLevel: "B",
          type: "MEETING",
          dueAt: "2026-12-06T15:00:00+08:00",
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.warnings.map((item) => item.kind)).toEqual([
      "OVERDUE",
      "TODAY",
      "UPCOMING",
    ]);
    expect(result.warnings[0]).toMatchObject({
      clientName: "逾期客户",
      ownerName: "销售乙",
      intentLevel: "A",
      followUpType: "CALL",
      dueAt: "2026-12-05T01:00:00.000Z",
    });
    expect(result.warnings[0]).not.toHaveProperty("clientId");
    expect(result.filterOptions).toEqual({
      owners: [
        owner(OWNER_A, "销售甲"),
        owner(OWNER_B, "销售乙"),
      ],
    });
  });

  it("同一员工逾期很多时，今日和接下来仍保留", async () => {
    mockRawQueries({
      metrics: [
        metric({
          ownerId: OWNER_A,
          overdueCount: 30,
          dueTodayCount: 1,
        }),
      ],
      warnings: [
        ...Array.from({ length: 20 }, (_, index) =>
          warningRow({
            id: `overdue-${index}`,
            ownerId: OWNER_A,
            ownerName: "销售甲",
            clientName: `逾期客户${index}`,
            stage: "OVERDUE",
            stageTotal: 30,
            dueAt: "2026-12-05T09:00:00+08:00",
          }),
        ),
        warningRow({
          id: "today",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "今日客户",
          stage: "TODAY",
          dueAt: "2026-12-06T15:00:00+08:00",
        }),
        warningRow({
          id: "upcoming",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "接下来客户",
          stage: "UPCOMING",
          dueAt: "2026-12-08T09:00:00+08:00",
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.warnings.map((item) => item.kind)).toEqual(
      expect.arrayContaining(["OVERDUE", "TODAY", "UPCOMING"]),
    );
    expect(result.summary.overdueCount).toBe(30);
    expect(result.summary.dueTodayCount).toBe(1);
  });

  it("两名员工的同阶段明细都能返回", async () => {
    mockRawQueries({
      warnings: [
        warningRow({
          id: "a-overdue",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "甲逾期客户",
          stage: "OVERDUE",
          dueAt: "2026-12-05T09:00:00+08:00",
        }),
        warningRow({
          id: "b-overdue",
          ownerId: OWNER_B,
          ownerName: "销售乙",
          clientName: "乙逾期客户",
          stage: "OVERDUE",
          dueAt: "2026-12-05T10:00:00+08:00",
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.warnings.map((item) => item.ownerId).sort()).toEqual([
      OWNER_A,
      OWNER_B,
    ]);
    expect(result.warningGroups.OVERDUE).toEqual({
      total: 2,
      returned: 2,
      truncated: false,
    });
  });

  it("按员工阶段汇总真实总数、返回条数和截断状态", async () => {
    mockRawQueries({
      warnings: [
        ...Array.from({ length: 20 }, (_, index) =>
          warningRow({
            id: `a-overdue-${index}`,
            ownerId: OWNER_A,
            ownerName: "销售甲",
            clientName: `甲逾期客户${index}`,
            stage: "OVERDUE",
            stageTotal: 30,
            dueAt: "2026-12-05T09:00:00+08:00",
          }),
        ),
        ...Array.from({ length: 5 }, (_, index) =>
          warningRow({
            id: `b-overdue-${index}`,
            ownerId: OWNER_B,
            ownerName: "销售乙",
            clientName: `乙逾期客户${index}`,
            stage: "OVERDUE",
            stageTotal: 5,
            dueAt: "2026-12-05T10:00:00+08:00",
          }),
        ),
        warningRow({
          id: "today",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "今日客户",
          stage: "TODAY",
          dueAt: "2026-12-06T15:00:00+08:00",
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.warningGroups).toEqual({
      OVERDUE: { total: 35, returned: 25, truncated: true },
      TODAY: { total: 1, returned: 1, truncated: false },
      UPCOMING: { total: 0, returned: 0, truncated: false },
    });
  });

  it("预警筛选只查询并返回所选分组", async () => {
    mockRawQueries({
      warnings: [
        warningRow({
          id: "overdue",
          ownerId: OWNER_A,
          ownerName: "销售甲",
          clientName: "逾期客户",
          stage: "OVERDUE",
          dueAt: "2026-12-05T09:00:00+08:00",
        }),
      ],
    });

    const result = await getCrmTeamDashboard({
      ...range(),
      ownerId: OWNER_A,
      warning: "OVERDUE",
    });

    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      kind: "OVERDUE",
      clientName: "逾期客户",
    });
    expect(result.filters).toMatchObject({
      ownerId: OWNER_A,
      warning: "OVERDUE",
    });
    const detailSql = rawSqlAt(1);
    expect(detailSql.text).toContain('followup."dueAt" <');
    expect(detailSql.values).toContain(OWNER_A);
    expect(detailSql.values).not.toContain(OWNER_B);
  });

  it("没有任何业务数据的员工按零补齐", async () => {
    mocks.listCrmOwnerOptions.mockResolvedValue([
      owner(OWNER_A, "销售甲"),
      owner(OWNER_C, "销售丙"),
    ]);

    const result = await getCrmTeamDashboard(range());

    expect(result.members).toEqual([
      {
        ownerId: OWNER_A,
        ownerName: "销售甲",
        activeLeadCount: 0,
        intentCounts: { A: 0, B: 0, C: 0, D: 0 },
        dueTodayCount: 0,
        overdueCount: 0,
        communicationCount: 0,
        visitBookedCount: 0,
        staleLeadCount: 0,
        poolWarningLeadCount: 0,
      },
      {
        ownerId: OWNER_C,
        ownerName: "销售丙",
        activeLeadCount: 0,
        intentCounts: { A: 0, B: 0, C: 0, D: 0 },
        dueTodayCount: 0,
        overdueCount: 0,
        communicationCount: 0,
        visitBookedCount: 0,
        staleLeadCount: 0,
        poolWarningLeadCount: 0,
      },
    ]);
  });

  it("返回团队成员数、三日未跟进和即将入公海指标", async () => {
    mockRawQueries({
      riskMetrics: [
        riskMetric({
          ownerId: OWNER_A,
          kind: "STALE",
          count: 2,
        }),
        riskMetric({
          ownerId: OWNER_A,
          kind: "POOL_WARNING",
          count: 1,
        }),
        riskMetric({
          ownerId: OWNER_B,
          kind: "STALE",
          count: 1,
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.summary).toMatchObject({
      memberCount: 2,
      staleLeadCount: 3,
      poolWarningLeadCount: 1,
    });
    expect(result.members[0]).toMatchObject({
      staleLeadCount: 2,
      poolWarningLeadCount: 1,
    });
    expect(result.members[1]).toMatchObject({
      staleLeadCount: 1,
      poolWarningLeadCount: 0,
    });
  });

  it("风险明细按类型和风险时间排序，并返回真实总数与截断状态", async () => {
    mockRawQueries({
      risks: [
        leadRisk({
          kind: "STALE",
          leadId: "stale-old",
          clientName: "久未跟进客户",
          intentLevel: "A",
          lastEffectiveFollowUpAt: new Date(
            "2026-12-01T02:00:00.000Z",
          ),
          nextFollowUpAt: new Date(
            "2026-12-07T02:00:00.000Z",
          ),
          ownerAssignedAt: new Date(
            "2026-11-20T02:00:00.000Z",
          ),
          kindTotal: 101,
        }),
        leadRisk({
          kind: "POOL_WARNING",
          leadId: "warning-next",
          clientName: "即将入公海客户",
          ownerId: OWNER_B,
          ownerName: "销售乙",
          intentLevel: "B",
          nextFollowUpAt: new Date(
            "2026-12-06T09:00:00.000Z",
          ),
          ownerAssignedAt: new Date(
            "2026-11-25T02:00:00.000Z",
          ),
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.leadRisks.map((item) => item.kind)).toEqual([
      "STALE",
      "POOL_WARNING",
    ]);
    expect(result.leadRisks[0]).toEqual({
      kind: "STALE",
      leadId: "stale-old",
      clientName: "久未跟进客户",
      ownerId: OWNER_A,
      ownerName: "销售甲",
      intentLevel: "A",
      lastEffectiveFollowUpAt: "2026-12-01T02:00:00.000Z",
      nextFollowUpAt: "2026-12-07T02:00:00.000Z",
      ownerAssignedAt: "2026-11-20T02:00:00.000Z",
    });
    expect(result.leadRiskGroups).toEqual({
      STALE: { total: 101, returned: 1, truncated: true },
      POOL_WARNING: {
        total: 1,
        returned: 1,
        truncated: false,
      },
    });
  });

  it("stale SQL 使用上海当前时间的三日前 cutoff，并兼容未跟进但有首次承接时间", async () => {
    await getCrmTeamDashboard(range());

    const staleMetrics = rawQuery('AS "riskKind"');
    const staleDetails = rawQuery('"riskAt"');
    const cutoff = new Date("2026-12-03T02:00:00.000Z");
    for (const query of [staleMetrics, staleDetails]) {
      expect(query.text).toContain(
        'lead."lastEffectiveFollowUpAt" <',
      );
      expect(query.text).toContain(
        'lead."lastEffectiveFollowUpAt" IS NULL',
      );
      expect(query.text).toContain('lead."ownerAssignedAt" <');
      expect(query.values).toContainEqual(cutoff);
    }
    expect(staleDetails.text).toContain(
      'PARTITION BY risk."riskKind"',
    );
    expect(staleDetails.text).toContain("ORDER BY");
    expect(staleDetails.values).toContain(100);
  });

  it("WARNING 客户没有跟进和承接时间时仍可安全排序", async () => {
    mockRawQueries({
      risks: [
        leadRisk({
          kind: "POOL_WARNING",
          leadId: "warning-without-times",
          clientName: "时间不全客户",
          ownerAssignedAt: null,
          nextFollowUpAt: null,
          riskAt: null,
        }),
      ],
    });

    const result = await getCrmTeamDashboard(range());

    expect(result.leadRisks).toEqual([
      expect.objectContaining({
        leadId: "warning-without-times",
        lastEffectiveFollowUpAt: null,
        nextFollowUpAt: null,
        ownerAssignedAt: null,
      }),
    ]);
    expect(rawQuery('"riskAt"').text).toContain(
      'lead."updatedAt"',
    );
  });

  it("异常明细最多返回 200 条，并用第 201 条识别截断", async () => {
    const rows = Array.from({ length: 201 }, (_, index) =>
      exceptionRow({
        id: `exception-${String(index).padStart(3, "0")}`,
        dueAt: `2026-12-06T${String(
          8 + Math.floor(index / 60),
        ).padStart(2, "0")}:${String(index % 60).padStart(
          2,
          "0",
        )}:00+08:00`,
        assigneeId: "inactive-owner",
        assigneeName: "停用销售",
        assigneeActive: false,
        ownerId: "inactive-owner",
        ownerName: "停用销售",
        clientName: `异常客户${index}`,
      }),
    );
    setExceptionPages(rows.slice(0, 200), rows.slice(200));

    const result = await getCrmTeamDashboard(range());

    expect(mocks.prisma.clientFollowUp.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 200,
        orderBy: [{ dueAt: "asc" }, { id: "asc" }],
      }),
    );
    expect(mocks.prisma.clientFollowUp.findMany).toHaveBeenCalledTimes(2);
    expect(result.exceptions).toMatchObject({
      total: 201,
      returned: 200,
      truncated: true,
    });
    expect(result.exceptions.items).toHaveLength(200);
  });

  it("前面的正常任务不会挤掉后续异常", async () => {
    const normalRows = Array.from({ length: 200 }, (_, index) =>
      exceptionRow({
        id: `normal-${String(index).padStart(3, "0")}`,
        dueAt: `2026-12-05T${String(
          8 + Math.floor(index / 60),
        ).padStart(2, "0")}:${String(index % 60).padStart(
          2,
          "0",
        )}:00+08:00`,
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        ownerId: OWNER_A,
        ownerName: "销售甲",
        clientName: `正常客户${index}`,
      }),
    );
    const anomaly = exceptionRow({
      id: "late-anomaly",
      dueAt: "2026-12-07T18:00:00+08:00",
      assigneeId: "inactive-owner",
      assigneeName: "停用销售",
      assigneeActive: false,
      ownerId: "inactive-owner",
      ownerName: "停用销售",
      clientName: "后续异常客户",
    });
    setExceptionPages(normalRows, [anomaly]);

    const result = await getCrmTeamDashboard(range());

    expect(mocks.prisma.clientFollowUp.findMany).toHaveBeenCalledTimes(2);
    expect(result.exceptions).toMatchObject({
      total: 1,
      returned: 1,
      truncated: false,
    });
    expect(result.exceptions.items[0]).toMatchObject({
      clientName: "后续异常客户",
      reason: "ASSIGNEE_INACTIVE",
    });
  });

  it("异常扫描达到硬上限时停止继续查询并标记截断", async () => {
    const validRows = Array.from({ length: 200 }, (_, index) =>
      exceptionRow({
        id: `bounded-${String(index).padStart(3, "0")}`,
        dueAt: "2026-12-05T09:00:00+08:00",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        ownerId: OWNER_A,
        ownerName: "销售甲",
        clientName: `正常客户${index}`,
      }),
    );
    setExceptionPages(
      ...Array.from({ length: 10 }, () => validRows),
    );

    const result = await getCrmTeamDashboard(range());

    expect(mocks.prisma.clientFollowUp.findMany).toHaveBeenCalledTimes(10);
    expect(result.exceptions).toEqual({
      items: [],
      total: 0,
      returned: 0,
      truncated: true,
    });
  });

  it("异常原因覆盖账号停用、缺 read+write、负责人不一致", async () => {
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([
      exceptionRow({
        id: "inactive",
        dueAt: "2026-12-06T09:00:00+08:00",
        assigneeId: "inactive-owner",
        assigneeName: "停用销售",
        assigneeActive: false,
        ownerId: "inactive-owner",
        ownerName: "停用销售",
        clientName: "停用客户",
      }),
      exceptionRow({
        id: "read-only",
        dueAt: "2026-12-06T10:00:00+08:00",
        assigneeId: "read-only",
        assigneeName: "只读销售",
        assigneeRole: "CUSTOM",
        ownerId: "read-only",
        ownerName: "只读销售",
        clientName: "只读客户",
      }),
      exceptionRow({
        id: "mismatch",
        dueAt: "2026-12-06T11:00:00+08:00",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        ownerId: OWNER_B,
        ownerName: "销售乙",
        clientName: "负责人不一致客户",
      }),
      exceptionRow({
        id: "valid",
        dueAt: "2026-12-06T12:00:00+08:00",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        ownerId: OWNER_A,
        ownerName: "销售甲",
        clientName: "正常客户",
      }),
    ]);
    mocks.resolveRoleUser.mockImplementation(
      async (userId: string, role: string) => ({
        role,
        enabled: true,
        rolePermissions:
          userId === "read-only"
            ? [{ permissionKey: "crm.read", scope: "OWN" }]
            : [],
        managerAuthorized: false,
      }),
    );

    const result = await getCrmTeamDashboard(range());

    expect(result.exceptions.items).toEqual([
      expect.objectContaining({
        leadId: "lead-inactive",
        clientName: "停用客户",
        assigneeName: "停用销售",
        ownerName: "停用销售",
        reason: "ASSIGNEE_INACTIVE",
      }),
      expect.objectContaining({
        leadId: "lead-read-only",
        clientName: "只读客户",
        assigneeName: "只读销售",
        ownerName: "只读销售",
        reason: "MISSING_CRM_READ_WRITE",
      }),
      expect.objectContaining({
        leadId: "lead-mismatch",
        clientName: "负责人不一致客户",
        assigneeName: "销售甲",
        ownerName: "销售乙",
        reason: "OWNER_MISMATCH",
      }),
    ]);
    const query = mocks.prisma.clientFollowUp.findMany.mock
      .calls[0][0];
    expect(query.where).toMatchObject({
      status: "PENDING",
      dueAt: { lt: new Date("2026-12-08T00:00:00+08:00") },
      salesLead: {
        closedAt: null,
        poolStatus: { in: ["OWNED", "WARNING"] },
      },
    });
    expect(query.take).toBe(200);
  });

  it("没有 read ALL 时不输出异常客户名", async () => {
    mocks.requireCrmManagementSession.mockResolvedValue({
      user: {
        id: "manager-1",
        role: "CLIENT_ADVISOR",
        rolePermissions: [],
        managerAuthorized: false,
      },
    });
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([
      exceptionRow({
        id: "inactive",
        dueAt: "2026-12-06T09:00:00+08:00",
        assigneeId: "inactive-owner",
        assigneeName: "停用销售",
        assigneeActive: false,
        ownerId: "inactive-owner",
        ownerName: "停用销售",
        clientName: "不得显示的客户",
      }),
    ]);

    const result = await getCrmTeamDashboard(range());

    expect(result.exceptions.items[0]).toMatchObject({
      clientName: null,
      leadId: "lead-inactive",
    });
  });

  it("管理权限校验失败时不读取员工目录", async () => {
    mocks.requireCrmManagementSession.mockRejectedValue(
      new Error("仅客户经营管理者可访问团队管理"),
    );

    await expect(getCrmTeamDashboard(range())).rejects.toThrow(
      "仅客户经营管理者可访问团队管理",
    );
    expect(mocks.listCrmOwnerOptions).not.toHaveBeenCalled();
    expect(mocks.prisma.clientFollowUp.findMany).not.toHaveBeenCalled();
  });

  it("ClientActivity 增加预约到所聚合索引及对应迁移", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    const migration = readFileSync(
      "prisma/concurrent-indexes/20261206-crm-team-followup.sql",
      "utf8",
    );

    expect(schema).toContain(
      "@@index([createdById, outcome, visitAt])",
    );
    expect(migration).toContain(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS "ClientActivity_createdById_outcome_visitAt_idx"',
    );
  });
});
