import { ChevronDown, PhoneOutgoing } from "lucide-react";
import type { Prisma } from "@prisma/client";
import { PageHeader } from "@/components/patterns/moan";
import { maskPhone } from "@/lib/crm/display";
import {
  DIAL_SETUP_FAILURE_CODES,
  isDialSetupFailureCode,
} from "@/lib/crm/dialer/setup-failure";
import { requireCrmSession } from "@/lib/crm/session";
import { prisma } from "@/lib/prisma";
import { crmScopeFor } from "@/lib/roles/catalog";
import { isDeviceOnline } from "@/server/crm/dialer/devices";
import { CallConsole, type DialConsoleCall } from "./_components/call-console";

const consoleCommandSelect = {
  id: true,
  clientNameSnapshot: true,
  companyKey: true,
  phoneKey: true,
  phoneLast4: true,
  status: true,
  dialingAt: true,
  callEndedAt: true,
  phoneNumber: {
    select: { normalizedPhone: true },
  },
  client: {
    select: {
      legalRep: true,
      enterpriseArchive: {
        select: { legalRepresentative: true },
      },
    },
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
    select: { stage: true, intentLevel: true },
  },
  session: {
    select: { status: true },
  },
} satisfies Prisma.CrmDialCommandSelect;

type ConsoleCommand = Prisma.CrmDialCommandGetPayload<{
  select: typeof consoleCommandSelect;
}>;

function blockKey(scope: "COMPANY" | "PHONE", scopeKey: string) {
  return `${scope}:${scopeKey}`;
}

export default async function CrmCallConsolePage() {
  const { session: login } = await requireCrmSession("crm.read");
  const canWrite = Boolean(crmScopeFor(login.user, "crm.write"));
  const now = new Date();
  const recentDecisionWindow = new Date(now.getTime() - 10 * 60_000);
  const [deviceRows, activeDeviceCount, dialSession, dialSettings] =
    await Promise.all([
      prisma.crmDialDevice.findMany({
        where: {
          userId: login.user.id,
          revokedAt: null,
        },
        orderBy: [
          { lastHeartbeatAt: "desc" },
          { updatedAt: "desc" },
          { id: "asc" },
        ],
        take: 1,
        select: {
          id: true,
          name: true,
          platform: true,
          appVersion: true,
          lastHeartbeatAt: true,
        },
      }),
      prisma.crmDialDevice.count({
        where: {
          userId: login.user.id,
          revokedAt: null,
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
          pauseReason: true,
          pausedAt: true,
          processedCount: true,
          connectedCount: true,
          wechatCount: true,
        },
      }),
      prisma.crmDialSettings.findUnique({
        where: { id: "default" },
        select: { wechatPauseSeconds: true },
      }),
    ]);
  const deviceConflict = activeDeviceCount > 1;
  const pausedAt = dialSession?.pausedAt ?? null;
  const shouldQuerySetupFailure =
    dialSession?.status === "PAUSED" &&
    dialSession.pauseReason === "DEVICE_CALL_SETUP_FAILED" &&
    pausedAt !== null;
  const setupFailureRow =
    shouldQuerySetupFailure && dialSession && pausedAt
      ? await prisma.crmDialCommand.findFirst({
          where: {
            requestedById: login.user.id,
            sessionId: dialSession.id,
            deviceId: dialSession.deviceId,
            status: "COMPLETED",
            failureCode: {
              in: [...DIAL_SETUP_FAILURE_CODES],
            },
            completedAt: { gte: pausedAt },
          },
          orderBy: [{ completedAt: "desc" }, { id: "desc" }],
          select: {
            deviceId: true,
            failureCode: true,
            completedAt: true,
          },
        })
      : null;
  const setupFailure =
    setupFailureRow &&
    isDialSetupFailureCode(setupFailureRow.failureCode) &&
    setupFailureRow.completedAt
      ? {
          deviceId: setupFailureRow.deviceId,
          failureCode: setupFailureRow.failureCode,
          completedAt: setupFailureRow.completedAt.toISOString(),
        }
      : null;
  const wechatPauseSeconds = dialSettings?.wechatPauseSeconds ?? 60;

  // Commands are scoped to the same displayed session so controls can never
  // pause or end a different phone session owned by the same salesperson.
  const [
    activeCommand,
    pendingOutcome,
    decisionMakerCandidate,
    unansweredCount,
  ] = dialSession
    ? await Promise.all([
        prisma.crmDialCommand.findFirst({
          where: {
            sessionId: dialSession.id,
            requestedById: login.user.id,
            status: {
              in: ["PENDING", "RECEIVED", "DIALING", "CALL_ENDED"],
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          select: consoleCommandSelect,
        }),
        prisma.crmDialCommand.findFirst({
          where: {
            sessionId: dialSession.id,
            requestedById: login.user.id,
            status: "COMPLETED",
            attempt: {
              is: {
                technicalResult: "CONNECTED",
                businessResult: null,
              },
            },
          },
          orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
          select: consoleCommandSelect,
        }),
        prisma.crmDialCommand.findFirst({
          where: {
            sessionId: dialSession.id,
            requestedById: login.user.id,
            status: "COMPLETED",
            completedAt: { gte: recentDecisionWindow },
            attempt: {
              is: {
                technicalResult: "CONNECTED",
                businessResult: { not: null },
                reachedDecisionMaker: false,
              },
            },
          },
          orderBy: [{ completedAt: "desc" }, { createdAt: "desc" }],
          select: consoleCommandSelect,
        }),
        prisma.crmDialCommand.count({
          where: {
            sessionId: dialSession.id,
            attempt: {
              is: {
                technicalResult: {
                  in: ["NO_ANSWER", "SHORT_CALL"],
                },
              },
            },
          },
        }),
      ])
    : [null, null, null, 0];

  const commandRows = [
    activeCommand,
    pendingOutcome,
    decisionMakerCandidate,
  ].filter((command): command is ConsoleCommand => command !== null);
  const permanentBlocks =
    commandRows.length > 0
      ? await prisma.crmDialBlock.findMany({
          where: {
            type: "PERMANENT",
            clearedAt: null,
            expiresAt: null,
            effectiveFrom: { lte: now },
            OR: commandRows.flatMap((command) => [
              {
                scope: "COMPANY" as const,
                scopeKey: command.companyKey,
              },
              {
                scope: "PHONE" as const,
                scopeKey: command.phoneKey,
              },
            ]),
          },
          select: {
            scope: true,
            scopeKey: true,
          },
        })
      : [];
  const blockedKeys = new Set(
    permanentBlocks.map((block) => blockKey(block.scope, block.scopeKey)),
  );

  function toCall(command: ConsoleCommand): DialConsoleCall {
    const connected = command.attempt?.technicalResult === "CONNECTED";
    const sessionNotEnded = command.session.status !== "ENDED";
    const liveDurationEndMillis =
      command.status === "CALL_ENDED"
        ? (command.callEndedAt?.getTime() ?? null)
        : command.status === "DIALING"
          ? now.getTime()
          : null;
    const liveDurationSeconds =
      command.dialingAt && liveDurationEndMillis !== null
        ? Math.max(
            0,
            Math.floor(
              (liveDurationEndMillis - command.dialingAt.getTime()) / 1_000,
            ),
          )
        : 0;
    const verifiedOutcomeAvailable =
      connected &&
      command.attempt?.businessResult === null &&
      sessionNotEnded &&
      (command.status === "COMPLETED" ||
        (command.session.status === "PAUSED_WECHAT" &&
          (command.status === "DIALING" || command.status === "CALL_ENDED")));
    const manualWechatOutcomeAvailable =
      !command.attempt &&
      sessionNotEnded &&
      (command.status === "DIALING" || command.status === "CALL_ENDED") &&
      liveDurationSeconds >= wechatPauseSeconds;
    const outcomeAvailable =
      verifiedOutcomeAvailable || manualWechatOutcomeAvailable;
    return {
      commandId: command.id,
      clientName: command.clientNameSnapshot,
      legalRepresentative:
        command.client.legalRep?.trim() ||
        command.client.enterpriseArchive?.legalRepresentative?.trim() ||
        null,
      phoneMasked: maskPhone(command.phoneNumber.normalizedPhone),
      phoneLast4: command.phoneLast4,
      commandStatus: command.status,
      technicalResult: command.attempt?.technicalResult ?? null,
      durationSeconds: Math.max(
        command.attempt?.durationSeconds ?? 0,
        liveDurationSeconds,
      ),
      reachedDecisionMaker: command.attempt?.reachedDecisionMaker ?? false,
      businessResult: command.attempt?.businessResult ?? null,
      permanentlyBlocked:
        blockedKeys.has(blockKey("COMPANY", command.companyKey)) ||
        blockedKeys.has(blockKey("PHONE", command.phoneKey)) ||
        command.salesLead.stage === "CONVERTED",
      canMarkOutcome: outcomeAvailable,
      canMarkDecisionMaker:
        connected && sessionNotEnded && !command.attempt?.reachedDecisionMaker,
      intentLevel: command.salesLead.intentLevel,
    };
  }

  const currentDeviceRow = deviceRows[0];
  const device =
    !deviceConflict && currentDeviceRow
      ? {
          id: currentDeviceRow.id,
          name: currentDeviceRow.name,
          platform: currentDeviceRow.platform,
          appVersion: currentDeviceRow.appVersion,
          online: isDeviceOnline(currentDeviceRow.lastHeartbeatAt, now),
          lastHeartbeatAt:
            currentDeviceRow.lastHeartbeatAt?.toISOString() ?? null,
        }
      : null;
  const session = dialSession
    ? {
        ...dialSession,
        pausedAt: dialSession.pausedAt?.toISOString() ?? null,
        unansweredCount,
      }
    : null;
  const activeCall = activeCommand ? toCall(activeCommand) : null;
  const pendingCall = pendingOutcome ? toCall(pendingOutcome) : null;
  const decisionMakerCall = decisionMakerCandidate
    ? toCall(decisionMakerCandidate)
    : null;
  const call = activeCall ?? pendingCall;
  const secondaryPending = activeCall && pendingCall ? pendingCall : null;
  const secondaryDecisionMaker =
    decisionMakerCall &&
    decisionMakerCall.commandId !== call?.commandId &&
    decisionMakerCall.commandId !== secondaryPending?.commandId
      ? decisionMakerCall
      : null;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <PageHeader
        title="自动外呼"
        sub="保留当前通话与关键操作；设备、统计和规则按需展开。"
      />
      <CallConsole
        canWrite={canWrite}
        device={device}
        deviceConflict={deviceConflict}
        session={session}
        call={call}
        pendingOutcome={secondaryPending}
        decisionMakerCandidate={secondaryDecisionMaker}
        setupFailure={setupFailure}
      />
      <details className="group rounded-[12px] border border-dashed border-[var(--bd-default)] bg-card">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-foreground marker:hidden [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2">
            <PhoneOutgoing
              aria-hidden="true"
              size={17}
              className="text-[var(--t-muted)]"
            />
            外呼规则与安全说明
          </span>
          <ChevronDown
            aria-hidden="true"
            className="text-[var(--t-muted)] transition-transform group-open:rotate-180"
            size={18}
          />
        </summary>
        <div className="border-t border-[var(--bd-hair)] px-4 py-3">
          <p className="text-sm leading-6 text-[var(--t-muted)]">
            系统只拨有效手机号；同一企业任意两个号码至少间隔 60 分钟。通话达到
            60
            秒会提示确认，确认结果后再暂停外呼。固定电话、永久禁呼和成交客户不会进入队列。
          </p>
        </div>
      </details>
    </div>
  );
}
