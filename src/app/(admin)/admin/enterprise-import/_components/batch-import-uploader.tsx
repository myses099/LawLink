"use client";

import type { RefObject } from "react";
import {
  FileSpreadsheet,
  LoaderCircle,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ENTERPRISE_XLSX_MIME,
  formatFileSize,
} from "./import-file-validation";

export type BatchUploadFile = {
  key: string;
  file: File;
  error: string | null;
};

export function BatchImportUploader({
  files,
  validating,
  previewing,
  applying,
  previewEnabled,
  previewed,
  previewProgress,
  inputError,
  inputErrorRef,
  onFilesChange,
  onPreview,
  onClear,
}: {
  files: BatchUploadFile[];
  validating: boolean;
  previewing: boolean;
  applying: boolean;
  previewEnabled: boolean;
  previewed: boolean;
  previewProgress: { done: number; total: number } | null;
  inputError: string | null;
  inputErrorRef: RefObject<HTMLDivElement | null>;
  onFilesChange: (files: File[]) => void;
  onPreview: () => void;
  onClear: () => void;
}) {
  const invalid = files.filter((item) => item.error);
  const validCount = files.length - invalid.length;
  const totalBytes = files.reduce((sum, item) => sum + item.file.size, 0);
  const locked = validating || previewing || applying;

  return (
    <section
      role="region"
      aria-label="上传企业档案"
      aria-busy={locked}
      className="card min-w-0 p-4 sm:p-5"
    >
      <div className="flex items-start gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[12px] bg-[var(--navy)] text-white shadow-[var(--sh-card)]">
          <FileSpreadsheet className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 className="h2">1. 选择官方导出文件，可一次多选</h2>
          <p className="mt-1 text-[12.5px] leading-5 text-[var(--t-muted)]">
            选择爱企查企业版导出的原始 `.xlsx`。每个文件会建立独立批次，预检完成后可一次确认全部导入。
          </p>
        </div>
      </div>

      <ol className="mt-4 grid gap-2 text-[12px] sm:grid-cols-3">
        {[
          "多选文件",
          "逐文件预检",
          "一次性确认导入",
        ].map((label, index) => (
          <li
            key={label}
            className="flex min-h-10 items-center gap-2 rounded-[8px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] px-3"
          >
            <span className="font-mono text-[11px] text-[var(--teal-deep)]">
              0{index + 1}
            </span>
            <span>{label}</span>
          </li>
        ))}
      </ol>

      <div className="mt-5 max-w-2xl space-y-1.5">
        <Label htmlFor="enterprise-batch-import-files">
          企业档案文件（可多选）
        </Label>
        <Input
          id="enterprise-batch-import-files"
          type="file"
          multiple
          accept={`.xlsx,${ENTERPRISE_XLSX_MIME}`}
          className="min-h-[44px] [&>input]:h-[44px] [&>input]:inset-[-1px]"
          disabled={locked}
          aria-invalid={Boolean(inputError)}
          aria-describedby={[
            "enterprise-batch-import-file-help",
            inputError ? "enterprise-batch-import-file-error" : null,
          ].filter(Boolean).join(" ")}
          onChange={(event) => {
            onFilesChange(Array.from(event.target.files ?? []));
          }}
        />
        <p
          id="enterprise-batch-import-file-help"
          className="text-[11.5px] leading-5 text-[var(--t-muted)]"
        >
          单个文件上限 20 MB，一次最多选择 500 个文件。系统按文件逐批处理，无需压缩或合并。
        </p>
      </div>

      {files.length > 0 ? (
        <div className="mt-4 rounded-[10px] border border-[var(--bd-hair)] bg-[var(--bg-sunken)] px-3 py-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12.5px]">
            <span>
              已选择 <strong className="font-mono">{files.length}</strong> 个文件
            </span>
            <span className="text-[var(--t-muted)]">
              合计 {formatFileSize(totalBytes)}
            </span>
            <span className="text-[var(--green)]">
              可处理 {validCount}
            </span>
            {invalid.length > 0 ? (
              <span className="text-[var(--red)]">
                需更换 {invalid.length}
              </span>
            ) : null}
          </div>

          {invalid.length > 0 ? (
            <div className="mt-3 space-y-1.5 border-t border-[var(--bd-hair)] pt-3 text-[11.5px] text-[var(--red)]">
              {invalid.slice(0, 8).map((item) => (
                <p key={item.key} className="break-all">
                  {item.file.name}：{item.error}
                </p>
              ))}
              {invalid.length > 8 ? (
                <p>还有 {invalid.length - 8} 个文件需要更换。</p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mt-4 flex min-h-11 flex-wrap items-center gap-3">
        <Button
          type="button"
          className="min-h-[44px]"
          disabled={locked || !previewEnabled}
          onClick={onPreview}
        >
          {previewing ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : (
            <Upload aria-hidden="true" />
          )}
          {previewing
            ? previewProgress
              ? `预检中 ${previewProgress.done}/${previewProgress.total}`
              : "预检中"
            : previewed
              ? "重新预检全部"
              : "预检全部"}
        </Button>
        {files.length > 0 && !locked ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-[44px]"
            onClick={onClear}
          >
            <X aria-hidden="true" />
            清空
          </Button>
        ) : null}
        {validating ? (
          <span className="inline-flex min-h-11 items-center gap-2 text-[12px] text-[var(--t-muted)]">
            <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
            正在检查文件
          </span>
        ) : null}
      </div>

      {inputError ? (
        <div
          ref={inputErrorRef}
          id="enterprise-batch-import-file-error"
          role="alert"
          tabIndex={-1}
          className="mt-3 rounded-[8px] border border-[var(--red-line)] bg-[var(--red-bg)] px-3 py-2.5 text-[12.5px] text-[var(--red)]"
        >
          {inputError}
        </div>
      ) : null}

      <div className="mt-4 flex items-start gap-2 rounded-[10px] border border-[var(--teal-line)] bg-[var(--teal-soft)] px-3 py-3 text-[12px] leading-5 text-[var(--teal-deep)]">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <p>
          客户端只做文件外观检查；每个文件仍会在服务端重新检查工作簿结构、安全限制和重复批次。
        </p>
      </div>
    </section>
  );
}
