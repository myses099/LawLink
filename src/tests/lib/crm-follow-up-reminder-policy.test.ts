import { describe, expect, it } from "vitest";
import { classifyCrmFollowUpReminderStage } from "@/lib/crm/follow-up-reminder-policy";

describe("CRM 客户跟进提醒阶段", () => {
  const now = new Date("2026-12-06T10:00:00+08:00");

  it.each([
    ["昨日结束前", "2026-12-05T23:59:59.999+08:00", "OVERDUE"],
    ["今日开始", "2026-12-06T00:00:00.000+08:00", "DUE_TODAY"],
    ["今日结束前", "2026-12-06T23:59:59.999+08:00", "DUE_TODAY"],
    ["明日开始", "2026-12-07T00:00:00.000+08:00", "DUE_TOMORROW"],
    ["明日结束前", "2026-12-07T23:59:59.999+08:00", "DUE_TOMORROW"],
    ["后日开始", "2026-12-08T00:00:00.000+08:00", "NONE"],
    ["更晚日期", "2026-12-20T09:00:00.000+08:00", "NONE"],
  ] as const)("%s按上海日历日分类为 %s", (_label, dueAt, expected) => {
    expect(
      classifyCrmFollowUpReminderStage(new Date(dueAt), now),
    ).toBe(expected);
  });

  it("按上海日界而非服务器本地时区分类", () => {
    const shanghaiMidnight = new Date("2026-12-05T16:00:00.000Z");

    expect(
      classifyCrmFollowUpReminderStage(
        new Date("2026-12-05T15:59:59.999Z"),
        shanghaiMidnight,
      ),
    ).toBe("OVERDUE");
    expect(
      classifyCrmFollowUpReminderStage(
        new Date("2026-12-05T16:00:00.000Z"),
        shanghaiMidnight,
      ),
    ).toBe("DUE_TODAY");
    expect(
      classifyCrmFollowUpReminderStage(
        new Date("2026-12-06T16:00:00.000Z"),
        shanghaiMidnight,
      ),
    ).toBe("DUE_TOMORROW");
  });
});
