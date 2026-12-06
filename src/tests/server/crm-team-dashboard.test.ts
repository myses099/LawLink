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
    clientActivity: {
      groupBy: vi.fn(),
    },
    $queryRaw: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/server/crm/management", () => ({
  requireCrmManagementSession: mocks.requireCrmManagementSession,
}));
vi.mock("@/server/crm/owners", () => ({
  listCrmOwnerOptions: mocks.listCrmOwnerOptions,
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

function warningRow(input: {
  id: string;
  ownerId: string;
  ownerName: string;
  dueAt: string;
  clientName: string;
  stage: "OVERDUE" | "TODAY" | "UPCOMING";
  stageTotal?: number;
  intentLevel?: "A" | "B" | "C" | null;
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
}) {
  mocks.prisma.$queryRaw.mockImplementation(async (query: RawSql) =>
    query.text.includes("COUNT(*) FILTER")
      ? (input.metrics ?? [])
      : (input.warnings ?? []),
  );
}

describe("CRM 团队数据聚合", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T10:00:00+08:00"));
    vi.clearAllMocks();
    mocks.requireCrmManagementSession.mockResolvedValue({
      user: { id: "manager-1" },
    });
    mocks.listCrmOwnerOptions.mockResolvedValue([
      owner(OWNER_A, "销售甲"),
      owner(OWNER_B, "销售乙"),
    ]);
    mocks.prisma.salesLead.groupBy.mockResolvedValue([]);
    mocks.prisma.clientActivity.groupBy.mockResolvedValue([]);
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
        intentCounts: { A: 2, B: 1, C: 0 },
        dueTodayCount: 1,
        overdueCount: 1,
        communicationCount: 4,
        visitBookedCount: 1,
      },
      {
        ownerId: OWNER_B,
        ownerName: "销售乙",
        activeLeadCount: 3,
        intentCounts: { A: 0, B: 0, C: 3 },
        dueTodayCount: 1,
        overdueCount: 0,
        communicationCount: 2,
        visitBookedCount: 0,
      },
    ]);
    expect(result.summary).toEqual({
      activeLeadCount: 6,
      intentCounts: { A: 2, B: 1, C: 3 },
      dueTodayCount: 2,
      overdueCount: 1,
      communicationCount: 6,
      visitBookedCount: 1,
    });
    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(2);
    expect(rawSqlAt(0).text).toContain("COUNT(*) FILTER");
    expect(mocks.requireCrmManagementSession).toHaveBeenCalledOnce();
    expect(mocks.listCrmOwnerOptions).toHaveBeenCalledOnce();
  });

  it("两个待办查询都排除负责人不一致、已关闭和已回公海的陈旧待办", async () => {
    await getCrmTeamDashboard(range());

    expect(mocks.prisma.$queryRaw).toHaveBeenCalledTimes(2);
    for (const query of [rawSqlAt(0), rawSqlAt(1)]) {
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

    const detailSql = rawSqlAt(1);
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
        intentCounts: { A: 0, B: 0, C: 0 },
        dueTodayCount: 0,
        overdueCount: 0,
        communicationCount: 0,
        visitBookedCount: 0,
      },
      {
        ownerId: OWNER_C,
        ownerName: "销售丙",
        activeLeadCount: 0,
        intentCounts: { A: 0, B: 0, C: 0 },
        dueTodayCount: 0,
        overdueCount: 0,
        communicationCount: 0,
        visitBookedCount: 0,
      },
    ]);
  });

  it("管理权限校验失败时不读取员工目录", async () => {
    mocks.requireCrmManagementSession.mockRejectedValue(
      new Error("仅客户经营管理者可访问团队管理"),
    );

    await expect(getCrmTeamDashboard(range())).rejects.toThrow(
      "仅客户经营管理者可访问团队管理",
    );
    expect(mocks.listCrmOwnerOptions).not.toHaveBeenCalled();
  });

  it("ClientActivity 增加预约到所聚合索引及对应迁移", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8");
    const migration = readFileSync(
      "prisma/migrations/20261206050000_crm_team_followup_dashboard/migration.sql",
      "utf8",
    );

    expect(schema).toContain(
      "@@index([createdById, outcome, visitAt])",
    );
    expect(migration).toContain(
      'CREATE INDEX "ClientActivity_createdById_outcome_visitAt_idx"',
    );
  });
});
