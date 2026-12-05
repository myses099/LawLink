import { createHmac, hkdfSync } from "node:crypto";
import { getStorageEncryptionKey } from "@/lib/storage/crypto";

const KEY_DERIVATION_SALT = Buffer.from(
  "lawlink:crm-dialer:key-root:v1",
  "utf8",
);

const KEY_DOMAINS = {
  PHONE: "lawlink:crm-dialer:phone:v1",
  COMPANY_CLIENT_ID: "lawlink:crm-dialer:company:client-id:v1",
  COMPANY_USCC_ALIAS:
    "lawlink:crm-dialer:company:unified-social-credit-code:alias:v1",
} as const;

export type CrmDialerKeyKind = keyof typeof KEY_DOMAINS;

declare const crmDialerBlindValueBrand: unique symbol;
export type CrmDialerBlindValue<Kind extends CrmDialerKeyKind> = string & {
  readonly [crmDialerBlindValueBrand]: Kind;
};

export function deriveCrmDialerBlindValue<Kind extends CrmDialerKeyKind>(
  kind: Kind,
  value: string,
): CrmDialerBlindValue<Kind> {
  const domainKey = Buffer.from(
    hkdfSync(
      "sha256",
      getStorageEncryptionKey(),
      KEY_DERIVATION_SALT,
      Buffer.from(`${KEY_DOMAINS[kind]}:blind`, "utf8"),
      32,
    ),
  );

  return createHmac("sha256", domainKey)
    .update(value, "utf8")
    .digest("hex") as CrmDialerBlindValue<Kind>;
}
