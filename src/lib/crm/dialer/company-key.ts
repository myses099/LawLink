import {
  deriveCrmDialerBlindValue,
  type CrmDialerBlindValue,
} from "./key-derivation";

export type CompanyClientKey =
  CrmDialerBlindValue<"COMPANY_CLIENT_ID">;
export type CompanyUsccAlias =
  CrmDialerBlindValue<"COMPANY_USCC_ALIAS">;

/** 企业永久稳定键只由 Client.id 派生，USCC 补录或修正不得替换此键。 */
export function companyKeyFromClientId(
  clientId: string,
): CompanyClientKey {
  const normalized = clientId.normalize("NFKC").trim();
  if (!normalized) {
    throw new Error("客户 ID 不能为空，才能生成企业外呼稳定键");
  }
  return deriveCrmDialerBlindValue("COMPANY_CLIENT_ID", normalized);
}

/**
 * USCC alias 仅用于定位共享同一信用代码的 Client；生成 block 时仍须为
 * 每个 Client.id 派生各自的稳定企业键。
 */
export function companyAliasFromUsccBlindIndex(
  usccBlindIndex: string,
): CompanyUsccAlias {
  const normalized = usccBlindIndex
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .toLowerCase();
  if (!normalized) {
    throw new Error("USCC 盲索引不能为空，才能生成企业外呼别名");
  }
  return deriveCrmDialerBlindValue("COMPANY_USCC_ALIAS", normalized);
}
