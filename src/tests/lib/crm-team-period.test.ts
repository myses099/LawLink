import { describe, expect, it } from "vitest";
import { crmTeamMonthToDateRange } from "@/lib/crm/team-period";

describe("CRM 团队本期窗口", () => {
  it("上海月初零点仍返回 from 小于 to 的非空窗口", () => {
    const now = new Date("2026-12-01T00:00:00+08:00");

    const { from, to } = crmTeamMonthToDateRange(now);

    expect(from).toEqual(new Date("2026-12-01T00:00:00+08:00"));
    expect(to.getTime()).toBeGreaterThan(from.getTime());
    expect(to.getTime() - from.getTime()).toBe(1);
  });
});
