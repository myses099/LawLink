"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import { setDialLeadIntentLevelAction } from "@/server/crm/dialer/actions";

export type DialIntentLevel = "A" | "B" | "C" | "D";

const LEVELS: Array<{
  level: DialIntentLevel;
  hint: string;
}> = [
  { level: "A", hint: "高意向" },
  { level: "B", hint: "重点跟进" },
  { level: "C", hint: "普通意向" },
  { level: "D", hint: "低意向" },
];

export function IntentGradeStrip({
  commandId,
  intentLevel,
  canWrite,
}: {
  commandId: string;
  intentLevel: DialIntentLevel | null;
  canWrite: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [saved, setSaved] = useState<DialIntentLevel | null>(intentLevel);
  const [error, setError] = useState("");

  if (!canWrite) return null;

  function selectLevel(level: DialIntentLevel) {
    setError("");
    startTransition(async () => {
      try {
        await setDialLeadIntentLevelAction({
          commandId,
          intentLevel: level,
        });
        setSaved(level);
        router.refresh();
      } catch (caught) {
        setError(
          caught instanceof ActionError
            ? caught.message
            : actionErrorMessage(caught) || "客户等级保存失败，请稍后重试",
        );
      }
    });
  }

  return (
    <div
      className="rounded-[10px] border border-[var(--bd-default)] bg-card px-3 py-3"
      role="group"
      aria-label="客户意向等级"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium text-[var(--t-secondary)]">
          客户等级
        </p>
        <p className="text-xs text-[var(--t-muted)]">
          {saved
            ? `当前 ${saved} 级意向`
            : "未标记，通话完成后默认 D"}
        </p>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-2">
        {LEVELS.map(({ level, hint }) => (
          <Button
            key={level}
            type="button"
            variant={saved === level ? "default" : "outline"}
            className="min-h-11"
            aria-label={`标记为 ${level} 级意向`}
            disabled={pending}
            onClick={() => selectLevel(level)}
          >
            <span className="font-semibold">{level}</span>
            <span className="text-[11px] opacity-75">{hint}</span>
          </Button>
        ))}
      </div>
      {error ? (
        <p role="alert" className="mt-2 text-xs text-[var(--red)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
