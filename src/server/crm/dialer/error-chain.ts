export type DialerErrorSignals = {
  codes: Set<string>;
  messages: string[];
};

const CODE_KEYS = ["code", "errorCode", "sqlState"] as const;
const MESSAGE_KEYS = ["message", "detail"] as const;
const NESTED_KEYS = [
  "meta",
  "cause",
  "originalError",
  "error",
  "innerError",
] as const;
const LABELED_CODE_PATTERN =
  /(?:SQLSTATE|SQL\s*state|Code)\s*[:=]?\s*[`'"]?([0-9A-Z]{5})[`'"]?/gi;
const EXACT_CODE_PATTERN = /^[0-9A-Z]{5}$/i;

function messageCodes(message: string) {
  const codes: string[] = [];
  const exact = message.trim();
  if (EXACT_CODE_PATTERN.test(exact)) {
    codes.push(exact.toUpperCase());
  }
  LABELED_CODE_PATTERN.lastIndex = 0;
  for (const match of message.matchAll(LABELED_CODE_PATTERN)) {
    if (match[1]) codes.push(match[1].toUpperCase());
  }
  return codes;
}

export function collectDialerErrorSignals(
  error: unknown,
  maxDepth = 6,
): DialerErrorSignals {
  const codes = new Set<string>();
  const messages: string[] = [];
  const queue: Array<{ value: unknown; depth: number }> = [
    { value: error, depth: 0 },
  ];
  const seen = new Set<object>();

  const addMessage = (message: string) => {
    messages.push(message);
    for (const code of messageCodes(message)) {
      codes.add(code);
    }
  };

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || current.depth > maxDepth) continue;
    const { value, depth } = current;
    if (typeof value === "string") {
      addMessage(value);
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    if (seen.has(value)) continue;
    seen.add(value);

    const record = value as Record<string, unknown>;
    for (const key of CODE_KEYS) {
      const code = record[key];
      if (
        typeof code === "string" ||
        typeof code === "number"
      ) {
        codes.add(String(code).toUpperCase());
      }
    }
    for (const key of MESSAGE_KEYS) {
      const message = record[key];
      if (typeof message === "string") addMessage(message);
    }
    for (const key of NESTED_KEYS) {
      const nested = record[key];
      if (nested !== undefined) {
        queue.push({ value: nested, depth: depth + 1 });
      }
    }
  }

  return { codes, messages };
}

export function hasDialerErrorCode(
  signals: DialerErrorSignals,
  expected: ReadonlySet<string>,
) {
  for (const code of expected) {
    if (signals.codes.has(code)) return true;
  }
  return false;
}
