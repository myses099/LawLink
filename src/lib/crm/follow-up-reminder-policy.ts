import { crmScopeFor, type RoleUser } from "@/lib/roles/catalog";
import { shDayKey, shParts } from "@/lib/ui/sh-time";

export type CrmFollowUpReminderStage =
  | "OVERDUE"
  | "DUE_TODAY"
  | "DUE_TOMORROW"
  | "NONE";

export type CrmFollowUpReminderSlot = "AM" | "PM";

export type ResolvedCrmFollowUpRole = RoleUser & {
  enabled: boolean;
};

export type CrmFollowUpReminderDayWindow = {
  todayKey: string;
  tomorrowKey: string;
  dayAfterTomorrowKey: string;
};

function shiftDayKey(dayKey: string, days: number): string {
  const date = new Date(`${dayKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** 扫描窗口只使用上海日历日键，不依赖服务器本地时区。 */
export function crmFollowUpReminderDayWindow(
  now: Date,
): CrmFollowUpReminderDayWindow {
  const todayKey = shDayKey(now);
  return {
    todayKey,
    tomorrowKey: shiftDayKey(todayKey, 1),
    dayAfterTomorrowKey: shiftDayKey(todayKey, 2),
  };
}

export function classifyCrmFollowUpReminderStage(
  dueAt: Date,
  now: Date,
): CrmFollowUpReminderStage {
  if (
    Number.isNaN(dueAt.getTime()) ||
    Number.isNaN(now.getTime())
  ) {
    return "NONE";
  }

  const dueDayKey = shDayKey(dueAt);
  const { todayKey, tomorrowKey, dayAfterTomorrowKey } =
    crmFollowUpReminderDayWindow(now);

  if (dueDayKey < todayKey) return "OVERDUE";
  if (dueDayKey === todayKey) return "DUE_TODAY";
  if (dueDayKey === tomorrowKey) return "DUE_TOMORROW";
  if (dueDayKey >= dayAfterTomorrowKey) return "NONE";
  return "NONE";
}

/** 09:15 档为 AM；18:00 及其后为 PM。 */
export function crmFollowUpReminderSlot(
  now: Date,
): CrmFollowUpReminderSlot {
  return shParts(now).hh < 18 ? "AM" : "PM";
}

/** 扫描与手动催办共用的接收资格；负责人一致性必须单独满足。 */
export function canReceiveAssignedCrmFollowUpReminder(input: {
  userActive: boolean;
  assigneeId: string;
  ownerId: string | null;
  roleUser: ResolvedCrmFollowUpRole;
}) {
  if (
    !input.userActive ||
    !input.roleUser.enabled ||
    input.ownerId !== input.assigneeId
  ) {
    return false;
  }
  const scope = crmScopeFor(input.roleUser, "crm.read");
  return scope === "ALL" || scope === "OWN";
}

export function hasCrmFollowUpManagementScope(
  roleUser: ResolvedCrmFollowUpRole,
) {
  return (
    roleUser.enabled &&
    crmScopeFor(roleUser, "crm.read") === "ALL" &&
    crmScopeFor(roleUser, "crm.analytics") === "ALL"
  );
}
