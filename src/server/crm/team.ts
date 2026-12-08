import {
  Prisma,
  type SalesLeadFollowUpType,
} from "@prisma/client";
import { canReceiveAssignedCrmFollowUpReminder } from "@/lib/crm/access";
import { shanghaiDayBounds } from "@/lib/crm/display";
import { crmFollowUpReminderDayWindow } from "@/lib/crm/follow-up-reminder-policy";
import { prisma } from "@/lib/prisma";
import {
  crmScopeFor,
  type RoleUser,
} from "@/lib/roles/catalog";
import { resolveRoleUser } from "@/lib/roles/service";
import { requireCrmManagementSession } from "./management";
import {
  listCrmOwnerOptions,
  type CrmOwnerOption,
} from "./owners";

const DAY_MS = 86_400_000;
export const CRM_TEAM_WARNING_PER_OWNER_STAGE_LIMIT = 20;
export const CRM_TEAM_LEAD_RISK_LIMIT = 100;
export const CRM_TEAM_EXCEPTION_LIMIT = 200;
const CRM_TEAM_EXCEPTION_PAGE_SIZE = 200;
const CRM_TEAM_EXCEPTION_SCAN_LIMIT = 2_000;

export const CRM_TEAM_WARNING_FILTERS = [
  "ALL",
  "OVERDUE",
  "TODAY",
  "UPCOMING",
] as const;

export type CrmTeamWarningFilter =
  (typeof CRM_TEAM_WARNING_FILTERS)[number];
export type CrmTeamWarningKind = Exclude<CrmTeamWarningFilter, "ALL">;
export type CrmTeamIntentLevel = "A" | "B" | "C" | "D";
export type CrmTeamLeadRiskKind = "STALE" | "POOL_WARNING";
export type CrmTeamExceptionReason =
  | "ASSIGNEE_INACTIVE"
  | "MISSING_CRM_READ_WRITE"
  | "OWNER_MISMATCH";

export type CrmTeamMemberMetrics = {
  ownerId: string;
  ownerName: string;
  activeLeadCount: number;
  intentCounts: Record<CrmTeamIntentLevel, number>;
  dueTodayCount: number;
  overdueCount: number;
  communicationCount: number;
  visitBookedCount: number;
  staleLeadCount: number;
  poolWarningLeadCount: number;
};

export type CrmTeamSummary = {
  memberCount: number;
  activeLeadCount: number;
  intentCounts: Record<CrmTeamIntentLevel, number>;
  dueTodayCount: number;
  overdueCount: number;
  communicationCount: number;
  visitBookedCount: number;
  staleLeadCount: number;
  poolWarningLeadCount: number;
};

export type CrmTeamWarning = {
  id: string;
  kind: CrmTeamWarningKind;
  leadId: string;
  clientName: string;
  ownerId: string;
  ownerName: string;
  intentLevel: CrmTeamIntentLevel | null;
  followUpType: SalesLeadFollowUpType;
  followUpTitle: string;
  dueAt: string;
};

export type CrmTeamWarningGroup = {
  total: number;
  returned: number;
  truncated: boolean;
};

export type CrmTeamWarningGroups = Record<
  CrmTeamWarningKind,
  CrmTeamWarningGroup
>;

export type CrmTeamLeadRisk = {
  kind: CrmTeamLeadRiskKind;
  leadId: string;
  clientName: string;
  ownerId: string;
  ownerName: string;
  intentLevel: CrmTeamIntentLevel | null;
  lastEffectiveFollowUpAt: string | null;
  nextFollowUpAt: string | null;
  ownerAssignedAt: string | null;
};

export type CrmTeamLeadRiskGroups = Record<
  CrmTeamLeadRiskKind,
  CrmTeamWarningGroup
>;

export type CrmTeamExceptionItem = {
  leadId: string;
  clientName: string | null;
  assigneeId: string;
  assigneeName: string;
  ownerId: string | null;
  ownerName: string | null;
  dueAt: string;
  reason: CrmTeamExceptionReason;
};

export type CrmTeamExceptions = {
  items: CrmTeamExceptionItem[];
  total: number;
  returned: number;
  truncated: boolean;
};

export type CrmTeamDashboard = {
  members: CrmTeamMemberMetrics[];
  leadRisks: CrmTeamLeadRisk[];
  leadRiskGroups: CrmTeamLeadRiskGroups;
  exceptions: CrmTeamExceptions;
  warnings: CrmTeamWarning[];
  warningGroups: CrmTeamWarningGroups;
  summary: CrmTeamSummary;
  filters: {
    ownerId: string | null;
    warning: CrmTeamWarningFilter;
  };
  filterOptions: {
    owners: CrmOwnerOption[];
  };
};

type TeamFollowUpMetricRow = {
  ownerId: string;
  overdueCount: number;
  dueTodayCount: number;
};

type TeamLeadRiskMetricRow = {
  ownerId: string;
  riskKind: CrmTeamLeadRiskKind;
  count: number;
};

type TeamLeadRiskRow = {
  kind: CrmTeamLeadRiskKind;
  leadId: string;
  clientName: string;
  ownerId: string;
  ownerName: string;
  intentLevel: CrmTeamIntentLevel | null;
  lastEffectiveFollowUpAt: Date | null;
  nextFollowUpAt: Date | null;
  ownerAssignedAt: Date | null;
  riskAt: Date | null;
  kindTotal: number;
};

type TeamExceptionCandidateRow = {
  id: string;
  salesLeadId: string;
  assigneeId: string;
  dueAt: Date;
  assignee: {
    id: string;
    name: string;
    active: boolean;
    role: string;
  };
  salesLead: {
    ownerId: string | null;
    owner: { name: string } | null;
    client: { name: string };
  };
};

type TeamFollowUpWarningRow = {
  id: string;
  ownerId: string;
  ownerName: string;
  followUpType: SalesLeadFollowUpType;
  followUpTitle: string;
  dueAt: Date;
  leadId: string;
  intentLevel: CrmTeamIntentLevel | null;
  clientName: string;
  stage: CrmTeamWarningKind;
  stageTotal: number;
};

export function normalizeCrmTeamWarning(
  warning: string | null | undefined,
): CrmTeamWarningFilter {
  return CRM_TEAM_WARNING_FILTERS.includes(
    warning as CrmTeamWarningFilter,
  )
    ? (warning as CrmTeamWarningFilter)
    : "ALL";
}

function emptyIntentCounts(): Record<CrmTeamIntentLevel, number> {
  return { A: 0, B: 0, C: 0, D: 0 };
}

function emptyMember(owner: CrmOwnerOption): CrmTeamMemberMetrics {
  return {
    ownerId: owner.id,
    ownerName: owner.name,
    activeLeadCount: 0,
    intentCounts: emptyIntentCounts(),
    dueTodayCount: 0,
    overdueCount: 0,
    communicationCount: 0,
    visitBookedCount: 0,
    staleLeadCount: 0,
    poolWarningLeadCount: 0,
  };
}

function emptyWarningGroups(): CrmTeamWarningGroups {
  return {
    OVERDUE: { total: 0, returned: 0, truncated: false },
    TODAY: { total: 0, returned: 0, truncated: false },
    UPCOMING: { total: 0, returned: 0, truncated: false },
  };
}

function emptyLeadRiskGroups(): CrmTeamLeadRiskGroups {
  return {
    STALE: { total: 0, returned: 0, truncated: false },
    POOL_WARNING: { total: 0, returned: 0, truncated: false },
  };
}

function warningFilterSql(warning: CrmTeamWarningFilter) {
  return warning === "ALL"
    ? Prisma.empty
    : Prisma.sql`AND ranked."stage" = ${warning}`;
}

function leadRiskMetricsSql(
  ownerIdsSql: Prisma.Sql,
  staleCutoff: Date,
) {
  return Prisma.sql`
    SELECT
      risk."ownerId" AS "ownerId",
      risk."riskKind" AS "riskKind",
      COUNT(*)::int AS "count"
    FROM (
      SELECT
        lead."ownerId" AS "ownerId",
        'STALE' AS "riskKind"
      FROM "SalesLead" AS lead
      WHERE lead."ownerId" IN (${ownerIdsSql})
        AND lead."closedAt" IS NULL
        AND lead."poolStatus" IN ('OWNED', 'WARNING')
        AND (
          (
            lead."lastEffectiveFollowUpAt" IS NOT NULL
            AND lead."lastEffectiveFollowUpAt" < ${staleCutoff}
          )
          OR (
            lead."lastEffectiveFollowUpAt" IS NULL
            AND lead."ownerAssignedAt" IS NOT NULL
            AND lead."ownerAssignedAt" < ${staleCutoff}
          )
        )

      UNION ALL

      SELECT
        lead."ownerId" AS "ownerId",
        'POOL_WARNING' AS "riskKind"
      FROM "SalesLead" AS lead
      WHERE lead."ownerId" IN (${ownerIdsSql})
        AND lead."closedAt" IS NULL
        AND lead."poolStatus" = 'WARNING'
    ) AS risk
    GROUP BY risk."ownerId", risk."riskKind"
  `;
}

function leadRiskDetailsSql(
  ownerIdsSql: Prisma.Sql,
  staleCutoff: Date,
) {
  return Prisma.sql`
    WITH risk AS (
      SELECT
        'STALE' AS "riskKind",
        lead."id" AS "leadId",
        client."name" AS "clientName",
        lead."ownerId" AS "ownerId",
        owner."name" AS "ownerName",
        lead."intentLevel" AS "intentLevel",
        lead."lastEffectiveFollowUpAt" AS "lastEffectiveFollowUpAt",
        lead."nextFollowUpAt" AS "nextFollowUpAt",
        lead."ownerAssignedAt" AS "ownerAssignedAt",
        COALESCE(
          lead."lastEffectiveFollowUpAt",
          lead."ownerAssignedAt",
          lead."updatedAt"
        ) AS "riskAt"
      FROM "SalesLead" AS lead
      INNER JOIN "Client" AS client
        ON client."id" = lead."clientId"
      INNER JOIN "User" AS owner
        ON owner."id" = lead."ownerId"
      WHERE lead."ownerId" IN (${ownerIdsSql})
        AND lead."closedAt" IS NULL
        AND lead."poolStatus" IN ('OWNED', 'WARNING')
        AND (
          (
            lead."lastEffectiveFollowUpAt" IS NOT NULL
            AND lead."lastEffectiveFollowUpAt" < ${staleCutoff}
          )
          OR (
            lead."lastEffectiveFollowUpAt" IS NULL
            AND lead."ownerAssignedAt" IS NOT NULL
            AND lead."ownerAssignedAt" < ${staleCutoff}
          )
        )

      UNION ALL

      SELECT
        'POOL_WARNING' AS "riskKind",
        lead."id" AS "leadId",
        client."name" AS "clientName",
        lead."ownerId" AS "ownerId",
        owner."name" AS "ownerName",
        lead."intentLevel" AS "intentLevel",
        lead."lastEffectiveFollowUpAt" AS "lastEffectiveFollowUpAt",
        lead."nextFollowUpAt" AS "nextFollowUpAt",
        lead."ownerAssignedAt" AS "ownerAssignedAt",
        COALESCE(
          lead."nextFollowUpAt",
          lead."ownerAssignedAt",
          lead."updatedAt"
        ) AS "riskAt"
      FROM "SalesLead" AS lead
      INNER JOIN "Client" AS client
        ON client."id" = lead."clientId"
      INNER JOIN "User" AS owner
        ON owner."id" = lead."ownerId"
      WHERE lead."ownerId" IN (${ownerIdsSql})
        AND lead."closedAt" IS NULL
        AND lead."poolStatus" = 'WARNING'
    ),
    ranked AS (
      SELECT
        risk.*,
        ROW_NUMBER() OVER (
          PARTITION BY risk."riskKind"
          ORDER BY risk."riskAt" ASC, risk."leadId" ASC
        )::int AS "rowNumber",
        COUNT(*) OVER (
          PARTITION BY risk."riskKind"
        )::int AS "kindTotal"
      FROM risk
    )
    SELECT
      ranked."riskKind" AS "kind",
      ranked."leadId" AS "leadId",
      ranked."clientName" AS "clientName",
      ranked."ownerId" AS "ownerId",
      ranked."ownerName" AS "ownerName",
      ranked."intentLevel" AS "intentLevel",
      ranked."lastEffectiveFollowUpAt" AS "lastEffectiveFollowUpAt",
      ranked."nextFollowUpAt" AS "nextFollowUpAt",
      ranked."ownerAssignedAt" AS "ownerAssignedAt",
      ranked."riskAt" AS "riskAt",
      ranked."kindTotal" AS "kindTotal"
    FROM ranked
    WHERE ranked."rowNumber" <= ${CRM_TEAM_LEAD_RISK_LIMIT}
    ORDER BY
      CASE
        WHEN ranked."riskKind" = 'STALE' THEN 0
        ELSE 1
      END ASC,
      ranked."riskAt" ASC,
      ranked."leadId" ASC
  `;
}

async function loadCrmTeamExceptions(input: {
  now: Date;
  ownerId: string | null;
  roleUser: RoleUser;
}): Promise<CrmTeamExceptions> {
  const { dayAfterTomorrowKey } = crmFollowUpReminderDayWindow(
    input.now,
  );
  const dueAtCutoff = new Date(
    `${dayAfterTomorrowKey}T00:00:00.000+08:00`,
  );
  const baseWhere: Prisma.ClientFollowUpWhereInput = {
    status: "PENDING",
    dueAt: { lt: dueAtCutoff },
    salesLead: {
      closedAt: null,
      poolStatus: { in: ["OWNED", "WARNING"] },
    },
    ...(input.ownerId ? { assigneeId: input.ownerId } : {}),
  };
  const rows: TeamExceptionCandidateRow[] = [];
  let cursor: { dueAt: Date; id: string } | null = null;
  let exhausted = false;

  while (rows.length < CRM_TEAM_EXCEPTION_SCAN_LIMIT) {
    const take = Math.min(
      CRM_TEAM_EXCEPTION_PAGE_SIZE,
      CRM_TEAM_EXCEPTION_SCAN_LIMIT - rows.length,
    );
    const page: TeamExceptionCandidateRow[] =
      await prisma.clientFollowUp.findMany({
      where: {
        ...baseWhere,
        ...(cursor
          ? {
              OR: [
                { dueAt: { gt: cursor.dueAt } },
                { dueAt: cursor.dueAt, id: { gt: cursor.id } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        salesLeadId: true,
        assigneeId: true,
        dueAt: true,
        assignee: {
          select: {
            id: true,
            name: true,
            active: true,
            role: true,
          },
        },
        salesLead: {
          select: {
            ownerId: true,
            owner: { select: { name: true } },
            client: { select: { name: true } },
          },
        },
      },
      orderBy: [{ dueAt: "asc" }, { id: "asc" }],
      take,
      });
    rows.push(...page);
    const last = page.at(-1);
    if (last) cursor = { dueAt: last.dueAt, id: last.id };
    if (page.length < take) {
      exhausted = true;
      break;
    }
  }

  const rolesByAssignee = new Map<
    string,
    Awaited<ReturnType<typeof resolveRoleUser>>
  >();
  const canViewClientNames =
    crmScopeFor(input.roleUser, "crm.read") === "ALL";

  const items: CrmTeamExceptionItem[] = [];
  for (const row of rows) {
    let reason: CrmTeamExceptionReason | null = null;
    if (!row.assignee.active) {
      reason = "ASSIGNEE_INACTIVE";
    } else {
      let roleUser = rolesByAssignee.get(row.assigneeId);
      if (!roleUser) {
        roleUser = await resolveRoleUser(
          row.assigneeId,
          row.assignee.role,
        );
        rolesByAssignee.set(row.assigneeId, roleUser);
      }
      if (
        !canReceiveAssignedCrmFollowUpReminder({
          active: true,
          assigneeId: row.assigneeId,
          ownerId: row.assigneeId,
          roleUser,
        })
      ) {
        reason = "MISSING_CRM_READ_WRITE";
      } else if (row.salesLead.ownerId !== row.assigneeId) {
        reason = "OWNER_MISMATCH";
      }
    }
    if (!reason) continue;
    items.push({
      leadId: row.salesLeadId,
      clientName: canViewClientNames
        ? row.salesLead.client.name
        : null,
      assigneeId: row.assigneeId,
      assigneeName: row.assignee.name,
      ownerId: row.salesLead.ownerId,
      ownerName: row.salesLead.owner?.name ?? null,
      dueAt: row.dueAt.toISOString(),
      reason,
    });
  }
  const returnedItems = items.slice(0, CRM_TEAM_EXCEPTION_LIMIT);
  const truncated =
    items.length > CRM_TEAM_EXCEPTION_LIMIT ||
    (!exhausted &&
      rows.length >= CRM_TEAM_EXCEPTION_SCAN_LIMIT);

  return {
    items: returnedItems,
    total: items.length,
    returned: returnedItems.length,
    truncated,
  };
}

export async function getCrmTeamDashboard(input: {
  from: Date | string;
  to: Date | string;
  ownerId?: string | null;
  warning?: string | null;
}): Promise<CrmTeamDashboard> {
  const session = await requireCrmManagementSession();

  const from = new Date(input.from);
  const to = new Date(input.to);
  if (
    Number.isNaN(from.getTime()) ||
    Number.isNaN(to.getTime()) ||
    from >= to
  ) {
    throw new Error("统计时间范围无效");
  }

  const warning = normalizeCrmTeamWarning(input.warning);
  const owners = await listCrmOwnerOptions();
  const selectedOwners = input.ownerId
    ? owners.filter((owner) => owner.id === input.ownerId)
    : owners;
  const selectedOwnerIds = selectedOwners.map((owner) => owner.id);
  const hasSelectedOwners = selectedOwnerIds.length > 0;
  const memberMap = new Map(
    selectedOwners.map((owner) => [owner.id, emptyMember(owner)]),
  );

  const now = new Date();
  const staleCutoff = new Date(now.getTime() - 3 * DAY_MS);
  const today = shanghaiDayBounds(now);
  const warningWindowEnd = shanghaiDayBounds(
    new Date(now.getTime() + 2 * DAY_MS),
  ).end;

  const ownerIdsSql = Prisma.join(selectedOwnerIds);
  const warningWindowFilter = warningFilterSql(warning);

  const followUpMetricsPromise = hasSelectedOwners
    ? prisma.$queryRaw<TeamFollowUpMetricRow[]>(Prisma.sql`
        SELECT
          followup."assigneeId" AS "ownerId",
          COUNT(*) FILTER (
            WHERE followup."dueAt" < ${today.start}
          )::int AS "overdueCount",
          COUNT(*) FILTER (
            WHERE followup."dueAt" >= ${today.start}
              AND followup."dueAt" <= ${today.end}
          )::int AS "dueTodayCount"
        FROM "ClientFollowUp" AS followup
        INNER JOIN "SalesLead" AS lead
          ON lead."id" = followup."salesLeadId"
        WHERE followup."status" = 'PENDING'
          AND followup."assigneeId" IN (${ownerIdsSql})
          AND followup."dueAt" <= ${warningWindowEnd}
          AND lead."ownerId" = followup."assigneeId"
          AND lead."closedAt" IS NULL
          AND lead."poolStatus" IN ('OWNED', 'WARNING')
        GROUP BY followup."assigneeId"
      `)
    : Promise.resolve([]);

  const followUpWarningsPromise = hasSelectedOwners
    ? prisma.$queryRaw<TeamFollowUpWarningRow[]>(Prisma.sql`
        WITH eligible AS (
          SELECT
            followup."id" AS "id",
            followup."assigneeId" AS "ownerId",
            assignee."name" AS "ownerName",
            followup."type" AS "followUpType",
            followup."title" AS "followUpTitle",
            followup."dueAt" AS "dueAt",
            followup."priority" AS "priority",
            lead."id" AS "leadId",
            lead."intentLevel" AS "intentLevel",
            client."name" AS "clientName",
            CASE
              WHEN followup."dueAt" < ${today.start} THEN 'OVERDUE'
              WHEN followup."dueAt" <= ${today.end} THEN 'TODAY'
              ELSE 'UPCOMING'
            END AS "stage"
          FROM "ClientFollowUp" AS followup
          INNER JOIN "SalesLead" AS lead
            ON lead."id" = followup."salesLeadId"
          INNER JOIN "Client" AS client
            ON client."id" = lead."clientId"
          INNER JOIN "User" AS assignee
            ON assignee."id" = followup."assigneeId"
          WHERE followup."status" = 'PENDING'
            AND followup."assigneeId" IN (${ownerIdsSql})
            AND followup."dueAt" <= ${warningWindowEnd}
            AND lead."ownerId" = followup."assigneeId"
            AND lead."closedAt" IS NULL
            AND lead."poolStatus" IN ('OWNED', 'WARNING')
        ),
        ranked AS (
          SELECT
            eligible.*,
            ROW_NUMBER() OVER (
              PARTITION BY eligible."ownerId", eligible."stage"
              ORDER BY
                eligible."dueAt" ASC,
                eligible."priority" DESC,
                eligible."id" ASC
            )::int AS "rowNumber",
            COUNT(*) OVER (
              PARTITION BY eligible."ownerId", eligible."stage"
            )::int AS "stageTotal"
          FROM eligible
        )
        SELECT
          ranked."id" AS "id",
          ranked."ownerId" AS "ownerId",
          ranked."ownerName" AS "ownerName",
          ranked."followUpType" AS "followUpType",
          ranked."followUpTitle" AS "followUpTitle",
          ranked."dueAt" AS "dueAt",
          ranked."leadId" AS "leadId",
          ranked."intentLevel" AS "intentLevel",
          ranked."clientName" AS "clientName",
          ranked."stage" AS "stage",
          ranked."stageTotal" AS "stageTotal"
        FROM ranked
        WHERE ranked."rowNumber" <= ${CRM_TEAM_WARNING_PER_OWNER_STAGE_LIMIT}
          ${warningWindowFilter}
        ORDER BY
          CASE
            WHEN ranked."stage" = 'OVERDUE' THEN 0
            WHEN ranked."stage" = 'TODAY' THEN 1
            ELSE 2
          END ASC,
          ranked."dueAt" ASC,
          ranked."ownerName" ASC,
          ranked."id" ASC
      `)
    : Promise.resolve([]);

  const leadRiskMetricsPromise = hasSelectedOwners
    ? prisma.$queryRaw<TeamLeadRiskMetricRow[]>(
        leadRiskMetricsSql(ownerIdsSql, staleCutoff),
      )
    : Promise.resolve([]);

  const leadRisksPromise = hasSelectedOwners
    ? prisma.$queryRaw<TeamLeadRiskRow[]>(
        leadRiskDetailsSql(ownerIdsSql, staleCutoff),
      )
    : Promise.resolve([]);

  const exceptionsPromise = loadCrmTeamExceptions({
    now,
    ownerId: input.ownerId ?? null,
    roleUser: session.user,
  });

  const [
    leadGroups,
    followUpMetrics,
    followUpWarnings,
    leadRiskMetrics,
    leadRiskRows,
    exceptions,
    communicationGroups,
    visitBookedGroups,
  ] = await Promise.all([
    hasSelectedOwners
      ? prisma.salesLead.groupBy({
          by: ["ownerId", "intentLevel"],
          where: {
            ownerId:
              selectedOwnerIds.length === 1
                ? selectedOwnerIds[0]
                : { in: selectedOwnerIds },
            closedAt: null,
            poolStatus: { in: ["OWNED", "WARNING"] },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    followUpMetricsPromise,
    followUpWarningsPromise,
    leadRiskMetricsPromise,
    leadRisksPromise,
    exceptionsPromise,
    hasSelectedOwners
      ? prisma.clientActivity.groupBy({
          by: ["createdById"],
          where: {
            createdById:
              selectedOwnerIds.length === 1
                ? selectedOwnerIds[0]
                : { in: selectedOwnerIds },
            occurredAt: { gte: from, lt: to },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
    hasSelectedOwners
      ? prisma.clientActivity.groupBy({
          by: ["createdById"],
          where: {
            createdById:
              selectedOwnerIds.length === 1
                ? selectedOwnerIds[0]
                : { in: selectedOwnerIds },
            outcome: "VISIT_BOOKED",
            visitAt: { gte: from, lt: to },
          },
          _count: { _all: true },
        })
      : Promise.resolve([]),
  ]);

  for (const group of leadGroups) {
    if (!group.ownerId) continue;
    const member = memberMap.get(group.ownerId);
    if (!member) continue;
    const count = group._count._all;
    member.activeLeadCount += count;
    if (
      group.intentLevel === "A" ||
      group.intentLevel === "B" ||
      group.intentLevel === "C" ||
      group.intentLevel === "D"
    ) {
      member.intentCounts[group.intentLevel] += count;
    }
  }

  for (const row of followUpMetrics) {
    const member = memberMap.get(row.ownerId);
    if (!member) continue;
    member.overdueCount = row.overdueCount;
    member.dueTodayCount = row.dueTodayCount;
  }

  for (const row of leadRiskMetrics) {
    const member = memberMap.get(row.ownerId);
    if (!member) continue;
    if (row.riskKind === "STALE") {
      member.staleLeadCount = row.count;
    } else if (row.riskKind === "POOL_WARNING") {
      member.poolWarningLeadCount = row.count;
    }
  }

  const warningGroups = emptyWarningGroups();
  const stageTotalsByOwner = new Map<string, number>();
  const warnings: CrmTeamWarning[] = followUpWarnings.map((item) => {
    const group = warningGroups[item.stage];
    group.returned += 1;
    const stageOwnerKey = `${item.ownerId}\u0000${item.stage}`;
    if (!stageTotalsByOwner.has(stageOwnerKey)) {
      stageTotalsByOwner.set(stageOwnerKey, item.stageTotal);
      group.total += item.stageTotal;
    }
    return {
      id: item.id,
      kind: item.stage,
      leadId: item.leadId,
      clientName: item.clientName,
      ownerId: item.ownerId,
      ownerName: item.ownerName,
      intentLevel: item.intentLevel,
      followUpType: item.followUpType,
      followUpTitle: item.followUpTitle,
      dueAt: item.dueAt.toISOString(),
    };
  });
  for (const group of Object.values(warningGroups)) {
    group.truncated = group.total > group.returned;
  }

  for (const group of communicationGroups) {
    const member = memberMap.get(group.createdById);
    if (member) member.communicationCount = group._count._all;
  }
  for (const group of visitBookedGroups) {
    const member = memberMap.get(group.createdById);
    if (member) member.visitBookedCount = group._count._all;
  }

  const kindOrder: Record<CrmTeamWarningKind, number> = {
    OVERDUE: 0,
    TODAY: 1,
    UPCOMING: 2,
  };
  warnings.sort(
    (left, right) =>
      kindOrder[left.kind] - kindOrder[right.kind] ||
      left.dueAt.localeCompare(right.dueAt),
  );

  const leadRiskGroups = emptyLeadRiskGroups();
  const riskKindTotalByGroup = new Map<CrmTeamLeadRiskKind, number>();
  const mappedLeadRisks = leadRiskRows.map((item) => {
    const group = leadRiskGroups[item.kind];
    group.returned += 1;
    if (!riskKindTotalByGroup.has(item.kind)) {
      riskKindTotalByGroup.set(item.kind, item.kindTotal);
      group.total = item.kindTotal;
    }
    return {
      riskAt: item.riskAt,
      item: {
        kind: item.kind,
        leadId: item.leadId,
        clientName: item.clientName,
        ownerId: item.ownerId,
        ownerName: item.ownerName,
        intentLevel: item.intentLevel,
        lastEffectiveFollowUpAt:
          item.lastEffectiveFollowUpAt?.toISOString() ?? null,
        nextFollowUpAt: item.nextFollowUpAt?.toISOString() ?? null,
        ownerAssignedAt:
          item.ownerAssignedAt?.toISOString() ?? null,
      } satisfies CrmTeamLeadRisk,
    };
  });
  for (const group of Object.values(leadRiskGroups)) {
    group.truncated = group.total > group.returned;
  }
  const riskKindOrder: Record<CrmTeamLeadRiskKind, number> = {
    STALE: 0,
    POOL_WARNING: 1,
  };
  mappedLeadRisks.sort(
    (left, right) =>
      riskKindOrder[left.item.kind] - riskKindOrder[right.item.kind] ||
      (left.riskAt?.getTime() ?? Number.POSITIVE_INFINITY) -
        (right.riskAt?.getTime() ?? Number.POSITIVE_INFINITY) ||
      left.item.leadId.localeCompare(right.item.leadId),
  );
  const leadRisks = mappedLeadRisks.map((entry) => entry.item);

  const members = [...memberMap.values()];
  const summary = members.reduce<CrmTeamSummary>(
    (total, member) => ({
      memberCount: members.length,
      activeLeadCount: total.activeLeadCount + member.activeLeadCount,
      intentCounts: {
        A: total.intentCounts.A + member.intentCounts.A,
        B: total.intentCounts.B + member.intentCounts.B,
        C: total.intentCounts.C + member.intentCounts.C,
        D: total.intentCounts.D + member.intentCounts.D,
      },
      dueTodayCount: total.dueTodayCount + member.dueTodayCount,
      overdueCount: total.overdueCount + member.overdueCount,
      communicationCount:
        total.communicationCount + member.communicationCount,
      visitBookedCount:
        total.visitBookedCount + member.visitBookedCount,
      staleLeadCount:
        total.staleLeadCount + member.staleLeadCount,
      poolWarningLeadCount:
        total.poolWarningLeadCount + member.poolWarningLeadCount,
    }),
    {
      memberCount: 0,
      activeLeadCount: 0,
      intentCounts: emptyIntentCounts(),
      dueTodayCount: 0,
      overdueCount: 0,
      communicationCount: 0,
      visitBookedCount: 0,
      staleLeadCount: 0,
      poolWarningLeadCount: 0,
    },
  );

  return {
    members,
    leadRisks,
    leadRiskGroups,
    exceptions,
    warnings,
    warningGroups,
    summary,
    filters: {
      ownerId: input.ownerId ?? null,
      warning,
    },
    filterOptions: {
      owners,
    },
  };
}
