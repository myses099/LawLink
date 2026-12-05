import type {
  CrmDialBlockReason,
  CrmDialBlockScope,
  CrmDialBlockType,
  CrmDialTechnicalResult,
  CrmPhoneRole,
  CrmPhoneType,
} from "@prisma/client";
import { shParts } from "@/lib/ui/sh-time";

export type DialPolicySettings = {
  enabled: boolean;
  timezone: "Asia/Shanghai";
  workdayStartMinute: number;
  workdayEndMinute: number;
  lunchStartMinute: number;
  lunchEndMinute: number;
  companyIntervalMinutes: number;
  companyDistinctNumberLimit24h: number;
  companyAttemptLimit24h: number;
  unansweredLimit24h: number;
  unansweredIntervalMinutes: number;
  phoneAttemptLimit72h: number;
  rateLimitCooldownDays: number;
  shortCallThresholdSeconds: number;
  connectedCooldownHours: number;
};

export const DEFAULT_DIAL_POLICY_SETTINGS: DialPolicySettings = {
  enabled: true,
  timezone: "Asia/Shanghai",
  workdayStartMinute: 9 * 60,
  workdayEndMinute: 18 * 60,
  lunchStartMinute: 12 * 60,
  lunchEndMinute: 14 * 60,
  companyIntervalMinutes: 60,
  companyDistinctNumberLimit24h: 2,
  companyAttemptLimit24h: 3,
  unansweredLimit24h: 2,
  unansweredIntervalMinutes: 4 * 60,
  phoneAttemptLimit72h: 3,
  rateLimitCooldownDays: 7,
  shortCallThresholdSeconds: 10,
  connectedCooldownHours: 24,
};

export const DIAL_POLICY_REASON_CODES = [
  "DIALING_DISABLED",
  "OUTSIDE_WORKING_HOURS",
  "PHONE_INACTIVE",
  "PHONE_NOT_MOBILE",
  "PHONE_AUTO_DIAL_DISALLOWED",
  "PERMANENT_COMPANY_BLOCK",
  "PERMANENT_PHONE_BLOCK",
  "TEMPORARY_COMPANY_BLOCK",
  "TEMPORARY_PHONE_BLOCK",
  "FUZZY_COMPANY_CONFLICT",
  "COMPANY_ACTIVE_LEASE",
  "PHONE_ALREADY_CONNECTED",
  "COMPANY_CONNECTED_COOLDOWN",
  "PHONE_ATTEMPT_LIMIT_72H",
  "UNANSWERED_LIMIT_24H",
  "UNANSWERED_INTERVAL",
  "COMPANY_DISTINCT_NUMBER_LIMIT_24H",
  "COMPANY_ATTEMPT_LIMIT_24H",
  "COMPANY_INTERVAL",
  "NO_PHONE_RECORD",
  "LOWER_RANKED_WITHIN_COMPANY",
] as const;
export type DialPolicyReasonCode =
  (typeof DIAL_POLICY_REASON_CODES)[number];

export type DialPolicyReasonScope =
  | "GLOBAL"
  | "COMPANY"
  | "PHONE";

export type DialPolicyReason = {
  code: DialPolicyReasonCode;
  scope?: DialPolicyReasonScope;
  blockReason?: CrmDialBlockReason;
  retryAt?: Date;
};

export type DialCandidateSnapshot = {
  companyKey: string;
  phoneKey: string;
  phoneType: CrmPhoneType;
  active: boolean;
  autoDialAllowed: boolean;
  role: CrmPhoneRole;
  sourceConfidence: number;
  isPrimary: boolean;
  lastSuccessAt: Date | null;
};

export type DialBlockSnapshot = {
  scope: CrmDialBlockScope;
  scopeKey: string;
  type: CrmDialBlockType;
  reason: CrmDialBlockReason;
  effectiveFrom: Date;
  expiresAt: Date | null;
  clearedAt: Date | null;
};

export type DialAttemptSnapshot = {
  companyKey: string;
  phoneKey: string;
  technicalResult: CrmDialTechnicalResult | null;
  occurredAt: Date;
  endedAt: Date | null;
};

export type DialLeaseSnapshot = {
  companyKey: string;
  expiresAt: Date;
};

export type DialPolicyEvaluationInput = {
  now: Date;
  settings: DialPolicySettings;
  candidate: DialCandidateSnapshot;
  blocks: DialBlockSnapshot[];
  attempts: DialAttemptSnapshot[];
  activeLease: DialLeaseSnapshot | null;
  fuzzyCompanyConflict: boolean;
};

export type DialPolicyDecision =
  | { eligible: true; reasons: [] }
  | { eligible: false; reasons: DialPolicyReason[] };

const ROLE_PRIORITY: Record<CrmPhoneRole, number> = {
  DECISION_MAKER: 4,
  CONTACT: 3,
  SWITCHBOARD: 2,
  OTHER: 1,
};

function reject(...reasons: DialPolicyReason[]): DialPolicyDecision {
  return { eligible: false, reasons };
}

function reason(
  code: DialPolicyReasonCode,
  scope?: DialPolicyReasonScope,
  extras: Pick<DialPolicyReason, "blockReason" | "retryAt"> = {},
): DialPolicyReason {
  return {
    code,
    ...(scope ? { scope } : {}),
    ...(extras.blockReason
      ? { blockReason: extras.blockReason }
      : {}),
    ...(extras.retryAt ? { retryAt: extras.retryAt } : {}),
  };
}

function isWithinWorkingHours(
  now: Date,
  settings: DialPolicySettings,
) {
  const parts = shParts(now);
  if (parts.w < 1 || parts.w > 5) return false;
  const minute = parts.hh * 60 + parts.mm;
  const morning =
    minute >= settings.workdayStartMinute &&
    minute < settings.lunchStartMinute;
  const afternoon =
    minute >= settings.lunchEndMinute &&
    minute < settings.workdayEndMinute;
  return morning || afternoon;
}

function isActiveBlock(
  block: DialBlockSnapshot,
  now: Date,
) {
  if (block.clearedAt || block.effectiveFrom.getTime() > now.getTime()) {
    return false;
  }
  return (
    block.type === "PERMANENT" ||
    (block.expiresAt !== null &&
      block.expiresAt.getTime() > now.getTime())
  );
}

function latestDate(dates: Date[]): Date | null {
  if (dates.length === 0) return null;
  return new Date(Math.max(...dates.map((date) => date.getTime())));
}

function afterDays(date: Date, days: number) {
  return new Date(date.getTime() + days * 86_400_000);
}

function latestCountCapTrigger(
  attempts: DialAttemptSnapshot[],
  limit: number,
  windowMs: number,
): Date | null {
  if (limit <= 0) return null;
  const ordered = [...attempts].sort(
    (left, right) =>
      left.occurredAt.getTime() - right.occurredAt.getTime(),
  );
  let left = 0;
  let latestTrigger: Date | null = null;
  for (let right = 0; right < ordered.length; right += 1) {
    const windowStart =
      ordered[right].occurredAt.getTime() - windowMs;
    while (
      left <= right &&
      ordered[left].occurredAt.getTime() <= windowStart
    ) {
      left += 1;
    }
    if (right - left + 1 === limit) {
      latestTrigger = ordered[right].occurredAt;
    }
  }
  return latestTrigger;
}

type DistinctCapEpisode = {
  triggerAt: Date;
  phoneKeys: Set<string>;
};

function latestDistinctCapEpisode(
  attempts: DialAttemptSnapshot[],
  limit: number,
  windowMs: number,
): DistinctCapEpisode | null {
  if (limit <= 0) return null;
  const ordered = [...attempts].sort(
    (left, right) =>
      left.occurredAt.getTime() - right.occurredAt.getTime(),
  );
  const counts = new Map<string, number>();
  let left = 0;
  let latestTrigger: DistinctCapEpisode | null = null;
  for (let right = 0; right < ordered.length; right += 1) {
    const windowStart =
      ordered[right].occurredAt.getTime() - windowMs;
    while (
      left <= right &&
      ordered[left].occurredAt.getTime() <= windowStart
    ) {
      const expired = ordered[left];
      const count = (counts.get(expired.phoneKey) ?? 1) - 1;
      if (count === 0) {
        counts.delete(expired.phoneKey);
      } else {
        counts.set(expired.phoneKey, count);
      }
      left += 1;
    }
    const phoneKey = ordered[right].phoneKey;
    const wasPresent = counts.has(phoneKey);
    counts.set(phoneKey, (counts.get(phoneKey) ?? 0) + 1);
    if (!wasPresent && counts.size === limit) {
      latestTrigger = {
        triggerAt: ordered[right].occurredAt,
        phoneKeys: new Set(counts.keys()),
      };
    }
  }
  return latestTrigger;
}

function activeCapRetryAt(
  triggerAt: Date | null,
  now: Date,
  cooldownDays: number,
): Date | null {
  if (!triggerAt) return null;
  const retryAt = afterDays(triggerAt, cooldownDays);
  return now.getTime() < retryAt.getTime() ? retryAt : null;
}

export function evaluateDialPolicy(
  input: DialPolicyEvaluationInput,
): DialPolicyDecision {
  const { now, settings, candidate } = input;

  if (!settings.enabled) {
    return reject(reason("DIALING_DISABLED", "GLOBAL"));
  }
  if (!isWithinWorkingHours(now, settings)) {
    return reject(reason("OUTSIDE_WORKING_HOURS", "GLOBAL"));
  }

  const permanentCompany = input.blocks.find(
    (block) =>
      block.scope === "COMPANY" &&
      block.scopeKey === candidate.companyKey &&
      block.type === "PERMANENT" &&
      isActiveBlock(block, now),
  );
  if (permanentCompany) {
    return reject(
      reason("PERMANENT_COMPANY_BLOCK", "COMPANY", {
        blockReason: permanentCompany.reason,
      }),
    );
  }

  const permanentPhone = input.blocks.find(
    (block) =>
      block.scope === "PHONE" &&
      block.scopeKey === candidate.phoneKey &&
      block.type === "PERMANENT" &&
      isActiveBlock(block, now),
  );
  if (permanentPhone) {
    return reject(
      reason("PERMANENT_PHONE_BLOCK", "PHONE", {
        blockReason: permanentPhone.reason,
      }),
    );
  }

  const eligibilityReasons: DialPolicyReason[] = [];
  if (!candidate.active) {
    eligibilityReasons.push(reason("PHONE_INACTIVE", "PHONE"));
  }
  if (candidate.phoneType !== "MOBILE") {
    eligibilityReasons.push(reason("PHONE_NOT_MOBILE", "PHONE"));
  }
  if (!candidate.autoDialAllowed) {
    eligibilityReasons.push(
      reason("PHONE_AUTO_DIAL_DISALLOWED", "PHONE"),
    );
  }
  if (eligibilityReasons.length > 0) {
    return reject(...eligibilityReasons);
  }

  const temporaryCompany = input.blocks.find(
    (block) =>
      block.scope === "COMPANY" &&
      block.scopeKey === candidate.companyKey &&
      block.type === "TEMPORARY" &&
      isActiveBlock(block, now),
  );
  if (temporaryCompany) {
    return reject(
      reason("TEMPORARY_COMPANY_BLOCK", "COMPANY", {
        blockReason: temporaryCompany.reason,
      }),
    );
  }

  const temporaryPhone = input.blocks.find(
    (block) =>
      block.scope === "PHONE" &&
      block.scopeKey === candidate.phoneKey &&
      block.type === "TEMPORARY" &&
      isActiveBlock(block, now),
  );
  if (temporaryPhone) {
    return reject(
      reason("TEMPORARY_PHONE_BLOCK", "PHONE", {
        blockReason: temporaryPhone.reason,
      }),
    );
  }

  if (input.fuzzyCompanyConflict) {
    return reject(reason("FUZZY_COMPANY_CONFLICT", "COMPANY"));
  }

  if (
    input.activeLease &&
    input.activeLease.companyKey === candidate.companyKey &&
    input.activeLease.expiresAt.getTime() > now.getTime()
  ) {
    return reject(reason("COMPANY_ACTIVE_LEASE", "COMPANY"));
  }

  const eligibleAttempts = input.attempts.filter(
    (attempt) =>
      attempt.technicalResult !== null &&
      attempt.occurredAt.getTime() <= now.getTime(),
  );
  const phoneAttempts = eligibleAttempts.filter(
    (attempt) => attempt.phoneKey === candidate.phoneKey,
  );
  const companyAttempts = eligibleAttempts.filter(
    (attempt) => attempt.companyKey === candidate.companyKey,
  );

  if (
    phoneAttempts.some(
      (attempt) => attempt.technicalResult === "CONNECTED",
    )
  ) {
    return reject(reason("PHONE_ALREADY_CONNECTED", "PHONE"));
  }

  const connectedCooldownStart = new Date(
    now.getTime() - settings.connectedCooldownHours * 3_600_000,
  );
  const hasCompanyConnectedCooldown = companyAttempts.some(
    (attempt) => {
      if (attempt.technicalResult !== "CONNECTED") return false;
      const cooldownAnchor = attempt.endedAt ?? attempt.occurredAt;
      return (
        cooldownAnchor.getTime() <= now.getTime() &&
        cooldownAnchor.getTime() >
          connectedCooldownStart.getTime()
      );
    },
  );
  if (hasCompanyConnectedCooldown) {
    return reject(
      reason("COMPANY_CONNECTED_COOLDOWN", "COMPANY"),
    );
  }

  const limitReasons: DialPolicyReason[] = [];
  const unansweredWindowStart = new Date(
    now.getTime() - 24 * 3_600_000,
  );
  const unanswered = phoneAttempts.filter(
    (attempt) =>
      (attempt.technicalResult === "NO_ANSWER" ||
        attempt.technicalResult === "SHORT_CALL") &&
      attempt.occurredAt.getTime() >
        unansweredWindowStart.getTime(),
  );
  if (unanswered.length >= settings.unansweredLimit24h) {
    limitReasons.push(
      reason("UNANSWERED_LIMIT_24H", "PHONE"),
    );
  }

  const latestUnanswered = latestDate(
    unanswered.map((attempt) => attempt.occurredAt),
  );
  if (
    latestUnanswered &&
    now.getTime() - latestUnanswered.getTime() <
      settings.unansweredIntervalMinutes * 60_000
  ) {
    limitReasons.push(reason("UNANSWERED_INTERVAL", "PHONE"));
  }

  const phoneCapRetryAt = activeCapRetryAt(
    latestCountCapTrigger(
      phoneAttempts,
      settings.phoneAttemptLimit72h,
      72 * 3_600_000,
    ),
    now,
    settings.rateLimitCooldownDays,
  );
  if (phoneCapRetryAt) {
    limitReasons.push(
      reason("PHONE_ATTEMPT_LIMIT_72H", "PHONE", {
        retryAt: phoneCapRetryAt,
      }),
    );
  }

  const company24h = companyAttempts.filter(
    (attempt) =>
      attempt.occurredAt.getTime() >
      now.getTime() - 24 * 3_600_000,
  );
  const companyDistinctEpisode = latestDistinctCapEpisode(
    companyAttempts,
    settings.companyDistinctNumberLimit24h,
    24 * 3_600_000,
  );
  const companyDistinctRetryAt = activeCapRetryAt(
    companyDistinctEpisode?.triggerAt ?? null,
    now,
    settings.rateLimitCooldownDays,
  );
  if (
    companyDistinctRetryAt &&
    companyDistinctEpisode &&
    !companyDistinctEpisode.phoneKeys.has(candidate.phoneKey)
  ) {
    limitReasons.push(
      reason("COMPANY_DISTINCT_NUMBER_LIMIT_24H", "COMPANY", {
        retryAt: companyDistinctRetryAt,
      }),
    );
  }

  const companyTotalRetryAt = activeCapRetryAt(
    latestCountCapTrigger(
      companyAttempts,
      settings.companyAttemptLimit24h,
      24 * 3_600_000,
    ),
    now,
    settings.rateLimitCooldownDays,
  );
  if (companyTotalRetryAt) {
    limitReasons.push(
      reason("COMPANY_ATTEMPT_LIMIT_24H", "COMPANY", {
        retryAt: companyTotalRetryAt,
      }),
    );
  }

  const latestCompanyAttempt = latestDate(
    company24h.map((attempt) => attempt.occurredAt),
  );
  if (
    latestCompanyAttempt &&
    now.getTime() - latestCompanyAttempt.getTime() <
      settings.companyIntervalMinutes * 60_000
  ) {
    limitReasons.push(reason("COMPANY_INTERVAL", "COMPANY"));
  }

  return limitReasons.length === 0
    ? { eligible: true, reasons: [] }
    : reject(...limitReasons);
}

export function compareDialCandidates<
  T extends DialCandidateSnapshot & { stableKey: string },
>(left: T, right: T) {
  const roleDifference =
    ROLE_PRIORITY[right.role] - ROLE_PRIORITY[left.role];
  if (roleDifference !== 0) return roleDifference;

  const confidenceDifference =
    right.sourceConfidence - left.sourceConfidence;
  if (confidenceDifference !== 0) return confidenceDifference;

  if (left.isPrimary !== right.isPrimary) {
    return left.isPrimary ? -1 : 1;
  }

  const leftSuccess = left.lastSuccessAt?.getTime() ?? -1;
  const rightSuccess = right.lastSuccessAt?.getTime() ?? -1;
  if (leftSuccess !== rightSuccess) {
    return rightSuccess - leftSuccess;
  }

  const companyDifference = left.companyKey.localeCompare(
    right.companyKey,
  );
  if (companyDifference !== 0) return companyDifference;
  return left.stableKey.localeCompare(right.stableKey);
}

export function rankDialCandidates<
  T extends DialCandidateSnapshot & { stableKey: string },
>(candidates: T[]): T[] {
  const selectedCompanies = new Set<string>();
  const ranked: T[] = [];
  for (const candidate of [...candidates].sort(compareDialCandidates)) {
    if (selectedCompanies.has(candidate.companyKey)) continue;
    selectedCompanies.add(candidate.companyKey);
    ranked.push(candidate);
  }
  return ranked;
}

export function classifyDialCallResult(
  durationSeconds: number,
  shortCallThresholdSeconds =
    DEFAULT_DIAL_POLICY_SETTINGS.shortCallThresholdSeconds,
): CrmDialTechnicalResult {
  if (
    !Number.isSafeInteger(durationSeconds) ||
    durationSeconds < 0
  ) {
    return "UNKNOWN";
  }
  if (durationSeconds === 0) return "NO_ANSWER";
  if (durationSeconds < shortCallThresholdSeconds) {
    return "SHORT_CALL";
  }
  return "CONNECTED";
}
