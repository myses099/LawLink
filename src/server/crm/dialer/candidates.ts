import { Prisma } from "@prisma/client";
import type {
  CrmPhoneRole,
  CrmPhoneType,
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
import {
  findFuzzyCompanyDialConflictClientIds,
  type FuzzyCompanyConflictSource,
} from "./company-conflicts";
import type { DialerDatabase } from "./database";
import { loadDialPolicySettings } from "./policy";

export const DEFAULT_DIAL_CANDIDATE_BATCH_SIZE = 200;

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
  clientType?: FuzzyCompanyConflictSource["type"];
  clientIdNumberBlind?: string | null;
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
  nextCursor: string | null;
};

type DialCandidateCursor = {
  version: 1;
  roleSort: number;
  confidenceSort: number;
  primarySort: number;
  successSort: string;
  companyKey: string;
  phoneId: string;
};

export function encodeDialCandidateCursor(
  input: Omit<DialCandidateCursor, "version">,
) {
  return Buffer.from(
    JSON.stringify({ version: 1, ...input }),
    "utf8",
  ).toString("base64url");
}

export function decodeDialCandidateCursor(
  value: string,
): DialCandidateCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(value, "base64url").toString("utf8"),
    );
  } catch {
    throw new Error("外呼候选游标无效");
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    !("roleSort" in parsed) ||
    typeof parsed.roleSort !== "number" ||
    !("confidenceSort" in parsed) ||
    typeof parsed.confidenceSort !== "number" ||
    !("primarySort" in parsed) ||
    typeof parsed.primarySort !== "number" ||
    !("successSort" in parsed) ||
    typeof parsed.successSort !== "string" ||
    !/^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)?$/.test(
      parsed.successSort,
    ) ||
    !("companyKey" in parsed) ||
    typeof parsed.companyKey !== "string" ||
    !("phoneId" in parsed) ||
    typeof parsed.phoneId !== "string"
  ) {
    throw new Error("外呼候选游标无效");
  }
  return parsed as DialCandidateCursor;
}

export type DialCandidateEvidenceIndex = {
  blocksByCompanyKey: ReadonlyMap<string, DialBlockSnapshot[]>;
  blocksByPhoneKey: ReadonlyMap<string, DialBlockSnapshot[]>;
  attemptsByCompanyKey: ReadonlyMap<string, DialAttemptSnapshot[]>;
  attemptsByPhoneKey: ReadonlyMap<string, DialAttemptSnapshot[]>;
  leasesByCompanyKey: ReadonlyMap<string, DialLeaseSnapshot>;
};

function appendToMap<T>(
  map: Map<string, T[]>,
  key: string,
  value: T,
) {
  const rows = map.get(key);
  if (rows) {
    rows.push(value);
  } else {
    map.set(key, [value]);
  }
}

export function indexDialCandidateEvidence(
  source: DialCandidateSource,
): DialCandidateEvidenceIndex {
  const blocksByCompanyKey = new Map<string, DialBlockSnapshot[]>();
  const blocksByPhoneKey = new Map<string, DialBlockSnapshot[]>();
  const attemptsByCompanyKey = new Map<string, DialAttemptSnapshot[]>();
  const attemptsByPhoneKey = new Map<string, DialAttemptSnapshot[]>();
  const leasesByCompanyKey = new Map<string, DialLeaseSnapshot>();

  for (const block of source.blocks) {
    appendToMap(
      block.scope === "COMPANY"
        ? blocksByCompanyKey
        : blocksByPhoneKey,
      block.scopeKey,
      block,
    );
  }
  for (const attempt of source.attempts) {
    appendToMap(
      attemptsByCompanyKey,
      attempt.companyKey,
      attempt,
    );
    appendToMap(attemptsByPhoneKey, attempt.phoneKey, attempt);
  }
  for (const lease of source.leases) {
    leasesByCompanyKey.set(lease.companyKey, lease);
  }

  return {
    blocksByCompanyKey,
    blocksByPhoneKey,
    attemptsByCompanyKey,
    attemptsByPhoneKey,
    leasesByCompanyKey,
  };
}

function uniqueAttempts(
  companyAttempts: DialAttemptSnapshot[],
  phoneAttempts: DialAttemptSnapshot[],
) {
  return [...new Set([...companyAttempts, ...phoneAttempts])];
}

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
  const evidence = indexDialCandidateEvidence(input.source);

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
        blocks: [
          ...(evidence.blocksByCompanyKey.get(lead.companyKey) ??
            []),
          ...(evidence.blocksByPhoneKey.get(phone.phoneKey) ?? []),
        ],
        attempts: uniqueAttempts(
          evidence.attemptsByCompanyKey.get(lead.companyKey) ?? [],
          evidence.attemptsByPhoneKey.get(phone.phoneKey) ?? [],
        ),
        activeLease:
          evidence.leasesByCompanyKey.get(lead.companyKey) ?? null,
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
    nextCursor: null,
  };
}

type DialCandidatePageRow = {
  phoneId: string;
  clientId: string;
  clientName: string;
  clientType: FuzzyCompanyConflictSource["type"];
  clientIdNumberBlind: string | null;
  salesLeadId: string;
  companyKey: string;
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
  roleSort: number;
  primarySort: number;
  successSort: string;
};

function cursorForPageRow(
  row: DialCandidatePageRow,
): Omit<DialCandidateCursor, "version"> {
  return {
    roleSort: row.roleSort,
    confidenceSort: row.sourceConfidence,
    primarySort: row.primarySort,
    successSort: row.successSort,
    companyKey: row.companyKey,
    phoneId: row.phoneId,
  };
}

function candidateCursorPredicate(cursor: DialCandidateCursor) {
  return Prisma.sql`
    AND (
      "roleSort" < ${cursor.roleSort}
      OR (
        "roleSort" = ${cursor.roleSort}
        AND (
          "sourceConfidence" < ${cursor.confidenceSort}
          OR (
            "sourceConfidence" = ${cursor.confidenceSort}
            AND (
              "primarySort" < ${cursor.primarySort}
              OR (
                "primarySort" = ${cursor.primarySort}
                AND (
                  "successSort" < ${cursor.successSort}
                  OR (
                    "successSort" = ${cursor.successSort}
                    AND (
                      "companyKey" > ${cursor.companyKey}
                      OR (
                        "companyKey" = ${cursor.companyKey}
                        AND "phoneId" > ${cursor.phoneId}
                      )
                    )
                  )
                )
              )
            )
          )
        )
      )
    )
  `;
}

export async function evaluateDialCandidateLeads(
  db: DialerDatabase,
  input: {
    now: Date;
    leads: DialCandidateLeadRecord[];
  },
): Promise<DialCandidateQuerySnapshot> {
  const settings = await loadDialPolicySettings(db);
  const capCooldownMs =
    settings.rateLimitCooldownDays * 86_400_000;
  const phoneHistoryStart = new Date(
    input.now.getTime() - capCooldownMs - 72 * 3_600_000,
  );
  const companyHistoryStart = new Date(
    input.now.getTime() - capCooldownMs - 24 * 3_600_000,
  );
  const companyKeys = [
    ...new Set(input.leads.map((lead) => lead.companyKey)),
  ];
  const phoneKeys = [
    ...new Set(
      input.leads.flatMap((lead) =>
        lead.phoneNumbers.map((phone) => phone.phoneKey),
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
              effectiveFrom: { lte: input.now },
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
                          input.now.getTime() - 24 * 3_600_000,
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
              expiresAt: { gt: input.now },
            },
            select: {
              companyKey: true,
              expiresAt: true,
            },
          }),
      findFuzzyCompanyDialConflictClientIds(
        input.leads.map((lead) => ({
          id: lead.clientId,
          name: lead.clientName,
          type: lead.clientType ?? "COMPANY",
          idNumberBlind: lead.clientIdNumberBlind ?? null,
          deletedAt: null,
        })),
        db,
      ),
    ]);

  return buildDialCandidateSnapshot({
    now: input.now,
    settings,
    source: {
      leads: input.leads.map((lead) => ({
        ...lead,
        fuzzyCompanyConflict: conflicts.has(lead.clientId),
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
    },
  });
}

export async function queryDialCandidates(
  db: DialerDatabase,
  input: {
    now?: Date;
    leadLimit?: number;
    cursor?: string | null;
  } = {},
): Promise<DialCandidateQuerySnapshot> {
  const now = input.now ?? new Date();
  const leadLimit =
    input.leadLimit === undefined
      ? DEFAULT_DIAL_CANDIDATE_BATCH_SIZE
      : input.leadLimit;
  if (
    !Number.isSafeInteger(leadLimit) ||
    leadLimit < 1 ||
    leadLimit > 500
  ) {
    throw new Error("外呼候选批量必须介于 1 到 500");
  }
  const cursor = input.cursor
    ? decodeDialCandidateCursor(input.cursor)
    : null;
  const settings = await loadDialPolicySettings(db);
  const capCooldownMs =
    settings.rateLimitCooldownDays * 86_400_000;
  const phoneHistoryStart = new Date(
    now.getTime() - capCooldownMs - 72 * 3_600_000,
  );
  const companyHistoryStart = new Date(
    now.getTime() - capCooldownMs - 24 * 3_600_000,
  );
  const rows = await db.$queryRaw<DialCandidatePageRow[]>(
    Prisma.sql`
      WITH "orderedCandidates" AS (
        SELECT
          phone."id" AS "phoneId",
          phone."clientId" AS "clientId",
          client."name" AS "clientName",
          client."type" AS "clientType",
          client."idNumberBlind" AS "clientIdNumberBlind",
          poolLead."id" AS "salesLeadId",
          phone."companyKey" AS "companyKey",
          phone."phoneKey" AS "phoneKey",
          phone."normalizedPhone" AS "normalizedPhone",
          phone."phoneLast4" AS "phoneLast4",
          phone."phoneType" AS "phoneType",
          phone."role" AS "role",
          phone."sourceConfidence" AS "sourceConfidence",
          phone."isPrimary" AS "isPrimary",
          phone."autoDialAllowed" AS "autoDialAllowed",
          phone."active" AS "active",
          phone."lastConnectedAt" AS "lastConnectedAt",
          CASE phone."role"
            WHEN 'DECISION_MAKER' THEN 4
            WHEN 'CONTACT' THEN 3
            WHEN 'SWITCHBOARD' THEN 2
            ELSE 1
          END AS "roleSort",
          CASE WHEN phone."isPrimary" THEN 1 ELSE 0 END
            AS "primarySort",
          COALESCE(
            to_char(
              phone."lastConnectedAt",
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            ),
            ''
          ) AS "successSort"
        FROM "CrmPhoneNumber" AS phone
        INNER JOIN "Client" AS client
          ON client."id" = phone."clientId"
        INNER JOIN LATERAL (
          SELECT lead."id"
          FROM "SalesLead" AS lead
          WHERE
            lead."clientId" = phone."clientId"
            AND lead."poolStatus" = 'POOL'
            AND lead."closedAt" IS NULL
          ORDER BY
            lead."poolEnteredAt" ASC NULLS LAST,
            lead."id" ASC
          LIMIT 1
        ) AS poolLead ON TRUE
        WHERE client."deletedAt" IS NULL
      )
      SELECT *
      FROM "orderedCandidates"
      WHERE TRUE
      ${
        cursor
          ? candidateCursorPredicate(cursor)
          : Prisma.empty
      }
      ORDER BY
        "roleSort" DESC,
        "sourceConfidence" DESC,
        "primarySort" DESC,
        "successSort" DESC,
        "companyKey" ASC,
        "phoneId" ASC
      LIMIT ${leadLimit}
    `,
  );

  const leadByClient = new Map<
    string,
    DialCandidateLeadRecord
  >();
  for (const row of rows) {
    let lead = leadByClient.get(row.clientId);
    if (!lead) {
      lead = {
        salesLeadId: row.salesLeadId,
        clientId: row.clientId,
        clientName: row.clientName,
        companyKey: row.companyKey,
        fuzzyCompanyConflict: false,
        phoneNumbers: [],
      };
      leadByClient.set(row.clientId, lead);
    }
    lead.phoneNumbers.push({
      id: row.phoneId,
      phoneKey: row.phoneKey,
      normalizedPhone: row.normalizedPhone,
      phoneLast4: row.phoneLast4,
      phoneType: row.phoneType,
      role: row.role,
      sourceConfidence: row.sourceConfidence,
      isPrimary: row.isPrimary,
      autoDialAllowed: row.autoDialAllowed,
      active: row.active,
      lastConnectedAt: row.lastConnectedAt,
    });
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
        lead.phoneNumbers.map(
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
      findFuzzyCompanyDialConflictClientIds(
        [
          ...new Map(
            rows.map((row) => [
              row.clientId,
              {
                id: row.clientId,
                name: row.clientName,
                type: row.clientType,
                idNumberBlind: row.clientIdNumberBlind,
                deletedAt: null,
              } satisfies FuzzyCompanyConflictSource,
            ]),
          ).values(),
        ],
        db,
      ),
    ]);

  const source: DialCandidateSource = {
    leads: leads.map((lead) => ({
      ...lead,
      fuzzyCompanyConflict: conflicts.has(lead.clientId),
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

  const snapshot = buildDialCandidateSnapshot({
    now,
    settings,
    source,
  });
  const lastRow = rows.at(-1);
  const selectedCandidate = snapshot.candidates[0];
  const selectedRow = selectedCandidate
    ? rows.find(
        (row) =>
          row.phoneId === selectedCandidate.phoneNumberId,
      )
    : undefined;
  const needsNextPage =
    selectedRow !== undefined || rows.length === leadLimit;
  const cursorRow = selectedRow ?? lastRow;
  return {
    ...snapshot,
    nextCursor:
      needsNextPage && cursorRow
        ? encodeDialCandidateCursor(cursorForPageRow(cursorRow))
        : null,
  };
}
