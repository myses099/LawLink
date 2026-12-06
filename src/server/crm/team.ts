import {
  Prisma,
  type SalesLeadFollowUpType,
} from "@prisma/client";
import { shanghaiDayBounds } from "@/lib/crm/display";
import { prisma } from "@/lib/prisma";
import { requireCrmManagementSession } from "./management";
import {
  listCrmOwnerOptions,
  type CrmOwnerOption,
} from "./owners";

const DAY_MS = 86_400_000;
export const CRM_TEAM_WARNING_DETAIL_LIMIT = 200;

export const CRM_TEAM_WARNING_FILTERS = [
  "ALL",
  "OVERDUE",
  "TODAY",
  "UPCOMING",
] as const;

export type CrmTeamWarningFilter =
  (typeof CRM_TEAM_WARNING_FILTERS)[number];
export type CrmTeamWarningKind = Exclude<CrmTeamWarningFilter, "ALL">;
export type CrmTeamIntentLevel = "A" | "B" | "C";

export type CrmTeamMemberMetrics = {
  ownerId: string;
  ownerName: string;
  activeLeadCount: number;
  intentCounts: Record<CrmTeamIntentLevel, number>;
  dueTodayCount: number;
  overdueCount: number;
  communicationCount: number;
  visitBookedCount: number;
};

export type CrmTeamSummary = {
  activeLeadCount: number;
  intentCounts: Record<CrmTeamIntentLevel, number>;
  dueTodayCount: number;
  overdueCount: number;
  communicationCount: number;
  visitBookedCount: number;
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

export type CrmTeamDashboard = {
  members: CrmTeamMemberMetrics[];
  warnings: CrmTeamWarning[];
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
  return { A: 0, B: 0, C: 0 };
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
  };
}

function warningKind(
  dueAt: Date,
  todayStart: Date,
  todayEnd: Date,
): CrmTeamWarningKind {
  if (dueAt < todayStart) return "OVERDUE";
  if (dueAt <= todayEnd) return "TODAY";
  return "UPCOMING";
}

function warningFilterSql(input: {
  warning: CrmTeamWarningFilter;
  todayStart: Date;
  todayEnd: Date;
  warningWindowEnd: Date;
}) {
  if (input.warning === "OVERDUE") {
    return Prisma.sql`AND followup."dueAt" < ${input.todayStart}`;
  }
  if (input.warning === "TODAY") {
    return Prisma.sql`
      AND followup."dueAt" >= ${input.todayStart}
      AND followup."dueAt" <= ${input.todayEnd}
    `;
  }
  if (input.warning === "UPCOMING") {
    return Prisma.sql`
      AND followup."dueAt" > ${input.todayEnd}
      AND followup."dueAt" <= ${input.warningWindowEnd}
    `;
  }
  return Prisma.empty;
}

export async function getCrmTeamDashboard(input: {
  from: Date | string;
  to: Date | string;
  ownerId?: string | null;
  warning?: string | null;
}): Promise<CrmTeamDashboard> {
  await requireCrmManagementSession();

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
  const today = shanghaiDayBounds(now);
  const warningWindowEnd = shanghaiDayBounds(
    new Date(now.getTime() + 2 * DAY_MS),
  ).end;

  const ownerIdsSql = Prisma.join(selectedOwnerIds);
  const warningWindowFilter = warningFilterSql({
    warning,
    todayStart: today.start,
    todayEnd: today.end,
    warningWindowEnd,
  });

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
        SELECT
          followup."id" AS "id",
          followup."assigneeId" AS "ownerId",
          assignee."name" AS "ownerName",
          followup."type" AS "followUpType",
          followup."title" AS "followUpTitle",
          followup."dueAt" AS "dueAt",
          lead."id" AS "leadId",
          lead."intentLevel" AS "intentLevel",
          client."name" AS "clientName"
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
          ${warningWindowFilter}
        ORDER BY
          CASE
            WHEN followup."dueAt" < ${today.start} THEN 0
            WHEN followup."dueAt" <= ${today.end} THEN 1
            ELSE 2
          END ASC,
          followup."dueAt" ASC,
          followup."priority" DESC
        LIMIT ${CRM_TEAM_WARNING_DETAIL_LIMIT}
      `)
    : Promise.resolve([]);

  const [
    leadGroups,
    followUpMetrics,
    followUpWarnings,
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
    if (group.intentLevel === "A" || group.intentLevel === "B" || group.intentLevel === "C") {
      member.intentCounts[group.intentLevel] += count;
    }
  }

  for (const row of followUpMetrics) {
    const member = memberMap.get(row.ownerId);
    if (!member) continue;
    member.overdueCount = row.overdueCount;
    member.dueTodayCount = row.dueTodayCount;
  }

  const warnings = followUpWarnings.map((item): CrmTeamWarning => {
    return {
      id: item.id,
      kind: warningKind(item.dueAt, today.start, today.end),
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

  const members = [...memberMap.values()];
  const summary = members.reduce<CrmTeamSummary>(
    (total, member) => ({
      activeLeadCount: total.activeLeadCount + member.activeLeadCount,
      intentCounts: {
        A: total.intentCounts.A + member.intentCounts.A,
        B: total.intentCounts.B + member.intentCounts.B,
        C: total.intentCounts.C + member.intentCounts.C,
      },
      dueTodayCount: total.dueTodayCount + member.dueTodayCount,
      overdueCount: total.overdueCount + member.overdueCount,
      communicationCount:
        total.communicationCount + member.communicationCount,
      visitBookedCount:
        total.visitBookedCount + member.visitBookedCount,
    }),
    {
      activeLeadCount: 0,
      intentCounts: emptyIntentCounts(),
      dueTodayCount: 0,
      overdueCount: 0,
      communicationCount: 0,
      visitBookedCount: 0,
    },
  );

  return {
    members,
    warnings,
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
