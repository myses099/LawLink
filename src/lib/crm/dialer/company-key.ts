import { createHmac, hkdfSync } from "node:crypto";
import { getStorageEncryptionKey } from "@/lib/storage/crypto";

const KEY_DERIVATION_SALT = Buffer.from(
  "lawlink:crm-dialer:key-root:v1",
  "utf8",
);
const CREDIT_CODE_BLIND_DOMAIN =
  "lawlink:crm-dialer:company:unified-social-credit-code:v1";
const CLIENT_ID_BLIND_DOMAIN =
  "lawlink:crm-dialer:company:client-id:v1";

export type DialCompanyKeySource = {
  unifiedSocialCreditCodeBlind?: string | null;
  clientId?: string | null;
};

/**
 * 从存储主密钥派生独立盲索引域，避免电话号码、企业信用代码和客户 ID
 * 的等值键在数据库中相互关联。
 */
export function blindDialerValue(domain: string, value: string): string {
  const domainKey = Buffer.from(
    hkdfSync(
      "sha256",
      getStorageEncryptionKey(),
      KEY_DERIVATION_SALT,
      Buffer.from(`${domain}:blind`, "utf8"),
      32,
    ),
  );
  return createHmac("sha256", domainKey)
    .update(value, "utf8")
    .digest("hex");
}

export function deriveDialCompanyKey(
  source: DialCompanyKeySource,
): string {
  const creditCodeBlind = source.unifiedSocialCreditCodeBlind
    ?.trim()
    .toLowerCase();
  if (creditCodeBlind) {
    return blindDialerValue(CREDIT_CODE_BLIND_DOMAIN, creditCodeBlind);
  }

  const clientId = source.clientId?.trim();
  if (clientId) {
    return blindDialerValue(CLIENT_ID_BLIND_DOMAIN, clientId);
  }

  throw new Error(
    "统一社会信用代码盲索引或客户 ID 至少需要一个，才能生成企业外呼永久键",
  );
}
