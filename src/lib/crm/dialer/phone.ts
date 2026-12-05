import { normalizeDialableContactPhone } from "@/lib/enterprise/contact-phone";
import type { CrmPhoneType } from "./constants";
import { blindDialerValue } from "./company-key";

const PHONE_BLIND_DOMAIN = "lawlink:crm-dialer:phone:v1";
const CHINA_MOBILE = /^1[3-9]\d{9}$/u;
const CHINA_FIXED_LINE =
  /^(?:0?10\d{7,8}|0?2\d{2}\d{7,8}|0?[3-9]\d{2}\d{7,8}|(?:400|800)\d{7})$/u;

function dialableMainPhone(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeDialableContactPhone(value);
  return normalized?.split(";ext=", 1)[0] ?? null;
}

function canonicalPhoneIdentity(main: string): string {
  if (main.startsWith("+86")) return main.slice(3);
  if (main.startsWith("0086")) return main.slice(4);
  return main;
}

export function classifyDialPhone(
  value: string | null | undefined,
): CrmPhoneType {
  const main = dialableMainPhone(value);
  if (!main) return "UNKNOWN";

  const national = canonicalPhoneIdentity(main);
  if (CHINA_MOBILE.test(national)) return "MOBILE";
  if (CHINA_FIXED_LINE.test(national)) return "LANDLINE";
  return "UNKNOWN";
}

export function deriveDialPhoneKey(
  value: string | null | undefined,
): string | null {
  const main = dialableMainPhone(value);
  if (!main) return null;
  return blindDialerValue(
    PHONE_BLIND_DOMAIN,
    canonicalPhoneIdentity(main),
  );
}
