"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  LoaderCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  userFacingActionErrorMessage,
} from "@/lib/action-error";
import {
  MAX_ENTERPRISE_IMPORT_FILES,
} from "@/lib/enterprise/import-policy";
import type { EnterpriseImportBatchSummary } from "@/server/enterprise/actions";
import {
  isTerminalEnterpriseImportStatus,
  type PublicEnterpriseImportSummary,
} from "@/server/enterprise/import-public";
import {
  applyEnterpriseImportAction,
  pollEnterpriseImportBatchAction,
  previewEnterpriseImportAction,
} from "@/server/enterprise/import-actions";
import { BatchImportPreview } from "./batch-import-preview";
import { BatchImportUploader } from "./batch-import-uploader";
import {
  uniqueApplicableBatchRows,
  type EnterpriseBatchImportRow,
} from "./enterprise-batch-import-types";
import {
  normalizeEnterpriseImportFile,
  validateEnterpriseImportFile,
} from "./import-file-validation";
import { ImportHistory } from "./import-history";

const POLL_INTERVAL_MS = 2_000;
const MAX_POLL_FAILURES = 6;
const MAX_POLL_ATTEMPTS = 900;

function delay(milliseconds: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, milliseconds);
  });
}

function selectedFileKey(file: File, index: number) {
  return [
    index,
    file.name,
    file.size,
    file.lastModified,
  ].join(":");
}

function aggregateCompleted(rows: readonly EnterpriseBatchImportRow[]) {
  const seen = new Set<string>();
  return rows.reduce(
    (sum, row) => {
      const summary = row.outcome ?? row.preview;
      if (!summary || seen.has(summary.batchId)) return sum;
      seen.add(summary.batchId);
      if (summary.status === "COMPLETED") {
        sum.batches += 1;
        sum.insertedRows += summary.insertedRows;
        sum.updatedRows += summary.updatedRows;
        sum.skippedRows += summary.skippedRows;
        sum.failedRows += summary.failedRows;
        sum.issueCount += summary.issueCount;
        sum.conflictCount += summary.conflictCount;
      }
      return sum;
    },
    {
      batches: 0,
      insertedRows: 0,
      updatedRows: 0,
      skippedRows: 0,
      failedRows: 0,
      issueCount: 0,
      conflictCount: 0,
    },
  );
}

export function EnterpriseBatchImportView({
  initialHistory,
}: {
  initialHistory: EnterpriseImportBatchSummary[];
}) {
  const router = useRouter();
  const [rows, setRows] = useState<EnterpriseBatchImportRow[]>([]);
  const [validating, setValidating] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewed, setPreviewed] = useState(false);
  const [previewProgress, setPreviewProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyProgress, setApplyProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const [activeFileName, setActiveFileName] = useState<string | null>(null);
  const [activeProgress, setActiveProgress] =
    useState<PublicEnterpriseImportSummary | null>(null);
  const [pollingError, setPollingError] = useState<string | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyFinished, setApplyFinished] = useState(false);

  const fileRequest = useRef(0);
  const previewRequest = useRef(0);
  const applyLock = useRef(false);
  const inputErrorRef = useRef<HTMLDivElement>(null);
  const previewErrorRef = useRef<HTMLDivElement>(null);
  const previewHeadingRef = useRef<HTMLHeadingElement>(null);
  const applyErrorRef = useRef<HTMLHeadingElement>(null);
  const finalHeadingRef = useRef<HTMLHeadingElement>(null);

  const validRows = useMemo(
    () => rows.filter((row) => !row.error),
    [rows],
  );
  const applicableRows = useMemo(
    () => uniqueApplicableBatchRows(rows),
    [rows],
  );
  const completed = useMemo(() => aggregateCompleted(rows), [rows]);
  const failedBatches = useMemo(() => {
    const seen = new Set<string>();
    return rows.filter((row) => {
      if (!batchHasFailed(row)) return false;
      const batchId = row.outcome?.batchId ?? row.preview?.batchId;
      if (batchId && seen.has(batchId)) return false;
      if (batchId) seen.add(batchId);
      return true;
    }).length;
  }, [rows]);

  useEffect(() => {
    if (inputError) inputErrorRef.current?.focus();
  }, [inputError]);

  useEffect(() => {
    if (previewError) previewErrorRef.current?.focus();
  }, [previewError]);

  useEffect(() => {
    if (applyError) applyErrorRef.current?.focus();
  }, [applyError]);

  useEffect(() => {
    if (previewed && !previewError) previewHeadingRef.current?.focus();
  }, [previewed, previewError]);

  useEffect(() => {
    if (applyFinished) finalHeadingRef.current?.focus();
  }, [applyFinished]);

  useEffect(() => {
    if (!applying || !activeBatchId) return;
    let alive = true;
    let polling = false;
    const poll = async () => {
      if (!alive || polling) return;
      polling = true;
      try {
        const summary = await pollEnterpriseImportBatchAction({
          batchId: activeBatchId,
        });
        if (alive && summary) {
          setActiveProgress(summary);
          setPollingError(null);
        }
      } catch {
        if (alive) {
          setPollingError(
            "进度查询暂不可用；服务端仍会继续处理当前批次。",
          );
        }
      } finally {
        polling = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [activeBatchId, applying]);

  const waitForStableBatch = useCallback(
    async (batchId: string): Promise<PublicEnterpriseImportSummary | null> => {
      let failures = 0;
      for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
        try {
          const summary = await pollEnterpriseImportBatchAction({ batchId });
          failures = 0;
          if (summary) {
            setActiveProgress(summary);
            if (summary.status !== "RUNNING") return summary;
          }
        } catch {
          failures += 1;
          if (failures >= MAX_POLL_FAILURES) return null;
        }
        await delay(POLL_INTERVAL_MS);
      }
      return null;
    },
    [],
  );

  const resetPreviewState = () => {
    setPreviewed(false);
    setPreviewProgress(null);
    setPreviewError(null);
    setApplyError(null);
    setApplyFinished(false);
    setApplyProgress(null);
    setActiveBatchId(null);
    setActiveFileName(null);
    setActiveProgress(null);
    setPollingError(null);
  };

  const onFilesChange = async (files: File[]) => {
    if (previewing || applying || validating) return;
    const request = ++fileRequest.current;
    const limited = files.slice(0, MAX_ENTERPRISE_IMPORT_FILES);
    const normalized = limited.map(normalizeEnterpriseImportFile);
    const nextRows = normalized.map((file, index) => ({
      key: selectedFileKey(file, index),
      file,
      error: null,
      preview: null,
      previewError: null,
      applyState: "IDLE" as const,
      outcome: null,
      applyError: null,
    }));

    setRows(nextRows);
    setInputError(
      files.length > MAX_ENTERPRISE_IMPORT_FILES
        ? `一次最多选择 ${MAX_ENTERPRISE_IMPORT_FILES} 个文件，已保留前 ${MAX_ENTERPRISE_IMPORT_FILES} 个。`
        : null,
    );
    resetPreviewState();
    if (nextRows.length === 0) {
      setValidating(false);
      return;
    }

    setValidating(true);
    const checked = await Promise.all(
      nextRows.map(async (row) => ({
        key: row.key,
        error: await validateEnterpriseImportFile(row.file),
      })),
    );
    if (request !== fileRequest.current) return;
    const errorByKey = new Map(
      checked.map((item) => [item.key, item.error]),
    );
    setRows((current) =>
      current.map((row) => ({
        ...row,
        error: errorByKey.get(row.key) ?? null,
      })),
    );
    setValidating(false);
  };

  const clearFiles = () => {
    fileRequest.current += 1;
    previewRequest.current += 1;
    setRows([]);
    setValidating(false);
    setInputError(null);
    resetPreviewState();
  };

  const runPreview = async () => {
    if (previewing || applying || validRows.length === 0) return;
    const request = ++previewRequest.current;
    const candidates = validRows;
    setPreviewing(true);
    setPreviewed(false);
    setPreviewProgress({ done: 0, total: candidates.length });
    setPreviewError(null);
    setApplyError(null);
    setApplyFinished(false);
    setPollingError(null);
    setRows((current) =>
      current.map((row) => ({
        ...row,
        preview: null,
        previewError: null,
        applyState: "IDLE",
        outcome: null,
        applyError: null,
      })),
    );

    let succeeded = 0;
    try {
      for (let index = 0; index < candidates.length; index += 1) {
        if (request !== previewRequest.current) return;
        const row = candidates[index];
        try {
          const formData = new FormData();
          formData.append("file", row.file);
          const summary = await previewEnterpriseImportAction(formData);
          if (request !== previewRequest.current) return;
          succeeded += 1;
          setRows((current) =>
            current.map((item) =>
              item.key === row.key
                ? {
                    ...item,
                    preview: summary,
                    previewError: null,
                  }
                : item,
            ),
          );
        } catch (error) {
          if (request !== previewRequest.current) return;
          setRows((current) =>
            current.map((item) =>
              item.key === row.key
                ? {
                    ...item,
                    preview: null,
                    previewError: userFacingActionErrorMessage(
                      error,
                      "该文件预检失败，请重新从爱企查导出后重试",
                    ),
                  }
                : item,
            ),
          );
        } finally {
          setPreviewProgress({
            done: index + 1,
            total: candidates.length,
          });
        }
      }
    } finally {
      if (request === previewRequest.current) {
        setPreviewing(false);
        setPreviewed(true);
        if (succeeded === 0) {
          setPreviewError("所选文件均未通过预检，请按文件名旁的提示处理后重试");
        }
        router.refresh();
      }
    }
  };

  const updateBatchRows = (
    batchId: string,
    summary: PublicEnterpriseImportSummary,
  ) => {
    const applyState =
      summary.status === "COMPLETED"
        ? "COMPLETED"
        : summary.status === "FAILED"
          ? "FAILED"
          : "RUNNING";
    setRows((current) =>
      current.map((row) =>
        row.preview?.batchId === batchId
          ? {
              ...row,
              applyState,
              outcome: summary,
              applyError:
                summary.status === "FAILED"
                  ? "该批次导入失败，可稍后重试"
                  : null,
            }
          : row,
      ),
    );
  };

  const runApply = async () => {
    if (applyLock.current || applicableRows.length === 0) return;
    const candidates = applicableRows;
    applyLock.current = true;
    setApplying(true);
    setApplyFinished(false);
    setApplyError(null);
    setPollingError(null);
    setApplyProgress({ done: 0, total: candidates.length });

    try {
      for (let index = 0; index < candidates.length; index += 1) {
        const row = candidates[index];
        const batchId = row.preview!.batchId;
        setActiveBatchId(batchId);
        setActiveFileName(row.file.name);
        setActiveProgress(row.preview);
        setRows((current) =>
          current.map((item) =>
            item.key === row.key
              ? {
                  ...item,
                  applyState: "RUNNING",
                  applyError: null,
                }
              : item,
          ),
        );

        let result: PublicEnterpriseImportSummary;
        try {
          result = await applyEnterpriseImportAction({ batchId });
          if (!isTerminalEnterpriseImportStatus(result.status)) {
            const stabilized = await waitForStableBatch(batchId);
            if (!stabilized) {
              throw new Error("batch status unavailable");
            }
            result = stabilized;
          }
        } catch (error) {
          const recovered = await waitForStableBatch(batchId);
          if (
            !recovered ||
            recovered.status === "PREVIEW" ||
            recovered.status === "RUNNING"
          ) {
            setRows((current) =>
              current.map((item) =>
                item.key === row.key
                  ? {
                      ...item,
                      applyState: "FAILED",
                      applyError:
                        "连接中断，当前批次是否完成尚未确认",
                    }
                  : item,
              ),
            );
            setApplyError(
              userFacingActionErrorMessage(
                error,
                "批量导入连接中断；已完成的批次会保留，请稍后重新选择相同文件继续。",
              ),
            );
            break;
          }
          result = recovered;
        }

        updateBatchRows(batchId, result);
        setActiveProgress(result);
        setApplyProgress({
          done: index + 1,
          total: candidates.length,
        });
      }
    } finally {
      applyLock.current = false;
      setApplying(false);
      setApplyFinished(true);
      setActiveBatchId(null);
      setActiveFileName(null);
      setActiveProgress(null);
      setPollingError(null);
      router.refresh();
    }
  };

  return (
    <div className="min-w-0 space-y-5">
      <BatchImportUploader
        files={rows}
        validating={validating}
        previewing={previewing}
        applying={applying}
        previewEnabled={validRows.length > 0 && !validating}
        previewed={previewed}
        previewProgress={previewProgress}
        inputError={inputError}
        inputErrorRef={inputErrorRef}
        onFilesChange={(files) => void onFilesChange(files)}
        onPreview={() => void runPreview()}
        onClear={clearFiles}
      />

      {previewError ? (
        <div
          ref={previewErrorRef}
          role="alert"
          tabIndex={-1}
          className="rounded-[10px] border border-[var(--red-line)] bg-[var(--red-bg)] px-4 py-3 text-[12.5px] text-[var(--red)]"
        >
          {previewError}
        </div>
      ) : null}

      {previewed ? (
        <BatchImportPreview
          rows={rows}
          headingRef={previewHeadingRef}
          applying={applying}
          canApply={applicableRows.length > 0 && !applying}
          onApply={() => void runApply()}
        />
      ) : null}

      {applying ? (
        <section
          role="region"
          aria-label="批量导入进度"
          aria-busy="true"
          aria-live="polite"
          className="card min-w-0 p-4 sm:p-5"
        >
          <div className="flex items-start gap-3">
            <LoaderCircle
              className="mt-0.5 h-5 w-5 animate-spin text-[var(--teal)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h2 className="text-[16px] font-semibold">正在批量导入企业档案</h2>
              <p className="mt-1 text-[12.5px] leading-5 text-[var(--t-muted)]">
                {applyProgress
                  ? `已完成 ${applyProgress.done}/${applyProgress.total} 个批次`
                  : "正在准备导入"}
                {activeFileName ? ` · 当前文件：${activeFileName}` : ""}
              </p>
              <p className="mt-2 break-all font-mono text-[11.5px] text-[var(--t-secondary)]">
                {activeBatchId ? `批次 ${activeBatchId}` : ""}
              </p>
              {activeProgress ? (
                <p className="mt-2 font-mono text-[11.5px] text-[var(--t-secondary)]">
                  本批已新增 {activeProgress.insertedRows} · 已更新{" "}
                  {activeProgress.updatedRows} · 跳过{" "}
                  {activeProgress.skippedRows} · 失败{" "}
                  {activeProgress.failedRows}
                </p>
              ) : null}
              {pollingError ? (
                <p role="status" className="mt-2 text-[11.5px] text-[var(--amber)]">
                  {pollingError}
                </p>
              ) : null}
              <p className="mt-2 text-[11.5px] text-[var(--t-muted)]">
                请保持页面打开。已完成的文件会立即保留，中断后可用相同文件继续。
              </p>
            </div>
          </div>
        </section>
      ) : null}

      {applyError ? (
        <section
          role="region"
          aria-label="批量导入中断"
          className="rounded-[10px] border border-[var(--red-line)] bg-[var(--red-bg)] p-4"
        >
          <h2
            ref={applyErrorRef}
            tabIndex={-1}
            className="text-[16px] font-semibold text-[var(--red)]"
          >
            批量导入中断
          </h2>
          <p className="mt-2 break-all text-[12.5px] leading-5 text-[var(--red)]">
            {applyError}
          </p>
        </section>
      ) : null}

      {applyFinished ? (
        <section
          role="region"
          aria-label="批量导入结果"
          className="card min-w-0 p-4 sm:p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2
                ref={finalHeadingRef}
                tabIndex={-1}
                className="text-[17px] font-semibold"
              >
                批量导入结果
              </h2>
              <p className="mt-1 text-[12px] text-[var(--t-muted)]">
                已完成 {completed.batches} 个批次
                {failedBatches ? `，失败 ${failedBatches} 个批次` : ""}
                {applicableRows.length
                  ? `，仍有 ${applicableRows.length} 个批次待处理`
                  : ""}
              </p>
            </div>
            <Badge
              variant={
                failedBatches || applicableRows.length
                  ? "amber"
                  : "green"
              }
            >
              {failedBatches || applicableRows.length ? (
                <AlertCircle aria-hidden="true" />
              ) : (
                <CheckCircle2 aria-hidden="true" />
              )}
              {failedBatches || applicableRows.length
                ? "部分完成"
                : "全部完成"}
            </Badge>
          </div>

          <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {[
              ["完成批次", completed.batches],
              ["新增", completed.insertedRows],
              ["更新", completed.updatedRows],
              ["跳过", completed.skippedRows],
              ["失败行", completed.failedRows],
              ["问题", completed.issueCount],
            ].map(([label, value]) => (
              <div
                key={label}
                className="rounded-[9px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] px-3 py-3"
              >
                <dt className="text-[11px] text-[var(--t-muted)]">{label}</dt>
                <dd className="mt-1 font-mono text-[17px] font-semibold">
                  {value}
                </dd>
              </div>
            ))}
          </dl>

          {applicableRows.length || failedBatches ? (
            <p className="mt-3 text-[12px] leading-5 text-[var(--t-muted)]">
              待处理或失败的批次保留在预检结果中。点击“确认导入”可只重试这些批次；已经完成的批次不会重复写入。
            </p>
          ) : null}

          {completed.batches > 0 ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-[var(--teal-line)] bg-[var(--teal-soft)] px-3 py-3">
              <p className="max-w-2xl text-[12px] leading-5 text-[var(--teal-deep)]">
                企业档案已可由“企业档案自动同步”提取为客户公海。夜间任务每天 00:00
                自动补齐，也可以进入同步页立即执行。
              </p>
              <Button asChild variant="outline" className="min-h-[40px]">
                <Link href="/admin/crm-pool-source">
                  从企业档案同步到公海
                  <ArrowRight aria-hidden="true" />
                </Link>
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}

      <ImportHistory batches={initialHistory} />
    </div>
  );
}

function batchHasFailed(row: EnterpriseBatchImportRow) {
  const summary = row.outcome ?? row.preview;
  return row.applyState === "FAILED" || summary?.status === "FAILED";
}
