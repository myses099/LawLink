import cron from "node-cron";
import { audit } from "@/server/audit";
import {
  enterprisePoolAutoSyncEnabled,
  runEnterprisePoolAutoSync,
} from "@/server/crm/enterprise-pool-auto-sync";

export const ENTERPRISE_POOL_AUTO_SYNC_CRON = "*/5 * * * *";
export const ENTERPRISE_POOL_AUTO_SYNC_FAILED_ACTION =
  "CRM_ENTERPRISE_POOL_AUTO_SYNC_FAILED_CRON";

type ScheduleFn = (
  expression: string,
  task: () => Promise<unknown>,
  options: { timezone: string },
) => unknown;

export function registerEnterprisePoolAutoSyncCron(options: {
  enabled?: boolean;
  schedule?: ScheduleFn;
  run?: () => Promise<unknown>;
  audit?: typeof audit;
} = {}) {
  const enabled =
    options.enabled ?? enterprisePoolAutoSyncEnabled();
  if (!enabled) return false;

  const schedule =
    options.schedule ??
    (cron.schedule as unknown as ScheduleFn);
  const run = options.run ?? runEnterprisePoolAutoSync;
  const writeAudit = options.audit ?? audit;

  schedule(
    ENTERPRISE_POOL_AUTO_SYNC_CRON,
    async () => {
      const startedAt = Date.now();
      const triggeredAt = new Date().toISOString();
      console.log(
        `[cron] ${triggeredAt} 触发：企业档案自动同步`,
      );
      try {
        const result = await run();
        console.log(
          `[cron] 企业档案自动同步 完成（${Date.now() - startedAt}ms）`,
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
          `[cron] 企业档案自动同步 异常（${durationMs}ms）：`,
          error,
        );
        await writeAudit({
          userId: null,
          action: ENTERPRISE_POOL_AUTO_SYNC_FAILED_ACTION,
          targetType: "Cron",
          targetId: "企业档案自动同步",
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
