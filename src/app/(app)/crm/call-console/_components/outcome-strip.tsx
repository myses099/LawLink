"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CalendarClock,
  MessageCircle,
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
  | "WECHAT_ADDED"
  | "EXPLICIT_REFUSAL"
  | "COMPLAINT"
  | "FOLLOW_UP";

export function OutcomeStrip({
  commandId,
  reachedDecisionMaker,
}: {
  commandId: string;
  reachedDecisionMaker: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [decisionMaker, setDecisionMaker] = useState(
    reachedDecisionMaker,
  );
  const [saved, setSaved] = useState<BusinessResult | null>(null);

  function record(result: BusinessResult) {
    setError("");
    startTransition(async () => {
      try {
        await recordDialBusinessResultAction({
          commandId,
          result,
        });
        setSaved(result);
        router.refresh();
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) ||
                "通话结果保存失败，请稍后重试",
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
            : actionErrorMessage(caught) ||
                "负责人标记失败，请稍后重试",
        );
      }
    });
  }

  return (
    <div
      className="rounded-[12px] border border-[var(--teal-line)] bg-[var(--teal-soft)] p-3"
      aria-label="接通后快捷处理"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">
          接通后快捷处理
        </p>
        {decisionMaker ? (
          <span className="rounded-full bg-card px-2.5 py-1 text-xs font-medium text-[var(--teal)]">
            负责人号码
          </span>
        ) : null}
      </div>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        <Button
          type="button"
          variant="outline"
          disabled={pending || Boolean(saved)}
          onClick={() => record("WECHAT_ADDED")}
        >
          <MessageCircle aria-hidden="true" />
          已加微信
        </Button>
        <Button
          type="button"
          variant="danger"
          disabled={pending || Boolean(saved)}
          onClick={() => record("EXPLICIT_REFUSAL")}
        >
          <UserX aria-hidden="true" />
          客户拒绝
        </Button>
        <Button
          type="button"
          variant="danger"
          disabled={pending || Boolean(saved)}
          onClick={() => record("COMPLAINT")}
        >
          <AlertTriangle aria-hidden="true" />
          投诉
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending || decisionMaker}
          onClick={markDecisionMaker}
        >
          <UserCheck aria-hidden="true" />
          这是负责人
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={pending || Boolean(saved)}
          onClick={() => record("FOLLOW_UP")}
        >
          <CalendarClock aria-hidden="true" />
          继续跟进
        </Button>
      </div>
      <p className="mt-2 text-xs text-[var(--t-muted)]">
        不操作：系统已创建 3 天后跟进提醒，不会自动重拨。
      </p>
      {saved ? (
        <p role="status" className="mt-2 text-xs font-medium text-[var(--teal)]">
          结果已保存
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
