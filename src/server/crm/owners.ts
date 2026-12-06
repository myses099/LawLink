import { isCrmOwnerCandidate } from "@/lib/crm/access";
import { prisma } from "@/lib/prisma";
import { validGrants } from "@/lib/roles/catalog";

export type CrmOwnerOption = {
  id: string;
  name: string;
};

export async function listCrmOwnerOptions(): Promise<CrmOwnerOption[]> {
  const users = await prisma.user.findMany({
    where: { active: true },
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      role: true,
      managerAuthorized: true,
      roleDefinition: {
        select: {
          active: true,
          permissions: {
            select: {
              permissionKey: true,
              scope: true,
            },
          },
        },
      },
    },
  });

  return users.flatMap((user): CrmOwnerOption[] => {
    const roleEnabled =
      user.role !== "CUSTOM" || user.roleDefinition?.active === true;
    const rolePermissions =
      user.role === "CUSTOM"
        ? validGrants(user.roleDefinition?.permissions ?? [])
        : undefined;
    if (
      !roleEnabled ||
      !isCrmOwnerCandidate({
        active: true,
        role: user.role,
        rolePermissions,
        managerAuthorized: user.managerAuthorized,
      })
    ) {
      return [];
    }
    return [{ id: user.id, name: user.name }];
  });
}
