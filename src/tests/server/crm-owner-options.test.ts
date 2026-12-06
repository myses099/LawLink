// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    user: {
      findMany: vi.fn(),
    },
  },
  resolveRoleUser: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/roles/service", () => ({
  resolveRoleUser: mocks.resolveRoleUser,
}));

import { listCrmOwnerOptions } from "@/server/crm/owners";

describe("CRM 负责人选项", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("一次查询带出自定义角色权限，不再逐人解析角色", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "advisor-1",
        name: "客户顾问",
        role: "CLIENT_ADVISOR",
        managerAuthorized: false,
        roleDefinition: null,
      },
      {
        id: "custom-1",
        name: "自定义销售",
        role: "CUSTOM",
        managerAuthorized: false,
        roleDefinition: {
          active: true,
          permissions: [
            { permissionKey: "crm.write", scope: "OWN" },
          ],
        },
      },
    ]);

    const result = await listCrmOwnerOptions();

    expect(result).toEqual([
      { id: "advisor-1", name: "客户顾问" },
      { id: "custom-1", name: "自定义销售" },
    ]);
    expect(mocks.prisma.user.findMany).toHaveBeenCalledOnce();
    const query = mocks.prisma.user.findMany.mock.calls[0][0];
    expect(query.select.roleDefinition).toEqual(
      expect.objectContaining({
        select: expect.objectContaining({
          active: true,
          permissions: {
            select: {
              permissionKey: true,
              scope: true,
            },
          },
        }),
      }),
    );
    expect(mocks.resolveRoleUser).not.toHaveBeenCalled();
  });

  it("停用自定义角色和非 CRM 写入账号不进入负责人目录", async () => {
    mocks.prisma.user.findMany.mockResolvedValue([
      {
        id: "inactive-role",
        name: "停用角色",
        role: "CUSTOM",
        managerAuthorized: false,
        roleDefinition: {
          active: false,
          permissions: [
            { permissionKey: "crm.write", scope: "OWN" },
          ],
        },
      },
      {
        id: "lawyer-manager",
        name: "管理律师",
        role: "LAWYER",
        managerAuthorized: true,
        roleDefinition: null,
      },
      {
        id: "custom-valid",
        name: "有效销售",
        role: "CUSTOM",
        managerAuthorized: false,
        roleDefinition: {
          active: true,
          permissions: [
            { permissionKey: "crm.read", scope: "OWN" },
            { permissionKey: "crm.write", scope: "ALL" },
          ],
        },
      },
    ]);

    await expect(listCrmOwnerOptions()).resolves.toEqual([
      { id: "custom-valid", name: "有效销售" },
    ]);
  });
});
