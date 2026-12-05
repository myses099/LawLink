import type { Prisma, PrismaClient } from "@prisma/client";
import type { DialPolicySettings } from "@/lib/crm/dialer/policy";

type DialerDatabase =
  | Prisma.TransactionClient
  | PrismaClient;

const settingsSelect = {
  enabled: true,
  timezone: true,
  autoDialMobileOnly: true,
  workdayStartMinute: true,
  workdayEndMinute: true,
  lunchStartMinute: true,
  lunchEndMinute: true,
  companyIntervalMinutes: true,
  companyDistinctNumberLimit24h: true,
  companyAttemptLimit24h: true,
  unansweredLimit24h: true,
  unansweredIntervalMinutes: true,
  phoneAttemptLimit72h: true,
  rateLimitCooldownDays: true,
  shortCallThresholdSeconds: true,
  connectedCooldownHours: true,
} satisfies Prisma.CrmDialSettingsSelect;

type SettingsRow = Prisma.CrmDialSettingsGetPayload<{
  select: typeof settingsSelect;
}>;

export function mapDialPolicySettings(
  row: SettingsRow,
): DialPolicySettings {
  if (row.timezone !== "Asia/Shanghai") {
    throw new Error("外呼规则时区必须为 Asia/Shanghai");
  }
  return {
    enabled: row.enabled,
    timezone: "Asia/Shanghai",
    autoDialMobileOnly: row.autoDialMobileOnly,
    workdayStartMinute: row.workdayStartMinute,
    workdayEndMinute: row.workdayEndMinute,
    lunchStartMinute: row.lunchStartMinute,
    lunchEndMinute: row.lunchEndMinute,
    companyIntervalMinutes: row.companyIntervalMinutes,
    companyDistinctNumberLimit24h:
      row.companyDistinctNumberLimit24h,
    companyAttemptLimit24h: row.companyAttemptLimit24h,
    unansweredLimit24h: row.unansweredLimit24h,
    unansweredIntervalMinutes:
      row.unansweredIntervalMinutes,
    phoneAttemptLimit72h: row.phoneAttemptLimit72h,
    rateLimitCooldownDays: row.rateLimitCooldownDays,
    shortCallThresholdSeconds:
      row.shortCallThresholdSeconds,
    connectedCooldownHours: row.connectedCooldownHours,
  };
}

export async function loadDialPolicySettings(
  db: DialerDatabase,
): Promise<DialPolicySettings> {
  const row = await db.crmDialSettings.findUnique({
    where: { id: "default" },
    select: settingsSelect,
  });
  if (!row) {
    throw new Error("外呼规则尚未初始化，自动外呼已停止");
  }
  return mapDialPolicySettings(row);
}
