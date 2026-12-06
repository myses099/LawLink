import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  previewEnterprisePoolBridgeAction: vi.fn(),
  bridgeEnterprisePoolBatchAction: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

vi.mock("@/server/crm/enterprise-pool-bridge-actions", () => ({
  previewEnterprisePoolBridgeAction:
    mocks.previewEnterprisePoolBridgeAction,
  bridgeEnterprisePoolBatchAction:
    mocks.bridgeEnterprisePoolBatchAction,
}));

import { EnterprisePoolBridgeView } from "@/app/(admin)/admin/crm-pool-source/_components/enterprise-pool-bridge-view";

describe("企业档案转公海后台", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("crypto", {
      randomUUID: vi
        .fn()
        .mockReturnValueOnce("11111111-1111-4111-8111-111111111111")
        .mockReturnValueOnce("22222222-2222-4222-8222-222222222222"),
    });
    mocks.previewEnterprisePoolBridgeAction.mockResolvedValue({
      ok: true,
      availableCount: 500,
      hasMoreCandidates: true,
      blockedCount: 2,
      linkedCustomerCount: 0,
      totalUnlinkedCount: 9053,
      filteredUnlinkedCount: 9053,
      scannedCount: 600,
      scanLimit: 1500,
      sample: [],
    });
    mocks.bridgeEnterprisePoolBatchAction
      .mockResolvedValueOnce({
        ok: true,
        createdCount: 100,
        clientCount: 100,
        leadCount: 100,
        phoneCount: 160,
        skippedCount: 0,
        hasMoreCandidates: true,
      })
      .mockResolvedValueOnce({
        ok: true,
        createdCount: 50,
        clientCount: 50,
        leadCount: 50,
        phoneCount: 80,
        skippedCount: 0,
        hasMoreCandidates: true,
      });
  });

  it("提供快捷数量并按筛选条件预览", async () => {
    render(<EnterprisePoolBridgeView />);

    expect(
      screen.getByText(
        "自动同步已开启，每 5 分钟最多补齐 300 条",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "100 条" })).toBeVisible();
    expect(screen.getByRole("button", { name: "500 条" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("转入数量"), {
      target: { value: "500" },
    });
    fireEvent.change(screen.getByLabelText("地区"), {
      target: { value: "杭州" },
    });
    fireEvent.change(screen.getByLabelText("行业"), {
      target: { value: "科技" },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览 500 条" }));

    await waitFor(() =>
      expect(
        mocks.previewEnterprisePoolBridgeAction,
      ).toHaveBeenCalledWith({
        quantity: 500,
        filters: {
          sort: "NEWEST",
          region: "杭州",
          industry: "科技",
        },
      }),
    );
    expect(await screen.findByText("可转入 500 条")).toBeVisible();
    expect(screen.getByText("永久禁呼跳过 2 条")).toBeVisible();
  });

  it("自动同步关闭时提示使用立即同步", () => {
    render(
      <EnterprisePoolBridgeView
        autoSyncEnabled={false}
        autoSyncMaxPerRun={300}
      />,
    );

    expect(
      screen.getByText(
        "自动同步已关闭，可使用下方立即同步手动补齐",
      ),
    ).toBeVisible();
  });

  it("确认后每批 100 条执行并显示累计进度", async () => {
    render(<EnterprisePoolBridgeView />);

    fireEvent.change(screen.getByLabelText("转入数量"), {
      target: { value: "150" },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览 150 条" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "确认转入 150 条" }),
    );

    await waitFor(() =>
      expect(mocks.bridgeEnterprisePoolBatchAction).toHaveBeenCalledTimes(2),
    );
    expect(
      mocks.bridgeEnterprisePoolBatchAction.mock.calls[0]?.[0],
    ).toMatchObject({
      limit: 100,
      filters: { sort: "NEWEST" },
      operationId: "11111111-1111-4111-8111-111111111111",
    });
    expect(
      mocks.bridgeEnterprisePoolBatchAction.mock.calls[1]?.[0],
    ).toMatchObject({
      limit: 50,
      operationId: "22222222-2222-4222-8222-222222222222",
    });
    expect(
      await screen.findByText("已转入 150 个企业客户"),
    ).toBeVisible();
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("预览失败时在操作区提示错误", async () => {
    mocks.previewEnterprisePoolBridgeAction.mockRejectedValue(
      new Error("预览失败"),
    );
    render(<EnterprisePoolBridgeView />);

    fireEvent.change(screen.getByLabelText("转入数量"), {
      target: { value: "100" },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览 100 条" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("预览失败");
  });
});
