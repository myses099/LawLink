import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  classifyCrmFollowUpReminderStage,
  crmFollowUpReminderDayWindow,
  type CrmFollowUpReminderStage,
} from "@/lib/crm/follow-up-reminder-policy";
import { crmScopeFor } from "@/lib/roles/catalog";
import { resolveRoleUser } from "@/lib/roles/service";
import { audit } from "@/server/audit";

const BATCH_SIZE = 500;
const EMPLOYEE_REF_TYPE = "CrmFollowUpEmployeeDigest";
const MANAGER_REF_TYPE = "CrmFollowUpManagerDigest";
const REMINDER_HREF = "/crm/follow-ups";
const MANAGER_HREF = "/crm/team";
const SCAN_FAILED_MESSAGE = "客户跟进提醒扫描失败";

const followUpSelect = {
  id: true,
  salesLeadId: true,
  assigneeId: true,
  status: true,
  dueAt: true,
  salesLead: {
    select: {
      id: true,
      ownerId: true,
      closedAt: true,
      poolStatus: true,
      client: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  },
  assignee: {
    select: {
      id: true,
      active: true,
      role: true,
    },
  },
} satisfies Prisma.ClientFollowUpSelect;

type ClientPreview = {
  id: string;
  name: string;
  dueAt: Date;
};

type EmployeeDigest = {
  userId: string;
  stage: Exclude<CrmFollowUpReminderStage, "NONE">;
  count: number;
  clients: Map<string, ClientPreview>;
};

const STAGE_COPY = {
  OVERDUE: {
    title: "客户跟进逾期提醒",
    intro: "以下客户跟进已逾期，请及时处理",
    priority: "HIGH" as const,
  },
  DUE_TODAY: {
    title: "客户跟进今日到期提醒",
    intro: "以下客户跟进今日到期，请及时处理",
    priority: "HIGH" as const,
  },
  DUE_TOMORROW: {
    title: "客户跟进明日到期提醒",
    intro: "以下客户跟进明日到期，请提前安排",
    priority: "NORMAL" as const,
  },
};

function isEarlierPreview(
  left: ClientPreview,
  right: ClientPreview,
): boolean {
  const timeDiff = left.dueAt.getTime() - right.dueAt.getTime();
  return timeDiff < 0 || (timeDiff === 0 && left.id < right.id);
}

/** 每个分组只保留最早到期的五个不同客户，内存不随任务总量增长。 */
function rememberClient(
  clients: Map<string, ClientPreview>,
  next: ClientPreview,
) {
  const current = clients.get(next.id);
  if (current) {
    if (isEarlierPreview(next, current)) clients.set(next.id, next);
    return;
  }
  if (clients.size < 5) {
    clients.set(next.id, next);
    return;
  }

  let latest: ClientPreview | undefined;
  for (const candidate of clients.values()) {
    if (!latest || isEarlierPreview(latest, candidate)) latest = candidate;
  }
  if (latest && isEarlierPreview(next, latest)) {
    clients.delete(latest.id);
    clients.set(next.id, next);
  }
}

function orderedClients(clients: Map<string, ClientPreview>) {
  return [...clients.values()].sort((left, right) => {
    const timeDiff = left.dueAt.getTime() - right.dueAt.getTime();
    return timeDiff || left.id.localeCompare(right.id);
  });
}

function digestContent(
  intro: string,
  count: number,
  clients: Map<string, ClientPreview>,
) {
  const lines = orderedClients(clients).map(
    (client) => `· ${client.name}`,
  );
  return `${intro}，共 ${count} 项：\n${lines.join("\n")}`;
}

function employeeDigestId(
  dayKey: string,
  userId: string,
  stage: Exclude<CrmFollowUpReminderStage, "NONE">,
) {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        "CRM_FOLLOW_UP_EMPLOYEE_DIGEST",
        dayKey,
        userId,
        stage,
      ]),
    )
    .digest("hex");
  return `crm_followup_employee_${hash}`;
}

function managerDigestId(dayKey: string, userId: string) {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        "CRM_FOLLOW_UP_MANAGER_DIGEST",
        dayKey,
        userId,
      ]),
    )
    .digest("hex");
  return `crm_followup_manager_${hash}`;
}

function hasCurrentCrmRead(
  roleUser: Awaited<ReturnType<typeof resolveRoleUser>>,
  ownerId: string | null,
  assigneeId: string,
) {
  if (!roleUser.enabled) return false;
  const scope = crmScopeFor(roleUser, "crm.read");
  return (
    scope === "ALL" ||
    (scope === "OWN" && ownerId === assigneeId)
  );
}

function hasManagerScope(
  roleUser: Awaited<ReturnType<typeof resolveRoleUser>>,
) {
  return (
    roleUser.enabled &&
    crmScopeFor(roleUser, "crm.read") === "ALL" &&
    crmScopeFor(roleUser, "crm.analytics") === "ALL"
  );
}

export async function scanCrmFollowUpReminders(now = new Date()) {
  try {
    return await scanCrmFollowUpRemindersUnsafe(now);
  } catch {
    throw new Error(SCAN_FAILED_MESSAGE);
  }
}

async function scanCrmFollowUpRemindersUnsafe(now: Date) {
  const { todayKey, dayAfterTomorrowKey } =
    crmFollowUpReminderDayWindow(now);
  const dueAtCutoff = new Date(
    `${dayAfterTomorrowKey}T00:00:00.000+08:00`,
  );
  const roleCache = new Map<
    string,
    ReturnType<typeof resolveRoleUser>
  >();
  const employeeDigests = new Map<string, EmployeeDigest>();
  const overdueClients = new Map<string, ClientPreview>();
  let scanned = 0;
  let eligible = 0;
  let overdueCount = 0;
  let followUpCursor: string | undefined;

  const resolveCachedRole = (userId: string, role: string) => {
    const existing = roleCache.get(`${userId}:${role}`);
    if (existing) return existing;
    const resolved = resolveRoleUser(userId, role);
    roleCache.set(`${userId}:${role}`, resolved);
    return resolved;
  };

  do {
    const where: Prisma.ClientFollowUpWhereInput = {
      status: "PENDING",
      dueAt: { lt: dueAtCutoff },
      salesLead: {
        closedAt: null,
        poolStatus: { in: ["OWNED", "WARNING"] },
      },
      ...(followUpCursor
        ? { id: { gt: followUpCursor } }
        : {}),
    };
    const page = await prisma.clientFollowUp.findMany({
      where,
      select: followUpSelect,
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
    });
    scanned += page.length;

    for (const row of page) {
      const stage = classifyCrmFollowUpReminderStage(
        row.dueAt,
        now,
      );
      if (
        row.status !== "PENDING" ||
        row.salesLead.closedAt !== null ||
        !["OWNED", "WARNING"].includes(row.salesLead.poolStatus) ||
        row.salesLead.ownerId !== row.assigneeId ||
        !row.assignee.active ||
        stage === "NONE"
      ) {
        continue;
      }

      const roleUser = await resolveCachedRole(
        row.assignee.id,
        row.assignee.role,
      );
      if (
        !hasCurrentCrmRead(
          roleUser,
          row.salesLead.ownerId,
          row.assigneeId,
        )
      ) {
        continue;
      }

      eligible += 1;
      const key = `${row.assigneeId}:${stage}`;
      const digest =
        employeeDigests.get(key) ??
        ({
          userId: row.assigneeId,
          stage,
          count: 0,
          clients: new Map<string, ClientPreview>(),
        } satisfies EmployeeDigest);
      digest.count += 1;
      rememberClient(digest.clients, {
        id: row.salesLead.client.id,
        name: row.salesLead.client.name,
        dueAt: row.dueAt,
      });
      employeeDigests.set(key, digest);

      if (stage === "OVERDUE") {
        overdueCount += 1;
        rememberClient(overdueClients, {
          id: row.salesLead.client.id,
          name: row.salesLead.client.name,
          dueAt: row.dueAt,
        });
      }
    }

    followUpCursor = page.at(-1)?.id;
    if (page.length < BATCH_SIZE) break;
  } while (followUpCursor);

  const employeeRows = [...employeeDigests.values()].map((digest) => {
    const copy = STAGE_COPY[digest.stage];
    return {
      id: employeeDigestId(todayKey, digest.userId, digest.stage),
      userId: digest.userId,
      type: "SYSTEM" as const,
      priority: copy.priority,
      title: `${copy.title}（${digest.count} 项）`,
      content: digestContent(
        copy.intro,
        digest.count,
        digest.clients,
      ),
      href: REMINDER_HREF,
      refType: EMPLOYEE_REF_TYPE,
      refId: `${todayKey}:${digest.stage}`,
    };
  });
  const employeeCreated = employeeRows.length
    ? await prisma.notification.createMany({
        data: employeeRows,
        skipDuplicates: true,
      })
    : { count: 0 };

  const managerRows: Array<{
    id: string;
    userId: string;
    type: "SYSTEM";
    priority: "HIGH";
    title: string;
    content: string;
    href: string;
    refType: string;
    refId: string;
  }> = [];
  if (overdueCount > 0) {
    let managerCursor: string | undefined;
    do {
      const managers = await prisma.user.findMany({
        where: { active: true },
        select: { id: true, role: true },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
        ...(managerCursor
          ? { cursor: { id: managerCursor }, skip: 1 }
          : {}),
      });

      for (const manager of managers) {
        const roleUser = await resolveCachedRole(
          manager.id,
          manager.role,
        );
        if (!hasManagerScope(roleUser)) continue;
        managerRows.push({
          id: managerDigestId(todayKey, manager.id),
          userId: manager.id,
          type: "SYSTEM",
          priority: "HIGH",
          title: `客户跟进逾期升级（${overdueCount} 项）`,
          content: digestContent(
            "以下客户跟进已逾期，请关注团队处理情况",
            overdueCount,
            overdueClients,
          ),
          href: MANAGER_HREF,
          refType: MANAGER_REF_TYPE,
          refId: todayKey,
        });
      }

      managerCursor = managers.at(-1)?.id;
      if (managers.length < BATCH_SIZE) break;
    } while (managerCursor);
  }
  const managerCreated = managerRows.length
    ? await prisma.notification.createMany({
        data: managerRows,
        skipDuplicates: true,
      })
    : { count: 0 };

  const result = {
    scanned,
    eligible,
    employeeDigests: employeeCreated.count,
    managerDigests: managerCreated.count,
  };

  await audit({
    userId: null,
    action: "CRM_FOLLOW_UP_REMINDER_SCAN",
    targetType: "Cron",
    targetId: "crm-follow-up-reminders",
    detail: result,
  });

  return result;
}
