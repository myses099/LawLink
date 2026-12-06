import type {
  LeadIntentLevel,
  SalesLeadFollowUpType,
} from "@prisma/client";
import { shanghaiDayBounds } from "@/lib/crm/display";
import { prisma } from "@/lib/prisma";
import { requireCrmManagementSession } from "./management";
import {
  listCrmOwnerOptions,
  type CrmOwnerOption,
} from "./owners";

const DAY_MS = 86_400_000;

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
  visitCount: number;
};

export type CrmTeamSummary = {
  activeLeadCount: number;
  intentCounts: Record<CrmTeamIntentLevel, number>;
  dueTodayCount: number;
  overdueCount: number;
  communicationCount: number;
  visitCount: number;
};

export type CrmTeamWarning = {
  id: string;
  kind: CrmTeamWarningKind;
  leadId: string;
  clientId: string;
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
    warnings: { value: CrmTeamWarningFilter; label: string }[];
  };
};

const WARNING_LABELS: Record<CrmTeamWarningFilter, string> = {
  ALL: "全部预警",
  OVERDUE: "逾期",
  TODAY: "今日",
  UPCOMING: "接下来",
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
    visitCount: 0,
  };
}

function warningKind(
  dueAt: Date,
  todayStart: Date,
  todayEnd: Date,
): CrmTeamWarningKind | null {
  if (dueAt < todayStart) return "OVERDUE";
  if (dueAt <= todayEnd) return "TODAY";
  return "UPCOMING";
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

  const [leadGroups, followUps, communicationGroups, visitGroups] =
    await Promise.all([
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
      hasSelectedOwners
        ? prisma.clientFollowUp.findMany({
            where: {
              assigneeId:
                selectedOwnerIds.length === 1
                  ? selectedOwnerIds[0]
                  : { in: selectedOwnerIds },
              status: "PENDING",
              dueAt: { lt: warningWindowEnd },
            },
            orderBy: [{ dueAt: "asc" }, { priority: "desc" }],
            select: {
              id: true,
              assigneeId: true,
              type: true,
              title: true,
              dueAt: true,
              assignee: { select: { name: true } },
              salesLead: {
                select: {
                  id: true,
                  intentLevel: true,
                  client: { select: { id: true, name: true } },
                },
              },
            },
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
    if (group.intentLevel) {
      member.intentCounts[group.intentLevel as LeadIntentLevel] += count;
    }
  }

  const warnings: CrmTeamWarning[] = [];
  for (const item of followUps) {
    const member = memberMap.get(item.assigneeId);
    if (!member) continue;

    if (item.dueAt < today.start) {
      member.overdueCount += 1;
    } else if (item.dueAt <= today.end) {
      member.dueTodayCount += 1;
    }

    const kind = warningKind(item.dueAt, today.start, today.end);
    if (!kind || (warning !== "ALL" && warning !== kind)) continue;

    warnings.push({
      id: item.id,
      kind,
      leadId: item.salesLead.id,
      clientId: item.salesLead.client.id,
      clientName: item.salesLead.client.name,
      ownerId: item.assigneeId,
      ownerName: item.assignee.name,
      intentLevel: item.salesLead.intentLevel,
      followUpType: item.type,
      followUpTitle: item.title,
      dueAt: item.dueAt.toISOString(),
    });
  }

  for (const group of communicationGroups) {
    const member = memberMap.get(group.createdById);
    if (member) member.communicationCount = group._count._all;
  }
  for (const group of visitGroups) {
    const member = memberMap.get(group.createdById);
    if (member) member.visitCount = group._count._all;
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
      visitCount: total.visitCount + member.visitCount,
    }),
    {
      activeLeadCount: 0,
      intentCounts: emptyIntentCounts(),
      dueTodayCount: 0,
      overdueCount: 0,
      communicationCount: 0,
      visitCount: 0,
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
      warnings: CRM_TEAM_WARNING_FILTERS.map((value) => ({
        value,
        label: WARNING_LABELS[value],
      })),
    },
  };
}
