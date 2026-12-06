import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { audit } from "@/server/audit";
import { bridgeEnterprisePoolBatch } from "./enterprise-pool-bridge";

const SYNC_LOCK_KEY = "lawlink:enterprise-pool-auto-sync:v1";
const DEFAULT_BATCH_LIMIT = 200;
const MAX_BATCH_LIMIT = 200;
const BATCH_SIZE = 100;

type BatchSummary = {
  createdCount: number;
  clientCount: number;
  leadCount: number;
  phoneCount: number;
  skippedCount: number;
  hasMoreCandidates: boolean;
};

export type EnterprisePoolAutoSyncResult = {
  ok: true;
  skipped: boolean;
  reason: "COMPLETED" | "LOCKED" | "NO_ADMIN";
  batches: number;
  createdCount: number;
  clientCount: number;
  leadCount: number;
  phoneCount: number;
  skippedCount: number;
  hasMoreCandidates: boolean;
};

type LockResult = {
  acquired: boolean;
  value?: EnterprisePoolAutoSyncResult;
};

type AutoSyncEnv = {
  CRM_ENTERPRISE_POOL_AUTO_SYNC_BATCHES?: string;
  CRM_ENTERPRISE_POOL_AUTO_SYNC_ENABLED?: string;
};

export type EnterprisePoolAutoSyncDeps = {
  withLock?: (
    operation: () => Promise<EnterprisePoolAutoSyncResult>,
  ) => Promise<LockResult>;
  findAdmin?: () => Promise<{ id: string } | null>;
  runBatch?: (input: {
    actorId: string;
    operationId: string;
  }) => Promise<BatchSummary>;
  audit?: typeof audit;
};

function clampBatchLimit(value: number) {
  if (!Number.isFinite(value)) return DEFAULT_BATCH_LIMIT;
  return Math.min(
    MAX_BATCH_LIMIT,
    Math.max(1, Math.floor(value)),
  );
}

export function resolveEnterprisePoolAutoSyncBatchLimit(
  input: number | undefined,
  env: AutoSyncEnv = process.env as AutoSyncEnv,
) {
  if (input !== undefined) return clampBatchLimit(input);
  const fromEnv = Number(
    env.CRM_ENTERPRISE_POOL_AUTO_SYNC_BATCHES ??
      DEFAULT_BATCH_LIMIT,
  );
  return clampBatchLimit(fromEnv);
}

export function enterprisePoolAutoSyncEnabled(
  env: AutoSyncEnv = process.env as AutoSyncEnv,
) {
  return (
    env.CRM_ENTERPRISE_POOL_AUTO_SYNC_ENABLED?.trim().toLowerCase() !==
    "false"
  );
}

async function withDatabaseLock(
  operation: () => Promise<EnterprisePoolAutoSyncResult>,
): Promise<LockResult> {
  return prisma.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw<Array<{ locked: boolean }>>(
        Prisma.sql`
          SELECT pg_try_advisory_xact_lock(
            hashtextextended(${SYNC_LOCK_KEY}, 0)
          ) AS "locked"
        `,
      );
      if (!rows[0]?.locked) return { acquired: false };
      return {
        acquired: true,
        value: await operation(),
      };
    },
    { timeout: 2 * 60 * 60_000 },
  );
}

async function findDefaultAdmin() {
  return prisma.user.findFirst({
    where: {
      active: true,
      systemRole: "SUPER_ADMIN",
    },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
}

async function runDefaultBatch(input: {
  actorId: string;
  operationId: string;
}): Promise<BatchSummary> {
  return bridgeEnterprisePoolBatch(
    {
      limit: BATCH_SIZE,
      filters: { sort: "NEWEST" },
      operationId: input.operationId,
    },
    {
      authorize: async () => ({
        user: { id: input.actorId },
      }),
      revalidate: () => {},
    },
  );
}

export async function runEnterprisePoolAutoSync(
  input: { maxBatches?: number } = {},
  deps: EnterprisePoolAutoSyncDeps = {},
): Promise<EnterprisePoolAutoSyncResult> {
  const maxBatches = resolveEnterprisePoolAutoSyncBatchLimit(
    input.maxBatches,
    process.env as AutoSyncEnv,
  );
  const findAdmin = deps.findAdmin ?? findDefaultAdmin;
  const runBatch = deps.runBatch ?? runDefaultBatch;
  const writeAudit = deps.audit ?? audit;
  const withLock = deps.withLock ?? withDatabaseLock;

  const locked = await withLock(async () => {
    const admin = await findAdmin();
    if (!admin) {
      const result: EnterprisePoolAutoSyncResult = {
        ok: true,
        skipped: true,
        reason: "NO_ADMIN",
        batches: 0,
        createdCount: 0,
        clientCount: 0,
        leadCount: 0,
        phoneCount: 0,
        skippedCount: 0,
        hasMoreCandidates: false,
      };
      await writeAudit({
        userId: null,
        action: "CRM_ENTERPRISE_POOL_AUTO_SYNC",
        targetType: "Cron",
        targetId: "企业档案自动同步",
        detail: result,
      });
      return result;
    }

    const result: EnterprisePoolAutoSyncResult = {
      ok: true,
      skipped: false,
      reason: "COMPLETED",
      batches: 0,
      createdCount: 0,
      clientCount: 0,
      leadCount: 0,
      phoneCount: 0,
      skippedCount: 0,
      hasMoreCandidates: true,
    };

    for (let index = 0; index < maxBatches; index += 1) {
      const batch = await runBatch({
        actorId: admin.id,
        operationId: randomUUID(),
      });
      result.batches += 1;
      result.createdCount += batch.createdCount;
      result.clientCount += batch.clientCount;
      result.leadCount += batch.leadCount;
      result.phoneCount += batch.phoneCount;
      result.skippedCount += batch.skippedCount;
      result.hasMoreCandidates = batch.hasMoreCandidates;
      if (batch.createdCount === 0 || !batch.hasMoreCandidates) break;
    }

    await writeAudit({
      userId: admin.id,
      action: "CRM_ENTERPRISE_POOL_AUTO_SYNC",
      targetType: "Cron",
      targetId: "企业档案自动同步",
      detail: result,
    });
    return result;
  });

  if (!locked.acquired || !locked.value) {
    return {
      ok: true,
      skipped: true,
      reason: "LOCKED",
      batches: 0,
      createdCount: 0,
      clientCount: 0,
      leadCount: 0,
      phoneCount: 0,
      skippedCount: 0,
      hasMoreCandidates: false,
    };
  }
  return locked.value;
}
