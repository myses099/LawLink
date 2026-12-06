import { describe, expect, it, vi } from "vitest";
import { countAvailablePoolLeads } from "@/server/crm/pool";

describe("公海真实总数", () => {
  it("只统计无人负责且未关闭的公海机会", async () => {
    const count = vi.fn().mockResolvedValue(1200);

    await expect(
      countAvailablePoolLeads({
        salesLead: { count },
      } as never),
    ).resolves.toBe(1200);

    expect(count).toHaveBeenCalledWith({
      where: {
        poolStatus: "POOL",
        ownerId: null,
        closedAt: null,
      },
    });
  });
});
