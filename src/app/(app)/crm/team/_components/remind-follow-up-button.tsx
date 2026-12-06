"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { BellRing, LoaderCircle } from "lucide-react";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import { sendCrmFollowUpReminder } from "@/server/crm/follow-up-reminders";

export function RemindFollowUpButton({
  followUpId,
}: {
  followUpId: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState("");
  const [cooldownUntil, setCooldownUntil] = useState<number | null>(null);
  const coolingDown = cooldownUntil !== null;

  useEffect(() => {
    if (cooldownUntil === null) return;
    const remaining = cooldownUntil - Date.now();
    if (remaining <= 0) {
      setCooldownUntil(null);
      return;
    }
    const timer = setTimeout(() => {
      setCooldownUntil(null);
    }, remaining);
    return () => clearTimeout(timer);
  }, [cooldownUntil]);

  function remind() {
    if (pending || coolingDown) return;
    setError("");
    startTransition(async () => {
      try {
        await sendCrmFollowUpReminder({ followUpId });
        setCooldownUntil(Date.now() + 60 * 60 * 1000);
        router.refresh();
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) || "催办失败，请稍后重试",
        );
      }
    });
  }

  return (
    <div className="shrink-0 text-right">
      <button
        type="button"
        onClick={remind}
        disabled={pending || coolingDown}
        className="flex min-h-11 items-center gap-1.5 rounded-[9px] border border-[var(--bd-default)] px-3 text-xs font-medium text-[var(--t-secondary)] disabled:cursor-wait disabled:opacity-60"
      >
        {pending ? (
          <LoaderCircle
            aria-hidden="true"
            className="animate-spin"
            size={14}
          />
        ) : (
          <BellRing aria-hidden="true" size={14} />
        )}
        催办
      </button>
      {error ? (
        <p role="alert" className="mt-1.5 max-w-48 text-xs text-[var(--red)]">
          {error}
        </p>
      ) : coolingDown ? (
        <p role="status" className="mt-1.5 text-xs text-[var(--teal)]">
          一小时内已提醒
        </p>
      ) : null}
    </div>
  );
}
