import { Prisma } from "@prisma/client";
import type {
  CrmPhoneRole,
  CrmPhoneType,
} from "@prisma/client";
import type { FuzzyCompanyConflictSource } from "./company-conflicts";
import {
  evaluateDialCandidateLeads,
  type DialCandidateLeadRecord,
  type RankedDialCandidate,
} from "./candidates";
import type { DialerDatabase } from "./database";

export const DEFAULT_DIAL_SWEEP_COMPANY_BATCH_SIZE = 200;

export type DialSweepState = {
  roundNumber: number;
  cursorSortKey: string | null;
  cursorClientId: string | null;
};

export type DialSweepCursor = {
  sortKey: string;
  clientId: string;
};

export type DialSweepPage = {
  candidate: RankedDialCandidate | null;
  processedCompanyCount: number;
  nextCursor: DialSweepCursor | null;
  hasRows: boolean;
  exhausted: boolean;
};

type DialSweepCompanyRow = {
  salesLeadId: string;
  clientId: string;
  clientName: string;
  clientType: FuzzyCompanyConflictSource["type"];
  clientIdNumberBlind: string | null;
  companyKey: string;
  sortKey: string;
};

type DialSweepPhoneRow = {
  id: string;
  clientId: string;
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

function sweepCursorPredicate(cursor: DialSweepState) {
  if (!cursor.cursorSortKey || !cursor.cursorClientId) {
    return Prisma.empty;
  }
  return Prisma.sql`
    AND (
      to_char(
        COALESCE(lead."poolEnteredAt", lead."createdAt"),
        'YYYY-MM-DD"T"HH24:MI:SS.MS'
      ) > ${cursor.cursorSortKey}
      OR (
        to_char(
          COALESCE(lead."poolEnteredAt", lead."createdAt"),
          'YYYY-MM-DD"T"HH24:MI:SS.MS'
        ) = ${cursor.cursorSortKey}
        AND lead."clientId" > ${cursor.cursorClientId}
      )
    )
  `;
}

export async function queryDialSweepPage(
  db: DialerDatabase,
  input: {
    now: Date;
    state: DialSweepState;
    companyLimit?: number;
  },
): Promise<DialSweepPage> {
  const companyLimit =
    input.companyLimit === undefined
      ? DEFAULT_DIAL_SWEEP_COMPANY_BATCH_SIZE
      : input.companyLimit;
  if (
    !Number.isSafeInteger(companyLimit) ||
    companyLimit < 1 ||
    companyLimit > 500
  ) {
    throw new Error("外呼企业轮次批量必须介于 1 到 500");
  }

  const companies = await db.$queryRaw<DialSweepCompanyRow[]>(
    Prisma.sql`
      SELECT
        lead."id" AS "salesLeadId",
        lead."clientId" AS "clientId",
        client."name" AS "clientName",
        client."type" AS "clientType",
        client."idNumberBlind" AS "clientIdNumberBlind",
        company_phone."companyKey" AS "companyKey",
        to_char(
          COALESCE(lead."poolEnteredAt", lead."createdAt"),
          'YYYY-MM-DD"T"HH24:MI:SS.MS'
        ) AS "sortKey"
      FROM "SalesLead" AS lead
      INNER JOIN "Client" AS client
        ON client."id" = lead."clientId"
      INNER JOIN LATERAL (
        SELECT phone."companyKey"
        FROM "CrmPhoneNumber" AS phone
        WHERE phone."clientId" = lead."clientId"
        ORDER BY phone."id" ASC
        LIMIT 1
      ) AS company_phone ON TRUE
      WHERE
        lead."poolStatus" = 'POOL'
        AND lead."ownerId" IS NULL
        AND lead."closedAt" IS NULL
        AND client."deletedAt" IS NULL
        ${sweepCursorPredicate(input.state)}
      ORDER BY
        to_char(
          COALESCE(lead."poolEnteredAt", lead."createdAt"),
          'YYYY-MM-DD"T"HH24:MI:SS.MS'
        ) ASC,
        lead."clientId" ASC
      LIMIT ${companyLimit}
    `,
  );
  if (companies.length === 0) {
    return {
      candidate: null,
      processedCompanyCount: 0,
      nextCursor: null,
      hasRows: false,
      exhausted: true,
    };
  }

  const clientIds = companies.map((company) => company.clientId);
  const phoneRows = await db.crmPhoneNumber.findMany({
    where: { clientId: { in: clientIds } },
    orderBy: [{ id: "asc" }],
    select: {
      id: true,
      clientId: true,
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
  });
  const phonesByClient = new Map<string, DialSweepPhoneRow[]>();
  for (const phone of phoneRows) {
    const phones = phonesByClient.get(phone.clientId);
    if (phones) {
      phones.push(phone);
    } else {
      phonesByClient.set(phone.clientId, [phone]);
    }
  }

  const leads: DialCandidateLeadRecord[] = companies.map((company) => ({
    salesLeadId: company.salesLeadId,
    clientId: company.clientId,
    clientName: company.clientName,
    clientType: company.clientType,
    clientIdNumberBlind: company.clientIdNumberBlind,
    companyKey: company.companyKey,
    fuzzyCompanyConflict: false,
    phoneNumbers: phonesByClient.get(company.clientId) ?? [],
  }));
  const snapshot = await evaluateDialCandidateLeads(db, {
    now: input.now,
    leads,
  });
  const companyOrder = new Map(
    companies.map((company, index) => [company.clientId, index]),
  );
  const candidate =
    [...snapshot.candidates].sort(
      (left, right) =>
        (companyOrder.get(left.clientId) ?? Number.MAX_SAFE_INTEGER) -
        (companyOrder.get(right.clientId) ?? Number.MAX_SAFE_INTEGER),
    )[0] ?? null;
  const cursorCompany =
    candidate === null
      ? companies.at(-1)
      : companies.find((company) => company.clientId === candidate.clientId);

  return {
    candidate,
    processedCompanyCount: companies.length,
    nextCursor: cursorCompany
      ? {
          sortKey: cursorCompany.sortKey,
          clientId: cursorCompany.clientId,
        }
      : null,
    hasRows: true,
    exhausted: false,
  };
}

export async function updateDialSweepCursor(
  db: DialerDatabase,
  cursor: DialSweepCursor | null,
) {
  await db.crmDialSettings.update({
    where: { id: "default" },
    data: {
      sweepCursorSortKey: cursor?.sortKey ?? null,
      sweepCursorClientId: cursor?.clientId ?? null,
    },
  });
}

export async function advanceDialSweepRound(
  db: DialerDatabase,
  now: Date,
) {
  await db.crmDialSettings.update({
    where: { id: "default" },
    data: {
      sweepRoundNumber: { increment: 1 },
      sweepRoundStartedAt: now,
      sweepCursorSortKey: null,
      sweepCursorClientId: null,
    },
  });
}
