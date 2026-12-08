"use client";

import { useEffect, useRef } from "react";
import { Label } from "@/components/ui/label";

export const equipmentSelectClass = "h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 text-base shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm";

export function EquipmentField({ id, label, hint, children }: {
  id: string; label: string; hint?: string; children: React.ReactNode;
}) {
  return <div className="min-w-0 space-y-1.5">
    <Label htmlFor={id}>{label}</Label>
    {children}
    {hint && <p id={`${id}-hint`} className="text-sm text-muted-foreground">{hint}</p>}
  </div>;
}

export function EquipmentFeedback({ error, success }: { error?: string; success?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) ref.current?.focus(); }, [error]);
  return error ? <p ref={ref} role="alert" tabIndex={-1} className="rounded-md border border-destructive/40 px-3 py-2 text-sm text-destructive">
    {error}
  </p> : success ? <p role="status" className="text-sm font-medium">{success}</p> : null;
}
