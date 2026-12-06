import { blindIdNumber } from "@/lib/clients/id-number-crypto";
import { normalizeIdNumber } from "@/lib/clients/identity";
import { deriveDialPhoneKey } from "@/lib/crm/dialer/phone";

const USCC_PATTERN = /^[0-9A-HJ-NPQRTUWXY]{18}$/u;

export type EnterprisePoolBridgeCandidate = {
  id: string;
  name: string;
  legalRepresentative: string | null;
  province: string | null;
  city: string | null;
  district: string | null;
  industry: string | null;
  registrationStatus: string | null;
  registeredAddress: string | null;
  unifiedSocialCreditCodeEncrypted: string;
  unifiedSocialCreditCodeLast4: string;
  phones: string[];
};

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

export function planEnterprisePoolBridgePreview(input: {
  quantity: number;
  totalUnlinkedCount: number;
  candidates: EnterprisePoolBridgeCandidate[];
  blockedPhoneKeys: ReadonlySet<string>;
}) {
  const eligible = input.candidates.filter(
    (candidate) =>
      classifyEnterpriseBridgeCandidate({
        phones: candidate.phones,
        blockedPhoneKeys: input.blockedPhoneKeys,
      }).eligible,
  );

  return {
    availableCount: Math.min(eligible.length, input.quantity),
    hasMoreCandidates: eligible.length >= input.quantity,
    blockedCount: input.candidates.length - eligible.length,
    linkedCustomerCount: 0,
    totalUnlinkedCount: input.totalUnlinkedCount,
    sample: eligible.slice(0, 20).map((candidate) => ({
      id: candidate.id,
      name: candidate.name,
      legalRepresentative: candidate.legalRepresentative,
      region: [candidate.province, candidate.city, candidate.district]
        .filter(Boolean)
        .join(" "),
      industry: candidate.industry,
      registrationStatus: candidate.registrationStatus,
      maskedUnifiedSocialCreditCode: `${"*".repeat(14)}${candidate.unifiedSocialCreditCodeLast4}`,
    })),
  };
}
