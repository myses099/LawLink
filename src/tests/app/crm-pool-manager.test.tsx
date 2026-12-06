import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bulkAssignSalesLeads: vi.fn(),
  previewPoolQuantityAssignment: vi.fn(),
  assignPoolLeadsByQuantity: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

vi.mock("@/server/crm/ownership", () => ({
  bulkAssignSalesLeads: mocks.bulkAssignSalesLeads,
  previewPoolQuantityAssignment: mocks.previewPoolQuantityAssignment,
  assignPoolLeadsByQuantity: mocks.assignPoolLeadsByQuantity,
}));

import { PoolManagerControls } from "@/app/(app)/crm/_components/pool-manager-controls";

describe("公海管理者批量分配", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.bulkAssignSalesLeads.mockResolvedValue({ ok: true, count: 2 });
    mocks.previewPoolQuantityAssignment.mockResolvedValue({
      ok: true,
      matchedCount: 1200,
      activeCount: 20,
      capacity: 1000,
      remainingCapacity: 980,
      assignableCount: 980,
    });
    mocks.assignPoolLeadsByQuantity.mockResolvedValue({
      ok: true,
      count: 500,
      ownerId: "cmcrmuser0000000000000002",
    });
  });

  it("把选中的客户批量分配给指定销售", async () => {
    render(
      <PoolManagerControls
        availableCount={2}
        leads={[
          { id: "cmcrmlead0000000000000001", clientName: "客户甲" },
          { id: "cmcrmlead0000000000000002", clientName: "客户乙" },
        ]}
        owners={[
          {
            id: "cmcrmuser0000000000000001",
            name: "销售甲",
            activeLeadCount: 2,
            capacity: 20,
          },
          {
            id: "cmcrmuser0000000000000002",
            name: "销售乙",
            activeLeadCount: 3,
            capacity: null,
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "勾选客户" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 客户甲" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 客户乙" }));
    fireEvent.change(screen.getByLabelText("分配给"), {
      target: { value: "cmcrmuser0000000000000002" },
    });
    fireEvent.change(screen.getByLabelText("分配原因"), {
      target: { value: "按区域分配" },
    });
    fireEvent.click(screen.getByRole("button", { name: "分配 2 个客户" }));

    await waitFor(() =>
      expect(mocks.bulkAssignSalesLeads).toHaveBeenCalledWith({
        salesLeadIds: [
          "cmcrmlead0000000000000001",
          "cmcrmlead0000000000000002",
        ],
        ownerId: "cmcrmuser0000000000000002",
        reason: "按区域分配",
      }),
    );
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("满载销售不能被选择", () => {
    render(
      <PoolManagerControls
        availableCount={1}
        leads={[
          { id: "cmcrmlead0000000000000001", clientName: "客户甲" },
        ]}
        owners={[
          {
            id: "cmcrmuser0000000000000001",
            name: "销售甲",
            activeLeadCount: 20,
            capacity: 20,
          },
        ]}
      />,
    );

    expect(
      screen.getByRole("option", {
        name: "销售甲 · 在跟 20 / 20 · 已满",
      }),
    ).toBeDisabled();
  });

  it("可直接输入 500 并预览、确认分配给指定销售", async () => {
    render(
      <PoolManagerControls
        availableCount={1200}
        leads={[]}
        owners={[
          {
            id: "cmcrmuser0000000000000002",
            name: "销售乙",
            activeLeadCount: 20,
            capacity: 1000,
          },
        ]}
      />,
    );

    fireEvent.change(screen.getByLabelText("分配数量"), {
      target: { value: "500" },
    });
    fireEvent.change(screen.getByLabelText("分配给"), {
      target: { value: "cmcrmuser0000000000000002" },
    });
    fireEvent.change(screen.getByLabelText("分配原因"), {
      target: { value: "批量分配" },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览 500 条" }));

    await waitFor(() =>
      expect(mocks.previewPoolQuantityAssignment).toHaveBeenCalledWith({
        ownerId: "cmcrmuser0000000000000002",
        quantity: 500,
        sort: "OLDEST",
        filters: {},
      }),
    );

    fireEvent.click(
      await screen.findByRole("button", { name: "确认分配 500 条" }),
    );
    await waitFor(() =>
      expect(mocks.assignPoolLeadsByQuantity).toHaveBeenCalledWith({
        ownerId: "cmcrmuser0000000000000002",
        quantity: 500,
        sort: "OLDEST",
        filters: {},
        reason: "批量分配",
        operationId: expect.any(String),
      }),
    );
  });

  it("按数量和筛选条件预览时传递排序与筛选", async () => {
    render(
      <PoolManagerControls
        availableCount={1200}
        leads={[]}
        owners={[
          {
            id: "cmcrmuser0000000000000002",
            name: "销售乙",
            activeLeadCount: 20,
            capacity: 1000,
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "500 条" }));
    fireEvent.change(screen.getByLabelText("分配给"), {
      target: { value: "cmcrmuser0000000000000002" },
    });
    fireEvent.change(screen.getByLabelText("选取顺序"), {
      target: { value: "NEWEST" },
    });
    fireEvent.change(screen.getByLabelText("地区"), {
      target: { value: "杭州" },
    });
    fireEvent.change(screen.getByLabelText("行业"), {
      target: { value: "科技" },
    });
    fireEvent.change(screen.getByLabelText("登记状态"), {
      target: { value: "存续" },
    });
    fireEvent.change(screen.getByLabelText("意向等级"), {
      target: { value: "A" },
    });
    fireEvent.change(screen.getByLabelText("客户来源"), {
      target: { value: "爱企查" },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览 500 条" }));

    await waitFor(() =>
      expect(mocks.previewPoolQuantityAssignment).toHaveBeenCalledWith({
        ownerId: "cmcrmuser0000000000000002",
        quantity: 500,
        sort: "NEWEST",
        filters: {
          region: "杭州",
          industry: "科技",
          registrationStatus: "存续",
          intentLevel: "A",
          source: "爱企查",
        },
      }),
    );
  });

  it("筛选结果不足请求数量时禁用确认分配", async () => {
    mocks.previewPoolQuantityAssignment.mockResolvedValue({
      ok: true,
      matchedCount: 400,
      activeCount: 20,
      capacity: 1000,
      remainingCapacity: 980,
      assignableCount: 400,
    });

    render(
      <PoolManagerControls
        availableCount={1200}
        leads={[]}
        owners={[
          {
            id: "cmcrmuser0000000000000002",
            name: "销售乙",
            activeLeadCount: 20,
            capacity: 1000,
          },
        ]}
      />,
    );

    fireEvent.change(screen.getByLabelText("分配数量"), {
      target: { value: "500" },
    });
    fireEvent.change(screen.getByLabelText("分配给"), {
      target: { value: "cmcrmuser0000000000000002" },
    });
    fireEvent.click(screen.getByRole("button", { name: "预览 500 条" }));

    expect(
      await screen.findByText("当前条件最多可分配 400 条，少于请求的 500 条"),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "确认分配 500 条" }),
    ).toBeDisabled();
  });
});
