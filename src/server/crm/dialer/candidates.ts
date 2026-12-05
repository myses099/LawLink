import type {
  CrmPhoneRole,
  CrmPhoneType,
  Prisma,
  PrismaClient,
} from "@prisma/client";
import type {
  DialAttemptSnapshot,
  DialBlockSnapshot,
  DialCandidateSnapshot,
  DialLeaseSnapshot,
  DialPolicyReason,
  DialPolicySettings,
} from "@/lib/crm/dialer/policy";
import {
  evaluateDialPolicy,
  rankDialCandidates,
} from "@/lib/crm/dialer/policy";
import { companyKeyFromClientId } from "@/lib/crm/dialer/company-key";
import { hasFuzzyCompanyDialConflict } from "./company-conflicts";
import { loadDialPolicySettings } from "./policy";

type DialerDatabase =
  | Prisma.TransactionClient
  | PrismaClient;

export type DialCandidatePhoneRecord = {
  id: string;
  phoneKey: string;
  normalizedPhone: string;
  phoneLast4: string;
  phoneType: CrmPhoneType;
  role: CrmPhoneRole;
  sourceConfidence: number;
  isPrimary: boolean;
  autoDialAllowed: boolean;
  active: boolean;
  lastConnectedAt: Date | null;
};

export type DialCandidateLeadRecord = {
  salesLeadId: string;
  clientId: string;
  clientName: string;
  clientType: string;
  companyKey: string;
  fuzzyCompanyConflict: boolean;
  phoneNumbers: DialCandidatePhoneRecord[];
};

export type DialCandidateSource = {
  leads: DialCandidateLeadRecord[];
  blocks: DialBlockSnapshot[];
  attempts: DialAttemptSnapshot[];
  leases: DialLeaseSnapshot[];
};

export type RankedDialCandidate = DialCandidateSnapshot & {
  stableKey: string;
  salesLeadId: string;
  clientId: string;
  clientName: string;
  phoneNumberId: string;
  normalizedPhone: string;
  phoneLast4: string;
};

export type RejectedDialCandidate = {
  salesLeadId: string;
  clientId: string;
  companyKey: string;
  phoneNumberId: string | null;
  phoneKey: string | null;
  phoneLast4: string | null;
  reasons: DialPolicyReason[];
};

export type DialCandidateQuerySnapshot = {
  evaluatedAt: Date;
  candidates: RankedDialCandidate[];
  rejected: RejectedDialCandidate[];
};

function rejectedCandidate(input: {
  lead: DialCandidateLeadRecord;
  phone?: DialCandidatePhoneRecord;
  reasons: DialPolicyReason[];
}): RejectedDialCandidate {
  return {
    salesLeadId: input.lead.salesLeadId,
    clientId: input.lead.clientId,
    companyKey: input.lead.companyKey,
    phoneNumberId: input.phone?.id ?? null,
    phoneKey: input.phone?.phoneKey ?? null,
    phoneLast4: input.phone?.phoneLast4 ?? null,
    reasons: input.reasons,
  };
}

export function buildDialCandidateSnapshot(input: {
  now: Date;
  settings: DialPolicySettings;
  source: DialCandidateSource;
}): DialCandidateQuerySnapshot {
  const eligible: RankedDialCandidate[] = [];
  const rejected: RejectedDialCandidate[] = [];

  for (const lead of input.source.leads) {
    if (lead.phoneNumbers.length === 0) {
      rejected.push(
        rejectedCandidate({
          lead,
          reasons: [{ code: "NO_PHONE_RECORD", scope: "COMPANY" }],
        }),
      );
      continue;
    }

    for (const phone of lead.phoneNumbers) {
      const decision = evaluateDialPolicy({
        now: input.now,
        settings: input.settings,
        candidate: {
          companyKey: lead.companyKey,
          phoneKey: phone.phoneKey,
          phoneType: phone.phoneType,
          active: phone.active,
          autoDialAllowed: phone.autoDialAllowed,
          role: phone.role,
          sourceConfidence: phone.sourceConfidence,
          isPrimary: phone.isPrimary,
          lastSuccessAt: phone.lastConnectedAt,
        },
        blocks: input.source.blocks,
        attempts: input.source.attempts,
        activeLease:
          input.source.leases.find(
            (lease) =>
              lease.companyKey === lead.companyKey &&
              lease.expiresAt.getTime() > input.now.getTime(),
          ) ?? null,
        fuzzyCompanyConflict: lead.fuzzyCompanyConflict,
      });

      if (!decision.eligible) {
        rejected.push(
          rejectedCandidate({
            lead,
            phone,
            reasons: decision.reasons,
          }),
        );
        continue;
      }

      eligible.push({
        stableKey: [
          lead.companyKey,
          phone.id,
          phone.phoneKey,
        ].join(":"),
        companyKey: lead.companyKey,
        phoneKey: phone.phoneKey,
        phoneType: phone.phoneType,
        active: phone.active,
        autoDialAllowed: phone.autoDialAllowed,
        role: phone.role,
        sourceConfidence: phone.sourceConfidence,
        isPrimary: phone.isPrimary,
        lastSuccessAt: phone.lastConnectedAt,
        salesLeadId: lead.salesLeadId,
        clientId: lead.clientId,
        clientName: lead.clientName,
        phoneNumberId: phone.id,
        normalizedPhone: phone.normalizedPhone,
        phoneLast4: phone.phoneLast4,
      });
    }
  }

  const candidates = rankDialCandidates(eligible);
  const selectedKeys = new Set(
    candidates.map((candidate) => candidate.stableKey),
  );
  for (const candidate of eligible) {
    if (selectedKeys.has(candidate.stableKey)) continue;
    rejected.push({
      salesLeadId: candidate.salesLeadId,
      clientId: candidate.clientId,
      companyKey: candidate.companyKey,
      phoneNumberId: candidate.phoneNumberId,
      phoneKey: candidate.phoneKey,
      phoneLast4: candidate.phoneLast4,
      reasons: [
        {
          code: "LOWER_RANKED_WITHIN_COMPANY",
          scope: "COMPANY",
        },
      ],
    });
  }

  rejected.sort((left, right) => {
    const company = left.companyKey.localeCompare(right.companyKey);
    if (company !== 0) return company;
    return (left.phoneKey ?? "").localeCompare(
      right.phoneKey ?? "",
    );
  });

  return {
    evaluatedAt: input.now,
    candidates,
    rejected,
  };
}

const leadSelect = {
  id: true,
  clientId: true,
  client: {
    select: {
      id: true,
      name: true,
      type: true,
      dialPhoneNumbers: {
        orderBy: { id: "asc" },
        select: {
          id: true,
          phoneKey: true,
          normalizedPhone: true,
          phoneLast4: true,
          phoneType: true,
          role: true,
          sourceConfidence: true,
          isPrimary: true,
          autoDialAllowed: true,
          active: true,
          lastConnectedAt: true,
        },
      },
    },
  },
} satisfies Prisma.SalesLeadSelect;

type LeadRow = Prisma.SalesLeadGetPayload<{
  select: typeof leadSelect;
}>;

export async function queryDialCandidates(
  db: DialerDatabase,
  input: { now?: Date } = {},
): Promise<DialCandidateQuerySnapshot> {
  const now = input.now ?? new Date();
  const settings = await loadDialPolicySettings(db);
  const capCooldownMs =
    settings.rateLimitCooldownDays * 86_400_000;
  const phoneHistoryStart = new Date(
    now.getTime() - capCooldownMs - 72 * 3_600_000,
  );
  const companyHistoryStart = new Date(
    now.getTime() - capCooldownMs - 24 * 3_600_000,
  );
  const rows = await db.salesLead.findMany({
    where: {
      poolStatus: "POOL",
      closedAt: null,
      client: { deletedAt: null },
    },
    orderBy: [
      { poolEnteredAt: "asc" },
      { id: "asc" },
    ],
    select: leadSelect,
  });

  const leadByClient = new Map<string, LeadRow>();
  for (const row of rows) {
    if (!leadByClient.has(row.clientId)) {
      leadByClient.set(row.clientId, row);
    }
  }
  const leads = [...leadByClient.values()];
  const companyKeys = [
    ...new Set(
      leads.map((lead) =>
        companyKeyFromClientId(lead.clientId),
      ),
    ),
  ];
  const phoneKeys = [
    ...new Set(
      leads.flatMap((lead) =>
        lead.client.dialPhoneNumbers.map(
          (phone) => phone.phoneKey,
        ),
      ),
    ),
  ];

  const [blockRows, attemptRows, leaseRows, conflicts] =
    await Promise.all([
      companyKeys.length === 0 && phoneKeys.length === 0
        ? []
        : db.crmDialBlock.findMany({
            where: {
              clearedAt: null,
              effectiveFrom: { lte: now },
              OR: [
                ...(companyKeys.length > 0
                  ? [
                      {
                        scope: "COMPANY" as const,
                        scopeKey: { in: companyKeys },
                      },
                    ]
                  : []),
                ...(phoneKeys.length > 0
                  ? [
                      {
                        scope: "PHONE" as const,
                        scopeKey: { in: phoneKeys },
                      },
                    ]
                  : []),
              ],
            },
            select: {
              scope: true,
              scopeKey: true,
              type: true,
              reason: true,
              effectiveFrom: true,
              expiresAt: true,
              clearedAt: true,
            },
          }),
      companyKeys.length === 0 && phoneKeys.length === 0
        ? []
        : db.crmDialAttempt.findMany({
            where: {
              OR: [
                {
                  phoneKey: { in: phoneKeys },
                  OR: [
                    { technicalResult: "CONNECTED" },
                    {
                      startedAt: {
                        gte: phoneHistoryStart,
                      },
                    },
                    {
                      createdAt: {
                        gte: phoneHistoryStart,
                      },
                    },
                  ],
                },
                {
                  companyKey: { in: companyKeys },
                  OR: [
                    {
                      startedAt: {
                        gte: companyHistoryStart,
                      },
                    },
                    {
                      createdAt: {
                        gte: companyHistoryStart,
                      },
                    },
                    {
                      endedAt: {
                        gt: new Date(
                          now.getTime() - 24 * 3_600_000,
                        ),
                      },
                    },
                  ],
                },
              ],
            },
            orderBy: [
              { startedAt: "asc" },
              { createdAt: "asc" },
              { id: "asc" },
            ],
            select: {
              companyKey: true,
              phoneKey: true,
              technicalResult: true,
              startedAt: true,
              endedAt: true,
              createdAt: true,
            },
          }),
      companyKeys.length === 0
        ? []
        : db.crmCompanyLease.findMany({
            where: {
              companyKey: { in: companyKeys },
              expiresAt: { gt: now },
            },
            select: {
              companyKey: true,
              expiresAt: true,
            },
          }),
      Promise.all(
        leads.map(async (lead) => ({
          clientId: lead.clientId,
          conflict: await hasFuzzyCompanyDialConflict(
            lead.clientId,
            db,
          ),
        })),
      ),
    ]);

  const conflictByClient = new Map(
    conflicts.map((row) => [row.clientId, row.conflict]),
  );
  const source: DialCandidateSource = {
    leads: leads.map((lead) => ({
      salesLeadId: lead.id,
      clientId: lead.clientId,
      clientName: lead.client.name,
      clientType: lead.client.type,
      companyKey: companyKeyFromClientId(lead.clientId),
      fuzzyCompanyConflict:
        conflictByClient.get(lead.clientId) ?? false,
      phoneNumbers: lead.client.dialPhoneNumbers,
    })),
    blocks: blockRows,
    attempts: attemptRows.map((attempt) => ({
      companyKey: attempt.companyKey,
      phoneKey: attempt.phoneKey,
      technicalResult: attempt.technicalResult,
      occurredAt: attempt.startedAt ?? attempt.createdAt,
      endedAt: attempt.endedAt,
    })),
    leases: leaseRows,
  };

  return buildDialCandidateSnapshot({
    now,
    settings,
    source,
  });
}
