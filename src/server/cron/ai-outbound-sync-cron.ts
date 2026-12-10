import "server-only";

import cron from "node-cron";
import { Prisma } from "@prisma/client";
import {
  readAiOutboundSettings,
  type ResolvedAiOutboundSettings,
} from "@/lib/crm/ai-outbound/settings";
import { prisma } from "@/lib/prisma";
import { audit } from "@/server/audit";
import { syncAiOutboundLeads } from "@/server/crm/ai-outbound/sync";

export const AI_OUTBOUND_SYNC_CRON = "*/5 * * * *";
export const AI_OUTBOUND_SYNC_FAILED_ACTION =
  "CRM_AI_OUTBOUND_SYNC_FAILED_CRON";

const SYNC_LOCK_KEY = "lawlink:ai-outbound-auto-sync:v1";

type SyncResult = Awaited<ReturnType<typeof syncAiOutboundLeads>>;

export type AiOutboundAutoSyncResult =
  | {
      ok: true;
      skipped: true;
      reason: "DISABLED" | "LOCKED" | "NO_ADMIN";
    }
  | {
      ok: true;
      skipped: false;
      reason: "COMPLETED";
      result: SyncResult;
    };

type LockResult = {
  acquired: boolean;
  value?: AiOutboundAutoSyncResult;
};

type AutoSyncDeps = {
  loadSettings?: () => Promise<ResolvedAiOutboundSettings>;
  withLock?: (
    operation: () => Promise<AiOutboundAutoSyncResult>,
  ) => Promise<LockResult>;
  findAdmin?: () => Promise<{ id: string } | null>;
  sync?: (input: {
    actorId: string;
    limit?: number;
    maxPages?: number;
  }) => Promise<SyncResult>;
  audit?: typeof audit;
};

async function withDatabaseLock(
  operation: () => Promise<AiOutboundAutoSyncResult>,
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

export async function runAiOutboundAutoSync(
  input: { limit?: number; maxPages?: number } = {},
  deps: AutoSyncDeps = {},
): Promise<AiOutboundAutoSyncResult> {
  const loadSettings =
    deps.loadSettings ?? readAiOutboundSettings;
  const settings = await loadSettings();
  if (
    !settings.enabled ||
    !settings.autoSyncEnabled ||
    !settings.configured
  ) {
    const result: AiOutboundAutoSyncResult = {
      ok: true,
      skipped: true,
      reason: "DISABLED",
    };
    await (deps.audit ?? audit)({
      userId: null,
      action: "CRM_AI_OUTBOUND_AUTO_SYNC_SKIP",
      targetType: "Cron",
      targetId: "AI外呼自动同步",
      detail: result,
    });
    return result;
  }

  const withLock = deps.withLock ?? withDatabaseLock;
  const locked = await withLock(async () => {
    const admin = await (
      deps.findAdmin ?? findDefaultAdmin
    )();
    if (!admin) {
      const result: AiOutboundAutoSyncResult = {
        ok: true,
        skipped: true,
        reason: "NO_ADMIN",
      };
      await (deps.audit ?? audit)({
        userId: null,
        action: "CRM_AI_OUTBOUND_AUTO_SYNC_SKIP",
        targetType: "Cron",
        targetId: "AI外呼自动同步",
        detail: result,
      });
      return result;
    }
    const result = await (deps.sync ?? syncAiOutboundLeads)({
      actorId: admin.id,
      limit: input.limit ?? 100,
      maxPages: input.maxPages ?? 1,
    });
    return {
      ok: true as const,
      skipped: false as const,
      reason: "COMPLETED" as const,
      result,
    };
  });

  if (!locked.acquired || !locked.value) {
    return {
      ok: true,
      skipped: true,
      reason: "LOCKED",
    };
  }
  return locked.value;
}

type ScheduleFn = (
  expression: string,
  task: () => Promise<unknown>,
  options: { timezone: string },
) => unknown;

export function registerAiOutboundSyncCron(options: {
  schedule?: ScheduleFn;
  run?: () => Promise<unknown>;
  audit?: typeof audit;
} = {}) {
  const schedule =
    options.schedule ??
    (cron.schedule as unknown as ScheduleFn);
  const run = options.run ?? (() => runAiOutboundAutoSync());
  const writeAudit = options.audit ?? audit;

  schedule(
    AI_OUTBOUND_SYNC_CRON,
    async () => {
      const startedAt = Date.now();
      const triggeredAt = new Date().toISOString();
      console.log(`[cron] ${triggeredAt} 触发：AI外呼自动同步`);
      try {
        const result = await run();
        console.log(
          `[cron] AI外呼自动同步 完成（${Date.now() - startedAt}ms）`,
          result,
        );
        return result;
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const message =
          error instanceof Error ? error.message : String(error);
        const stack =
          error instanceof Error
            ? error.stack?.split("\n").slice(0, 5).join("\n")
            : undefined;
        console.error(
          `[cron] AI外呼自动同步 异常（${durationMs}ms）：`,
          error,
        );
        await writeAudit({
          userId: null,
          action: AI_OUTBOUND_SYNC_FAILED_ACTION,
          targetType: "Cron",
          targetId: "AI外呼自动同步",
          detail: {
            error: message,
            stack,
            durationMs,
            triggeredAt,
          },
        });
        throw error;
      }
    },
    { timezone: "Asia/Shanghai" },
  );
  return true;
}
