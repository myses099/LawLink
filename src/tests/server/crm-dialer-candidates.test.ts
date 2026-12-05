import { describe, expect, it } from "vitest";
import {
  DEFAULT_DIAL_POLICY_SETTINGS,
} from "@/lib/crm/dialer/policy";
import {
  buildDialCandidateSnapshot,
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
        clientType: "COMPANY",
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
});
