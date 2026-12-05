import { normalizeDialableContactPhone } from "@/lib/enterprise/contact-phone";
import type { CrmPhoneType } from "./constants";
import {
  deriveCrmDialerBlindValue,
  type CrmDialerBlindValue,
} from "./key-derivation";

const CHINA_MOBILE = /^1[3-9]\d{9}$/u;
const CHINA_FIXED_LINE =
  /^(?:0?10\d{7,8}|0?2\d{2}\d{7,8}|0?[3-9]\d{2}\d{7,8}|(?:400|800)\d{7})$/u;
const BARE_LOCAL_NUMBER = /^\d{7,8}$/u;

export type DialPhoneKey = CrmDialerBlindValue<"PHONE">;

function dialableMainPhone(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeDialableContactPhone(value);
  return normalized?.split(";ext=", 1)[0] ?? null;
}

function canonicalPhoneIdentity(main: string): string {
  let national = main;
  if (main.startsWith("+86")) {
    national = main.slice(3);
  }

  // 国际格式已去掉区号前导零，国内存储格式仍需统一到同一主号码。
  return national.startsWith("0") && CHINA_FIXED_LINE.test(national)
    ? national.slice(1)
    : national;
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
): DialPhoneKey | null {
  const main = dialableMainPhone(value);
  if (!main) return null;
  const identity = canonicalPhoneIdentity(main);
  if (BARE_LOCAL_NUMBER.test(identity)) return null;
  return deriveCrmDialerBlindValue("PHONE", identity);
}
