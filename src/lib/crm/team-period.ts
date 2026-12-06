import { shParts } from "@/lib/ui/sh-time";

export function crmTeamMonthToDateRange(now = new Date()) {
  const parts = shParts(now);
  const from = new Date(
    `${parts.y}-${String(parts.m).padStart(2, "0")}-01T00:00:00+08:00`,
  );
  const to =
    now.getTime() > from.getTime()
      ? now
      : new Date(from.getTime() + 1);
  return { from, to };
}
