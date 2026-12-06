import { isCrmOwnerCandidate } from "@/lib/crm/access";
import { prisma } from "@/lib/prisma";
import { resolveRoleUser } from "@/lib/roles/service";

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
    },
  });

  const options = await Promise.all(
    users.map(async (user) => {
      const resolved = await resolveRoleUser(user.id, user.role);
      if (
        !resolved.enabled ||
        !isCrmOwnerCandidate({
          active: true,
          role: user.role,
          rolePermissions: resolved.rolePermissions,
          managerAuthorized: resolved.managerAuthorized,
        })
      ) {
        return null;
      }
      return { id: user.id, name: user.name };
    }),
  );

  return options.filter(
    (owner): owner is CrmOwnerOption => owner !== null,
  );
}
