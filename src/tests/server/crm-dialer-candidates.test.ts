import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DIAL_POLICY_SETTINGS,
} from "@/lib/crm/dialer/policy";
import {
  buildDialCandidateSnapshot,
  decodeDialCandidateCursor,
  encodeDialCandidateCursor,
  queryDialCandidates,
  type DialCandidateSource,
} from "@/server/crm/dialer/candidates";

const NOW = new Date("2026-12-07T11:00:00+08:00");

function source(
  overrides: Partial<DialCandidateSource> = {},
): DialCandidateSource {
  return {
    leads: [
      {
        salesLeadId: "lead-a",
        clientId: "client-a",
        clientName: "候选企业甲",
        companyKey: "company-a",
        fuzzyCompanyConflict: false,
        phoneNumbers: [
          {
            id: "phone-number-a",
            phoneKey: "phone-a",
            normalizedPhone: "13800000001",
            phoneLast4: "0001",
            phoneType: "MOBILE",
            role: "CONTACT",
            sourceConfidence: 70,
            isPrimary: false,
            autoDialAllowed: true,
            active: true,
            lastConnectedAt: null,
          },
        ],
      },
    ],
    blocks: [],
    attempts: [],
    leases: [],
    ...overrides,
  };
}

describe("外呼候选快照", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("数据库候选查询使用全局排序的 keyset 有界窗口", async () => {
    const queryRaw = vi.fn().mockResolvedValue([]);
    const db = {
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          ...DEFAULT_DIAL_POLICY_SETTINGS,
          autoDialMobileOnly: true,
        }),
      },
      $queryRaw: queryRaw,
    };

    await queryDialCandidates(db as never, {
      now: NOW,
      leadLimit: 75,
    });

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sql = queryRaw.mock.calls[0]?.[0];
    const text = sql?.strings?.join("") ?? "";
    expect(text).toContain(`"roleSort" DESC`);
    expect(text).toContain(`"sourceConfidence" DESC`);
    expect(text).toContain(
      `phone."sourceConfidence" AS "sourceConfidence"`,
    );
    expect(text).not.toContain('"confidenceSort"');
    expect(text).toContain(`"primarySort" DESC`);
    expect(text).toContain(`"successSort" DESC`);
    expect(text).toContain(`"companyKey" ASC`);
    expect(text).toContain(`"phoneId" ASC`);
    expect(text).not.toContain("AT TIME ZONE 'UTC'");
    expect(sql?.values).toContain(75);
  });

  it("候选游标可往返空值和历史连接时间", () => {
    const base = {
      roleSort: 4,
      confidenceSort: 70,
      primarySort: 1,
      companyKey: "company-a",
      phoneId: "phone-a",
    };

    expect(
      decodeDialCandidateCursor(
        encodeDialCandidateCursor({
          ...base,
          successSort: "",
        }),
      ),
    ).toMatchObject({ ...base, successSort: "" });
    expect(
      decodeDialCandidateCursor(
        encodeDialCandidateCursor({
          ...base,
          successSort: "2026-12-07T03:00:00.123456Z",
        }),
      ),
    ).toMatchObject({
      ...base,
      successSort: "2026-12-07T03:00:00.123456Z",
    });
  });

  it("选中候选后游标停在该候选而非整页末尾", async () => {
    vi.stubEnv(
      "STORAGE_ENCRYPTION_KEY",
      Buffer.alloc(32, 1).toString("base64"),
    );
    const companyA = "company-a";
    const companyB = "company-b";
    const rows = [
      {
        phoneId: "phone-a",
        clientId: "client-a",
        clientName: "候选企业甲",
        clientType: "COMPANY",
        clientIdNumberBlind: "blind-a",
        salesLeadId: "lead-a",
        companyKey: companyA,
        phoneKey: "phone-key-a",
        normalizedPhone: "13800000001",
        phoneLast4: "0001",
        phoneType: "MOBILE",
        role: "CONTACT",
        sourceConfidence: 90,
        isPrimary: false,
        autoDialAllowed: true,
        active: true,
        lastConnectedAt: null,
        roleSort: 3,
        primarySort: 0,
        successSort: "",
      },
      {
        phoneId: "phone-b",
        clientId: "client-b",
        clientName: "候选企业乙",
        clientType: "COMPANY",
        clientIdNumberBlind: "blind-b",
        salesLeadId: "lead-b",
        companyKey: companyB,
        phoneKey: "phone-key-b",
        normalizedPhone: "13800000002",
        phoneLast4: "0002",
        phoneType: "MOBILE",
        role: "CONTACT",
        sourceConfidence: 70,
        isPrimary: false,
        autoDialAllowed: true,
        active: true,
        lastConnectedAt: null,
        roleSort: 3,
        primarySort: 0,
        successSort: "",
      },
    ] as const;
    const db = {
      $queryRaw: vi.fn().mockResolvedValue(rows),
      crmDialSettings: {
        findUnique: vi.fn().mockResolvedValue({
          ...DEFAULT_DIAL_POLICY_SETTINGS,
          autoDialMobileOnly: true,
        }),
      },
      crmDialBlock: { findMany: vi.fn().mockResolvedValue([]) },
      crmDialAttempt: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      crmCompanyLease: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      client: { findMany: vi.fn().mockResolvedValue([]) },
    };

    const snapshot = await queryDialCandidates(db as never, {
      now: NOW,
      leadLimit: 2,
    });

    expect(snapshot.candidates[0]?.phoneNumberId).toBe("phone-a");
    expect(
      decodeDialCandidateCursor(snapshot.nextCursor ?? ""),
    ).toMatchObject({
      companyKey: companyA,
      phoneId: "phone-a",
    });
  });

  it("无号码企业返回结构化淘汰原因", () => {
    const input = source();
    input.leads[0].phoneNumbers = [];

    const snapshot = buildDialCandidateSnapshot({
      now: NOW,
      settings: DEFAULT_DIAL_POLICY_SETTINGS,
      source: input,
    });

    expect(snapshot.candidates).toEqual([]);
    expect(snapshot.rejected).toEqual([
      {
        salesLeadId: "lead-a",
        clientId: "client-a",
        companyKey: "company-a",
        phoneNumberId: null,
        phoneKey: null,
        phoneLast4: null,
        reasons: [{ code: "NO_PHONE_RECORD", scope: "COMPANY" }],
      },
    ]);
  });

  it("同企业多个可用号码仅出一个候选，其余记录落选原因", () => {
    const input = source();
    input.leads[0].phoneNumbers.push({
      id: "phone-number-b",
      phoneKey: "phone-b",
      normalizedPhone: "13800000002",
      phoneLast4: "0002",
      phoneType: "MOBILE",
      role: "DECISION_MAKER",
      sourceConfidence: 70,
      isPrimary: false,
      autoDialAllowed: true,
      active: true,
      lastConnectedAt: null,
    });

    const snapshot = buildDialCandidateSnapshot({
      now: NOW,
      settings: DEFAULT_DIAL_POLICY_SETTINGS,
      source: input,
    });

    expect(snapshot.candidates).toHaveLength(1);
    expect(snapshot.candidates[0]).toMatchObject({
      companyKey: "company-a",
      phoneKey: "phone-b",
      phoneNumberId: "phone-number-b",
      role: "DECISION_MAKER",
    });
    expect(snapshot.rejected).toContainEqual({
      salesLeadId: "lead-a",
      clientId: "client-a",
      companyKey: "company-a",
      phoneNumberId: "phone-number-a",
      phoneKey: "phone-a",
      phoneLast4: "0001",
      reasons: [
        {
          code: "LOWER_RANKED_WITHIN_COMPANY",
          scope: "COMPANY",
        },
      ],
    });
  });

  it("座机和未知号码出现在淘汰结果而不是自动候选中", () => {
    const input = source();
    input.leads[0].phoneNumbers = [
      {
        ...input.leads[0].phoneNumbers[0],
        id: "phone-number-landline",
        phoneKey: "phone-landline",
        phoneType: "LANDLINE",
        phoneLast4: "6666",
        autoDialAllowed: false,
      },
      {
        ...input.leads[0].phoneNumbers[0],
        id: "phone-number-unknown",
        phoneKey: "phone-unknown",
        phoneType: "UNKNOWN",
        phoneLast4: "9999",
        autoDialAllowed: false,
      },
    ];

    const snapshot = buildDialCandidateSnapshot({
      now: NOW,
      settings: DEFAULT_DIAL_POLICY_SETTINGS,
      source: input,
    });

    expect(snapshot.candidates).toEqual([]);
    expect(
      snapshot.rejected.map((row) => ({
        phoneKey: row.phoneKey,
        codes: row.reasons.map((reason) => reason.code),
      })),
    ).toEqual([
      {
        phoneKey: "phone-landline",
        codes: ["PHONE_NOT_MOBILE", "PHONE_AUTO_DIAL_DISALLOWED"],
      },
      {
        phoneKey: "phone-unknown",
        codes: ["PHONE_NOT_MOBILE", "PHONE_AUTO_DIAL_DISALLOWED"],
      },
    ]);
  });

  it("同一批历史尝试在 company/phone 索引合并后不会重复计数", () => {
    const input = source();
    input.leads[0].phoneNumbers.push({
      ...input.leads[0].phoneNumbers[0],
      id: "phone-number-b",
      phoneKey: "phone-b",
      normalizedPhone: "13800000002",
      phoneLast4: "0002",
    });
    input.attempts = [
      {
        companyKey: "company-a",
        phoneKey: "phone-a",
        technicalResult: "NO_ANSWER",
        occurredAt: new Date(NOW.getTime() - 5 * 3_600_000),
        endedAt: null,
      },
      {
        companyKey: "company-a",
        phoneKey: "phone-b",
        technicalResult: "NO_ANSWER",
        occurredAt: new Date(NOW.getTime() - 2 * 3_600_000),
        endedAt: null,
      },
    ];

    const snapshot = buildDialCandidateSnapshot({
      now: NOW,
      settings: DEFAULT_DIAL_POLICY_SETTINGS,
      source: input,
    });

    expect(snapshot.candidates).toHaveLength(1);
    expect(
      snapshot.rejected.flatMap((row) => row.reasons),
    ).not.toContainEqual(
      expect.objectContaining({
        code: "COMPANY_ATTEMPT_LIMIT_24H",
      }),
    );
  });

  it("大批候选在一次快照中按企业稳定收敛", () => {
    const input = source({
      leads: Array.from({ length: 120 }, (_, index) => ({
        salesLeadId: `lead-${index}`,
        clientId: `client-${index}`,
        clientName: `批量候选企业${index}`,
        companyKey: `company-${index}`,
        fuzzyCompanyConflict: false,
        phoneNumbers: [
          {
            id: `phone-number-${index}-a`,
            phoneKey: `phone-${index}-a`,
            normalizedPhone: `1380000${String(index).padStart(4, "0")}`,
            phoneLast4: String(index).padStart(4, "0"),
            phoneType: "MOBILE",
            role: "CONTACT",
            sourceConfidence: 70,
            isPrimary: false,
            autoDialAllowed: true,
            active: true,
            lastConnectedAt: null,
          },
          {
            id: `phone-number-${index}-b`,
            phoneKey: `phone-${index}-b`,
            normalizedPhone: `1390000${String(index).padStart(4, "0")}`,
            phoneLast4: String(index).padStart(4, "0"),
            phoneType: "MOBILE",
            role: "DECISION_MAKER",
            sourceConfidence: 80,
            isPrimary: true,
            autoDialAllowed: true,
            active: true,
            lastConnectedAt: null,
          },
        ],
      })) as DialCandidateSource["leads"],
    });

    const snapshot = buildDialCandidateSnapshot({
      now: NOW,
      settings: DEFAULT_DIAL_POLICY_SETTINGS,
      source: input,
    });

    expect(snapshot.candidates).toHaveLength(120);
    expect(
      new Set(snapshot.candidates.map((row) => row.companyKey)).size,
    ).toBe(120);
  });
});
