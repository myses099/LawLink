"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LoaderCircle, Send } from "lucide-react";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import { bulkAssignSalesLeads } from "@/server/crm/ownership";

type LeadOption = {
  id: string;
  clientName: string;
};

type OwnerOption = {
  id: string;
  name: string;
  activeLeadCount: number;
  capacity: number | null;
};

export function PoolManagerControls({
  leads,
  owners,
}: {
  leads: LeadOption[];
  owners: OwnerOption[];
}) {
  const router = useRouter();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [ownerId, setOwnerId] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const allSelected =
    leads.length > 0 && selectedIds.length === leads.length;

  function toggle(leadId: string) {
    setSelectedIds((current) =>
      current.includes(leadId)
        ? current.filter((id) => id !== leadId)
        : [...current, leadId],
    );
    setError("");
    setNotice("");
  }

  function toggleAll() {
    setSelectedIds(allSelected ? [] : leads.map((lead) => lead.id));
    setError("");
    setNotice("");
  }

  async function assign() {
    if (selectedIds.length === 0) {
      setError("请先选择要分配的客户");
      return;
    }
    if (!ownerId) {
      setError("请选择接收销售");
      return;
    }
    if (!reason.trim()) {
      setError("请填写分配原因");
      return;
    }

    setPending(true);
    setError("");
    setNotice("");
    try {
      const result = await bulkAssignSalesLeads({
        salesLeadIds: selectedIds,
        ownerId,
        reason,
      });
      setNotice(`已分配 ${result.count} 个客户`);
      setSelectedIds([]);
      router.refresh();
    } catch (caught) {
      setError(
        caught instanceof ActionError
          ? caught.message
          : actionErrorMessage(caught) || "分配失败，请稍后重试",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4">
      <h2 className="text-sm font-semibold text-foreground">主管分配</h2>
      <p className="mt-1 text-xs text-[var(--t-muted)]">
        可选择单个或批量分配。销售名称后显示当前在跟数量和容量上限，满载销售不可继续分配。
      </p>

      <fieldset className="mt-3">
        <legend className="sr-only">选择公海客户</legend>
        <div className="mb-2 flex items-center justify-between gap-3">
          <label className="flex min-h-11 items-center gap-2 text-xs font-medium text-foreground">
            <input
              type="checkbox"
              checked={allSelected}
              onChange={toggleAll}
              aria-label="全选公海客户"
            />
            全选
          </label>
          <span className="text-xs text-[var(--t-muted)]" aria-live="polite">
            已选 {selectedIds.length} / {leads.length}
          </span>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {leads.map((lead) => (
            <label
              key={lead.id}
              className="flex min-h-11 items-center gap-2 rounded-[9px] border border-[var(--bd-default)] px-3 text-sm"
            >
              <input
                type="checkbox"
                aria-label={`选择 ${lead.clientName}`}
                checked={selectedIds.includes(lead.id)}
                onChange={() => toggle(lead.id)}
              />
              <span className="truncate">{lead.clientName}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-[var(--t-muted)]">
          分配给
          <select
            value={ownerId}
            onChange={(event) => {
              setOwnerId(event.target.value);
              setError("");
            }}
            className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
          >
            <option value="">选择销售</option>
            {owners.map((owner) => (
              <option
                key={owner.id}
                value={owner.id}
                disabled={
                  owner.capacity !== null &&
                  owner.activeLeadCount >= owner.capacity
                }
              >
                {owner.name} · 在跟 {owner.activeLeadCount}
                {owner.capacity === null ? "" : ` / ${owner.capacity}`}
                {owner.capacity !== null &&
                owner.activeLeadCount >= owner.capacity
                  ? " · 已满"
                  : ""}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-[var(--t-muted)]">
          分配原因
          <input
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
              setError("");
            }}
            maxLength={500}
            placeholder="例如：按区域或行业分配"
            className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
          />
        </label>
      </div>

      {error ? (
        <p className="mt-3 text-xs text-[var(--red)]" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="mt-3 text-xs text-[var(--green)]" role="status">
          {notice}
        </p>
      ) : null}
      {owners.length === 0 ? (
        <p className="mt-3 text-xs text-[var(--amber)]" role="status">
          当前没有可接收客户且具备客户经营权限的销售账号。
        </p>
      ) : null}

      <button
        type="button"
        onClick={() => void assign()}
        disabled={pending || owners.length === 0}
        className="mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-[9px] bg-[var(--navy)] text-sm font-medium text-white disabled:opacity-50 sm:w-auto sm:px-5"
      >
        {pending ? (
          <LoaderCircle aria-hidden="true" className="animate-spin" size={16} />
        ) : (
          <Send aria-hidden="true" size={16} />
        )}
        {selectedIds.length > 0
          ? `分配 ${selectedIds.length} 个客户`
          : "分配客户"}
      </button>
    </section>
  );
}
