import path from "node:path";
import { fileURLToPath } from "node:url";
import { prisma } from "../src/lib/prisma";
import {
  backfillPermanentDialBlocks,
} from "../src/server/crm/dialer/blocks";
import {
  backfillCrmPhoneInventory,
} from "../src/server/crm/dialer/phone-inventory";
import {
  runCrmDialBackfillOrdered,
} from "../src/server/crm/dialer/backfill";

const productionMarker =
  /(^|[-_.])(production|prod|live|shared)([-_.]|$)/i;
export const NON_PRODUCTION_MARKER =
  "CRM_DIAL_BLOCK_BACKFILL_NON_PRODUCTION";

export type BackfillCrmDialBlocksArgs = {
  apply: boolean;
  dryRun: boolean;
  actorId: string | null;
  batchSize: number;
};

function argumentValue(args: string[], name: string) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

export function assertSafeBackfillDatabaseUrl(
  rawUrl: string,
  nodeEnv = process.env.NODE_ENV,
  nonProductionMarker = process.env[NON_PRODUCTION_MARKER],
) {
  if (nodeEnv === "production") {
    throw new Error("拒绝在 production 环境运行外呼禁呼回填");
  }
  if (nonProductionMarker !== "1") {
    throw new Error(
      `必须显式设置 ${NON_PRODUCTION_MARKER}=1 才能运行外呼禁呼回填`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL 无效");
  }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("外呼禁呼回填只支持 PostgreSQL");
  }
  const databaseName = decodeURIComponent(
    parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "",
  );
  const schema = parsed.searchParams.get("schema") ?? "public";
  if (
    productionMarker.test(parsed.hostname) ||
    productionMarker.test(databaseName) ||
    productionMarker.test(schema)
  ) {
    throw new Error(
      "拒绝在 production/prod/live/shared 数据库上运行外呼禁呼回填",
    );
  }
}

export function parseBackfillCrmDialBlocksArgs(
  args: string[],
): BackfillCrmDialBlocksArgs {
  const dryRun = args.includes("--dry-run");
  const apply = args.includes("--apply");
  if (dryRun === apply) {
    throw new Error("请且仅使用 --dry-run 或 --apply");
  }

  const actorId = argumentValue(args, "--actor-id")?.trim() || null;
  if (apply && !actorId) {
    throw new Error(
      "应用回填必须提供 --actor-id，且操作人必须是在职系统超级管理员",
    );
  }

  const rawBatchSize =
    argumentValue(args, "--batch-size") ?? "100";
  const batchSize = Number(rawBatchSize);
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 100
  ) {
    throw new Error("--batch-size 必须是 1 到 100 的整数");
  }

  return {
    apply,
    dryRun,
    actorId,
    batchSize,
  };
}

async function main() {
  const options = parseBackfillCrmDialBlocksArgs(
    process.argv.slice(2),
  );
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("必须设置 DATABASE_URL");
  assertSafeBackfillDatabaseUrl(databaseUrl);

  if (options.apply && options.actorId) {
    const actor = await prisma.user.findUnique({
      where: { id: options.actorId },
      select: { active: true, systemRole: true },
    });
    if (!actor?.active || actor.systemRole !== "SUPER_ADMIN") {
      throw new Error("应用回填必须由在职系统超级管理员执行");
    }
  }

  const { blocks, inventory } = await runCrmDialBackfillOrdered({
    backfillPermanentBlocks: () =>
      backfillPermanentDialBlocks(prisma, {
        dryRun: options.dryRun,
        batchSize: options.batchSize,
        actorId: options.actorId,
      }),
    backfillInventory: () =>
      backfillCrmPhoneInventory(prisma, {
        dryRun: options.dryRun,
        batchSize: options.batchSize,
      }),
  });

  console.log(
    JSON.stringify(
      {
        mode: options.apply ? "apply" : "dry-run",
        batchSize: options.batchSize,
        inventory,
        blocks,
      },
      null,
      2,
    ),
  );
}

const entry = process.argv[1]
  ? path.resolve(process.argv[1])
  : "";
const current = path.resolve(fileURLToPath(import.meta.url));
if (entry && entry.toLowerCase() === current.toLowerCase()) {
  main()
    .catch((error) => {
      console.error(
        error instanceof Error ? error.message : String(error),
      );
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect();
    });
}
