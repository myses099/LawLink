"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Building2,
  Eye,
  LoaderCircle,
  RefreshCw,
  Search,
  Send,
} from "lucide-react";
import { ActionError, actionErrorMessage } from "@/lib/action-error";
import {
  bridgeEnterprisePoolBatchAction,
  previewEnterprisePoolBridgeAction,
} from "@/server/crm/enterprise-pool-bridge-actions";

const QUICK_QUANTITIES = [100, 300, 500, 1000] as const;
const BATCH_SIZE = 100;

type BridgeSort = "NEWEST" | "NAME";

type Preview = Awaited<
  ReturnType<typeof previewEnterprisePoolBridgeAction>
>;

function messageFor(caught: unknown, fallback: string) {
  return caught instanceof ActionError
    ? caught.message
    : actionErrorMessage(caught) || fallback;
}

function optionalValue(value: string) {
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function EnterprisePoolBridgeView({
  autoSyncEnabled = true,
  autoSyncMaxPerRun = 300,
}: {
  autoSyncEnabled?: boolean;
  autoSyncMaxPerRun?: number;
} = {}) {
  const router = useRouter();
  const [quantity, setQuantity] = useState("");
  const [query, setQuery] = useState("");
  const [region, setRegion] = useState("");
  const [industry, setIndustry] = useState("");
  const [registrationStatus, setRegistrationStatus] = useState("");
  const [sort, setSort] = useState<BridgeSort>("NEWEST");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [progress, setProgress] = useState<{
    target: number;
    created: number;
    skipped: number;
  } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<"NONE" | "PREVIEW" | "BRIDGE">(
    "NONE",
  );

  const requestedQuantity = Number(quantity);
  const validQuantity =
    Number.isInteger(requestedQuantity) &&
    requestedQuantity >= 1 &&
    requestedQuantity <= 1000;
  const targetCount = preview
    ? Math.min(requestedQuantity, preview.availableCount)
    : 0;
  const busy = pending !== "NONE";

  function invalidateResult() {
    setPreview(null);
    setProgress(null);
    setError("");
    setNotice("");
  }

  function filters() {
    return {
      sort,
      ...(optionalValue(query) ? { query: query.trim() } : {}),
      ...(optionalValue(region) ? { region: region.trim() } : {}),
      ...(optionalValue(industry) ? { industry: industry.trim() } : {}),
      ...(optionalValue(registrationStatus)
        ? { registrationStatus: registrationStatus.trim() }
        : {}),
    };
  }

  function validateQuantity() {
    if (!validQuantity) {
      setError("转入数量必须是 1 到 1000 之间的整数");
      return false;
    }
    return true;
  }

  function chooseQuantity(value: number) {
    setQuantity(String(value));
    invalidateResult();
  }

  async function runPreview() {
    if (!validateQuantity()) return;
    setPending("PREVIEW");
    setError("");
    setNotice("");
    setProgress(null);
    try {
      const result = await previewEnterprisePoolBridgeAction({
        quantity: requestedQuantity,
        filters: filters(),
      });
      setPreview(result);
      if (result.availableCount === 0) {
        setError("当前筛选条件下没有可转入企业");
      } else if (result.availableCount < requestedQuantity) {
        setNotice(
          `当前扫描范围内可转入 ${result.availableCount} 条，少于请求的 ${requestedQuantity} 条`,
        );
      }
    } catch (caught) {
      setPreview(null);
      setError(messageFor(caught, "预览失败，请稍后重试"));
    } finally {
      setPending("NONE");
    }
  }

  async function confirmBridge() {
    if (!preview || targetCount <= 0) return;
    setPending("BRIDGE");
    setError("");
    setNotice("");
    const nextProgress = {
      target: targetCount,
      created: 0,
      skipped: 0,
    };
    setProgress(nextProgress);

    try {
      let hasMore = true;
      while (nextProgress.created < targetCount && hasMore) {
        const result = await bridgeEnterprisePoolBatchAction({
          limit: Math.min(
            BATCH_SIZE,
            targetCount - nextProgress.created,
          ),
          filters: filters(),
          operationId: crypto.randomUUID(),
        });
        nextProgress.created += result.createdCount;
        nextProgress.skipped += result.skippedCount;
        hasMore = result.hasMoreCandidates && result.createdCount > 0;
        setProgress({ ...nextProgress });
        if (result.createdCount === 0) break;
      }
      setNotice(`已转入 ${nextProgress.created} 个企业客户`);
      setPreview(null);
      setQuantity("");
      router.refresh();
    } catch (caught) {
      setError(
        messageFor(
          caught,
          `转入中断，已完成 ${nextProgress.created} 条，可重新执行继续补齐`,
        ),
      );
    } finally {
      setPending("NONE");
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <div
        className={`flex items-start gap-3 rounded-[12px] border p-3 ${
          autoSyncEnabled
            ? "border-[var(--green-line)] bg-[var(--green-bg)] text-[var(--green)]"
            : "border-[var(--amber-line)] bg-[var(--amber-bg)] text-[var(--amber)]"
        }`}
      >
        <RefreshCw
          aria-hidden="true"
          className={autoSyncEnabled ? "mt-0.5 animate-none" : "mt-0.5"}
          size={17}
        />
        <div>
          <p className="text-sm font-semibold">
            {autoSyncEnabled
              ? `自动同步已开启，每 5 分钟最多补齐 ${autoSyncMaxPerRun} 条`
              : "自动同步已关闭，可使用下方立即同步手动补齐"}
          </p>
          <p className="mt-1 text-xs leading-5">
            系统按最近导入优先自动转入尚未建档企业，已有客户和永久禁呼企业会持续跳过。
          </p>
        </div>
      </div>

      <section className="rounded-[14px] border border-[var(--bd-default)] bg-card p-4">
        <div className="flex items-start gap-3">
          <span className="rounded-[10px] bg-[var(--teal-soft)] p-2 text-[var(--teal)]">
            <Building2 aria-hidden="true" size={20} />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">
              立即同步与筛选补齐
            </h2>
            <p className="mt-1 text-xs leading-5 text-[var(--t-muted)]">
              日常无需操作；下方用于指定筛选条件后立即补齐。系统每批处理
              100 条，中断后重新执行会从剩余企业继续。
            </p>
          </div>
        </div>

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-xs text-[var(--t-muted)]">
            转入数量
            <input
              type="number"
              min={1}
              max={1000}
              value={quantity}
              onChange={(event) => {
                setQuantity(event.target.value);
                invalidateResult();
              }}
              placeholder="例如：500"
              className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
            />
          </label>
          <label className="text-xs text-[var(--t-muted)]">
            排序
            <select
              value={sort}
              onChange={(event) => {
                setSort(event.target.value as BridgeSort);
                invalidateResult();
              }}
              className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
            >
              <option value="NEWEST">最近导入优先</option>
              <option value="NAME">企业名称正序</option>
            </select>
          </label>
        </div>

        <div className="mt-3 flex flex-wrap gap-2" aria-label="快捷数量">
          {QUICK_QUANTITIES.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => chooseQuantity(value)}
              disabled={busy}
              className="min-h-9 rounded-full border border-[var(--bd-default)] px-3 text-xs font-medium text-[var(--t-secondary)] disabled:opacity-40"
            >
              {value} 条
            </button>
          ))}
        </div>

        <details className="mt-4 rounded-[10px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] px-3">
          <summary className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-[var(--t-secondary)]">
            <Search aria-hidden="true" size={14} />
            筛选条件（可选）
          </summary>
          <div className="grid gap-3 pb-3 sm:grid-cols-2">
            <label className="text-xs text-[var(--t-muted)] sm:col-span-2">
              企业名称、法人或信用代码
              <input
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  invalidateResult();
                }}
                maxLength={100}
                placeholder="输入名称、法人；18 位信用代码精确匹配"
                className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
              />
            </label>
            <label className="text-xs text-[var(--t-muted)]">
              地区
              <input
                value={region}
                onChange={(event) => {
                  setRegion(event.target.value);
                  invalidateResult();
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
                  invalidateResult();
                }}
                placeholder="例如：科技"
                className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
              />
            </label>
            <label className="text-xs text-[var(--t-muted)] sm:col-span-2">
              登记状态
              <input
                value={registrationStatus}
                onChange={(event) => {
                  setRegistrationStatus(event.target.value);
                  invalidateResult();
                }}
                placeholder="例如：存续"
                className="mt-1 min-h-11 w-full rounded-[9px] border border-[var(--bd-default)] bg-card px-3 text-sm text-foreground"
              />
            </label>
          </div>
        </details>

        <button
          type="button"
          onClick={() =>
            void (preview ? confirmBridge() : runPreview())
          }
          disabled={busy || (preview !== null && targetCount === 0)}
          className="mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-[9px] bg-[var(--navy)] px-5 text-sm font-medium text-white disabled:opacity-50 sm:w-auto"
        >
          {busy ? (
            <LoaderCircle
              aria-hidden="true"
              className="animate-spin"
              size={16}
            />
          ) : preview ? (
            <Send aria-hidden="true" size={16} />
          ) : (
            <Eye aria-hidden="true" size={16} />
          )}
          {pending === "PREVIEW"
            ? "正在预览…"
            : pending === "BRIDGE"
              ? "正在转入…"
              : preview
                ? `确认转入 ${targetCount} 条`
                : `预览 ${validQuantity ? requestedQuantity : ""} 条`}
        </button>
      </section>

      {preview ? (
        <section className="rounded-[14px] border border-[var(--teal-line)] bg-[var(--teal-soft)] p-4">
          <div className="grid gap-2 text-xs text-[var(--teal-deep)] sm:grid-cols-3">
            <p className="font-semibold">可转入 {preview.availableCount} 条</p>
            <p>已有客户跳过 {preview.linkedCustomerCount} 条</p>
            <p>永久禁呼跳过 {preview.blockedCount} 条</p>
          </div>
          <p className="mt-2 text-xs text-[var(--t-secondary)]">
            企业档案未建档 {preview.totalUnlinkedCount} 条，本次扫描{" "}
            {preview.scannedCount} 条。
          </p>
          {preview.sample.length > 0 ? (
            <div className="mt-3 overflow-hidden rounded-[10px] border border-[var(--teal-line)] bg-card">
              {preview.sample.slice(0, 8).map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--bd-hair)] px-3 py-2 text-xs last:border-b-0"
                >
                  <span className="font-medium text-foreground">
                    {item.name}
                  </span>
                  <span className="text-[var(--t-muted)]">
                    {[item.region, item.industry, item.registrationStatus]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  <span className="font-mono text-[var(--t-faint)]">
                    {item.maskedUnifiedSocialCreditCode}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {progress ? (
        <section
          className="rounded-[12px] border border-[var(--bd-default)] bg-card p-3 text-xs text-[var(--t-secondary)]"
          role="status"
          aria-live="polite"
        >
          正在转入 {progress.created} / {progress.target} 条
          {progress.skipped > 0
            ? `，已跳过 ${progress.skipped} 条`
            : ""}
        </section>
      ) : null}

      {error ? (
        <p
          className="rounded-[10px] bg-[var(--red-bg)] p-3 text-xs text-[var(--red)]"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {notice ? (
        <p
          className="rounded-[10px] bg-[var(--green-bg)] p-3 text-xs text-[var(--green)]"
          role="status"
        >
          {notice}
        </p>
      ) : null}
    </div>
  );
}
