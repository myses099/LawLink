import { blindIdNumber } from "@/lib/clients/id-number-crypto";
import { normalizeIdNumber } from "@/lib/clients/identity";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";

const USCC_PATTERN = /^[0-9A-HJ-NPQRTUWXY]{18}$/u;

export function normalizeBridgeQuery(value: string) {
  const normalized = normalizeIdNumber(value.normalize("NFKC").trim());
  if (normalized && USCC_PATTERN.test(normalized)) {
    return {
      text: null,
      usccBlind: blindIdNumber(normalized),
    };
  }

  const text = value.normalize("NFKC").trim();
  return {
    text: text || null,
    usccBlind: null,
  };
}

export function classifyEnterpriseBridgeCandidate(input: {
  phones: string[];
  blockedPhoneKeys: ReadonlySet<string>;
}) {
  const blocked = input.phones.some((phone) => {
    const phoneKey = deriveDialPhoneKey(phone);
    return phoneKey ? input.blockedPhoneKeys.has(phoneKey) : false;
  });

  return blocked
    ? { eligible: false as const, reason: "PERMANENT_BLOCK" as const }
    : { eligible: true as const, reason: null };
}
