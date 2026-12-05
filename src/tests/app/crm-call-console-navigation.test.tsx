import { describe, expect, it } from "vitest";
import {
  isCustomerWorkspacePath,
  resolvePrimaryNav,
} from "@/components/layout/nav-config";

describe("自动外呼控制台导航", () => {
  it("有客户经营读权限时显示外呼入口", () => {
    const nav = resolvePrimaryNav({
      role: "CLIENT_ADVISOR",
      managerAuthorized: false,
      rolePermissions: undefined,
    });

    expect(
      nav.find((item) => item.href === "/crm/call-console"),
    ).toMatchObject({ label: "外呼" });
  });

  it("没有客户经营权限时不显示外呼入口", () => {
    const nav = resolvePrimaryNav(null);
    expect(
      nav.some((item) => item.href === "/crm/call-console"),
    ).toBe(false);
  });

  it("外呼控制台不再同时高亮客户工作区", () => {
    expect(
      isCustomerWorkspacePath("/crm/call-console"),
    ).toBe(false);
    expect(
      isCustomerWorkspacePath("/crm/call-console/history"),
    ).toBe(false);
    expect(isCustomerWorkspacePath("/crm")).toBe(true);
  });
});
