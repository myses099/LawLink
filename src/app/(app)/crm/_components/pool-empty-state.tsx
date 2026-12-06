import Link from "next/link";
import { ArrowRightLeft, Waves } from "lucide-react";

export function CrmPoolEmptyState({
  canBridge,
}: {
  canBridge: boolean;
}) {
  return (
    <div className="rounded-[14px] border border-dashed border-[var(--bd-default)] bg-card px-4 py-12 text-center">
      <Waves
        aria-hidden="true"
        className="mx-auto text-[var(--t-faint)]"
        size={28}
      />
      <p className="mt-3 text-sm font-medium text-foreground">
        当前公海没有客户
      </p>
      <p className="mt-1 text-xs text-[var(--t-muted)]">
        逾期未跟进客户会按规则自动流入这里，也可以从企业档案补充。
      </p>
      {canBridge ? (
        <Link
          href="/admin/crm-pool-source"
          className="mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-[9px] border border-[var(--bd-default)] bg-card px-4 text-sm font-medium text-foreground"
        >
          <ArrowRightLeft aria-hidden="true" size={15} />
          从企业档案补充
        </Link>
      ) : null}
    </div>
  );
}
