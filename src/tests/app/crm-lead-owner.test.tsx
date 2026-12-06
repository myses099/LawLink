import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/crm/_components/call-outcome-sheet", () => ({
  CallOutcomeSheet: () => null,
}));

import { LeadCard } from "@/app/(app)/crm/_components/lead-card";

const baseLead = {
  id: "cmcrmlead0000000000000001",
  title: "合同纠纷咨询",
  clientName: "示例企业",
  stage: "NEW",
  intentLevel: "A" as const,
  nextFollowUpAt: null,
  lastEffectiveFollowUpAt: null,
  poolStatus: "OWNED",
  sourceName: "爱企查",
};

describe("销售机会负责人展示", () => {
  it("显示当前负责人姓名", () => {
    render(
      <LeadCard
        canWrite={false}
        lead={{
          ...baseLead,
          ownerName: "销售甲",
        }}
      />,
    );

    expect(screen.getByText("负责人：销售甲")).toBeVisible();
  });

  it("无负责人时提示公海未分配", () => {
    render(
      <LeadCard
        canWrite={false}
        lead={{
          ...baseLead,
          ownerName: null,
          poolStatus: "POOL",
        }}
      />,
    );

    expect(screen.getByText("公海未分配")).toBeVisible();
  });
});
