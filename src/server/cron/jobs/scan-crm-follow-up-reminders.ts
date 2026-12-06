import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { canReceiveAssignedCrmFollowUpReminder } from "@/lib/crm/access";
import {
  classifyCrmFollowUpReminderStage,
  crmFollowUpReminderDayWindow,
  crmFollowUpReminderSlot,
  hasCrmFollowUpManagementScope,
  type CrmFollowUpReminderSlot,
  type CrmFollowUpReminderStage,
  type ResolvedCrmFollowUpRole,
} from "@/lib/crm/follow-up-reminder-policy";
import { resolveRoleUser } from "@/lib/roles/service";
import { audit, auditStrict } from "@/server/audit";

const BATCH_SIZE = 500;
const EMPLOYEE_REF_TYPE = "CrmFollowUpEmployeeDigest";
const MANAGER_REF_TYPE = "CrmFollowUpManagerDigest";
const REMINDER_HREF = "/crm/follow-ups";
const MANAGER_HREF = "/crm/team#crm-team-exceptions";
const SCAN_FAILED_MESSAGE = "客户跟进提醒扫描失败";
const DEFAULT_ERROR_CODE = "CRM_FOLLOW_UP_REMINDER_SCAN_FAILED";

type ScanStage =
  | "DISCOVERY"
  | "RECIPIENT_LOCK"
  | "RECIPIENT_PERMISSION"
  | "TASK_LOCK"
  | "RECIPIENT_AGGREGATE"
  | "EMPLOYEE_NOTIFICATION"
  | "MANAGER_DISCOVERY"
  | "MANAGER_LOCK"
  | "MANAGER_PERMISSION"
  | "MANAGER_NOTIFICATION"
  | "SUCCESS_AUDIT";

type LockedUserRow = {
  id: string;
  active: boolean;
  role: string;
};

type LockedTaskRow = {
  followUpId: string;
  dueAt: Date;
  clientId: string;
  clientName: string;
};

type CandidateTaskRow = {
  followUpId: string;
  dueAt: Date;
  ownerId: string | null;
  assigneeId: string;
};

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

type RecipientTransactionResult = {
  eligible: number;
  validOverdue: number;
  abnormalTasks: number;
  employeeDigests: number;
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

const SLOT_COPY: Record<
  CrmFollowUpReminderSlot,
  { label: string; period: string }
> = {
  AM: { label: "AM 09:15", period: "上午" },
  PM: { label: "PM 18:00", period: "晚间" },
};

class CrmFollowUpReminderScanError extends Error {
  readonly stage: ScanStage;
  readonly errorCode: string;
  override readonly cause: unknown;

  constructor(stage: ScanStage, cause: unknown) {
    super(SCAN_FAILED_MESSAGE);
    this.name = "CrmFollowUpReminderScanError";
    this.stage = stage;
    this.errorCode = safeErrorCode(cause);
    this.cause = cause;
  }
}

function safeErrorCode(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Za-z0-9_:-]{1,80}$/.test(error.code)
  ) {
    return error.code;
  }
  return DEFAULT_ERROR_CODE;
}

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

function employeeDigestContent(
  intro: string,
  count: number,
  clients: Map<string, ClientPreview>,
) {
  const lines = orderedClients(clients).map(
    (client) => `· ${client.name}`,
  );
  return `${intro}，共 ${count} 项：\n${lines.join("\n")}`;
}

function slotIntro(
  slot: CrmFollowUpReminderSlot,
  body: string,
) {
  const copy = SLOT_COPY[slot];
  return `提醒时段：${copy.label}（${copy.period}）\n${body}`;
}

function employeeDigestId(
  dayKey: string,
  slot: CrmFollowUpReminderSlot,
  userId: string,
  stage: Exclude<CrmFollowUpReminderStage, "NONE">,
) {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        "CRM_FOLLOW_UP_EMPLOYEE_DIGEST",
        dayKey,
        slot,
        userId,
        stage,
      ]),
    )
    .digest("hex");
  return `crm_followup_employee_${hash}`;
}

function managerDigestId(
  dayKey: string,
  slot: CrmFollowUpReminderSlot,
  userId: string,
) {
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        "CRM_FOLLOW_UP_MANAGER_DIGEST",
        dayKey,
        slot,
        userId,
      ]),
    )
    .digest("hex");
  return `crm_followup_manager_${hash}`;
}

async function lockUser(
  tx: Prisma.TransactionClient,
  userId: string,
) {
  const [user] = await tx.$queryRaw<LockedUserRow[]>(Prisma.sql`
    SELECT "id", "active", "role"
    FROM "User"
    WHERE "id" = ${userId}
    FOR SHARE
  `);
  return user ?? null;
}

async function lockValidTasks(
  tx: Prisma.TransactionClient,
  assigneeId: string,
  dueAtCutoff: Date,
) {
  return tx.$queryRaw<LockedTaskRow[]>(Prisma.sql`
    SELECT
      f."id" AS "followUpId",
      f."dueAt" AS "dueAt",
      c."id" AS "clientId",
      c."name" AS "clientName"
    FROM "ClientFollowUp" f
    INNER JOIN "SalesLead" l ON l."id" = f."salesLeadId"
    INNER JOIN "Client" c ON c."id" = l."clientId"
    WHERE f."status" = 'PENDING'
      AND f."dueAt" < ${dueAtCutoff}
      AND l."closedAt" IS NULL
      AND l."poolStatus" IN ('OWNED', 'WARNING')
      AND l."ownerId" = f."assigneeId"
      AND f."assigneeId" = ${assigneeId}
    ORDER BY f."dueAt" ASC, f."id" ASC
    FOR SHARE OF f,l
  `);
}

async function lockCandidateTasks(
  tx: Prisma.TransactionClient,
  assigneeId: string,
  dueAtCutoff: Date,
) {
  return tx.$queryRaw<CandidateTaskRow[]>(Prisma.sql`
    SELECT
      f."id" AS "followUpId",
      f."dueAt" AS "dueAt",
      l."ownerId" AS "ownerId",
      f."assigneeId" AS "assigneeId"
    FROM "ClientFollowUp" f
    INNER JOIN "SalesLead" l ON l."id" = f."salesLeadId"
    WHERE f."status" = 'PENDING'
      AND f."dueAt" < ${dueAtCutoff}
      AND l."closedAt" IS NULL
      AND l."poolStatus" IN ('OWNED', 'WARNING')
      AND f."assigneeId" = ${assigneeId}
    ORDER BY f."dueAt" ASC, f."id" ASC
    FOR SHARE OF f,l
  `);
}

function createEmployeeNotifications(input: {
  dayKey: string;
  slot: CrmFollowUpReminderSlot;
  digests: EmployeeDigest[];
}) {
  return input.digests.map((digest) => {
    const copy = STAGE_COPY[digest.stage];
    return {
      id: employeeDigestId(
        input.dayKey,
        input.slot,
        digest.userId,
        digest.stage,
      ),
      userId: digest.userId,
      type: "SYSTEM" as const,
      priority: copy.priority,
      title: `[${SLOT_COPY[input.slot].label}] ${copy.title}（${digest.count} 项）`,
      content: slotIntro(
        input.slot,
        employeeDigestContent(
          copy.intro,
          digest.count,
          digest.clients,
        ),
      ),
      href: REMINDER_HREF,
      refType: EMPLOYEE_REF_TYPE,
      refId: `${input.dayKey}:${input.slot}:${digest.stage}`,
    };
  });
}

function createManagerNotification(input: {
  dayKey: string;
  slot: CrmFollowUpReminderSlot;
  managerId: string;
  validOverdue: number;
  abnormalTasks: number;
  employeeCount: number;
}) {
  const summary =
    `有效逾期 ${input.validOverdue} 项，` +
    `异常跟进 ${input.abnormalTasks} 项，` +
    `涉及 ${input.employeeCount} 名员工`;
  return {
    id: managerDigestId(input.dayKey, input.slot, input.managerId),
    userId: input.managerId,
    type: "SYSTEM" as const,
    priority: "HIGH" as const,
    title: `[${SLOT_COPY[input.slot].label}] 客户跟进提醒升级`,
    content: slotIntro(input.slot, summary),
    href: MANAGER_HREF,
    refType: MANAGER_REF_TYPE,
    refId: `${input.dayKey}:${input.slot}:${input.managerId}`,
  };
}

export async function scanCrmFollowUpReminders(now = new Date()) {
  let stage: ScanStage = "DISCOVERY";
  const setStage = (next: ScanStage) => {
    stage = next;
  };

  try {
    return await scanCrmFollowUpRemindersUnsafe(now, setStage);
  } catch (cause) {
    const failure = new CrmFollowUpReminderScanError(stage, cause);
    try {
      await audit({
        userId: null,
        action: "CRM_FOLLOW_UP_REMINDER_SCAN_FAILED",
        targetType: "Cron",
        targetId: "crm-follow-up-reminders",
        detail: {
          stage: failure.stage,
          errorCode: failure.errorCode,
        },
      });
    } catch {
      // 保留原始失败原因；cron 仍会由 scheduler 记录失败。
    }
    throw failure;
  }
}

async function scanCrmFollowUpRemindersUnsafe(
  now: Date,
  setStage: (stage: ScanStage) => void,
) {
  const { todayKey, dayAfterTomorrowKey } =
    crmFollowUpReminderDayWindow(now);
  const slot = crmFollowUpReminderSlot(now);
  const dueAtCutoff = new Date(
    `${dayAfterTomorrowKey}T00:00:00.000+08:00`,
  );
  const candidateAssigneeIds = new Set<string>();
  const involvedEmployeeIds = new Set<string>();
  let scanned = 0;
  let eligible = 0;
  let validOverdue = 0;
  let abnormalTasks = 0;
  let employeeDigestCount = 0;
  let managerDigestCount = 0;
  let candidateCursor: string | undefined;

  setStage("DISCOVERY");
  do {
    const where: Prisma.ClientFollowUpWhereInput = {
      status: "PENDING",
      dueAt: { lt: dueAtCutoff },
      salesLead: {
        closedAt: null,
        poolStatus: { in: ["OWNED", "WARNING"] },
      },
      ...(candidateCursor
        ? { id: { gt: candidateCursor } }
        : {}),
    };
    const page = await prisma.clientFollowUp.findMany({
      where,
      select: { id: true, assigneeId: true },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
    });
    scanned += page.length;
    for (const row of page) {
      candidateAssigneeIds.add(row.assigneeId);
    }
    candidateCursor = page.at(-1)?.id;
    if (page.length < BATCH_SIZE) break;
  } while (candidateCursor);

  for (const assigneeId of [...candidateAssigneeIds].sort()) {
    const recipientResult = await prisma.$transaction(
      async (tx) => {
        setStage("RECIPIENT_LOCK");
        const lockedUser = await lockUser(tx, assigneeId);

        setStage("RECIPIENT_PERMISSION");
        const roleUser = lockedUser
          ? await resolveRoleUser(
              lockedUser.id,
              lockedUser.role,
              tx,
            )
          : null;
        const accountCanReceive = Boolean(
          lockedUser &&
            roleUser &&
            canReceiveAssignedCrmFollowUpReminder({
              active: lockedUser.active,
              assigneeId,
              ownerId: assigneeId,
              roleUser,
            }),
        );

        setStage("TASK_LOCK");
        const candidateTasks = await lockCandidateTasks(
          tx,
          assigneeId,
          dueAtCutoff,
        );
        const lockedTasks = await lockValidTasks(
          tx,
          assigneeId,
          dueAtCutoff,
        );

        setStage("RECIPIENT_AGGREGATE");
        const remindableTasks = accountCanReceive
          ? lockedTasks
          : [];
        const abnormal = candidateTasks.filter(
          (task) =>
            !canReceiveAssignedCrmFollowUpReminder({
              active: lockedUser?.active === true,
              assigneeId,
              ownerId: task.ownerId,
              roleUser:
                roleUser ??
                ({
                  role: "CUSTOM",
                  enabled: false,
                  rolePermissions: [],
                } satisfies ResolvedCrmFollowUpRole),
            }),
        ).length;
        const digests = new Map<string, EmployeeDigest>();
        let recipientValidOverdue = 0;

        for (const task of remindableTasks) {
          const taskStage = classifyCrmFollowUpReminderStage(
            task.dueAt,
            now,
          );
          if (taskStage === "NONE") continue;
          if (taskStage === "OVERDUE") recipientValidOverdue += 1;
          const digest =
            digests.get(taskStage) ??
            ({
              userId: assigneeId,
              stage: taskStage,
              count: 0,
              clients: new Map<string, ClientPreview>(),
            } satisfies EmployeeDigest);
          digest.count += 1;
          rememberClient(digest.clients, {
            id: task.clientId,
            name: task.clientName,
            dueAt: task.dueAt,
          });
          digests.set(taskStage, digest);
        }

        const employeeRows = createEmployeeNotifications({
          dayKey: todayKey,
          slot,
          digests: [...digests.values()],
        });
        setStage("EMPLOYEE_NOTIFICATION");
        const created = employeeRows.length
          ? await tx.notification.createMany({
              data: employeeRows,
              skipDuplicates: true,
            })
          : { count: 0 };

        return {
          eligible: remindableTasks.length,
          validOverdue: recipientValidOverdue,
          abnormalTasks: abnormal,
          employeeDigests: created.count,
        } satisfies RecipientTransactionResult;
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: 15_000,
      },
    );

    eligible += recipientResult.eligible;
    validOverdue += recipientResult.validOverdue;
    abnormalTasks += recipientResult.abnormalTasks;
    employeeDigestCount += recipientResult.employeeDigests;
    if (
      recipientResult.validOverdue > 0 ||
      recipientResult.abnormalTasks > 0
    ) {
      involvedEmployeeIds.add(assigneeId);
    }
  }

  if (validOverdue > 0 || abnormalTasks > 0) {
    setStage("MANAGER_DISCOVERY");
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
        const created = await prisma.$transaction(
          async (tx) => {
            setStage("MANAGER_LOCK");
            const lockedUser = await lockUser(tx, manager.id);
            if (!lockedUser?.active) return 0;

            setStage("MANAGER_PERMISSION");
            const roleUser = await resolveRoleUser(
              lockedUser.id,
              lockedUser.role,
              tx,
            );
            if (!hasCrmFollowUpManagementScope(roleUser)) {
              return 0;
            }

            setStage("MANAGER_NOTIFICATION");
            const row = createManagerNotification({
              dayKey: todayKey,
              slot,
              managerId: lockedUser.id,
              validOverdue,
              abnormalTasks,
              employeeCount: involvedEmployeeIds.size,
            });
            const result = await tx.notification.createMany({
              data: [row],
              skipDuplicates: true,
            });
            return result.count;
          },
          {
            isolationLevel:
              Prisma.TransactionIsolationLevel.ReadCommitted,
            timeout: 15_000,
          },
        );
        managerDigestCount += created;
      }

      managerCursor = managers.at(-1)?.id;
      if (managers.length < BATCH_SIZE) break;
    } while (managerCursor);
  }

  const result = {
    scanned,
    eligible,
    employeeDigests: employeeDigestCount,
    managerDigests: managerDigestCount,
  };

  setStage("SUCCESS_AUDIT");
  await auditStrict({
    userId: null,
    action: "CRM_FOLLOW_UP_REMINDER_SCAN",
    targetType: "Cron",
    targetId: "crm-follow-up-reminders",
    detail: result,
  });

  return result;
}
