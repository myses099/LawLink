import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicEnterpriseImportSummary } from "@/server/enterprise/import-public";

const mocks = vi.hoisted(() => ({
  apply: vi.fn(),
  poll: vi.fn(),
  preview: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("@/server/enterprise/import-actions", () => ({
  applyEnterpriseImportAction: mocks.apply,
  pollEnterpriseImportBatchAction: mocks.poll,
  previewEnterpriseImportAction: mocks.preview,
}));

import { EnterpriseBatchImportView } from "@/app/(admin)/admin/enterprise-import/_components/enterprise-batch-import-view";

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

function file(name: string) {
  const selected = new File([new Uint8Array(ZIP_MAGIC)], name, {
    type: XLSX_MIME,
  });
  Object.defineProperty(selected, "slice", {
    configurable: true,
    value: () => ({
      arrayBuffer: async () => Uint8Array.from(ZIP_MAGIC).buffer,
    }),
  });
  return selected;
}

function summary(
  batchId: string,
  fileName: string,
  overrides: Partial<PublicEnterpriseImportSummary> = {},
): PublicEnterpriseImportSummary {
  return {
    batchId,
    status: "PREVIEW",
    fileName,
    totalRows: 100,
    insertedRows: 60,
    updatedRows: 20,
    skippedRows: 15,
    failedRows: 5,
    startedAt: null,
    completedAt: null,
    issues: [],
    issueCount: 5,
    conflicts: [],
    conflictCount: 0,
    infrastructureFailure: false,
    reused: false,
    ...overrides,
  } as PublicEnterpriseImportSummary;
}

async function chooseFiles(files: File[]) {
  const input = screen.getByLabelText("企业档案文件（可多选）");
  await act(async () => {
    fireEvent.change(input, { target: { files } });
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.poll.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
});

describe("企业档案批量导入", () => {
  it("一次预检并依次导入多个官方文件，汇总真实批次结果", async () => {
    const first = summary("batch-1", "东湖高新区-1.xlsx");
    const second = summary("batch-2", "东湖高新区-2.xlsx", {
      totalRows: 80,
      insertedRows: 40,
      updatedRows: 25,
      skippedRows: 10,
      failedRows: 5,
      issueCount: 3,
    });
    mocks.preview
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    mocks.apply
      .mockResolvedValueOnce({
        ...first,
        status: "COMPLETED",
        completedAt: new Date("2026-12-08T08:00:00.000Z"),
      })
      .mockResolvedValueOnce({
        ...second,
        status: "COMPLETED",
        completedAt: new Date("2026-12-08T08:01:00.000Z"),
      });

    render(<EnterpriseBatchImportView initialHistory={[]} />);
    await chooseFiles([
      file("东湖高新区-1.xlsx"),
      file("东湖高新区-2.xlsx"),
    ]);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "预检全部" }),
      ).toBeEnabled(),
    );

    fireEvent.click(screen.getByRole("button", { name: "预检全部" }));
    const preview = await screen.findByRole("region", {
      name: "批量预检结果",
    });
    expect(mocks.preview).toHaveBeenCalledTimes(2);
    expect(within(preview).getByText("180")).toBeVisible();
    expect(
      within(preview).getByText("预计新增").parentElement,
    ).toHaveTextContent("100");
    expect(
      within(preview).getByText("预计更新").parentElement,
    ).toHaveTextContent("45");

    fireEvent.click(
      screen.getByRole("button", { name: "确认导入 2 个批次" }),
    );
    await screen.findByRole("heading", {
      name: "确认批量导入企业档案",
    });
    fireEvent.click(
      screen.getByLabelText("我已核对批量预检结果"),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "开始批量导入" }),
    );

    const result = await screen.findByRole("region", {
      name: "批量导入结果",
    });
    await waitFor(() => expect(mocks.apply).toHaveBeenCalledTimes(2));
    expect(mocks.apply.mock.calls).toEqual([
      [{ batchId: "batch-1" }],
      [{ batchId: "batch-2" }],
    ]);
    expect(within(result).getByText("2")).toBeVisible();
    expect(
      within(result).getByText("新增").parentElement,
    ).toHaveTextContent("100");
    expect(
      within(result).getByText("更新").parentElement,
    ).toHaveTextContent("45");
    expect(mocks.refresh).toHaveBeenCalled();
  });
});
