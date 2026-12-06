import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import {
  bridgeEnterprisePoolBatch,
  previewEnterprisePoolBridge,
} from "@/server/crm/enterprise-pool-bridge";

function parseLimit(value: string | undefined) {
  const parsed = Number(value ?? "100");
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new Error("--limit 必须是 1 到 100 之间的整数");
  }
  return parsed;
}

async function main() {
  const limitArgument = process.argv
    .find((argument) => argument.startsWith("--limit="))
    ?.split("=", 2)[1];
  const limit = parseLimit(limitArgument);
  const admin = await prisma.user.findFirst({
    where: {
      active: true,
      systemRole: "SUPER_ADMIN",
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!admin) {
    throw new Error("未找到在职系统超级管理员");
  }

  const filters = { sort: "NEWEST" as const };
  const authorize = async () => ({ user: { id: admin.id } });
  const preview = await previewEnterprisePoolBridge(
    { quantity: limit, filters },
    { authorize },
  );
  if (preview.availableCount === 0) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          createdCount: 0,
          reason: "NO_ELIGIBLE_ENTERPRISE",
          preview,
        },
        null,
        2,
      ),
    );
    return;
  }

  const result = await bridgeEnterprisePoolBatch(
    {
      limit: Math.min(limit, preview.availableCount),
      filters,
      operationId: randomUUID(),
    },
    {
      authorize,
      revalidate: () => {},
    },
  );
  console.log(
    JSON.stringify(
      {
        ok: true,
        preview: {
          availableCount: preview.availableCount,
          blockedCount: preview.blockedCount,
          linkedCustomerCount: preview.linkedCustomerCount,
          totalUnlinkedCount: preview.totalUnlinkedCount,
        },
        result,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
