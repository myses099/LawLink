import { describe, expect, it, vi } from "vitest";
import { DEFAULT_DIAL_POLICY_SETTINGS } from "@/lib/crm/dialer/policy";
import { queryDialSweepPage } from "@/server/crm/dialer/sweep";

const NOW = new Date("2026-12-08T14:00:00+08:00");

function phone(input: {
  id: string;
  clientId: string;
  phoneKey: string;
  phone: string;
  role: "DECISION_MAKER" | "CONTACT";
  sourceConfidence: number;
}) {
  return {
    ...input,
    normalizedPhone: input.phone,
    phoneLast4: input.phone.slice(-4),
    phoneType: "MOBILE" as const,
    isPrimary: false,
    autoDialAllowed: true,
    active: true,
    lastConnectedAt: null,
  };
}

function db(rows: unknown[], phones: unknown[]) {
  return {
    $queryRaw: vi.fn().mockResolvedValue(rows),
    crmPhoneNumber: {
      findMany: vi.fn().mockResolvedValue(phones),
    },
    crmDialSettings: {
      findUnique: vi.fn().mockResolvedValue({
        ...DEFAULT_DIAL_POLICY_SETTINGS,
        autoDialMobileOnly: true,
      }),
    },
    crmDialBlock: { findMany: vi.fn().mockResolvedValue([]) },
    crmDialAttempt: { findMany: vi.fn().mockResolvedValue([]) },
    crmCompanyLease: { findMany: vi.fn().mockResolvedValue([]) },
    client: { findMany: vi.fn().mockResolvedValue([]) },
  };
}

describe("全局企业单向轮次", () => {
  it("严格按企业顺序选出第一家可拨企业，不被后续企业的高等级号码插队", async () => {
    const rows = [
      {
        salesLeadId: "lead-a",
        clientId: "client-a",
        clientName: "企业甲",
        clientType: "COMPANY",
        clientIdNumberBlind: "blind-a",
        companyKey: "company-a",
        sortKey: "2026-12-08T13:59:58.000",
      },
      {
        salesLeadId: "lead-b",
        clientId: "client-b",
        clientName: "企业乙",
        clientType: "COMPANY",
        clientIdNumberBlind: "blind-b",
        companyKey: "company-b",
        sortKey: "2026-12-08T13:59:59.000",
      },
    ];
    const phones = [
      phone({
        id: "phone-a",
        clientId: "client-a",
        phoneKey: "phone-key-a",
        phone: "13800000001",
        role: "CONTACT",
        sourceConfidence: 70,
      }),
      phone({
        id: "phone-b",
        clientId: "client-b",
        phoneKey: "phone-key-b",
        phone: "13900000002",
        role: "DECISION_MAKER",
        sourceConfidence: 100,
      }),
    ];

    const page = await queryDialSweepPage(db(rows, phones) as never, {
      now: NOW,
      state: {
        roundNumber: 1,
        cursorSortKey: null,
        cursorClientId: null,
      },
      companyLimit: 2,
    });

    expect(page.candidate).toMatchObject({
      clientId: "client-a",
      phoneNumberId: "phone-a",
    });
    expect(page.nextCursor).toEqual({
      sortKey: rows[0].sortKey,
      clientId: "client-a",
    });
    expect(page.exhausted).toBe(false);
  });

  it("游标之后没有企业时明确返回本轮已结束", async () => {
    const page = await queryDialSweepPage(db([], []) as never, {
      now: NOW,
      state: {
        roundNumber: 3,
        cursorSortKey: "2026-12-08T13:59:59.000",
        cursorClientId: "client-z",
      },
      companyLimit: 200,
    });

    expect(page).toEqual({
      candidate: null,
      processedCompanyCount: 0,
      nextCursor: null,
      hasRows: false,
      exhausted: true,
    });
  });
});
