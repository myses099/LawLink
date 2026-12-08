"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Calculator,
  ListChecks,
  LoaderCircle,
  Search,
  Send,
} from "lucide-react";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import {
  assignPoolLeadsByQuantity,
  bulkAssignSalesLeads,
  previewPoolQuantityAssignment,
} from "@/server/crm/ownership";

const MAX_SELECTED_ASSIGNMENT = 50;
const QUICK_QUANTITIES = [100, 300, 500, 1000] as const;

type AssignmentMode = "QUANTITY" | "SELECTED";
type AssignmentSort = "OLDEST" | "NEWEST";
type IntentLevel = "" | "A" | "B" | "C" | "D";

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

type QuantityFilters = {
  region?: string;
  industry?: string;
  registrationStatus?: string;
  intentLevel?: "A" | "B" | "C" | "D";
  source?: string;
};

type QuantityPreview = Awaited<
  ReturnType<typeof previewPoolQuantityAssignment>
>;

function messageFor(caught: unknown, fallback: string) {
  return caught instanceof ActionError
    ? caught.message
    : actionErrorMessage(caught) || fallback;
}

function remainingFor(owner: OwnerOption | undefined) {
  if (!owner || owner.capacity === null) return null;
  return Math.max(0, owner.capacity - owner.activeLeadCount);
}

function optionalFilter(value: string) {
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function PoolManagerControls({
  leads,
  availableCount,
  owners,
}: {
  leads: LeadOption[];
  availableCount: number;
  owners: OwnerOption[];
}) {
  const router = useRouter();
  const [mode, setMode] = useState<AssignmentMode>("QUANTITY");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [ownerId, setOwnerId] = useState("");
  const [reason, setReason] = useState("");
  const [quantity, setQuantity] = useState("");
  const [sort, setSort] = useState<AssignmentSort>("OLDEST");
  const [region, setRegion] = useState("");
  const [industry, setIndustry] = useState("");
  const [registrationStatus, setRegistrationStatus] = useState("");
  const [intentLevel, setIntentLevel] = useState<IntentLevel>("");
  const [source, setSource] = useState("");
  const [preview, setPreview] = useState<QuantityPreview | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pendingAction, setPendingAction] = useState<
    "NONE" | "PREVIEW" | "ASSIGN"
  >("NONE");

  const selectedOwner = owners.find((owner) => owner.id === ownerId);
  const ownerRemaining = remainingFor(selectedOwner);
  const requestedQuantity = Number(quantity);
  const hasRequestedQuantity =
    Number.isInteger(requestedQuantity) && requestedQuantity > 0;
  const previewCanAssign =
    preview !== null &&
    hasRequestedQuantity &&
    preview.matchedCount >= requestedQuantity &&
    (preview.remainingCapacity === null ||
      preview.remainingCapacity >= requestedQuantity);
  const selectableLeads = leads.slice(0, MAX_SELECTED_ASSIGNMENT);
  const allSelected =
    selectableLeads.length > 0 &&
    selectableLeads.every((lead) => selectedIds.includes(lead.id));
  const pending = pendingAction !== "NONE";

  function clearFeedback() {
    setError("");
    setNotice("");
  }

  function invalidatePreview() {
    setPreview(null);
    clearFeedback();
  }

  function switchMode(nextMode: AssignmentMode) {
    if (mode === nextMode) return;
    setMode(nextMode);
    setPreview(null);
    clearFeedback();
  }

  function toggle(leadId: string) {
    setSelectedIds((current) => {
      if (current.includes(leadId)) {
        return current.filter((id) => id !== leadId);
      }
      if (current.length >= MAX_SELECTED_ASSIGNMENT) {
        setError(`勾选分配单次最多 ${MAX_SELECTED_ASSIGNMENT} 条，更多请使用按数量分配`);
        return current;
      }
      return [...current, leadId];
    });
    setNotice("");
  }

  function toggleAll() {
    setSelectedIds(
      allSelected ? [] : selectableLeads.map((lead) => lead.id),
    );
    setError("");
    setNotice(
      !allSelected && leads.length > MAX_SELECTED_ASSIGNMENT
        ? `勾选模式单次最多 ${MAX_SELECTED_ASSIGNMENT} 条，已选择前 ${MAX_SELECTED_ASSIGNMENT} 条`
        : "",
    );
  }

  function currentFilters(): QuantityFilters {
    const filters: QuantityFilters = {};
    const regionValue = optionalFilter(region);
    const industryValue = optionalFilter(industry);
    const statusValue = optionalFilter(registrationStatus);
    const sourceValue = optionalFilter(source);
    if (regionValue) filters.region = regionValue;
    if (industryValue) filters.industry = industryValue;
    if (statusValue) filters.registrationStatus = statusValue;
    if (intentLevel) filters.intentLevel = intentLevel;
    if (sourceValue) filters.source = sourceValue;
    return filters;
  }

  function validateQuantity() {
    if (!ownerId) {
      setError("请选择接收销售");
      return false;
    }
    if (
      !Number.isInteger(requestedQuantity) ||
      requestedQuantity < 1 ||
      requestedQuantity > 1000
    ) {
      setError("分配数量必须是 1 到 1000 之间的整数");
      return false;
    }
    if (requestedQuantity > availableCount) {
      setError(`当前公海只有 ${availableCount} 条可分配客户`);
      return false;
    }
    if (
      ownerRemaining !== null &&
      requestedQuantity > ownerRemaining
    ) {
      setError(`该销售剩余可分配容量为 ${ownerRemaining} 条`);
      return false;
    }
    return true;
  }

  async function runPreview() {
    if (!validateQuantity()) return;
    setPendingAction("PREVIEW");
    clearFeedback();
    try {
      const result = await previewPoolQuantityAssignment({
        ownerId,
        quantity: requestedQuantity,
        sort,
        filters: currentFilters(),
      });
      setPreview(result);
      if (
        result.matchedCount < requestedQuantity ||
        (result.remainingCapacity !== null &&
          result.remainingCapacity < requestedQuantity)
      ) {
        setError(
          `当前条件最多可分配 ${Math.min(
            result.matchedCount,
            result.remainingCapacity ?? result.matchedCount,
          )} 条，少于请求的 ${requestedQuantity} 条`,
        );
      }
    } catch (caught) {
      setPreview(null);
      setError(messageFor(caught, "预览分配数量失败，请稍后重试"));
    } finally {
      setPendingAction("NONE");
    }
  }

  async function confirmQuantity() {
    if (!preview) {
      await runPreview();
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
    setPendingAction("ASSIGN");
    clearFeedback();
    try {
      const result = await assignPoolLeadsByQuantity({
        ownerId,
        quantity: requestedQuantity,
        sort,
        filters: currentFilters(),
        reason,
        operationId: crypto.randomUUID(),
      });
      setNotice(`已分配 ${result.count} 个客户`);
      setPreview(null);
      setQuantity("");
      router.refresh();
    } catch (caught) {
      setError(messageFor(caught, "分配失败，请稍后重试"));
    } finally {
      setPendingAction("NONE");
    }
  }

  async function assignSelected() {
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

    setPendingAction("ASSIGN");
    clearFeedback();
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
      setError(messageFor(caught, "分配失败，请稍后重试"));
    } finally {
      setPendingAction("NONE");
    }
  }

  return (
    <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-foreground">主管分配</h2>
          <p className="mt-1 text-xs text-[var(--t-muted)]">
            当前公海可分配 {availableCount} 条。大数量按规则自动选取，少量客户可逐条勾选。
          </p>
        </div>
        <div className="flex rounded-[9px] bg-[var(--bg-sunken)] p-1">
          <button
            type="button"
            onClick={() => switchMode("QUANTITY")}
            className={`flex min-h-9 items-center gap-1.5 rounded-[7px] px-3 text-xs font-medium ${
              mode === "QUANTITY"
                ? "bg-card text-foreground shadow-sm"
                : "text-[var(--t-muted)]"
            }`}
          >
            <Calculator aria-hidden="true" size={14} />
            按数量分配
          </button>
          <button
            type="button"
            onClick={() => switchMode("SELECTED")}
            className={`flex min-h-9 items-center gap-1.5 rounded-[7px] px-3 text-xs font-medium ${
              mode === "SELECTED"
                ? "bg-card text-foreground shadow-sm"
                : "text-[var(--t-muted)]"
            }`}
          >
            <ListChecks aria-hidden="true" size={14} />
            勾选客户
          </button>
        </div>
      </div>

      {mode === "QUANTITY" ? (
        <div className="mt-4 space-y-4">
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <label className="text-xs text-[var(--t-muted)]">
              分配数量
              <input
                type="number"
                min={1}
                max={Math.min(1000, availableCount)}
                value={quantity}
                onChange={(event) => {
                  setQuantity(event.target.value);
                  invalidatePreview();
                }}
                placeholder="例如：500"
                className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
              />
            </label>
            <label className="text-xs text-[var(--t-muted)]">
              选取顺序
              <select
                value={sort}
                onChange={(event) => {
                  setSort(event.target.value as AssignmentSort);
                  invalidatePreview();
                }}
                className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
              >
                <option value="OLDEST">最早进入公海优先</option>
                <option value="NEWEST">最新进入公海优先</option>
              </select>
            </label>
          </div>

          <div className="flex flex-wrap gap-2" aria-label="快捷数量">
            {QUICK_QUANTITIES.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  setQuantity(String(value));
                  invalidatePreview();
                }}
                disabled={value > availableCount}
                className="min-h-9 rounded-full border border-[var(--bd-default)] px-3 text-xs font-medium text-[var(--t-secondary)] disabled:opacity-40"
              >
                {value} 条
              </button>
            ))}
          </div>

          <details className="rounded-[10px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] px-3">
            <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-[var(--t-secondary)]">
              <Search aria-hidden="true" size={14} />
              筛选条件（可选）
            </summary>
            <div className="grid gap-3 pb-3 sm:grid-cols-2">
              <label className="text-xs text-[var(--t-muted)]">
                地区
                <input
                  value={region}
                  onChange={(event) => {
                    setRegion(event.target.value);
                    invalidatePreview();
                  }}
                  placeholder="省、市或区"
                  className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
                />
              </label>
              <label className="text-xs text-[var(--t-muted)]">
                行业
                <input
                  value={industry}
                  onChange={(event) => {
                    setIndustry(event.target.value);
                    invalidatePreview();
                  }}
                  placeholder="例如：科技"
                  className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
                />
              </label>
              <label className="text-xs text-[var(--t-muted)]">
                登记状态
                <input
                  value={registrationStatus}
                  onChange={(event) => {
                    setRegistrationStatus(event.target.value);
                    invalidatePreview();
                  }}
                  placeholder="例如：存续"
                  className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
                />
              </label>
              <label className="text-xs text-[var(--t-muted)]">
                意向等级
                <select
                  value={intentLevel}
                  onChange={(event) => {
                    setIntentLevel(event.target.value as IntentLevel);
                    invalidatePreview();
                  }}
                  className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
                >
                  <option value="">不限</option>
                  <option value="A">A</option>
                  <option value="B">B</option>
                  <option value="C">C</option>
                  <option value="D">D</option>
                </select>
              </label>
              <label className="text-xs text-[var(--t-muted)] sm:col-span-2">
                客户来源
                <input
                  value={source}
                  onChange={(event) => {
                    setSource(event.target.value);
                    invalidatePreview();
                  }}
                  placeholder="例如：爱企查、老客户介绍"
                  className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
                />
              </label>
            </div>
          </details>
        </div>
      ) : (
        <fieldset className="mt-4">
          <legend className="sr-only">选择公海客户</legend>
          <div className="mb-2 flex items-center justify-between gap-3">
            <label className="flex min-h-11 items-center gap-2 text-xs font-medium text-foreground">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={toggleAll}
                aria-label="全选公海客户"
              />
              全选前 {Math.min(leads.length, MAX_SELECTED_ASSIGNMENT)} 条
            </label>
            <span className="text-xs text-[var(--t-muted)]" aria-live="polite">
              已选 {selectedIds.length} / {MAX_SELECTED_ASSIGNMENT}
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
                  disabled={
                    !selectedIds.includes(lead.id) &&
                    selectedIds.length >= MAX_SELECTED_ASSIGNMENT
                  }
                />
                <span className="truncate">{lead.clientName}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-[var(--t-muted)]">
          分配给
          <select
            value={ownerId}
            onChange={(event) => {
              setOwnerId(event.target.value);
              invalidatePreview();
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
              clearFeedback();
            }}
            maxLength={500}
            placeholder="例如：按区域或行业分配"
            className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
          />
        </label>
      </div>

      {mode === "QUANTITY" && preview ? (
        <div className="mt-3 rounded-[10px] border border-[var(--teal-line)] bg-[var(--teal-soft)] p-3 text-xs text-[var(--teal-deep)]">
          <p>
            符合条件 {preview.matchedCount} 条；目标销售剩余容量{" "}
            {preview.remainingCapacity === null
              ? "不限"
              : `${preview.remainingCapacity} 条`}。
          </p>
          <p className="mt-1">
            预计分配 {requestedQuantity} 条，系统按
            {sort === "OLDEST" ? "最早进入公海" : "最新进入公海"}
            顺序选取。
          </p>
        </div>
      ) : null}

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
        onClick={() =>
          void (mode === "QUANTITY"
            ? preview
              ? confirmQuantity()
              : runPreview()
            : assignSelected())
        }
        disabled={
          pending ||
          owners.length === 0 ||
          (mode === "QUANTITY" && preview !== null && !previewCanAssign)
        }
        className="mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-[9px] bg-[var(--navy)] text-sm font-medium text-white disabled:opacity-50 sm:w-auto sm:px-5"
      >
        {pending ? (
          <LoaderCircle aria-hidden="true" className="animate-spin" size={16} />
        ) : mode === "QUANTITY" && !preview ? (
          <Search aria-hidden="true" size={16} />
        ) : (
          <Send aria-hidden="true" size={16} />
        )}
        {pendingAction === "PREVIEW"
          ? "正在预览…"
          : pendingAction === "ASSIGN"
            ? "正在分配…"
            : mode === "QUANTITY"
              ? preview
                ? `确认分配 ${
                    hasRequestedQuantity
                      ? requestedQuantity
                      : ""
                  } 条`
                : `预览 ${
                    hasRequestedQuantity
                      ? requestedQuantity
                      : ""
                  } 条`
              : selectedIds.length > 0
                ? `分配 ${selectedIds.length} 个客户`
                : "分配客户"}
      </button>
    </section>
  );
}
