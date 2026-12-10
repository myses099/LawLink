// @vitest-environment node
import { beforeAll, describe, expect, it } from "vitest";
import { mapAiOutboundLead } from "@/lib/crm/ai-outbound/mapper";

const task = {
  externalTaskId: "task-1",
  externalTaskName: "2026-12-10 企业客户邀约",
};

const record = {
  id: "record-b-1",
  task_id: "task-1",
  callee: "17798336333",
  intention_results: 2,
  calldate: "2026-12-10 15:20:28",
  answerdate: "2026-12-10 15:20:35",
  duration: 49_940,
};

const quality = {
  current_intention: 2,
  intention_tag_log: {
    display:
      "意向标签修改原因: 客户确认有案件且金额超5万，但通话中断未确认是否起诉。",
    intention_results: 2,
  },
  record_llm_intention_tag: [
    {
      llm_intention_tag: { name: "有案件" },
    },
    {
      llm_intention_tag: { name: "金额较大" },
    },
    {
      llm_intention_tag: { name: "有案件" },
    },
  ],
};

describe("AI 外呼意向映射", () => {
  beforeAll(() => {
    process.env.STORAGE_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString(
      "base64",
    );
  });

  it("将 B 级通话映射为手机号、质检摘要和 AI 标签", () => {
    const mapped = mapAiOutboundLead({ ...task, record, quality });
    expect(mapped).toMatchObject({
      ok: true,
      lead: {
        provider: "telrobot",
        externalTaskId: "task-1",
        externalRecordId: "record-b-1",
        externalTaskName: "2026-12-10 企业客户邀约",
        phone: "17798336333",
        phoneLast4: "6333",
        intentLevel: "B",
        intentionTag: "B级（可能有意向）",
        durationMs: 49_940,
        tags: ["有案件", "金额较大"],
      },
    });
    if (!mapped.ok) throw new Error("expected ok");
    expect(mapped.lead.phoneKey).toHaveLength(64);
    expect(mapped.lead.summary).toContain("客户确认有案件");
    expect(mapped.lead.summary).toContain("通话时长 50 秒");
    expect(mapped.lead.callStartedAt.toISOString()).toBe(
      "2026-12-10T07:20:28.000Z",
    );
    expect(mapped.lead.callAnsweredAt?.toISOString()).toBe(
      "2026-12-10T07:20:35.000Z",
    );
    expect(mapped.lead.sourceName.length).toBeLessThanOrEqual(80);
  });

  it("兼容字符串形式的 A 级意向", () => {
    const mapped = mapAiOutboundLead({
      ...task,
      record: { ...record, intention_results: "1" },
      quality: {
        ...quality,
        current_intention: 1,
        intention_tag_log: {
          display: "意向标签修改原因: 明确要求律师联系。",
          intention_results: 1,
        },
      },
    });
    expect(mapped).toMatchObject({
      ok: true,
      lead: {
        intentLevel: "A",
        intentionTag: "A级（有明确意向）",
      },
    });
  });

  it("拒绝 C/D/E/F 等非 A/B 意向", () => {
    expect(
      mapAiOutboundLead({
        ...task,
        record: { ...record, intention_results: 3 },
        quality,
      }),
    ).toEqual({
      ok: false,
      code: "UNSUPPORTED_INTENTION",
      message: "通话不是 A/B 级意向",
    });
  });

  it("拒绝无效手机号", () => {
    expect(
      mapAiOutboundLead({
        ...task,
        record: { ...record, callee: "12345" },
        quality,
      }),
    ).toEqual({
      ok: false,
      code: "INVALID_PHONE",
      message: "通话手机号无效",
    });
  });

  it("质检信息缺失时仍生成可用摘要", () => {
    const mapped = mapAiOutboundLead({
      ...task,
      record,
      quality: null,
    });
    expect(mapped).toMatchObject({
      ok: true,
      lead: {
        intentLevel: "B",
        tags: [],
      },
    });
    if (!mapped.ok) throw new Error("expected ok");
    expect(mapped.lead.summary).toContain("AI外呼判定为B级意向");
  });
});
