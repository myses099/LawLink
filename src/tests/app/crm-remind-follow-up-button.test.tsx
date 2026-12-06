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

const NOW = new Date("2026-12-06T10:00:00+08:00");
const COOLDOWN_MS = 60 * 60 * 1000;

describe("CRM 主管催办按钮", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("成功后自身禁用 60 分钟，显示一小时内已提醒并刷新页面", async () => {
    mocks.sendCrmFollowUpReminder.mockResolvedValue({ ok: true });

    render(<RemindFollowUpButton followUpId="follow-up-1" />);
    fireEvent.click(screen.getByRole("button", { name: "催办" }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.sendCrmFollowUpReminder).toHaveBeenCalledWith({
      followUpId: "follow-up-1",
    });
    expect(screen.getByRole("status")).toHaveTextContent("一小时内已提醒");
    expect(screen.getByRole("button", { name: "催办" })).toBeDisabled();
    expect(mocks.refresh).toHaveBeenCalledOnce();

    act(() => {
      vi.advanceTimersByTime(COOLDOWN_MS);
    });

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "催办" })).toBeEnabled();
  });

  it("提交中禁用按钮", async () => {
    let resolveReminder:
      | ((value: { ok: true }) => void)
      | undefined;
    const reminder = new Promise<{ ok: true }>((resolve) => {
      resolveReminder = resolve;
    });
    mocks.sendCrmFollowUpReminder.mockReturnValue(reminder);

    render(<RemindFollowUpButton followUpId="follow-up-1" />);
    fireEvent.click(screen.getByRole("button", { name: "催办" }));

    expect(screen.getByRole("button", { name: "催办" })).toBeDisabled();

    await act(async () => {
      resolveReminder?.({ ok: true });
      await reminder;
    });
  });

  it("直接显示服务端业务错误且不刷新页面", async () => {
    mocks.sendCrmFollowUpReminder.mockRejectedValue(
      new ActionError("该跟进任务一小时内已催办，请稍后再试"),
    );

    render(<RemindFollowUpButton followUpId="follow-up-1" />);
    fireEvent.click(screen.getByRole("button", { name: "催办" }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "该跟进任务一小时内已催办，请稍后再试",
    );
    expect(screen.getByRole("button", { name: "催办" })).toBeEnabled();
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
