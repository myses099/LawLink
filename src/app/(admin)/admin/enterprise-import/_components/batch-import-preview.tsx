"use client";

import { useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  ShieldAlert,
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
  batchPreviewStatus,
  uniqueApplicableBatchRows,
  type EnterpriseBatchImportRow,
} from "./enterprise-batch-import-types";

const VISIBLE_FILE_LIMIT = 200;
const VISIBLE_ISSUE_LIMIT = 20;

const STATUS_LABEL: Record<string, string> = {
  PREVIEW: "待确认",
  RUNNING: "已在导入",
  COMPLETED: "已导入",
  FAILED: "失败",
};

function effectiveSummary(row: EnterpriseBatchImportRow) {
  return row.outcome ?? row.preview;
}

function uniquePreviewRows(rows: readonly EnterpriseBatchImportRow[]) {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (!row.preview || seen.has(row.preview.batchId)) return false;
    seen.add(row.preview.batchId);
    return true;
  });
}

export function BatchImportPreview({
  rows,
  headingRef,
  canApply,
  applying,
  onApply,
}: {
  rows: EnterpriseBatchImportRow[];
  headingRef: React.RefObject<HTMLHeadingElement | null>;
  canApply: boolean;
  applying: boolean;
  onApply: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const dialogTitleRef = useRef<HTMLHeadingElement>(null);
  const applicableRows = useMemo(
    () => uniqueApplicableBatchRows(rows),
    [rows],
  );
  const previewRows = useMemo(() => uniquePreviewRows(rows), [rows]);
  const previewErrors = rows.filter((row) => row.previewError);
  const visibleRows = rows.slice(0, VISIBLE_FILE_LIMIT);
  const omittedRows = Math.max(0, rows.length - visibleRows.length);
  const issues = rows.flatMap((row) => {
    const summary = effectiveSummary(row);
    return summary
      ? summary.issues.map((issue) => ({
          ...issue,
          fileName: row.file.name,
        }))
      : [];
  });
  const visibleIssues = issues.slice(0, VISIBLE_ISSUE_LIMIT);
  const omittedIssues = Math.max(0, issues.length - visibleIssues.length);
  const totals = previewRows.reduce(
    (sum, row) => {
      const summary = effectiveSummary(row);
      if (!summary) return sum;
      sum.totalRows += summary.totalRows;
      sum.insertedRows += summary.insertedRows;
      sum.updatedRows += summary.updatedRows;
      sum.skippedRows += summary.skippedRows;
      sum.failedRows += summary.failedRows;
      sum.issueCount += summary.issueCount;
      sum.conflictCount += summary.conflictCount;
      return sum;
    },
    {
      totalRows: 0,
      insertedRows: 0,
      updatedRows: 0,
      skippedRows: 0,
      failedRows: 0,
      issueCount: 0,
      conflictCount: 0,
    },
  );
  const applicableTotals = applicableRows.reduce(
    (sum, row) => {
      const summary = row.preview;
      if (!summary) return sum;
      sum.totalRows += summary.totalRows;
      sum.issueCount += summary.issueCount;
      return sum;
    },
    { totalRows: 0, issueCount: 0 },
  );
  const completedCount = rows.filter(
    (row) => batchPreviewStatus(row) === "COMPLETED",
  ).length;
  const runningCount = rows.filter(
    (row) => batchPreviewStatus(row) === "RUNNING",
  ).length;
  const failedCount = previewErrors.length;

  const setDialog = (open: boolean) => {
    if (!open) setReviewed(false);
    setConfirmOpen(open);
  };

  return (
    <section
      role="region"
      aria-label="批量预检结果"
      className="card min-w-0 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="text-[17px] font-semibold tracking-[-0.015em]"
          >
            批量预检结果
          </h2>
          <p className="mt-1 text-[12.5px] leading-5 text-[var(--t-muted)]">
            共 {rows.length} 个文件，其中 {applicableRows.length} 个批次可导入
            {completedCount ? `，${completedCount} 个文件此前已导入` : ""}
            {runningCount ? `，${runningCount} 个批次正在导入` : ""}
            {failedCount ? `，${failedCount} 个文件预检失败` : ""}。
          </p>
        </div>
        <Badge variant={failedCount ? "amber" : "teal"}>
          {failedCount ? "部分需处理" : "预检完成"}
        </Badge>
      </div>

      <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {[
          ["总行数", totals.totalRows],
          ["预计新增", totals.insertedRows],
          ["预计更新", totals.updatedRows],
          ["跳过", totals.skippedRows],
          ["失败", totals.failedRows],
          ["问题", totals.issueCount],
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

      <div className="mt-4 flex flex-wrap gap-2 text-[11.5px] text-[var(--t-muted)]">
        <Badge variant="outline">安全问题 {totals.issueCount}</Badge>
        <Badge variant={totals.conflictCount ? "amber" : "outline"}>
          冲突 {totals.conflictCount}
        </Badge>
      </div>

      {previewErrors.length > 0 ? (
        <div className="mt-4 flex items-start gap-2 rounded-[10px] border border-[var(--red-line)] bg-[var(--red-bg)] px-3 py-3 text-[12px] leading-5 text-[var(--red)]">
          <ShieldAlert
            className="mt-0.5 h-4 w-4 shrink-0"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="font-medium">
              以下文件不能预检，不会进入本次导入：
            </p>
            {previewErrors.slice(0, 8).map((row) => (
              <p key={row.key} className="mt-1 break-all">
                {row.file.name}：{row.previewError}
              </p>
            ))}
            {previewErrors.length > 8 ? (
              <p className="mt-1">
                还有 {previewErrors.length - 8} 个失败文件未展开。
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="mo-scroll-x mt-5 rounded-[9px] border border-[var(--bd-hair)]">
        <table className="mo-table min-w-[900px]">
          <thead>
            <tr>
              <th>文件</th>
              <th>状态</th>
              <th>总行数</th>
              <th>新增</th>
              <th>更新</th>
              <th>跳过</th>
              <th>失败</th>
              <th>问题</th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row) => {
              const status = batchPreviewStatus(row);
              const summary = effectiveSummary(row);
              return (
                <tr key={row.key}>
                  <td className="max-w-[360px] break-all">
                    {row.file.name}
                  </td>
                  <td>
                    <Badge
                      variant={
                        status === "FAILED"
                          ? "red"
                          : status === "COMPLETED"
                            ? "green"
                            : status === "RUNNING"
                              ? "amber"
                              : "outline"
                      }
                    >
                      {row.previewError
                        ? "预检失败"
                        : STATUS_LABEL[status] ?? status}
                    </Badge>
                  </td>
                  <td className="font-mono">{summary?.totalRows ?? "—"}</td>
                  <td className="font-mono">
                    {summary?.insertedRows ?? "—"}
                  </td>
                  <td className="font-mono">
                    {summary?.updatedRows ?? "—"}
                  </td>
                  <td className="font-mono">
                    {summary?.skippedRows ?? "—"}
                  </td>
                  <td className="font-mono">
                    {summary?.failedRows ?? "—"}
                  </td>
                  <td className="font-mono">
                    {summary?.issueCount ?? "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {omittedRows > 0 ? (
        <p className="mt-2 text-[11.5px] text-[var(--t-muted)]">
          为保持页面流畅，只展示前 {VISIBLE_FILE_LIMIT} 个文件，其余{" "}
          {omittedRows} 个仍会参与导入。
        </p>
      ) : null}

      <section
        role="region"
        aria-label="批量预检问题"
        className="mt-5 min-w-0"
      >
        <div className="flex items-center gap-2">
          <FileCheck2
            className="h-4 w-4 text-[var(--teal)]"
            aria-hidden="true"
          />
          <h3 className="text-[14px] font-semibold">安全问题明细</h3>
        </div>
        <p className="mt-1 text-[11.5px] text-[var(--t-muted)]">
          只展示文件名、行号、固定表头与固定原因，不展示企业名称、联系方式、信用代码或原始单元格。
        </p>

        {visibleIssues.length ? (
          <div className="mo-scroll-x mt-3 rounded-[9px] border border-[var(--bd-hair)]">
            <table className="mo-table min-w-[760px]">
              <thead>
                <tr>
                  <th>文件</th>
                  <th>行号</th>
                  <th>列号 / 表头</th>
                  <th>固定原因</th>
                </tr>
              </thead>
              <tbody>
                {visibleIssues.map((issue, index) => (
                  <tr key={`${issue.fileName}-${issue.row}-${index}`}>
                    <td className="max-w-[320px] break-all">
                      {issue.fileName}
                    </td>
                    <td className="font-mono">{issue.row}</td>
                    <td>
                      {issue.column ?? "—"}
                      {issue.header ? ` · ${issue.header}` : ""}
                    </td>
                    <td className="font-mono text-[11.5px]">
                      {issue.reason}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="mt-3 flex items-center gap-2 rounded-[9px] border border-[var(--green-line)] bg-[var(--green-bg)] px-3 py-3 text-[12.5px] text-[var(--green)]">
            <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            未发现安全问题
          </div>
        )}
        {omittedIssues > 0 ? (
          <p className="mt-2 text-[11.5px] text-[var(--t-muted)]">
            还有 {omittedIssues} 条问题未展开。
          </p>
        ) : null}
      </section>

      <div className="mt-5 border-t border-[var(--bd-hair)] pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-2xl text-[12px] leading-5 text-[var(--t-muted)]">
            确认后按文件顺序逐批写入企业档案。已完成或正在导入的批次会自动跳过；页面会显示处理到第几个文件。
          </p>
          <Button
            type="button"
            className="min-h-[44px]"
            disabled={!canApply || applying}
            onClick={() => setDialog(true)}
          >
            <FileCheck2 aria-hidden="true" />
            确认导入 {applicableRows.length} 个批次
          </Button>
        </div>
      </div>

      <Dialog open={confirmOpen} onOpenChange={setDialog}>
        <DialogContent
          className="[&>button]:h-11 [&>button]:w-11"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            dialogTitleRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle ref={dialogTitleRef} tabIndex={-1}>
              确认批量导入企业档案
            </DialogTitle>
            <DialogDescription>
              这是写入操作。系统会按文件顺序建立或更新企业档案。
            </DialogDescription>
          </DialogHeader>

          <dl className="grid gap-2 rounded-[10px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] p-3 text-[12.5px]">
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--t-muted)]">待导入批次</dt>
              <dd>{applicableRows.length} 个</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--t-muted)]">预计企业行数</dt>
              <dd>{applicableTotals.totalRows} 行</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-[var(--t-muted)]">预计问题</dt>
              <dd>{applicableTotals.issueCount} 条</dd>
            </div>
          </dl>

          <div className="flex items-start gap-2 rounded-[10px] border border-[var(--amber-line)] bg-[var(--amber-bg)] px-3 py-3 text-[12px] leading-5 text-[var(--amber)]">
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0"
              aria-hidden="true"
            />
            大批量导入可能持续较久。处理期间请保持页面打开；如果连接中断，已完成的文件会保留，重新选择相同文件可继续剩余批次。
          </div>

          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 text-[13px]">
            <Checkbox
              checked={reviewed}
              onCheckedChange={(checked) => setReviewed(checked === true)}
              aria-label="我已核对批量预检结果"
            />
            我已核对批量预检结果
          </label>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-[44px]"
              onClick={() => setDialog(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              className="min-h-[44px]"
              disabled={!reviewed || applying}
              onClick={() => {
                if (!reviewed || applying) return;
                setDialog(false);
                onApply();
              }}
            >
              开始批量导入
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
