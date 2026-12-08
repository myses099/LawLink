import type { PublicEnterpriseImportSummary } from "@/server/enterprise/import-public";

export type BatchApplyState =
  | "IDLE"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED";

export type EnterpriseBatchImportRow = {
  key: string;
  file: File;
  error: string | null;
  preview: PublicEnterpriseImportSummary | null;
  previewError: string | null;
  applyState: BatchApplyState;
  outcome: PublicEnterpriseImportSummary | null;
  applyError: string | null;
};

export function batchPreviewStatus(row: EnterpriseBatchImportRow): string {
  if (row.applyState === "COMPLETED") return "COMPLETED";
  if (row.applyState === "FAILED") return "FAILED";
  if (row.applyState === "RUNNING") return "RUNNING";
  return row.outcome?.status ?? row.preview?.status ?? "PREVIEW";
}

export function canApplyBatchRow(row: EnterpriseBatchImportRow): boolean {
  if (!row.preview || row.error) return false;
  if (row.applyState === "COMPLETED" || row.applyState === "RUNNING") {
    return false;
  }
  return row.preview.status === "PREVIEW" || row.preview.status === "FAILED";
}

export function uniqueApplicableBatchRows(
  rows: readonly EnterpriseBatchImportRow[],
): EnterpriseBatchImportRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (!canApplyBatchRow(row) || !row.preview) return false;
    if (seen.has(row.preview.batchId)) return false;
    seen.add(row.preview.batchId);
    return true;
  });
}
