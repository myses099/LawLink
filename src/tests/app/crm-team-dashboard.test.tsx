import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pathname: "/crm/team",
  refresh: vi.fn(),
  currentSession: null as { user: Record<string, unknown> } | null,
  principal: {
    user: {
      id: "manager-1",
      role: "PRINCIPAL_LAWYER",
      rolePermissions: [],
      managerAuthorized: false,
    },
  },
  advisor: {
    user: {
      id: "advisor-1",
      role: "CLIENT_ADVISOR",
      rolePermissions: [],
      managerAuthorized: false,
    },
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("@/server/crm/follow-up-reminders", () => ({
  sendCrmFollowUpReminder: vi.fn(),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: mocks.currentSession }),
}));

import { TeamDashboard } from "@/app/(app)/crm/team/_components/team-dashboard";
import { TeamExceptions } from "@/app/(app)/crm/team/_components/team-exceptions";
import { TeamFollowUpWatchlist } from "@/app/(app)/crm/team/_components/team-follow-up-watchlist";
import { TeamLeadRiskList } from "@/app/(app)/crm/team/_components/team-lead-risk-list";
import { CustomerWorkspaceNav } from "@/components/layout/customer-workspace-nav";
import { formatCrmDateTime } from "@/lib/crm/display";

const members = [
  {
    ownerId: "owner-a",
    ownerName: "销售甲",
    activeLeadCount: 4,
    intentCounts: { A: 2, B: 1, C: 1 },
    dueTodayCount: 1,
    overdueCount: 1,
    communicationCount: 5,
    visitBookedCount: 2,
    staleLeadCount: 2,
    poolWarningLeadCount: 1,
  },
  {
    ownerId: "owner-b",
    ownerName: "销售乙",
    activeLeadCount: 3,
    intentCounts: { A: 1, B: 1, C: 1 },
    dueTodayCount: 1,
    overdueCount: 0,
    communicationCount: 3,
    visitBookedCount: 1,
    staleLeadCount: 1,
    poolWarningLeadCount: 1,
  },
];

const summary = {
  memberCount: 2,
  activeLeadCount: 7,
  intentCounts: { A: 3, B: 2, C: 2 },
  dueTodayCount: 2,
  overdueCount: 1,
  communicationCount: 8,
  visitBookedCount: 3,
  staleLeadCount: 3,
  poolWarningLeadCount: 2,
};

const owners = [
  { id: "owner-a", name: "销售甲" },
  { id: "owner-b", name: "销售乙" },
];

const warningGroups = {
  OVERDUE: { total: 45, returned: 1, truncated: true },
  TODAY: { total: 1, returned: 1, truncated: false },
  UPCOMING: { total: 1, returned: 1, truncated: false },
};

describe("CRM 团队管理页面组件", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pathname = "/crm/team";
    mocks.currentSession = mocks.principal;
  });

  afterEach(cleanup);

  it("显示团队汇总、员工指标和带负责人筛选的员工链接", () => {
    render(
      <TeamDashboard
        summary={summary}
        members={members}
        owners={owners}
        selectedOwnerId={null}
        selectedWarning="ALL"
      />,
    );

    const summaryRegion = screen.getByRole("region", { name: "团队汇总" });
    expect(within(summaryRegion).getByText("团队成员")).toBeVisible();
    expect(within(summaryRegion).getByText("三日未跟进")).toBeVisible();
    expect(within(summaryRegion).getByText("即将入公海")).toBeVisible();
    expect(within(summaryRegion).getByText("在跟客户")).toBeVisible();
    expect(within(summaryRegion).getByText("7")).toBeVisible();
    expect(
      within(summaryRegion).getByText("本期预约到所"),
    ).toBeVisible();
    expect(
      within(summaryRegion).queryByText("本期到所"),
    ).not.toBeInTheDocument();
    const table = screen.getByRole("table", {
      name: "员工客户与跟进数据",
    });
    expect(table).toBeVisible();
    expect(
      within(table).getByRole("columnheader", { name: "预约到所" }),
    ).toBeVisible();
    expect(
      within(table).getByRole("columnheader", { name: "三日未跟进" }),
    ).toBeVisible();
    expect(
      within(table).getByRole("columnheader", { name: "即将入公海" }),
    ).toBeVisible();
    expect(
      within(table).queryByRole("columnheader", { name: "到所" }),
    ).not.toBeInTheDocument();

    const row = screen.getByRole("row", { name: /销售甲/ });
    expect(within(row).getByRole("link", { name: "销售甲" })).toHaveAttribute(
      "href",
      "/crm/leads?scope=all&ownerId=owner-a",
    );
    expect(row.cells[1]).toHaveTextContent("4");
    expect(row.cells[2]).toHaveTextContent("2");
    expect(row.cells[3]).toHaveTextContent("1");
    expect(row.cells[10]).toHaveTextContent("5");
  });

  it("风险客户列表按风险分组展示客户、负责人、意向和上海时间", () => {
    render(
      <TeamLeadRiskList
        leadRiskGroups={{
          STALE: { total: 101, returned: 1, truncated: true },
          POOL_WARNING: {
            total: 1,
            returned: 1,
            truncated: false,
          },
        }}
        leadRisks={[
          {
            kind: "STALE",
            leadId: "lead-stale",
            clientName: "久未跟进客户",
            ownerId: "owner-a",
            ownerName: "销售甲",
            intentLevel: "A",
            lastEffectiveFollowUpAt: "2026-12-01T02:00:00.000Z",
            nextFollowUpAt: "2026-12-07T02:00:00.000Z",
            ownerAssignedAt: "2026-11-20T02:00:00.000Z",
          },
          {
            kind: "POOL_WARNING",
            leadId: "lead-warning",
            clientName: "即将入公海客户",
            ownerId: "owner-b",
            ownerName: "销售乙",
            intentLevel: "B",
            lastEffectiveFollowUpAt: null,
            nextFollowUpAt: "2026-12-06T09:00:00.000Z",
            ownerAssignedAt: "2026-11-25T02:00:00.000Z",
          },
        ]}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "客户风险" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "久未跟进客户" }),
    ).toHaveAttribute("href", "/crm/leads/lead-stale");
    expect(
      screen.getByText(
        `最近有效跟进 ${formatCrmDateTime(
          "2026-12-01T02:00:00.000Z",
        )}`,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(/A 级意向/),
    ).toBeVisible();
    expect(
      screen.getByText("即将进入公海客户"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "三日未跟进客户较多，当前每类显示前 100 条。",
      ),
    ).toBeVisible();
  });

  it("异常跟进区使用稳定锚点并可点击客户定位", () => {
    render(
      <TeamExceptions
        exceptions={{
          total: 201,
          returned: 2,
          truncated: true,
          items: [
            {
              leadId: "lead-inactive",
              clientName: "停用员工客户",
              assigneeId: "inactive-owner",
              assigneeName: "停用销售",
              ownerId: "inactive-owner",
              ownerName: "停用销售",
              dueAt: "2026-12-06T01:00:00.000Z",
              reason: "ASSIGNEE_INACTIVE",
            },
            {
              leadId: "lead-mismatch",
              clientName: "负责人不一致客户",
              assigneeId: "owner-a",
              assigneeName: "销售甲",
              ownerId: "owner-b",
              ownerName: "销售乙",
              dueAt: "2026-12-07T01:00:00.000Z",
              reason: "OWNER_MISMATCH",
            },
          ],
        }}
      />,
    );

    const region = screen.getByRole("region", { name: "异常跟进" });
    expect(region).toHaveAttribute("id", "crm-team-exceptions");
    expect(
      within(region).getByRole("link", {
        name: "停用员工客户",
      }),
    ).toHaveAttribute("href", "/crm/leads/lead-inactive");
    expect(
      within(region).getByText("接收人账号已停用"),
    ).toBeVisible();
    expect(
      within(region).getByText("接收人与机会负责人不一致"),
    ).toBeVisible();
    expect(
      within(region).getByText(
        "异常扫描结果已截断；当前显示 2 条，总数至少 201。",
      ),
    ).toBeVisible();
  });

  it("异常扫描到硬上限但暂未发现异常时给出准确提示", () => {
    render(
      <TeamExceptions
        exceptions={{
          total: 0,
          returned: 0,
          truncated: true,
          items: [],
        }}
      />,
    );

    const region = screen.getByRole("region", { name: "异常跟进" });
    expect(
      within(region).getByText(
        "异常扫描达到上限，当前未发现异常；仍有待办尚未扫描。",
      ),
    ).toBeVisible();
  });

  it("显示预警分组、客户信息与可用的催办按钮", () => {
    render(
      <TeamFollowUpWatchlist
        warningGroups={warningGroups}
        warnings={[
          {
            id: "warning-overdue",
            kind: "OVERDUE",
            leadId: "lead-1",
            clientName: "逾期客户",
            ownerId: "owner-a",
            ownerName: "销售甲",
            intentLevel: "A",
            followUpType: "CALL",
            followUpTitle: "电话回访",
            dueAt: "2026-12-05T01:00:00.000Z",
          },
          {
            id: "warning-today",
            kind: "TODAY",
            leadId: "lead-2",
            clientName: "今日客户",
            ownerId: "owner-b",
            ownerName: "销售乙",
            intentLevel: "B",
            followUpType: "MEETING",
            followUpTitle: "到所面谈",
            dueAt: "2026-12-06T07:00:00.000Z",
          },
          {
            id: "warning-upcoming",
            kind: "UPCOMING",
            leadId: "lead-3",
            clientName: "下周客户",
            ownerId: "owner-a",
            ownerName: "销售甲",
            intentLevel: "C",
            followUpType: "WECHAT",
            followUpTitle: "微信跟进",
            dueAt: "2026-12-08T01:00:00.000Z",
          },
        ]}
      />,
    );

    for (const title of ["逾期", "今日", "接下来"]) {
      expect(
        screen.getByRole("heading", { name: new RegExp(title) }),
      ).toBeVisible();
    }

    const overdueGroup = screen.getByRole("region", {
      name: "逾期预警",
    });
    expect(within(overdueGroup).getByText("45")).toBeVisible();
    expect(
      within(overdueGroup).getByText(
        "每位员工最多显示前 20 条；当前已显示 1 条。",
      ),
    ).toBeVisible();

    const overdueItem = screen
      .getByRole("link", { name: "逾期客户" })
      .closest("article");
    expect(overdueItem).not.toBeNull();
    expect(within(overdueItem as HTMLElement).getByText("销售甲")).toBeVisible();
    expect(
      within(overdueItem as HTMLElement).getByText("A 级意向"),
    ).toBeVisible();
    expect(within(overdueItem as HTMLElement).getByText("电话")).toBeVisible();

    const remindButtons = screen.getAllByRole("button", { name: "催办" });
    expect(remindButtons).toHaveLength(3);
    for (const button of remindButtons) {
      expect(button).toBeEnabled();
    }
  });

  it("管理者在客户工作区看到团队入口", () => {
    render(<CustomerWorkspaceNav />);

    expect(screen.getByRole("link", { name: "团队" })).toHaveAttribute(
      "href",
      "/crm/team",
    );
  });

  it("销售角色不渲染团队入口", () => {
    mocks.currentSession = mocks.advisor;
    render(<CustomerWorkspaceNav />);

    expect(
      screen.queryByRole("link", { name: "团队" }),
    ).not.toBeInTheDocument();
  });
});
