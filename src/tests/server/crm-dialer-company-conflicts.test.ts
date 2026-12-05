import { describe, expect, it, vi } from "vitest";
import {
  findFuzzyCompanyDialConflictClientIds,
  FUZZY_COMPANY_CONFLICT_BATCH_SIZE,
} from "@/server/crm/dialer/company-conflicts";

function companySource(index: number) {
  return {
    id: `client-${index}`,
    name: `批量冲突企业${index}有限公司`,
    type: "COMPANY" as const,
    idNumberBlind: `blind-${index}`,
    deletedAt: null,
  };
}

describe("模糊企业冲突批处理", () => {
  it("大批候选按固定批次查询，不产生每客户 N+1", async () => {
    const sources = Array.from(
      {
        length: FUZZY_COMPANY_CONFLICT_BATCH_SIZE * 2 + 1,
      },
      (_, index) => companySource(index),
    );
    const findMany = vi.fn().mockResolvedValue([]);

    const conflicts =
      await findFuzzyCompanyDialConflictClientIds(sources, {
        client: { findMany },
      } as never);

    expect(conflicts.size).toBe(0);
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it("批量检测累计所有批次冲突，并保留各来源", async () => {
    const sources = Array.from(
      {
        length: FUZZY_COMPANY_CONFLICT_BATCH_SIZE + 1,
      },
      (_, index) => companySource(index),
    );
    const findMany = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "conflict-first-batch",
          name: sources[0].name,
          idNumberBlind: "different-blind",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "conflict-second-batch",
          name: sources.at(-1)!.name,
          idNumberBlind: "different-blind",
        },
      ]);

    const conflicts =
      await findFuzzyCompanyDialConflictClientIds(sources, {
        client: { findMany },
      } as never);

    expect([...conflicts].sort()).toEqual([
      sources[0].id,
      sources.at(-1)!.id,
    ]);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
