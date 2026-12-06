// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireCrmSession: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/crm/session", () => ({
  requireCrmSession: mocks.requireCrmSession,
}));

import { requireCrmManagementSession } from "@/server/crm/management";

function session(role: string, managerAuthorized = false) {
  return {
    user: {
      id: "cmcrmuser0000000000000001",
      role,
      rolePermissions: [],
      managerAuthorized,
    },
  };
}

describe("CRM 团队管理权限", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("拒绝只能查看本人客户的销售账号", async () => {
    mocks.requireCrmSession.mockResolvedValue({
      session: session("CLIENT_ADVISOR"),
      scope: "OWN",
    });

    await expect(requireCrmManagementSession()).rejects.toThrow(
      "仅客户经营管理者可访问团队管理",
    );
  });

  it("允许拥有全所读取和经营分析的合伙人", async () => {
    const manager = session("PRINCIPAL_LAWYER");
    mocks.requireCrmSession.mockResolvedValue({
      session: manager,
      scope: "ALL",
    });

    await expect(requireCrmManagementSession()).resolves.toBe(manager);
  });

  it("拒绝全所读取但未获经营分析权限的账号", async () => {
    mocks.requireCrmSession.mockResolvedValue({
      session: session("INDEPENDENT_LAWYER"),
      scope: "ALL",
    });

    await expect(requireCrmManagementSession()).rejects.toThrow(
      "仅客户经营管理者可访问团队管理",
    );
  });
});
