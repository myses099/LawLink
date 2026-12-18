import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EquipmentFormFields } from "@/app/(app)/assets/_components/equipment-form-fields";

afterEach(cleanup);

const categories = [
  { id: "eqcat_router", groupName: "网络设备", name: "路由器", defaultCustodyMode: "LOAN" as const },
  { id: "eqcat_coffee", groupName: "生活电器", name: "咖啡机", defaultCustodyMode: "FIXED" as const },
];

describe("设备登记表单字段", () => {
  it("选择类别后自动带出默认保管方式，固定设备显示责任管理员", () => {
    render(
      <EquipmentFormFields
        mode="create"
        categories={categories}
        users={[{ id: "u1", name: "行政甲" }]}
        defaults={{}}
      />,
    );
    const categorySelect = screen.getByLabelText("设备类别") as HTMLSelectElement;
    const custodySelect = screen.getByLabelText("保管方式") as HTMLSelectElement;
    expect(custodySelect.value).toBe("LOAN");
    expect(screen.queryByLabelText("责任管理员")).not.toBeInTheDocument();

    fireEvent.change(categorySelect, { target: { value: "eqcat_coffee" } });

    expect(custodySelect.value).toBe("FIXED");
    expect(screen.getByLabelText("责任管理员")).toBeVisible();
    expect(screen.getByRole("option", { name: "咖啡机" })).toBeInTheDocument();
  });
});
