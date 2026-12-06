"use client";

import { useState, useTransition } from "react";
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
  const [success, setSuccess] = useState(false);

  function remind() {
    setError("");
    setSuccess(false);
    startTransition(async () => {
      try {
        await sendCrmFollowUpReminder({ followUpId });
        setSuccess(true);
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
        disabled={pending}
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
      ) : success ? (
        <p role="status" className="mt-1.5 text-xs text-[var(--teal)]">
          已提醒销售
        </p>
      ) : null}
    </div>
  );
}
