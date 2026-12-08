"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CalendarClock,
  ChevronDown,
  MessageCircle,
  PhoneMissed,
  UserCheck,
  UserX,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import {
  markDialDecisionMakerAction,
  recordDialBusinessResultAction,
} from "@/server/crm/dialer/actions";

type BusinessResult =
  "WECHAT_ADDED" | "EXPLICIT_REFUSAL" | "COMPLAINT" | "FOLLOW_UP";

type OutcomeMode = "wechat" | "connected" | "decision-maker";

export function OutcomeStrip({
  commandId,
  reachedDecisionMaker,
  canMarkDecisionMaker,
  mode,
  savedResult,
  requiresManualConfirmation = false,
}: {
  commandId: string;
  reachedDecisionMaker: boolean;
  canMarkDecisionMaker: boolean;
  mode: OutcomeMode;
  savedResult: string | null;
  requiresManualConfirmation?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [decisionMaker, setDecisionMaker] = useState(reachedDecisionMaker);
  const [saved, setSaved] = useState<string | null>(savedResult);
  const hasSavedResult = Boolean(saved || savedResult);
  const decisionMarkerVisible = canMarkDecisionMaker && !decisionMaker;
  const advancedActionAvailable = !hasSavedResult || decisionMarkerVisible;

  function record(result: BusinessResult, label: string) {
    setError("");
    startTransition(async () => {
      try {
        await recordDialBusinessResultAction({
          commandId,
          result,
        });
        setSaved(label);
        router.refresh();
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) || "通话结果保存失败，请稍后重试",
        );
      }
    });
  }

  function markDecisionMaker() {
    setError("");
    startTransition(async () => {
      try {
        await markDialDecisionMakerAction({ commandId });
        setDecisionMaker(true);
        router.refresh();
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) || "负责人标记失败，请稍后重试",
        );
      }
    });
  }

  if (mode === "decision-maker") {
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--teal-line)] bg-[var(--teal-soft)] px-3 py-2.5"
        role="group"
        aria-label="负责人号码标记"
      >
        <p className="text-xs text-[var(--t-secondary)]">
          该号码已接通，可补充标记为负责人。
        </p>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={pending}
          onClick={markDecisionMaker}
        >
          <UserCheck aria-hidden="true" />
          这是负责人
        </Button>
        {error ? (
          <p role="alert" className="w-full text-xs text-[var(--red)]">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="rounded-[12px] border border-[var(--teal-line)] bg-[var(--teal-soft)] p-3"
      role="group"
      aria-label="接通后快捷处理"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">
          {requiresManualConfirmation
            ? "通话已满 60 秒，请确认已与客户通话"
            : "接通后快捷处理"}
        </p>
        {decisionMaker ? (
          <span className="rounded-full bg-card px-2.5 py-1 text-xs font-medium text-[var(--teal)]">
            负责人号码
          </span>
        ) : null}
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-3">
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={pending || hasSavedResult}
          onClick={() => record("WECHAT_ADDED", "已加微信")}
        >
          <MessageCircle aria-hidden="true" />
          已加微信
        </Button>
        {mode === "wechat" ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={pending || hasSavedResult}
            onClick={() => record("FOLLOW_UP", "暂未加成功")}
          >
            <PhoneMissed aria-hidden="true" />
            暂未加成功
          </Button>
        ) : null}
        <Button
          type="button"
          variant="danger"
          className="min-h-11"
          disabled={pending || hasSavedResult}
          onClick={() => record("EXPLICIT_REFUSAL", "客户拒绝")}
        >
          <UserX aria-hidden="true" />
          客户拒绝
        </Button>
        {mode === "connected" ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={pending || hasSavedResult}
            onClick={() => record("FOLLOW_UP", "继续跟进")}
          >
            <CalendarClock aria-hidden="true" />
            继续跟进
          </Button>
        ) : null}
      </div>

      {advancedActionAvailable ? (
        <details className="group mt-3 rounded-[10px] border border-[var(--teal-line)] bg-card/70">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-3 text-xs font-medium text-[var(--t-secondary)] marker:hidden [&::-webkit-details-marker]:hidden">
            更多处理
            <ChevronDown
              aria-hidden="true"
              className="transition-transform group-open:rotate-180"
              size={16}
            />
          </summary>
          <div className="border-t border-[var(--bd-hair)] p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <Button
                type="button"
                variant="danger"
                className="min-h-11"
                disabled={pending || hasSavedResult}
                onClick={() => record("COMPLAINT", "投诉")}
              >
                <AlertTriangle aria-hidden="true" />
                投诉
              </Button>
              {decisionMarkerVisible ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  disabled={pending}
                  onClick={markDecisionMaker}
                >
                  <UserCheck aria-hidden="true" />
                  这是负责人
                </Button>
              ) : null}
            </div>
            <p className="mt-3 text-xs leading-5 text-[var(--t-muted)]">
              {requiresManualConfirmation
                ? "系统无法从振铃时长判断是否接通；请在你确认通话后手动标记，系统不会自动暂停或猜测接通。"
                : "不操作：系统已创建 3 天后跟进提醒，不会自动重拨。"}
            </p>
          </div>
        </details>
      ) : null}

      {saved ? (
        <p
          role="status"
          className="mt-2 text-xs font-medium text-[var(--teal)]"
        >
          {saved}已保存
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-xs text-[var(--red)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
