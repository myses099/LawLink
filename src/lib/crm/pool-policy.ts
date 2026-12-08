const DAY_MS = 86_400_000;

export type LeadPoolDecision =
  | { status: "CLOSED"; reason: "CLOSED" }
  | {
      status: "EXCLUDED";
      reason: "CONVERTED" | "OPEN_INTAKE" | "MATTER";
    }
  | { status: "PROTECTED"; until: Date }
  | { status: "SCHEDULED"; until: Date }
  | { status: "OWNED"; anchor: Date; idleDays: number }
  | {
      status: "WARNING";
      anchor: Date;
      idleDays: number;
      dueAt: Date;
    }
  | {
      status: "POOL";
      anchor: Date;
      idleDays: number;
      reason: "INACTIVITY" | "FOLLOW_UP_MISSED" | "MAX_OWNERSHIP";
    };

export function evaluateLeadPool(input: {
  now: Date;
  warningDays: number;
  graceDays: number;
  firstFollowUpHours: number;
  maxOwnershipDays?: number | null;
  ownerAssignedAt: Date | null;
  lastEffectiveFollowUpAt: Date | null;
  nextFollowUpAt: Date | null;
  protectionUntil: Date | null;
  poolStatus: string;
  stage?: string | null;
  firstFollowUpDueAt?: Date | null;
  hasOpenIntake: boolean;
  hasMatter: boolean;
  closedAt: Date | null;
}): LeadPoolDecision {
  if (input.closedAt) return { status: "CLOSED", reason: "CLOSED" };
  if (input.stage === "CONVERTED") {
    return { status: "EXCLUDED", reason: "CONVERTED" };
  }
  if (input.hasOpenIntake) {
    return { status: "EXCLUDED", reason: "OPEN_INTAKE" };
  }
  if (input.hasMatter) return { status: "EXCLUDED", reason: "MATTER" };
  if (input.protectionUntil && input.protectionUntil > input.now) {
    return { status: "PROTECTED", until: input.protectionUntil };
  }

  if (
    input.maxOwnershipDays &&
    input.ownerAssignedAt
  ) {
    const ownershipMs =
      input.now.getTime() - input.ownerAssignedAt.getTime();
    if (ownershipMs >= input.maxOwnershipDays * DAY_MS) {
      return {
        status: "POOL",
        anchor: input.ownerAssignedAt,
        idleDays: Math.floor(ownershipMs / DAY_MS),
        reason: "MAX_OWNERSHIP",
      };
    }
  }

  if (input.firstFollowUpDueAt && input.firstFollowUpDueAt <= input.now) {
    return {
      status: "POOL",
      anchor: input.ownerAssignedAt ?? input.now,
      idleDays: input.warningDays + input.graceDays,
      reason: "FOLLOW_UP_MISSED",
    };
  }

  if (input.nextFollowUpAt && input.nextFollowUpAt > input.now) {
    return { status: "SCHEDULED", until: input.nextFollowUpAt };
  }

  const anchor =
    input.lastEffectiveFollowUpAt ??
    input.ownerAssignedAt ??
    input.now;
  const idleMs = Math.max(0, input.now.getTime() - anchor.getTime());
  const idleDays = Math.floor(idleMs / DAY_MS);
  const enterPoolDays = input.warningDays + input.graceDays;

  if (idleDays >= enterPoolDays) {
    return { status: "POOL", anchor, idleDays, reason: "INACTIVITY" };
  }
  if (idleDays >= input.warningDays) {
    return {
      status: "WARNING",
      anchor,
      idleDays,
      dueAt: new Date(anchor.getTime() + enterPoolDays * DAY_MS),
    };
  }
  return { status: "OWNED", anchor, idleDays };
}
