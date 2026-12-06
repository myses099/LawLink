import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";

type PoolCountDatabase = Pick<PrismaClient, "salesLead">;

export async function countAvailablePoolLeads(
  db: PoolCountDatabase = prisma,
) {
  return db.salesLead.count({
    where: {
      poolStatus: "POOL",
      ownerId: null,
      closedAt: null,
    },
  });
}
