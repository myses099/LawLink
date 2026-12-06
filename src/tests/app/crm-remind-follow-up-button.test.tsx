import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionError } from "@/lib/action-error";

const mocks = vi.hoisted(() => ({
  sendCrmFollowUpReminder: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/server/crm/follow-up-reminders", () => ({
  sendCrmFollowUpReminder: mocks.sendCrmFollowUpReminder,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));

import { RemindFollowUpButton } from "@/app/(app)/crm/team/_components/remind-follow-up-button";

describe("CRM 主管催办按钮", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it("提交中禁用，成功后显示确认并刷新页面", async () => {
    let resolveReminder:
      | ((value: { ok: true }) => void)
      | undefined;
    const reminder = new Promise<{ ok: true }>((resolve) => {
      resolveReminder = resolve;
    });
    mocks.sendCrmFollowUpReminder.mockReturnValue(reminder);

    render(<RemindFollowUpButton followUpId="follow-up-1" />);
    fireEvent.click(screen.getByRole("button", { name: "催办" }));

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "催办" })).toBeDisabled();
    });
    expect(mocks.sendCrmFollowUpReminder).toHaveBeenCalledWith({
      followUpId: "follow-up-1",
    });

    await act(async () => {
      resolveReminder?.({ ok: true });
      await reminder;
    });

    expect(screen.getByRole("status")).toHaveTextContent("已提醒销售");
    expect(mocks.refresh).toHaveBeenCalledOnce();
  });

  it("直接显示服务端业务错误且不刷新页面", async () => {
    mocks.sendCrmFollowUpReminder.mockRejectedValue(
      new ActionError("该跟进任务一小时内已催办，请稍后再试"),
    );

    render(<RemindFollowUpButton followUpId="follow-up-1" />);
    fireEvent.click(screen.getByRole("button", { name: "催办" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "该跟进任务一小时内已催办，请稍后再试",
    );
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
