import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { CrmPoolEmptyState } from "@/app/(app)/crm/_components/pool-empty-state";

describe("公海空状态", () => {
  it("超级管理员可从企业档案补充公海", () => {
    render(<CrmPoolEmptyState canBridge />);

    expect(
      screen.getByRole("link", { name: "从企业档案补充" }),
    ).toHaveAttribute("href", "/admin/crm-pool-source");
  });

  it("普通销售看不到企业档案桥接入口", () => {
    render(<CrmPoolEmptyState canBridge={false} />);

    expect(
      screen.queryByRole("link", { name: "从企业档案补充" }),
    ).not.toBeInTheDocument();
  });
});
