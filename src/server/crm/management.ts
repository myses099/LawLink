import { ActionError } from "@/lib/action-error";
import { requireCrmSession } from "@/lib/crm/session";
import { crmScopeFor } from "@/lib/roles/catalog";

export async function requireCrmManagementSession() {
  const { session, scope } = await requireCrmSession("crm.read");
  if (
    scope !== "ALL" ||
    crmScopeFor(session.user, "crm.analytics") !== "ALL"
  ) {
    throw new ActionError("仅客户经营管理者可访问团队管理");
  }
  return session;
}
