// @vitest-environment node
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

function range() {
  return {
    from: "2026-12-01T00:00:00+08:00",
    to: "2026-12-07T00:00:00+08:00",
  };
}

function owner(id: string, name: string) {
  return { id, name };
}

function followUp(input: {
  id: string;
  assigneeId: string;
  assigneeName: string;
  dueAt: string;
  clientName: string;
  intentLevel?: "A" | "B" | "C" | null;
  type?: "CALL" | "WECHAT" | "MEETING" | "OFFICE_VISIT" | "MATERIAL" | "OTHER";
}) {
  return {
    id: input.id,
    assigneeId: input.assigneeId,
    type: input.type ?? "CALL",
    title: `${input.clientName}跟进`,
    dueAt: new Date(input.dueAt),
    assignee: { name: input.assigneeName },
    salesLead: {
      id: `lead-${input.id}`,
      intentLevel: input.intentLevel ?? null,
      client: {
        id: `client-${input.id}`,
        name: input.clientName,
      },
    },
  };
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
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([]);
    mocks.prisma.clientActivity.groupBy.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("聚合两名员工在跟客户、意向等级、到期跟进和本期活动", async () => {
    mocks.prisma.salesLead.groupBy.mockResolvedValue([
      { ownerId: OWNER_A, intentLevel: "A", _count: { _all: 2 } },
      { ownerId: OWNER_A, intentLevel: "B", _count: { _all: 1 } },
      { ownerId: OWNER_B, intentLevel: "C", _count: { _all: 3 } },
    ]);
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([
      followUp({
        id: "a-overdue",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        clientName: "逾期客户",
        dueAt: "2026-12-05T09:00:00+08:00",
      }),
      followUp({
        id: "a-today",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        clientName: "今日客户",
        dueAt: "2026-12-06T15:00:00+08:00",
      }),
      followUp({
        id: "b-today",
        assigneeId: OWNER_B,
        assigneeName: "销售乙",
        clientName: "乙今日客户",
        dueAt: "2026-12-06T16:00:00+08:00",
      }),
    ]);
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
        visitCount: 1,
      },
      {
        ownerId: OWNER_B,
        ownerName: "销售乙",
        activeLeadCount: 3,
        intentCounts: { A: 0, B: 0, C: 3 },
        dueTodayCount: 1,
        overdueCount: 0,
        communicationCount: 2,
        visitCount: 0,
      },
    ]);
    expect(result.summary).toEqual({
      activeLeadCount: 6,
      intentCounts: { A: 2, B: 1, C: 3 },
      dueTodayCount: 2,
      overdueCount: 1,
      communicationCount: 6,
      visitCount: 1,
    });
    expect(mocks.requireCrmManagementSession).toHaveBeenCalledOnce();
    expect(mocks.listCrmOwnerOptions).toHaveBeenCalledOnce();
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
        visitCount: 0,
      },
      {
        ownerId: OWNER_C,
        ownerName: "销售丙",
        activeLeadCount: 0,
        intentCounts: { A: 0, B: 0, C: 0 },
        dueTodayCount: 0,
        overdueCount: 0,
        communicationCount: 0,
        visitCount: 0,
      },
    ]);
  });

  it("预警按逾期、今日、接下来排序并带客户与员工信息", async () => {
    mocks.listCrmOwnerOptions.mockResolvedValue([
      owner(OWNER_A, "销售甲"),
      owner(OWNER_B, "销售乙"),
    ]);
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([
      followUp({
        id: "upcoming",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        clientName: "下周客户",
        intentLevel: "C",
        type: "WECHAT",
        dueAt: "2026-12-08T09:00:00+08:00",
      }),
      followUp({
        id: "overdue",
        assigneeId: OWNER_B,
        assigneeName: "销售乙",
        clientName: "逾期客户",
        intentLevel: "A",
        dueAt: "2026-12-05T09:00:00+08:00",
      }),
      followUp({
        id: "today",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        clientName: "今日客户",
        intentLevel: "B",
        type: "MEETING",
        dueAt: "2026-12-06T15:00:00+08:00",
      }),
    ]);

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
    expect(result.filterOptions.warnings.map((item) => item.value)).toEqual([
      "ALL",
      "OVERDUE",
      "TODAY",
      "UPCOMING",
    ]);
  });

  it("预警筛选只返回所选分组", async () => {
    mocks.prisma.clientFollowUp.findMany.mockResolvedValue([
      followUp({
        id: "overdue",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        clientName: "逾期客户",
        dueAt: "2026-12-05T09:00:00+08:00",
      }),
      followUp({
        id: "today",
        assigneeId: OWNER_A,
        assigneeName: "销售甲",
        clientName: "今日客户",
        dueAt: "2026-12-06T15:00:00+08:00",
      }),
    ]);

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
});
