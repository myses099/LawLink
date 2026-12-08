"use server";

import { z } from "zod/v3";
import { ActionError } from "@/lib/action-error";
import {
  ENTERPRISE_IMPORT_FILE_TOO_LARGE_MESSAGE,
  MAX_ENTERPRISE_IMPORT_BYTES,
} from "@/lib/enterprise/import-policy";
import {
  getEnterpriseImportBatchStatus,
} from "@/server/enterprise/actions";
import {
  toPublicEnterpriseImportSummary,
  type PublicEnterpriseImportSummary,
} from "@/server/enterprise/import-public";
import {
  applyEnterpriseImport,
  previewEnterpriseImport,
} from "@/server/enterprise/importer";
import {
  AiqichaImportError,
  type AiqichaImportErrorCode,
} from "@/server/enterprise/import-security";
import { requireEnterpriseImportAdmin } from "@/server/enterprise/access";

async function requireEnterpriseImporter() {
  return requireEnterpriseImportAdmin();
}

const pollEnterpriseImportSchema = z
  .object({
    batchId: z
      .string()
      .transform((value) => value.normalize("NFKC").trim())
      .pipe(z.string().min(1).max(100)),
  })
  .strict();

const IMPORT_STRUCTURE_MESSAGE =
  "该文件不是爱企查企业版原始导出文件，请在爱企查使用「企业查询导出数据」重新下载 XLSX 后导入";
const IMPORT_LIMIT_MESSAGE =
  "文件内容超过企业导入的安全处理上限，请拆分文件后重新导入";
const IMPORT_FILE_MESSAGE =
  "文件无法作为爱企查 XLSX 安全读取，请重新从爱企查导出后重试";

function previewImportErrorMessage(code: AiqichaImportErrorCode): string {
  switch (code) {
    case "INVALID_HEADER":
    case "INVALID_XLSX_STRUCTURE":
    case "INVALID_XML":
      return IMPORT_STRUCTURE_MESSAGE;
    case "WORKBOOK_LIMIT_EXCEEDED":
      return IMPORT_LIMIT_MESSAGE;
    case "INVALID_BATCH_SIZE":
    case "INVALID_WORKSPACE_CONFIGURATION":
    case "WORKBOOK_CLEANUP_FAILED":
      return "企业导入暂存服务暂不可用，请稍后重试";
    case "UNSUPPORTED_FILE_TYPE":
    case "INVALID_MIME_TYPE":
    case "INVALID_FILE_TYPE":
    case "INVALID_XLSX":
      return IMPORT_FILE_MESSAGE;
  }
}

export async function previewEnterpriseImportAction(formData: FormData) {
  const session = await requireEnterpriseImporter();
  const file = formData.get("file");
  if (!(file instanceof File)) {
    throw new ActionError("请选择爱企查企业导出文件");
  }
  if (file.size > MAX_ENTERPRISE_IMPORT_BYTES) {
    throw new ActionError(ENTERPRISE_IMPORT_FILE_TOO_LARGE_MESSAGE);
  }

  let summary: Awaited<ReturnType<typeof previewEnterpriseImport>>;
  try {
    summary = await previewEnterpriseImport({
      bytes: Buffer.from(await file.arrayBuffer()),
      fileName: file.name,
      mimeType: file.type,
      importedById: session.user.id,
    });
  } catch (error) {
    if (error instanceof AiqichaImportError) {
      throw new ActionError(previewImportErrorMessage(error.code));
    }
    throw error;
  }
  return toPublicEnterpriseImportSummary(summary);
}

export async function applyEnterpriseImportAction(input: {
  batchId: string;
}) {
  await requireEnterpriseImporter();
  const parsed = z
    .object({
      batchId: z.string().trim().min(1).max(100),
    })
    .strict()
    .parse(input);
  const summary = await applyEnterpriseImport({ batchId: parsed.batchId });
  return toPublicEnterpriseImportSummary(summary);
}

export async function pollEnterpriseImportBatchAction(input: {
  batchId: string;
}): Promise<PublicEnterpriseImportSummary | null> {
  const session = await requireEnterpriseImporter();
  const parsed = pollEnterpriseImportSchema.safeParse(input);
  if (!parsed.success) {
    throw new ActionError("企业导入批次参数无效");
  }
  const status = await getEnterpriseImportBatchStatus({
    batchId: parsed.data.batchId,
  }, {
    requireEnterpriseImportAdmin: async () => session,
  });
  return status ? toPublicEnterpriseImportSummary(status) : null;
}
