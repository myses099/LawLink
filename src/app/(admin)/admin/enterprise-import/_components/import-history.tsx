"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  History,
  LoaderCircle,
  PlayCircle,
  ShieldCheck,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  userFacingActionErrorMessage,
} from "@/lib/action-error";
import { formatDateTime } from "@/lib/utils";
import type { EnterpriseImportBatchSummary } from "@/server/enterprise/actions";
import {
  isTerminalEnterpriseImportStatus,
  type PublicEnterpriseImportSummary,
} from "@/server/enterprise/import-public";
import {
  applyEnterpriseImportAction,
  pollEnterpriseImportBatchAction,
} from "@/server/enterprise/import-actions";

const STATUS_LABEL: Record<string, string> = {
  PREVIEW: "待确认",
  RUNNING: "导入中",
  COMPLETED: "已完成",
  FAILED: "失败",
};

const POLL_INTERVAL_MS = 2_000;
const POLL_REQUEST_TIMEOUT_MS = 8_000;
const MAX_POLL_ATTEMPTS = 300;
const MAX_POLL_FAILURES = 3;

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });
}

function statusVariant(status: string) {
  if (status === "COMPLETED") return "green" as const;
  if (status === "FAILED") return "red" as const;
  if (status === "RUNNING") return "blue" as const;
  return "outline" as const;
}

function StatusBadge({ status }: { status: string }) {
  return (
    <Badge variant={statusVariant(status)}>
      {status === "RUNNING" ? (
        <LoaderCircle className="animate-spin" aria-hidden="true" />
      ) : null}
      {STATUS_LABEL[status] ?? status}
    </Badge>
  );
}

function CountSummary({
  batch,
}: {
  batch: EnterpriseImportBatchSummary;
}) {
  return (
    <span className="font-mono text-[11.5px] text-[var(--t-secondary)]">
      {batch.counts.inserted} 新增 · {batch.counts.updated} 更新 ·{" "}
      {batch.counts.skipped} 跳过 · {batch.counts.failed} 失败
    </span>
  );
}

function isActionable(status: string) {
  return status === "PREVIEW" || status === "FAILED";
}

function mergeSummary(
  current: EnterpriseImportBatchSummary,
  summary: PublicEnterpriseImportSummary,
): EnterpriseImportBatchSummary {
  return {
    ...current,
    status: summary.status,
    counts: {
      total: summary.totalRows,
      inserted: summary.insertedRows,
      updated: summary.updatedRows,
      skipped: summary.skippedRows,
      failed: summary.failedRows,
    },
    times: {
      ...current.times,
      startedAt: summary.startedAt,
      completedAt: summary.completedAt,
      updatedAt: new Date(),
    },
    errorSummary: {
      present: summary.issueCount > 0,
      conflictCount: summary.conflictCount,
    },
  };
}

export function ImportHistory({
  batches,
}: {
  batches: EnterpriseImportBatchSummary[];
}) {
  const router = useRouter();
  const [items, setItems] = useState(batches);
  const [confirmTargets, setConfirmTargets] = useState<
    EnterpriseImportBatchSummary[]
  >([]);
  const [reviewed, setReviewed] = useState(false);
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
    currentFile: string;
  } | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const applyLock = useRef(false);
  const applyingRef = useRef(false);

  useEffect(() => {
    applyingRef.current = applying;
  }, [applying]);

  useEffect(() => {
    if (!applyingRef.current) setItems(batches);
  }, [batches]);

  const pendingBatches = useMemo(
    () => items.filter((batch) => batch.status === "PREVIEW"),
    [items],
  );
  const targetRowCount = confirmTargets.reduce(
    (sum, batch) => sum + batch.counts.total,
    0,
  );

  const pollBatchOnce = async (batchId: string) => {
    let timeout: number | undefined;
    try {
      return await Promise.race([
        pollEnterpriseImportBatchAction({ batchId }),
        new Promise<never>((_, reject) => {
          timeout = window.setTimeout(
            () => reject(new Error("batch status request timed out")),
            POLL_REQUEST_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timeout !== undefined) window.clearTimeout(timeout);
    }
  };

  const applyAndTrackBatch = async (batchId: string) => {
    let applyPending = true;
    let actionError: unknown = null;
    let actionSummary: PublicEnterpriseImportSummary | null = null;
    let pollFailures = 0;

    const applyOutcome = applyEnterpriseImportAction({ batchId }).then(
      (summary) => {
        applyPending = false;
        actionSummary = summary;
        return { kind: "summary" as const, summary };
      },
      (error: unknown) => {
        applyPending = false;
        actionError = error;
        return { kind: "error" as const, error };
      },
    );

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
      const lead = applyPending
        ? await Promise.race([
            applyOutcome,
            delay(POLL_INTERVAL_MS).then(
              () => ({ kind: "poll" as const }),
            ),
          ])
        : await delay(POLL_INTERVAL_MS).then(
            () => ({ kind: "poll" as const }),
          );

      if (lead.kind === "summary") {
        if (isTerminalEnterpriseImportStatus(lead.summary.status)) {
          return { summary: lead.summary, error: null };
        }
      } else if (
        lead.kind === "error" &&
        lead.error !== null &&
        lead.error !== undefined
      ) {
        actionError = lead.error;
      }

      let summary: PublicEnterpriseImportSummary | null = null;
      try {
        summary = await pollBatchOnce(batchId);
        pollFailures = 0;
      } catch (error) {
        pollFailures += 1;
        if (pollFailures >= MAX_POLL_FAILURES) {
          return { summary: null, error: actionError ?? error };
        }
      }

      if (summary) {
        if (isTerminalEnterpriseImportStatus(summary.status)) {
          return { summary, error: actionError };
        }
        if (summary.status === "PREVIEW") {
          return {
            summary: null,
            error:
              actionError ??
              new Error("enterprise import did not leave preview"),
          };
        }
      } else if (actionError) {
        return { summary: null, error: actionError };
      }
    }

    return {
      summary: actionSummary,
      error:
        actionError ??
        new Error("enterprise import status did not become stable"),
    };
  };

  const setDialogOpen = (open: boolean) => {
    if (!open && applying) return;
    if (!open) {
      setConfirmTargets([]);
      setReviewed(false);
    }
  };

  const openConfirm = (
    targets: EnterpriseImportBatchSummary[],
  ) => {
    if (applying || targets.length === 0) return;
    setApplyError(null);
    setReviewed(false);
    setConfirmTargets(targets);
  };

  const runApply = async () => {
    const targets = confirmTargets.filter((batch) =>
      isActionable(batch.status),
    );
    if (
      applyLock.current ||
      targets.length === 0 ||
      !reviewed
    ) {
      return;
    }
    setDialogOpen(false);
    applyLock.current = true;
    setApplying(true);
    setApplyError(null);
    setProgress({
      done: 0,
      total: targets.length,
      currentFile: targets[0]?.fileName ?? "",
    });
    const skippedBatches: string[] = [];

    try {
      for (let index = 0; index < targets.length; index += 1) {
        const target = targets[index];
        setProgress({
          done: index,
          total: targets.length,
          currentFile: target.fileName,
        });
        setItems((current) =>
          current.map((batch) =>
            batch.id === target.id
              ? {
                  ...batch,
                  status: "RUNNING",
                  times: {
                    ...batch.times,
                    startedAt: new Date(),
                    completedAt: null,
                  },
                }
              : batch,
          ),
        );

        const { summary, error } = await applyAndTrackBatch(target.id);
        if (!summary || !isTerminalEnterpriseImportStatus(summary.status)) {
          skippedBatches.push(
            `${target.fileName}（${userFacingActionErrorMessage(
              error,
              "状态未确认",
            )}）`,
          );
          setItems((current) =>
            current.map((batch) =>
              batch.id === target.id
                ? {
                    ...batch,
                    status: "FAILED",
                    times: {
                      ...batch.times,
                      completedAt: new Date(),
                      updatedAt: new Date(),
                    },
                  }
                : batch,
            ),
          );
          setProgress({
            done: index + 1,
            total: targets.length,
            currentFile: target.fileName,
          });
          continue;
        }
        setItems((current) =>
          current.map((batch) =>
            batch.id === target.id
              ? mergeSummary(batch, summary!)
              : batch,
          ),
        );
        setProgress({
          done: index + 1,
          total: targets.length,
          currentFile: target.fileName,
        });
        if (summary.status === "FAILED") {
          skippedBatches.push(`${target.fileName}（批次处理失败）`);
        }
      }
    } finally {
      applyLock.current = false;
      setApplying(false);
      setProgress(null);
      if (skippedBatches.length > 0) {
        setApplyError(
          `${skippedBatches.length} 个批次未成功，已跳过并继续后续批次：` +
            `${skippedBatches.join("；")}。可分别点击“重试”。`,
        );
      }
      router.refresh();
    }
  };

  return (
    <section
      role="region"
      aria-label="导入历史"
      className="card min-w-0"
    >
      <div className="panel-head">
        <div className="panel-title min-w-0">
          <History className="ic" aria-hidden="true" />
          <span>最近导入历史</span>
          <span className="mo-count">{items.length}</span>
        </div>
        {pendingBatches.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="ml-auto min-h-[38px]"
            disabled={applying}
            onClick={() => openConfirm(pendingBatches)}
          >
            <PlayCircle aria-hidden="true" />
            继续导入 {pendingBatches.length} 个待确认批次
          </Button>
        ) : null}
      </div>

      {progress ? (
        <div
          role="status"
          aria-live="polite"
          className="border-b border-[var(--bd-hair)] bg-[var(--teal-soft)] px-4 py-3 text-[12px] leading-5 text-[var(--teal-deep)]"
        >
          <div className="flex items-start gap-2">
            <LoaderCircle
              className="mt-0.5 h-4 w-4 shrink-0 animate-spin"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p>
                正在导入历史批次 {progress.done + 1}/{progress.total}：
                <span className="break-all"> {progress.currentFile}</span>
              </p>
              <p className="mt-1 text-[11px]">
                系统按顺序逐批写入，请保持页面打开；中断后可刷新继续剩余批次。
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {applyError ? (
        <div
          role="alert"
          className="flex items-start gap-2 border-b border-[var(--red-line)] bg-[var(--red-bg)] px-4 py-3 text-[12px] leading-5 text-[var(--red)]"
        >
          <AlertCircle
            className="mt-0.5 h-4 w-4 shrink-0"
            aria-hidden="true"
          />
          <p>{applyError}</p>
        </div>
      ) : null}

      {items.length ? (
        <>
          <div
            role="region"
            aria-label="桌面导入历史"
            className="hidden min-w-0 overflow-hidden md:block"
          >
            <div className="mo-scroll-x">
              <table className="mo-table min-w-[1080px]">
                <thead>
                  <tr>
                    <th>文件 / 批次</th>
                    <th>状态</th>
                    <th>计数</th>
                    <th>安全摘要</th>
                    <th>开始 / 完成</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((batch) => (
                    <tr key={batch.id}>
                      <td className="max-w-[20rem]">
                        <span className="block break-all font-semibold">
                          {batch.fileName}
                        </span>
                        <span className="mt-0.5 block font-mono text-[11px] text-[var(--t-muted)]">
                          {batch.id}
                        </span>
                      </td>
                      <td>
                        <StatusBadge status={batch.status} />
                      </td>
                      <td>
                        <CountSummary batch={batch} />
                      </td>
                      <td>
                        <span className="text-[11.5px] text-[var(--t-muted)]">
                          {batch.errorSummary.present
                            ? "有错误记录"
                            : "无错误记录"}
                          {" · "}冲突 {batch.errorSummary.conflictCount}
                        </span>
                      </td>
                      <td className="whitespace-nowrap text-[11px] text-[var(--t-muted)]">
                        {batch.times.startedAt
                          ? formatDateTime(batch.times.startedAt)
                          : "尚未开始"}
                        <br />
                        {batch.times.completedAt
                          ? formatDateTime(batch.times.completedAt)
                          : "尚未完成"}
                      </td>
                      <td>
                        {isActionable(batch.status) ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={applying}
                            onClick={() => openConfirm([batch])}
                          >
                            {batch.status === "FAILED"
                              ? "重试"
                              : "确认导入"}
                          </Button>
                        ) : (
                          <span className="text-[11px] text-[var(--t-faint)]">
                            —
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div
            role="region"
            aria-label="移动导入历史"
            className="grid gap-3 p-3 md:hidden"
          >
            {items.map((batch) => (
              <article
                key={batch.id}
                className="rounded-[10px] border border-[var(--bd-hair)] p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="break-all text-[13px] font-semibold">
                      {batch.fileName}
                    </h3>
                    <p className="mt-1 break-all font-mono text-[10.5px] text-[var(--t-muted)]">
                      {batch.id}
                    </p>
                  </div>
                  <StatusBadge status={batch.status} />
                </div>
                <div className="mt-3">
                  <CountSummary batch={batch} />
                </div>
                <p className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--t-muted)]">
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  {batch.errorSummary.present ? "有错误记录" : "无错误记录"}
                  {" · "}冲突 {batch.errorSummary.conflictCount}
                </p>
                <p className="mt-2 text-[11px] text-[var(--t-muted)]">
                  开始{" "}
                  {batch.times.startedAt
                    ? formatDateTime(batch.times.startedAt)
                    : "尚未开始"}
                  {" · "}完成{" "}
                  {batch.times.completedAt
                    ? formatDateTime(batch.times.completedAt)
                    : "尚未完成"}
                </p>
                {isActionable(batch.status) ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="mt-3 min-h-[40px]"
                    disabled={applying}
                    onClick={() => openConfirm([batch])}
                  >
                    {batch.status === "FAILED" ? "重试" : "确认导入"}
                  </Button>
                ) : null}
              </article>
            ))}
          </div>
        </>
      ) : (
        <div className="p-5 text-[12.5px] text-[var(--t-muted)]">
          尚无企业档案导入批次。完成首次预检后会在这里显示安全历史摘要。
        </div>
      )}

      <Dialog open={confirmTargets.length > 0} onOpenChange={setDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认导入历史批次</DialogTitle>
            <DialogDescription>
              将按顺序写入以下待确认批次。已成功导入的行不会重复创建。
            </DialogDescription>
          </DialogHeader>

          <dl className="grid gap-2 rounded-[10px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] p-3 text-[12.5px]">
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--t-muted)]">批次数</dt>
              <dd>{confirmTargets.length} 个</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--t-muted)]">预计行数</dt>
              <dd>{targetRowCount} 行</dd>
            </div>
          </dl>

          <div className="max-h-48 overflow-y-auto rounded-[8px] border border-[var(--bd-hair)] px-3 py-2 text-[11.5px] text-[var(--t-secondary)]">
            {confirmTargets.map((batch) => (
              <p key={batch.id} className="break-all py-1">
                {batch.fileName}
              </p>
            ))}
          </div>

          <div className="flex items-start gap-2 rounded-[10px] border border-[var(--amber-line)] bg-[var(--amber-bg)] px-3 py-3 text-[12px] leading-5 text-[var(--amber)]">
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
            导入可能持续较久。请保持页面打开；中断后已完成的批次会保留，可再次继续剩余批次。
          </div>

          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-[13px]">
            <Checkbox
              checked={reviewed}
              onCheckedChange={(checked) => setReviewed(checked === true)}
              aria-label="我已核对历史批次"
            />
            我已核对历史批次
          </label>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-[44px]"
              onClick={() => setDialogOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              className="min-h-[44px]"
              disabled={!reviewed || applying}
              onClick={() => void runApply()}
            >
              开始导入
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
