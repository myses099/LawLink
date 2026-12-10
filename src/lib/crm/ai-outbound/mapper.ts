import type { LeadIntentLevel } from "@prisma/client";
import {
  normalizeIndividualInputPhone,
} from "@/lib/enterprise/contact-phone";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";

type RawRecord = {
  id?: unknown;
  callee?: unknown;
  intention_results?: unknown;
  calldate?: unknown;
  answerdate?: unknown;
  duration?: unknown;
};

type RawQuality = {
  intention_tag_log?: {
    display?: unknown;
  } | null;
  record_llm_intention_tag?: Array<{
    llm_intention_tag?: {
      name?: unknown;
    } | null;
  }>;
} | null;

export type AiOutboundLeadCandidate = {
  provider: "telrobot";
  externalTaskId: string;
  externalRecordId: string;
  externalTaskName: string;
  phone: string;
  phoneKey: string;
  phoneLast4: string;
  intentLevel: LeadIntentLevel;
  intentionTag: string;
  summary: string;
  tags: string[];
  callStartedAt: Date;
  callAnsweredAt: Date | null;
  durationMs: number;
  title: string;
  sourceName: string;
};

export type AiOutboundMapResult =
  | { ok: true; lead: AiOutboundLeadCandidate }
  | {
      ok: false;
      code:
        | "UNSUPPORTED_INTENTION"
        | "INVALID_PHONE"
        | "INVALID_TIME"
        | "INVALID_RECORD";
      message: string;
    };

const INTENTION_LABELS: Record<"A" | "B", string> = {
  A: "A级（有明确意向）",
  B: "B级（可能有意向）",
};

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function parseShanghaiDate(value: unknown): Date | null {
  const raw = text(value);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(raw)) {
    return null;
  }
  const date = new Date(`${raw.replace(" ", "T")}+08:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function cleanSummary(value: unknown) {
  return text(value)
    .replace(/^意向标签修改原因\s*[:：]\s*/u, "")
    .trim();
}

function mapIntent(value: unknown): {
  level: LeadIntentLevel;
  tag: string;
} | null {
  const number = Number(value);
  if (number === 1) return { level: "A", tag: INTENTION_LABELS.A };
  if (number === 2) return { level: "B", tag: INTENTION_LABELS.B };
  return null;
}

function qualityTags(quality: RawQuality) {
  const names =
    quality?.record_llm_intention_tag?.flatMap((item) => {
      const name = text(item.llm_intention_tag?.name);
      return name ? [name] : [];
    }) ?? [];
  return [...new Set(names)];
}

function makeSummary(input: {
  intentTag: string;
  durationMs: number;
  qualityDisplay: string;
  tags: string[];
}) {
  const duration = Math.max(0, Math.round(input.durationMs / 1000));
  const parts = [
    input.qualityDisplay ||
      `AI外呼判定为${input.intentTag.slice(0, 2)}意向`,
    `通话时长 ${duration} 秒`,
    input.tags.length > 0 ? `AI标签：${input.tags.join("、")}` : "",
  ].filter(Boolean);
  return parts.join("；").slice(0, 3000);
}

export function mapAiOutboundLead(input: {
  externalTaskId: string;
  externalTaskName: string;
  record: RawRecord;
  quality: RawQuality | unknown;
}): AiOutboundMapResult {
  const externalRecordId = text(input.record.id);
  const phone = normalizeIndividualInputPhone(text(input.record.callee));
  const phoneKey = deriveDialPhoneKey(phone);
  if (!externalRecordId) {
    return {
      ok: false,
      code: "INVALID_RECORD",
      message: "通话记录缺少唯一编号",
    };
  }
  if (!phone || !phoneKey) {
    return {
      ok: false,
      code: "INVALID_PHONE",
      message: "通话手机号无效",
    };
  }

  const intent = mapIntent(input.record.intention_results);
  if (!intent) {
    return {
      ok: false,
      code: "UNSUPPORTED_INTENTION",
      message: "通话不是 A/B 级意向",
    };
  }

  const callStartedAt = parseShanghaiDate(input.record.calldate);
  if (!callStartedAt) {
    return {
      ok: false,
      code: "INVALID_TIME",
      message: "通话开始时间无效",
    };
  }
  const callAnsweredAt =
    parseShanghaiDate(input.record.answerdate) ?? null;
  const rawDuration = Number(input.record.duration);
  const durationMs =
    Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.trunc(rawDuration)
      : 0;
  const quality = input.quality as RawQuality;
  const tags = qualityTags(quality);
  const qualityDisplay = cleanSummary(
    quality?.intention_tag_log?.display,
  );
  const externalTaskId = text(input.externalTaskId);
  const externalTaskName =
    text(input.externalTaskName) || externalTaskId;
  if (!externalTaskId) {
    return {
      ok: false,
      code: "INVALID_RECORD",
      message: "通话记录缺少任务编号",
    };
  }

  const sourceName = `AI外呼 / ${externalTaskName}`.slice(0, 80);
  const summary = makeSummary({
    intentTag: intent.tag,
    durationMs,
    qualityDisplay,
    tags,
  });

  return {
    ok: true,
    lead: {
      provider: "telrobot",
      externalTaskId,
      externalRecordId,
      externalTaskName,
      phone,
      phoneKey,
      phoneLast4: phone.slice(-4),
      intentLevel: intent.level,
      intentionTag: intent.tag,
      summary,
      tags,
      callStartedAt,
      callAnsweredAt,
      durationMs,
      title: `AI外呼${intent.level}级意向 · ${phone.slice(-4)}`,
      sourceName,
    },
  };
}
