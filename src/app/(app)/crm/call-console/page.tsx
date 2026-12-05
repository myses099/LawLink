import { PhoneOutgoing } from "lucide-react";
import type { Prisma } from "@prisma/client";
import {
  PageHeader,
  Panel,
} from "@/components/patterns/moan";
import { maskPhone } from "@/lib/crm/display";
import { requireCrmSession } from "@/lib/crm/session";
import { prisma } from "@/lib/prisma";
import { crmScopeFor } from "@/lib/roles/catalog";
import { isDeviceOnline } from "@/server/crm/dialer/devices";
import {
  CallConsole,
  type DialConsoleCall,
} from "./_components/call-console";

const consoleCommandSelect = {
  id: true,
  sessionId: true,
  clientId: true,
  clientNameSnapshot: true,
  companyKey: true,
  phoneKey: true,
  phoneLast4: true,
  status: true,
  dialingAt: true,
  completedAt: true,
  phoneNumber: {
    select: { normalizedPhone: true },
  },
  attempt: {
    select: {
      technicalResult: true,
      businessResult: true,
      durationSeconds: true,
      reachedDecisionMaker: true,
    },
  },
  salesLead: {
    select: { stage: true },
  },
  session: {
    select: { status: true },
  },
} satisfies Prisma.CrmDialCommandSelect;

export default async function CrmCallConsolePage() {
  const { session: login } =
    await requireCrmSession("crm.read");
  const canWrite = Boolean(
    crmScopeFor(login.user, "crm.write"),
  );
  const now = new Date();
  const [deviceRows, dialSession, pendingOutcome] =
    await Promise.all([
      prisma.crmDialDevice.findMany({
        where: {
          userId: login.user.id,
          revokedAt: null,
        },
        orderBy: [
          { lastHeartbeatAt: "desc" },
          { createdAt: "desc" },
        ],
        take: 10,
        select: {
          id: true,
          name: true,
          platform: true,
          appVersion: true,
          lastHeartbeatAt: true,
        },
      }),
      prisma.crmDialSession.findFirst({
        where: {
          startedById: login.user.id,
          status: { in: ["ACTIVE", "PAUSED", "PAUSED_WECHAT"] },
          endedAt: null,
        },
        orderBy: [{ startedAt: "desc" }, { id: "asc" }],
        select: {
          id: true,
          deviceId: true,
          status: true,
          processedCount: true,
          connectedCount: true,
          wechatCount: true,
          pauseReason: true,
        },
      }),
      prisma.crmDialCommand.findFirst({
        where: {
          requestedById: login.user.id,
          status: "COMPLETED",
          session: { status: { not: "ENDED" } },
          attempt: {
            is: {
              technicalResult: "CONNECTED",
              businessResult: null,
            },
          },
        },
        orderBy: [
          { completedAt: "desc" },
          { createdAt: "desc" },
        ],
        select: consoleCommandSelect,
      }),
    ]);

  const activeCommand = dialSession
    ? await prisma.crmDialCommand.findFirst({
        where: {
          sessionId: dialSession.id,
          status: {
            in: [
              "PENDING",
              "RECEIVED",
              "DIALING",
              "CALL_ENDED",
            ],
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        select: consoleCommandSelect,
      })
    : null;
  const command = activeCommand ?? pendingOutcome;
  const permanentBlock = command
    ? await prisma.crmDialBlock.findFirst({
        where: {
          type: "PERMANENT",
          clearedAt: null,
          expiresAt: null,
          effectiveFrom: { lte: now },
          OR: [
            {
              scope: "COMPANY",
              scopeKey: command.companyKey,
            },
            {
              scope: "PHONE",
              scopeKey: command.phoneKey,
            },
          ],
        },
        select: { id: true },
      })
    : null;

  const devices = deviceRows.map((device) => ({
    id: device.id,
    name: device.name,
    platform: device.platform,
    appVersion: device.appVersion,
    online: isDeviceOnline(device.lastHeartbeatAt, now),
    lastHeartbeatAt:
      device.lastHeartbeatAt?.toISOString() ?? null,
  }));
  const call: DialConsoleCall | null = command
    ? {
        commandId: command.id,
        clientName: command.clientNameSnapshot,
        phoneMasked: maskPhone(
          command.phoneNumber.normalizedPhone,
        ),
        phoneLast4: command.phoneLast4,
        commandStatus: command.status,
        technicalResult:
          command.attempt?.technicalResult ?? null,
        durationSeconds:
          command.attempt?.durationSeconds ??
          (command.dialingAt
            ? Math.max(
                0,
                Math.floor(
                  (now.getTime() -
                    command.dialingAt.getTime()) /
                    1_000,
                ),
              )
            : 0),
        reachedDecisionMaker:
          command.attempt?.reachedDecisionMaker ?? false,
        businessResult:
          command.attempt?.businessResult ?? null,
        permanentlyBlocked:
          Boolean(permanentBlock) ||
          command.salesLead.stage === "CONVERTED",
        canMarkOutcome:
          command.status === "COMPLETED" &&
          command.attempt?.technicalResult ===
            "CONNECTED" &&
          command.attempt.businessResult === null &&
          command.session.status !== "ENDED",
      }
    : null;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <PageHeader
        title="自动外呼控制台"
        sub="电脑端控制安卓手机自动拨打。固定电话、永久禁呼和成交客户不会进入外呼队列。"
      />
      <CallConsole
        canWrite={canWrite}
        devices={devices}
        session={dialSession}
        call={call}
      />
      <Panel
        title="外呼规则提示"
        icon={PhoneOutgoing}
        className="border-dashed"
      >
        <p className="text-sm leading-6 text-[var(--t-muted)]">
          系统只在工作日 09:00–12:00、14:00–18:00
          自动拨打有效手机号。同一企业任意两个号码至少间隔 60
          分钟；通话达到 60 秒会暂停外呼，请先加微信或完成快捷标记。
        </p>
      </Panel>
    </div>
  );
}
