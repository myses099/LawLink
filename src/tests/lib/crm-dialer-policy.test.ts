import { describe, expect, it } from "vitest";
import {
  classifyDialCallResult,
  DEFAULT_DIAL_POLICY_SETTINGS,
  evaluateDialPolicy,
  rankDialCandidates,
  type DialAttemptSnapshot,
  type DialBlockSnapshot,
  type DialCandidateSnapshot,
} from "@/lib/crm/dialer/policy";

const NOW = new Date("2026-12-07T11:00:00+08:00");

function candidate(
  overrides: Partial<DialCandidateSnapshot> = {},
): DialCandidateSnapshot {
  return {
    companyKey: "company-a",
    phoneKey: "phone-a",
    phoneType: "MOBILE",
    active: true,
    autoDialAllowed: true,
    role: "CONTACT",
    sourceConfidence: 70,
    isPrimary: false,
    lastSuccessAt: null,
    ...overrides,
  };
}

function attempt(
  occurredAt: Date,
  overrides: Partial<DialAttemptSnapshot> = {},
): DialAttemptSnapshot {
  return {
    companyKey: "company-a",
    phoneKey: "phone-a",
    technicalResult: "NO_ANSWER",
    occurredAt,
    endedAt: null,
    ...overrides,
  };
}

function block(
  overrides: Partial<DialBlockSnapshot>,
): DialBlockSnapshot {
  return {
    scope: "COMPANY",
    scopeKey: "company-a",
    type: "TEMPORARY",
    reason: "WECHAT_ADDED",
    effectiveFrom: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 3_600_000),
    clearedAt: null,
    ...overrides,
  };
}

function minutesAgo(minutes: number) {
  return new Date(NOW.getTime() - minutes * 60_000);
}

function hoursAgo(hours: number) {
  return new Date(NOW.getTime() - hours * 3_600_000);
}

function reasonCodes(
  input: Parameters<typeof evaluateDialPolicy>[0],
) {
  const decision = evaluateDialPolicy(input);
  return {
    eligible: decision.eligible,
    codes: decision.reasons.map((reason) => reason.code),
  };
}

function policyInput(
  overrides: Partial<Parameters<typeof evaluateDialPolicy>[0]> = {},
): Parameters<typeof evaluateDialPolicy>[0] {
  return {
    now: NOW,
    settings: DEFAULT_DIAL_POLICY_SETTINGS,
    candidate: candidate(),
    blocks: [],
    attempts: [],
    activeLease: null,
    fuzzyCompanyConflict: false,
    ...overrides,
  };
}

describe("外呼工作时段", () => {
  it.each([
    ["周一 08:59", "2026-12-07T08:59:00+08:00", false],
    ["周一 09:00", "2026-12-07T09:00:00+08:00", true],
    ["周一 11:59", "2026-12-07T11:59:00+08:00", true],
    ["周一 12:00", "2026-12-07T12:00:00+08:00", false],
    ["周一 13:59", "2026-12-07T13:59:00+08:00", false],
    ["周一 14:00", "2026-12-07T14:00:00+08:00", true],
    ["周一 17:59", "2026-12-07T17:59:00+08:00", true],
    ["周一 18:00", "2026-12-07T18:00:00+08:00", false],
    ["周六 10:00", "2026-12-12T10:00:00+08:00", false],
    ["上海周日 16:00", "2026-12-13T08:00:00.000Z", false],
    ["UTC 周日 16:00 跨入上海周一 00:00", "2026-12-13T16:00:00.000Z", false],
  ])("%s 的候选资格", (_label, time, eligible) => {
    expect(
      reasonCodes(
        policyInput({
          now: new Date(time),
        }),
      ),
    ).toEqual({
      eligible,
      codes: eligible ? [] : ["OUTSIDE_WORKING_HOURS"],
    });
  });

  it("UTC 日期边界仍按 Asia/Shanghai 判断", () => {
    expect(
      reasonCodes(
        policyInput({
          now: new Date("2026-12-07T00:59:00.000Z"),
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["OUTSIDE_WORKING_HOURS"],
    });
    expect(
      reasonCodes(
        policyInput({
          now: new Date("2026-12-07T01:00:00.000Z"),
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("总开关关闭时返回明确原因", () => {
    expect(
      reasonCodes(
        policyInput({
          settings: {
            ...DEFAULT_DIAL_POLICY_SETTINGS,
            enabled: false,
          },
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["DIALING_DISABLED"],
    });
  });
});

describe("号码资格", () => {
  it.each([
    [
      "座机",
      candidate({ phoneType: "LANDLINE" }),
      "PHONE_NOT_MOBILE",
    ],
    [
      "未知类型",
      candidate({ phoneType: "UNKNOWN" }),
      "PHONE_NOT_MOBILE",
    ],
    [
      "停用号码",
      candidate({ active: false }),
      "PHONE_INACTIVE",
    ],
    [
      "禁止自动外呼",
      candidate({ autoDialAllowed: false }),
      "PHONE_AUTO_DIAL_DISALLOWED",
    ],
  ])("%s 永不进入自动候选", (_label, value, code) => {
    expect(
      reasonCodes(
        policyInput({
          candidate: value,
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: [code],
    });
  });

  it("有效手机号可以进入候选", () => {
    expect(reasonCodes(policyInput())).toEqual({
      eligible: true,
      codes: [],
    });
  });
});

describe("禁呼优先级和范围", () => {
  it("永久公司 block 先于临时公司/号码 block", () => {
    const decision = evaluateDialPolicy(
      policyInput({
        blocks: [
          block({
            scope: "COMPANY",
            scopeKey: "company-a",
            type: "PERMANENT",
            reason: "DEAL_WON",
            effectiveFrom: hoursAgo(48),
            expiresAt: null,
          }),
          block({
            scope: "COMPANY",
            scopeKey: "company-a",
            type: "TEMPORARY",
            reason: "EXPLICIT_REFUSAL",
          }),
          block({
            scope: "PHONE",
            scopeKey: "phone-a",
            type: "TEMPORARY",
            reason: "WECHAT_ADDED",
          }),
        ],
      }),
    );

    expect(decision.eligible).toBe(false);
    expect(decision.reasons).toEqual([
      {
        code: "PERMANENT_COMPANY_BLOCK",
        scope: "COMPANY",
        blockReason: "DEAL_WON",
      },
    ]);
  });

  it("永久号码 block 跨企业生效", () => {
    const decision = evaluateDialPolicy(
      policyInput({
        candidate: candidate({
          companyKey: "company-b",
          phoneKey: "shared-phone",
        }),
        blocks: [
          block({
            scope: "PHONE",
            scopeKey: "shared-phone",
            type: "PERMANENT",
            reason: "COMPLAINT",
            expiresAt: null,
          }),
        ],
      }),
    );

    expect(decision.reasons).toEqual([
      {
        code: "PERMANENT_PHONE_BLOCK",
        scope: "PHONE",
        blockReason: "COMPLAINT",
      },
    ]);
  });

  it.each([
    [
      "公司",
      block({
        scope: "COMPANY",
        scopeKey: "company-a",
      }),
      "TEMPORARY_COMPANY_BLOCK",
    ],
    [
      "号码",
      block({
        scope: "PHONE",
        scopeKey: "phone-a",
      }),
      "TEMPORARY_PHONE_BLOCK",
    ],
  ])("有效的临时%s block 阻止外呼", (_label, value, code) => {
    expect(
      reasonCodes(
        policyInput({
          blocks: [value],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: [code],
    });
  });

  it("临时 block 到期时刻恢复资格", () => {
    expect(
      reasonCodes(
        policyInput({
          blocks: [
            block({
              expiresAt: NOW,
            }),
          ],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("模糊公司冲突只停止自动外呼", () => {
    expect(
      reasonCodes(
        policyInput({
          fuzzyCompanyConflict: true,
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["FUZZY_COMPANY_CONFLICT"],
    });
  });
});

describe("号码级频控", () => {
  it("4 小时间隔边界允许拨打", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [attempt(minutesAgo(240))],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("4 小时间隔不足时拒绝", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [attempt(minutesAgo(239))],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["UNANSWERED_INTERVAL"],
    });
  });

  it("24 小时窗口内两次未接达到上限", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(hoursAgo(23)),
            attempt(hoursAgo(19)),
          ],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["UNANSWERED_LIMIT_24H"],
    });
  });

  it("恰在 24 小时前的未接不再计入窗口", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(new Date(NOW.getTime() - 24 * 3_600_000)),
            attempt(hoursAgo(23)),
          ],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("72 小时三次尝试触发 7 天停呼", () => {
    const latest = hoursAgo(10);
    const decision = evaluateDialPolicy(
      policyInput({
        attempts: [
          attempt(hoursAgo(70)),
          attempt(hoursAgo(40)),
          attempt(latest),
        ],
      }),
    );

    expect(decision.eligible).toBe(false);
    expect(decision.reasons).toContainEqual({
      code: "PHONE_ATTEMPT_LIMIT_72H",
      scope: "PHONE",
      retryAt: new Date(latest.getTime() + 7 * 86_400_000),
    });
  });

  it("恰在 72 小时前的尝试不再计入窗口", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(hoursAgo(72)),
            attempt(hoursAgo(48)),
          ],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("号码 72 小时 cap 在窗口滚出后仍固定停呼 7 天", () => {
    const triggerAt = new Date(
      NOW.getTime() - 7 * 86_400_000,
    );
    const retryAt = new Date(
      triggerAt.getTime() + 7 * 86_400_000,
    );
    const attempts = [
      attempt(new Date(triggerAt.getTime() - 70 * 3_600_000)),
      attempt(new Date(triggerAt.getTime() - 40 * 3_600_000)),
      attempt(triggerAt),
    ];

    const beforeRetry = evaluateDialPolicy(
      policyInput({
        now: new Date(retryAt.getTime() - 1),
        attempts,
      }),
    );
    expect(beforeRetry.eligible).toBe(false);
    expect(beforeRetry.reasons).toContainEqual({
      code: "PHONE_ATTEMPT_LIMIT_72H",
      scope: "PHONE",
      retryAt,
    });

    expect(
      reasonCodes(
        policyInput({
          now: retryAt,
          attempts,
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("短通话按未接计入号码频控", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(hoursAgo(23), {
              technicalResult: "SHORT_CALL",
            }),
            attempt(hoursAgo(19), {
              technicalResult: "SHORT_CALL",
            }),
          ],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["UNANSWERED_LIMIT_24H"],
    });
  });

  it("已接通过的号码永不自动重拨", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(new Date("2025-01-01T10:00:00+08:00"), {
              technicalResult: "CONNECTED",
              endedAt: new Date("2025-01-01T10:01:00+08:00"),
            }),
          ],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["PHONE_ALREADY_CONNECTED"],
    });
  });
});

describe("企业级频控", () => {
  it("A→B→C 时第三个新号码被 distinct limit 拒绝", () => {
    const triggerAt = hoursAgo(2);
    const decision = evaluateDialPolicy(
      policyInput({
        attempts: [
          attempt(hoursAgo(5), { phoneKey: "phone-b" }),
          attempt(triggerAt, { phoneKey: "phone-c" }),
        ],
      }),
    );

    expect(decision.eligible).toBe(false);
    expect(decision.reasons).toContainEqual({
      code: "COMPANY_DISTINCT_NUMBER_LIMIT_24H",
      scope: "COMPANY",
      retryAt: new Date(triggerAt.getTime() + 7 * 86_400_000),
    });
  });

  it("A→B→A 时已出现号码 A 仍可成为第 3 次尝试", () => {
    expect(
      reasonCodes(
        policyInput({
          candidate: candidate({ phoneKey: "phone-b" }),
          attempts: [
            attempt(hoursAgo(5), { phoneKey: "phone-b" }),
            attempt(hoursAgo(2), { phoneKey: "phone-c" }),
          ],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("重复已拨号码不会延长新号码 distinct cap 的 7 天起点", () => {
    const triggerAt = hoursAgo(3);
    const settings = {
      ...DEFAULT_DIAL_POLICY_SETTINGS,
      companyAttemptLimit24h: 100,
    };
    const decision = evaluateDialPolicy(
      policyInput({
        settings,
        attempts: [
          attempt(hoursAgo(5), { phoneKey: "phone-b" }),
          attempt(triggerAt, { phoneKey: "phone-c" }),
          attempt(hoursAgo(1), { phoneKey: "phone-b" }),
        ],
      }),
    );

    expect(decision.reasons).toContainEqual({
      code: "COMPANY_DISTINCT_NUMBER_LIMIT_24H",
      scope: "COMPANY",
      retryAt: new Date(triggerAt.getTime() + 7 * 86_400_000),
    });
  });

  it("24 小时三次企业尝试触发 7 天停呼", () => {
    const latest = hoursAgo(1);
    const decision = evaluateDialPolicy(
      policyInput({
        attempts: [
          attempt(hoursAgo(5), { phoneKey: "phone-b" }),
          attempt(hoursAgo(3), { phoneKey: "phone-c" }),
          attempt(latest, { phoneKey: "phone-d" }),
        ],
      }),
    );

    expect(decision.eligible).toBe(false);
    expect(decision.reasons).toContainEqual({
      code: "COMPANY_ATTEMPT_LIMIT_24H",
      scope: "COMPANY",
      retryAt: new Date(latest.getTime() + 7 * 86_400_000),
    });
  });

  it("企业 distinct cap 只阻止新号码，已有号码不受 7 天 cap 波及", () => {
    const triggerAt = new Date(
      NOW.getTime() - 7 * 86_400_000,
    );
    const retryAt = new Date(
      triggerAt.getTime() + 7 * 86_400_000,
    );
    const attempts = [
      attempt(new Date(triggerAt.getTime() - 3_600_000), {
        phoneKey: "phone-b",
      }),
      attempt(triggerAt, {
        phoneKey: "phone-c",
      }),
    ];
    const settings = {
      ...DEFAULT_DIAL_POLICY_SETTINGS,
      companyAttemptLimit24h: 100,
    };

    const beforeRetry = evaluateDialPolicy(
      policyInput({
        now: new Date(retryAt.getTime() - 1),
        settings,
        candidate: candidate({ phoneKey: "phone-a" }),
        attempts,
      }),
    );
    expect(beforeRetry.eligible).toBe(false);
    expect(beforeRetry.reasons).toContainEqual({
      code: "COMPANY_DISTINCT_NUMBER_LIMIT_24H",
      scope: "COMPANY",
      retryAt,
    });

    expect(
      reasonCodes(
        policyInput({
          now: new Date(retryAt.getTime() - 1),
          settings,
          candidate: candidate({ phoneKey: "phone-b" }),
          attempts,
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });

    expect(
      reasonCodes(
        policyInput({
          now: retryAt,
          settings,
          candidate: candidate({ phoneKey: "phone-a" }),
          attempts,
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("企业总次数 cap 在 24 小时窗口滚出后仍固定停呼 7 天", () => {
    const triggerAt = new Date(
      NOW.getTime() - 7 * 86_400_000,
    );
    const retryAt = new Date(
      triggerAt.getTime() + 7 * 86_400_000,
    );
    const attempts = [
      attempt(new Date(triggerAt.getTime() - 2 * 3_600_000), {
        phoneKey: "phone-b",
      }),
      attempt(new Date(triggerAt.getTime() - 3_600_000), {
        phoneKey: "phone-b",
      }),
      attempt(triggerAt, {
        phoneKey: "phone-b",
      }),
    ];
    const settings = {
      ...DEFAULT_DIAL_POLICY_SETTINGS,
      companyDistinctNumberLimit24h: 100,
      phoneAttemptLimit72h: 100,
    };

    const beforeRetry = evaluateDialPolicy(
      policyInput({
        now: new Date(retryAt.getTime() - 1),
        settings,
        attempts,
      }),
    );
    expect(beforeRetry.eligible).toBe(false);
    expect(beforeRetry.reasons).toContainEqual({
      code: "COMPANY_ATTEMPT_LIMIT_24H",
      scope: "COMPANY",
      retryAt,
    });

    expect(
      reasonCodes(
        policyInput({
          now: retryAt,
          settings,
          attempts,
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("任意号码之间恰好 60 分钟允许拨打", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(minutesAgo(60), { phoneKey: "phone-b" }),
          ],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("任意号码间隔不足 60 分钟时拒绝", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(minutesAgo(59), { phoneKey: "phone-b" }),
          ],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["COMPANY_INTERVAL"],
    });
  });

  it("有效企业 lease 阻止并发候选", () => {
    expect(
      reasonCodes(
        policyInput({
          activeLease: {
            companyKey: "company-a",
            expiresAt: new Date(NOW.getTime() + 60_000),
          },
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["COMPANY_ACTIVE_LEASE"],
    });
  });

  it("lease 到期时刻不再阻止候选", () => {
    expect(
      reasonCodes(
        policyInput({
          activeLease: {
            companyKey: "company-a",
            expiresAt: NOW,
          },
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });

  it("其他号码接通后企业 24 小时冷却", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(hoursAgo(23), {
              phoneKey: "phone-b",
              technicalResult: "CONNECTED",
              endedAt: new Date(NOW.getTime() - 23 * 3_600_000),
            }),
          ],
        }),
      ),
    ).toEqual({
      eligible: false,
      codes: ["COMPANY_CONNECTED_COOLDOWN"],
    });
  });

  it("企业接通冷却恰在 24 小时结束", () => {
    expect(
      reasonCodes(
        policyInput({
          attempts: [
            attempt(new Date(NOW.getTime() - 24 * 3_600_000), {
              phoneKey: "phone-b",
              technicalResult: "CONNECTED",
              endedAt: new Date(NOW.getTime() - 24 * 3_600_000),
            }),
          ],
        }),
      ),
    ).toEqual({ eligible: true, codes: [] });
  });
});

describe("候选排序", () => {
  type RankCandidate = {
    companyKey: string;
    stableKey: string;
    role: "DECISION_MAKER" | "CONTACT" | "SWITCHBOARD" | "OTHER";
    sourceConfidence: number;
    isPrimary: boolean;
    lastSuccessAt: Date | null;
  };

  const base: RankCandidate = {
    companyKey: "company-a",
    stableKey: "phone-b",
    role: "CONTACT",
    sourceConfidence: 70,
    isPrimary: false,
    lastSuccessAt: null,
  };

  it.each([
    [
      "负责人角色优先",
      base,
      { ...base, stableKey: "phone-a", role: "DECISION_MAKER" as const },
      "phone-a",
    ],
    [
      "来源可信度优先",
      base,
      { ...base, stableKey: "phone-a", sourceConfidence: 90 },
      "phone-a",
    ],
    [
      "主号码优先",
      base,
      { ...base, stableKey: "phone-a", isPrimary: true },
      "phone-a",
    ],
    [
      "最近成功优先",
      base,
      {
        ...base,
        stableKey: "phone-a",
        lastSuccessAt: new Date("2026-12-01T09:00:00+08:00"),
      },
      "phone-a",
    ],
    [
      "其余条件相同时稳定键决胜",
      {
        ...base,
        stableKey: "phone-z",
      },
      {
        ...base,
        stableKey: "phone-a",
      },
      "phone-a",
    ],
  ])("%s", (_label, left, right, expectedStableKey) => {
    expect(
      rankDialCandidates([left as RankCandidate, right as RankCandidate])[0]
        .stableKey,
    ).toBe(expectedStableKey);
  });

  it("同一企业在一个候选快照中只保留最高优先号码", () => {
    const ranked = rankDialCandidates<RankCandidate>([
      base,
      {
        ...base,
        stableKey: "phone-a",
      },
      {
        ...base,
        companyKey: "company-b",
        stableKey: "phone-c",
      },
    ]);

    expect(ranked.map((row) => row.stableKey)).toEqual([
      "phone-a",
      "phone-c",
    ]);
  });
});

describe("通话技术结果", () => {
  it.each([
    [0, "NO_ANSWER"],
    [1, "SHORT_CALL"],
    [9, "SHORT_CALL"],
    [10, "CONNECTED"],
    [60, "CONNECTED"],
  ])("%i 秒归类为 %s", (seconds, expected) => {
    expect(classifyDialCallResult(seconds)).toBe(expected);
  });

  it("60 秒仍只是接通结果，策略层不执行 PAUSED_WECHAT", () => {
    expect(classifyDialCallResult(60)).toBe("CONNECTED");
  });

  it.each([
    ["NaN", Number.NaN],
    ["正无穷", Number.POSITIVE_INFINITY],
    ["负无穷", Number.NEGATIVE_INFINITY],
    ["负数", -1],
    ["小数", 1.5],
    [
      "非安全整数",
      Number.MAX_SAFE_INTEGER + 1,
    ],
  ])("非法 duration：%s 返回 UNKNOWN", (_label, duration) => {
    expect(classifyDialCallResult(duration)).toBe("UNKNOWN");
  });
});
