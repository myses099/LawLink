// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { decideAiOutboundImportState } from "@/server/crm/ai-outbound/importer";

vi.mock("server-only", () => ({}));

describe("AI 外呼导入分支", () => {
  it("永久禁呼优先跳过，即使手机号匹配到客户", () => {
    expect(
      decideAiOutboundImportState({
        blocked: true,
        clientIds: ["client-1"],
        openLeadId: "lead-1",
      }),
    ).toEqual({
      action: "SKIP",
      code: "PERMANENT_BLOCK",
      message: "号码已永久禁呼",
    });
  });

  it("没有客户时创建客户和公海线索", () => {
    expect(
      decideAiOutboundImportState({
        blocked: false,
        clientIds: [],
        openLeadId: null,
      }),
    ).toEqual({ action: "CREATE" });
  });

  it("已有客户但没有未关闭线索时新增公海线索", () => {
    expect(
      decideAiOutboundImportState({
        blocked: false,
        clientIds: ["client-1"],
        openLeadId: null,
      }),
    ).toEqual({ action: "CREATE_LEAD" });
  });

  it("已有未关闭线索时只追加通话活动", () => {
    expect(
      decideAiOutboundImportState({
        blocked: false,
        clientIds: ["client-1"],
        openLeadId: "lead-1",
      }),
    ).toEqual({ action: "ATTACH" });
  });

  it("一个号码命中多个客户时跳过并等待人工处理", () => {
    expect(
      decideAiOutboundImportState({
        blocked: false,
        clientIds: ["client-1", "client-2"],
        openLeadId: null,
      }),
    ).toEqual({
      action: "SKIP",
      code: "AMBIGUOUS_CLIENT",
      message: "同一号码匹配到多个客户",
    });
  });
});
