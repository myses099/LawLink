"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ChevronDown,
  CirclePause,
  CirclePlay,
  PhoneCall,
  PhoneOff,
  Smartphone,
  TimerReset,
  UserRound,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import {
  dialSetupFailureGuidance,
  shouldShowDialSetupFailure,
  type DialSetupFailureCode,
} from "@/lib/crm/dialer/setup-failure";
import {
  CRM_DIAL_COMMAND_STATUS_LABELS,
  CRM_DIAL_SESSION_STATUS_LABELS,
  CRM_DIAL_TECHNICAL_RESULT_LABELS,
  type CrmDialCommandStatus,
  type CrmDialSessionStatus,
  type CrmDialTechnicalResult,
} from "@/lib/crm/dialer/constants";
import {
  endDialSessionAction,
  pauseDialSessionAction,
  resumeDialSessionAction,
  startDialSessionAction,
} from "@/server/crm/dialer/actions";
import { DevicePairing, type DialConsoleDevice } from "./device-pairing";
import {
  IntentGradeStrip,
  type DialIntentLevel,
} from "./intent-grade-strip";
import { OutcomeStrip } from "./outcome-strip";

export type DialConsoleSession = {
  id: string;
  deviceId: string;
  status: CrmDialSessionStatus;
  pauseReason: string | null;
  pausedAt: string | null;
  processedCount: number;
  unansweredCount: number;
  connectedCount: number;
  wechatCount: number;
};

export type DialConsoleCall = {
  commandId: string;
  clientName: string;
  legalRepresentative: string | null;
  phoneMasked: string;
  phoneLast4: string;
  commandStatus: CrmDialCommandStatus;
  technicalResult: CrmDialTechnicalResult | null;
  durationSeconds: number;
  reachedDecisionMaker: boolean;
  businessResult: string | null;
  permanentlyBlocked: boolean;
  canMarkOutcome: boolean;
  canMarkDecisionMaker: boolean;
  intentLevel: DialIntentLevel | null;
};

export type DialConsoleSetupFailure = {
  deviceId: string;
  failureCode: DialSetupFailureCode;
  completedAt: string;
};

const IN_PROGRESS_COMMAND_STATUSES = new Set<CrmDialCommandStatus>([
  "PENDING",
  "RECEIVED",
  "DIALING",
  "CALL_ENDED",
]);

function errorMessage(caught: unknown, fallback: string) {
  if (caught instanceof ActionError) return caught.message;
  if (
    caught instanceof Error &&
    ("digest" in caught || caught.message.includes("Minified React error #441"))
  ) {
    return "外呼状态更新未完成，请刷新页面后重试。";
  }
  return actionErrorMessage(caught) || fallback;
}

export function CallConsole({
  canWrite,
  devices,
  session,
  call,
  pendingOutcome = null,
  decisionMakerCandidate = null,
  setupFailure = null,
}: {
  canWrite: boolean;
  devices: DialConsoleDevice[];
  session: DialConsoleSession | null;
  call: DialConsoleCall | null;
  pendingOutcome?: DialConsoleCall | null;
  decisionMakerCandidate?: DialConsoleCall | null;
  setupFailure?: DialConsoleSetupFailure | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const firstOnline =
    devices.find((device) => device.online)?.id ?? devices[0]?.id ?? "";
  const [deviceId, setDeviceId] = useState(session?.deviceId ?? firstOnline);
  const [error, setError] = useState("");
  const selectedDevice = devices.find((device) => device.id === deviceId);
  const deviceOnline = Boolean(selectedDevice?.online);
  const deviceLabel = (device: DialConsoleDevice) =>
    `${device.name} · ${device.online ? "在线" : "离线"} · ${device.id
      .slice(-6)
      .toUpperCase()}${device.appVersion ? ` · v${device.appVersion}` : ""}`;

  useEffect(() => {
    if (session?.deviceId) {
      if (deviceId !== session.deviceId) {
        setDeviceId(session.deviceId);
      }
      return;
    }
    if (devices.some((device) => device.id === deviceId)) {
      return;
    }
    setDeviceId(
      devices.find((device) => device.online)?.id ?? devices[0]?.id ?? "",
    );
  }, [deviceId, devices, session?.deviceId]);

  useEffect(() => {
    const refreshInterval =
      session || call || pendingOutcome || decisionMakerCandidate
        ? 2_000
        : 5_000;
    const timer = window.setInterval(() => router.refresh(), refreshInterval);
    return () => window.clearInterval(timer);
  }, [call, decisionMakerCandidate, pendingOutcome, router, session]);

  function run(action: () => Promise<unknown>, fallback: string) {
    setError("");
    startTransition(async () => {
      try {
        await action();
        router.refresh();
      } catch (caught) {
        setError(errorMessage(caught, fallback));
      }
    });
  }

  function start() {
    if (!deviceId) {
      setError("请先选择一台在线的外呼手机");
      return;
    }
    run(() => startDialSessionAction({ deviceId }), "外呼启动失败，请稍后重试");
  }

  const sessionLabel = session
    ? CRM_DIAL_SESSION_STATUS_LABELS[session.status]
    : "未开始";
  const callLabel = call
    ? CRM_DIAL_COMMAND_STATUS_LABELS[call.commandStatus]
    : "等待下发";
  const resumeBlocked = Boolean(
    call && IN_PROGRESS_COMMAND_STATUSES.has(call.commandStatus),
  );
  const secondaryPending =
    pendingOutcome && pendingOutcome.commandId !== call?.commandId
      ? pendingOutcome
      : null;
  const secondaryDecisionMaker =
    decisionMakerCandidate &&
    decisionMakerCandidate.commandId !== call?.commandId &&
    decisionMakerCandidate.commandId !== secondaryPending?.commandId
      ? decisionMakerCandidate
      : null;
  const visibleSetupFailure =
    setupFailure &&
    shouldShowDialSetupFailure({
      sessionStatus: session?.status ?? null,
      pauseReason: session?.pauseReason ?? null,
      sessionDeviceId: session?.deviceId ?? null,
      pausedAt: session?.pausedAt ?? null,
      selectedDeviceId: deviceId || null,
      failureDeviceId: setupFailure.deviceId,
      failureCompletedAt: setupFailure.completedAt,
    })
      ? dialSetupFailureGuidance(setupFailure.failureCode)
      : null;

  return (
    <div className="space-y-4">
      <section className="card overflow-hidden">
        <div className="space-y-4 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[var(--bg-sunken)] text-[var(--t-secondary)]">
                <Smartphone aria-hidden="true" size={19} />
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">
                  {selectedDevice?.name ?? "未绑定外呼手机"}
                </p>
                <p className="mt-0.5 text-xs text-[var(--t-muted)]">
                  {selectedDevice
                    ? `设备 ${selectedDevice.id.slice(-6).toUpperCase()}${
                        selectedDevice.appVersion
                          ? ` · v${selectedDevice.appVersion}`
                          : ""
                      } · `
                    : ""}
                  {deviceOnline
                    ? "设备在线，可以下发外呼指令"
                    : "设备离线，请检查 App 和前台服务"}
                  {session ? ` · 本次已处理 ${session.processedCount} 条` : ""}
                </p>
              </div>
            </div>
            <span
              className={
                deviceOnline
                  ? "rounded-full bg-[var(--teal-soft)] px-2.5 py-1 text-xs font-medium text-[var(--teal)]"
                  : "rounded-full bg-[var(--bg-sunken)] px-2.5 py-1 text-xs font-medium text-[var(--t-muted)]"
              }
            >
              {deviceOnline ? "手机在线" : "手机离线"}
            </span>
          </div>

          {devices.length > 1 ? (
            <label className="block text-xs text-[var(--t-muted)]">
              外呼手机
              <select
                aria-label="外呼手机"
                value={deviceId}
                onChange={(event) => setDeviceId(event.target.value)}
                className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
              >
                {devices.map((device) => (
                  <option key={device.id} value={device.id}>
                    {deviceLabel(device)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          <div className="flex flex-wrap gap-2 border-t border-[var(--bd-hair)] pt-4">
            {canWrite && !session ? (
              <Button
                type="button"
                size="lg"
                className="min-h-12 flex-1 sm:flex-none"
                disabled={pending || !deviceOnline}
                onClick={start}
              >
                <CirclePlay aria-hidden="true" />
                开始自动外呼
              </Button>
            ) : null}
            {canWrite && session?.status === "ACTIVE" ? (
              <Button
                type="button"
                size="lg"
                className="min-h-12 flex-1 sm:flex-none"
                disabled={pending}
                onClick={() =>
                  run(
                    () =>
                      pauseDialSessionAction({
                        sessionId: session.id,
                        pauseReason: "销售手动暂停",
                      }),
                    "暂停失败，请稍后重试",
                  )
                }
              >
                <CirclePause aria-hidden="true" />
                暂停
              </Button>
            ) : null}
            {canWrite &&
            (session?.status === "PAUSED" ||
              session?.status === "PAUSED_WECHAT") ? (
              <Button
                type="button"
                size="lg"
                className="min-h-12 flex-1 sm:flex-none"
                disabled={pending || !deviceOnline || resumeBlocked}
                onClick={() =>
                  run(
                    () =>
                      resumeDialSessionAction({
                        sessionId: session.id,
                      }),
                    "继续失败，请确认手机在线",
                  )
                }
              >
                <TimerReset aria-hidden="true" />
                继续
              </Button>
            ) : null}
            {canWrite && session ? (
              <Button
                type="button"
                variant="danger"
                className="min-h-12"
                disabled={pending}
                onClick={() =>
                  run(
                    () =>
                      endDialSessionAction({
                        sessionId: session.id,
                      }),
                    "结束失败，请先处理当前通话",
                  )
                }
              >
                <PhoneOff aria-hidden="true" />
                结束
              </Button>
            ) : null}
          </div>

          {!deviceOnline ? (
            <p className="rounded-[9px] border border-[var(--amber-line)] bg-[var(--amber-bg)] px-3 py-2 text-xs text-[var(--t-secondary)]">
              手机离线时不能开始或继续外呼，请保持外呼 App 联网并开启前台服务。
            </p>
          ) : null}
          {resumeBlocked ? (
            <p className="rounded-[9px] border border-[var(--amber-line)] bg-[var(--amber-bg)] px-3 py-2 text-xs text-[var(--t-secondary)]">
              当前电话尚未结束，不能继续下一条外呼。请先完成本次通话处理。
            </p>
          ) : null}
          {!canWrite ? (
            <p className="text-xs text-[var(--t-muted)]">
              当前账号可查看外呼状态，但没有控制权限。
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-[var(--red)]">
              {error}
            </p>
          ) : null}
        </div>
      </section>

      {visibleSetupFailure ? (
        <section
          role="alert"
          className="rounded-[12px] border border-[var(--red-line)] bg-[var(--red-bg)] p-4 text-[var(--red)]"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle
              aria-hidden="true"
              className="mt-0.5 shrink-0"
              size={19}
            />
            <div>
              <p className="text-sm font-semibold">
                {visibleSetupFailure.title}
              </p>
              <p className="mt-1 text-xs leading-5">
                {visibleSetupFailure.detail}
              </p>
            </div>
          </div>
        </section>
      ) : null}

      <section className="card">
        <div className="panel-head">
          <div className="panel-title">
            <UserRound className="ic" aria-hidden="true" />
            <span>当前外呼</span>
          </div>
          <span className="text-xs text-[var(--t-muted)]">
            会话：{sessionLabel}
          </span>
        </div>
        <div className="panel-body space-y-4">
          {call ? (
            <>
              <div className="rounded-[12px] border border-[var(--bd-default)] bg-[var(--bg-sunken)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-lg font-semibold text-foreground">
                      {call.clientName}
                    </p>
                    <p className="mt-1 flex flex-wrap items-center gap-2 font-mono text-sm text-[var(--t-secondary)]">
                      {call.phoneMasked}
                      {call.reachedDecisionMaker ? (
                        <span className="rounded-full bg-[var(--teal-soft)] px-2 py-0.5 font-sans text-[11px] font-medium text-[var(--teal)]">
                          负责人号码
                        </span>
                      ) : null}
                    </p>
                    <p className="mt-1 text-xs text-[var(--t-muted)]">
                      法定代表人：{call.legalRepresentative || "未记录"}
                    </p>
                  </div>
                  <div className="text-right">
                    <span className="inline-flex rounded-full bg-card px-2.5 py-1 text-xs font-medium text-foreground">
                      {call.technicalResult
                        ? CRM_DIAL_TECHNICAL_RESULT_LABELS[call.technicalResult]
                        : callLabel}
                    </span>
                    {call.durationSeconds > 0 ? (
                      <p className="mt-1.5 text-xs tabular-nums text-[var(--t-muted)]">
                        通话 {call.durationSeconds} 秒
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>
              <IntentGradeStrip
                key={`intent-${call.commandId}`}
                commandId={call.commandId}
                intentLevel={call.intentLevel}
                canWrite={canWrite}
              />
              {call.permanentlyBlocked ? (
                <p className="rounded-[9px] border border-[var(--red-line)] bg-[var(--red-bg)] px-3 py-2 text-xs text-[var(--red)]">
                  该客户已成交、已有案件/收案或永久禁呼，系统不展示外呼入口，也不会再次自动拨打。
                </p>
              ) : null}
              {canWrite &&
              (call.canMarkOutcome || call.canMarkDecisionMaker) ? (
                <OutcomeStrip
                  key={call.commandId}
                  commandId={call.commandId}
                  reachedDecisionMaker={call.reachedDecisionMaker}
                  canMarkDecisionMaker={call.canMarkDecisionMaker}
                  mode={
                    call.commandStatus === "COMPLETED" ||
                    call.commandStatus === "CALL_ENDED"
                      ? "connected"
                      : "wechat"
                  }
                  savedResult={call.businessResult}
                  requiresManualConfirmation={!call.technicalResult}
                />
              ) : null}
            </>
          ) : (
            <div className="rounded-[10px] border border-dashed border-[var(--bd-default)] px-4 py-5">
              <div className="flex items-center gap-3">
                <PhoneCall
                  aria-hidden="true"
                  className="shrink-0 text-[var(--t-faint)]"
                  size={20}
                />
                <div>
                  <p className="text-sm font-medium text-foreground">
                    暂无正在外呼的客户
                  </p>
                  <p className="mt-1 text-xs text-[var(--t-muted)]">
                    开始后，系统会按规则从公海选择手机号。
                  </p>
                </div>
              </div>
            </div>
          )}
        </div>
      </section>

      {secondaryPending ? (
        <OutcomeCard
          title="上一通待处理"
          call={secondaryPending}
          canWrite={canWrite}
          mode="connected"
        />
      ) : null}

      {session || secondaryDecisionMaker ? (
        <details className="group rounded-[12px] border border-[var(--bd-default)] bg-card">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-foreground marker:hidden [&::-webkit-details-marker]:hidden">
            <span>
              本次统计
              {session ? (
                <span className="ml-2 font-normal text-[var(--t-muted)]">
                  处理 {session.processedCount} · 接通 {session.connectedCount}
                </span>
              ) : null}
            </span>
            <ChevronDown
              aria-hidden="true"
              className="shrink-0 text-[var(--t-muted)] transition-transform group-open:rotate-180"
              size={18}
            />
          </summary>
          <div className="space-y-3 border-t border-[var(--bd-hair)] p-4">
            {session ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  ["已处理", session.processedCount],
                  ["未接", session.unansweredCount],
                  ["接通", session.connectedCount],
                  ["微信暂停", session.wechatCount],
                ].map(([label, value]) => (
                  <div
                    key={String(label)}
                    className="rounded-[10px] bg-[var(--bg-sunken)] p-3"
                  >
                    <p className="text-xs text-[var(--t-muted)]">{label}</p>
                    <p className="mt-1 text-xl font-semibold tabular-nums text-foreground">
                      {value}
                    </p>
                  </div>
                ))}
              </div>
            ) : null}
            {secondaryDecisionMaker ? (
              <OutcomeCard
                title="最近接通待标记"
                call={secondaryDecisionMaker}
                canWrite={canWrite}
                mode="decision-maker"
              />
            ) : null}
          </div>
        </details>
      ) : null}

      <details
        className="group rounded-[12px] border border-[var(--bd-default)] bg-card"
        open={devices.length === 0}
      >
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-medium text-foreground marker:hidden [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2">
            <Smartphone
              aria-hidden="true"
              size={17}
              className="text-[var(--t-muted)]"
            />
            设备与配对
          </span>
          <span className="flex items-center gap-2 text-xs font-normal text-[var(--t-muted)]">
            {devices.length > 0 ? `${devices.length} 台设备` : "尚未绑定"}
            <ChevronDown
              aria-hidden="true"
              className="transition-transform group-open:rotate-180"
              size={18}
            />
          </span>
        </summary>
        <div className="border-t border-[var(--bd-hair)] p-4">
          <DevicePairing devices={devices} canWrite={canWrite} />
        </div>
      </details>
    </div>
  );
}

function OutcomeCard({
  title,
  call,
  canWrite,
  mode,
}: {
  title: string;
  call: DialConsoleCall;
  canWrite: boolean;
  mode: "connected" | "decision-maker";
}) {
  const callLabel = CRM_DIAL_COMMAND_STATUS_LABELS[call.commandStatus];
  return (
    <section className="card" aria-label={title}>
      <div className="panel-head">
        <div className="panel-title">
          <PhoneCall className="ic" aria-hidden="true" />
          <span>{title}</span>
        </div>
        <span className="text-xs text-[var(--t-muted)]">{callLabel}</span>
      </div>
      <div className="panel-body space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground">
              {call.clientName}
            </p>
            <p className="mt-1 font-mono text-xs text-[var(--t-muted)]">
              {call.phoneMasked} · 通话 {call.durationSeconds} 秒
            </p>
            <p className="mt-1 text-xs text-[var(--t-muted)]">
              法定代表人：{call.legalRepresentative || "未记录"}
            </p>
          </div>
          {call.reachedDecisionMaker ? (
            <span className="rounded-full bg-[var(--teal-soft)] px-2.5 py-1 text-xs font-medium text-[var(--teal)]">
              负责人号码
            </span>
          ) : null}
        </div>
        <IntentGradeStrip
          key={`intent-${call.commandId}`}
          commandId={call.commandId}
          intentLevel={call.intentLevel}
          canWrite={canWrite}
        />
        {call.permanentlyBlocked ? (
          <p className="rounded-[9px] border border-[var(--red-line)] bg-[var(--red-bg)] px-3 py-2 text-xs text-[var(--red)]">
            该客户已成交、已有案件/收案或永久禁呼，不再进入外呼队列。
          </p>
        ) : null}
        {canWrite && (call.canMarkOutcome || call.canMarkDecisionMaker) ? (
          <OutcomeStrip
            key={call.commandId}
            commandId={call.commandId}
            reachedDecisionMaker={call.reachedDecisionMaker}
            canMarkDecisionMaker={call.canMarkDecisionMaker}
            mode={mode}
            savedResult={call.businessResult}
          />
        ) : null}
      </div>
    </section>
  );
}
