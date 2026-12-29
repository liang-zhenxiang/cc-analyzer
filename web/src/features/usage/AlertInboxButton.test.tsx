import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAlertInbox,
  recordInboxAlert,
  resetAlertInboxForTest,
  unreadCount,
  type InboxAlert
} from "./alertInbox";
import { resetAlertRulesForTest, setMuteUntil } from "./alertRules";
import { AlertInboxButton } from "./AlertInboxButton";

const NOW = new Date(2026, 11, 16, 10, 30, 0).getTime();
const DAY = new Date(2026, 11, 9).getTime();

function alert(overrides: Partial<InboxAlert> = {}): InboxAlert {
  return {
    id: "limit-official:official:five_hour:1",
    at: NOW,
    kind: "limit-official",
    title: "CC Analyzer · 限额提醒",
    message: "5 小时窗口已用 85%（官方读数）",
    read: false,
    target: { type: "usage" },
    ...overrides
  };
}

function Harness({
  onOpenUsage = vi.fn(),
  onOpenDay = vi.fn()
}: {
  onOpenUsage?: () => void;
  onOpenDay?: (dayStart: number) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <AlertInboxButton
      open={open}
      onOpenChange={setOpen}
      onOpenUsage={onOpenUsage}
      onOpenDay={onOpenDay}
    />
  );
}

const bell = () => screen.getByRole("button", { name: /提醒中心/ });

beforeEach(() => {
  resetAlertInboxForTest();
  resetAlertRulesForTest();
  localStorage.clear();
});

describe("AlertInboxButton", () => {
  it("有未读时角标显示数量，可访问名包含「N 条未读」", () => {
    recordInboxAlert(alert({ id: "a" }));
    recordInboxAlert(alert({ id: "b", message: "第二条" }));
    recordInboxAlert(alert({ id: "c", message: "第三条" }));
    render(<Harness />);

    const button = bell();
    expect(button).toHaveAccessibleName("提醒中心，3 条未读");
    expect(within(button).getByText("3")).toBeInTheDocument();
    // 打开面板不等于全部已读。
    expect(unreadCount(getAlertInbox())).toBe(3);
  });

  it("超过 9 条未读时角标显示 9+", () => {
    for (let index = 0; index < 12; index += 1) {
      recordInboxAlert(alert({ id: `alert-${index}`, message: `提醒 ${index}` }));
    }
    render(<Harness />);

    expect(within(bell()).getByText("9+")).toBeInTheDocument();
    expect(bell()).toHaveAccessibleName("提醒中心，12 条未读");
  });

  it("打开面板不自动已读；点一条后标记已读并跳到用量总览", async () => {
    const user = userEvent.setup();
    const onOpenUsage = vi.fn();
    recordInboxAlert(alert());
    recordInboxAlert(alert({ id: "b", message: "另一条提醒" }));
    render(<Harness onOpenUsage={onOpenUsage} />);

    await user.click(bell());
    const panel = screen.getByRole("dialog", { name: "提醒中心" });
    expect(within(panel).getByText("2 条未读")).toBeInTheDocument();
    expect(unreadCount(getAlertInbox())).toBe(2);

    await user.click(within(panel).getByRole("button", { name: /5 小时窗口已用/ }));

    expect(onOpenUsage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "提醒中心" })).not.toBeInTheDocument();
    expect(getAlertInbox().alerts.find((entry) => entry.id === alert().id)?.read).toBe(true);
    expect(unreadCount(getAlertInbox())).toBe(1);
  });

  it("月预算提醒显示「月预算」标签，点开后标记已读并跳到用量总览", async () => {
    const user = userEvent.setup();
    const onOpenUsage = vi.fn();
    recordInboxAlert(
      alert({
        id: "monthly-budget:2026-12:over",
        kind: "monthly-budget",
        title: "CC Analyzer · 月预算提醒",
        message: "本月预算已超出 $1.00（$3.00 / $2.00）",
        target: { type: "usage" }
      })
    );
    render(<Harness onOpenUsage={onOpenUsage} />);

    await user.click(bell());
    const panel = screen.getByRole("dialog", { name: "提醒中心" });
    expect(within(panel).getByText("月预算")).toBeInTheDocument();

    await user.click(within(panel).getByRole("button", { name: /本月预算已超出/ }));

    expect(onOpenUsage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "提醒中心" })).not.toBeInTheDocument();
    expect(
      getAlertInbox().alerts.find((entry) => entry.id === "monthly-budget:2026-12:over")
        ?.read
    ).toBe(true);
  });

  it("异常日提醒点开后把 dayStart 交给跳转回调", async () => {
    const user = userEvent.setup();
    const onOpenDay = vi.fn();
    recordInboxAlert(
      alert({
        id: "anomaly:2026-12-09",
        kind: "anomaly",
        title: "CC Analyzer · 异常提醒",
        message: "12-09 用量异常（+4.8σ）",
        target: { type: "day", dayStart: DAY }
      })
    );
    render(<Harness onOpenDay={onOpenDay} />);

    await user.click(bell());
    await user.click(screen.getByRole("button", { name: /12-09 用量异常/ }));

    expect(onOpenDay).toHaveBeenCalledWith(DAY);
  });

  it("成本异常日提醒显示「成本异常日」标签，点开后把 dayStart 交给跳转回调", async () => {
    const user = userEvent.setup();
    const onOpenDay = vi.fn();
    const onOpenUsage = vi.fn();
    recordInboxAlert(
      alert({
        id: "cost-anomaly:2026-12-08",
        kind: "cost-anomaly",
        title: "CC Analyzer · 成本异常提醒",
        message: "12-08 估算成本异常（+3.2σ，$12.50）",
        target: { type: "day", dayStart: DAY }
      })
    );
    render(<Harness onOpenDay={onOpenDay} onOpenUsage={onOpenUsage} />);

    await user.click(bell());
    const panel = screen.getByRole("dialog", { name: "提醒中心" });
    expect(within(panel).getByText("成本异常日")).toBeInTheDocument();

    await user.click(within(panel).getByRole("button", { name: /12-08 估算成本异常/ }));

    expect(onOpenDay).toHaveBeenCalledWith(DAY);
    expect(onOpenUsage).not.toHaveBeenCalled();
    expect(
      getAlertInbox().alerts.find((entry) => entry.id === "cost-anomaly:2026-12-08")?.read
    ).toBe(true);
  });

  it("成本异常日提醒缺省跳转目标时兜底切到用量总览", async () => {
    const user = userEvent.setup();
    const onOpenUsage = vi.fn();
    recordInboxAlert(
      alert({
        id: "cost-anomaly:2026-12-08",
        kind: "cost-anomaly",
        title: "CC Analyzer · 成本异常提醒",
        message: "12-08 估算成本异常（+3.2σ，$12.50）",
        target: undefined
      })
    );
    render(<Harness onOpenUsage={onOpenUsage} />);

    await user.click(bell());
    await user.click(screen.getByRole("button", { name: /12-08 估算成本异常/ }));

    expect(onOpenUsage).toHaveBeenCalledTimes(1);
  });

  it("全部已读：未读清零、角标消失、按钮可访问名回到「提醒中心」", async () => {
    const user = userEvent.setup();
    recordInboxAlert(alert({ id: "a" }));
    recordInboxAlert(alert({ id: "b" }));
    render(<Harness />);

    await user.click(bell());
    await user.click(screen.getByRole("button", { name: "全部已读" }));

    expect(unreadCount(getAlertInbox())).toBe(0);
    expect(screen.getByText("全部已读", { selector: "span" })).toBeInTheDocument();
    expect(within(bell()).queryByText("2")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "提醒中心" })).toBeInTheDocument();
  });

  it("清空需要二次确认", async () => {
    const user = userEvent.setup();
    recordInboxAlert(alert({ id: "a" }));
    render(<Harness />);

    await user.click(bell());
    await user.click(screen.getByRole("button", { name: "清空" }));
    // 第一次只是把按钮换成确认态，数据还在。
    expect(getAlertInbox().alerts).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "确认清空" }));

    expect(getAlertInbox().alerts).toHaveLength(0);
    expect(
      screen.getByText("还没有提醒。达到阈值或出现异常日时，会在这里留一条。")
    ).toBeInTheDocument();
  });

  it("空态文案", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(bell());
    expect(
      screen.getByText("还没有提醒。达到阈值或出现异常日时，会在这里留一条。")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "全部已读" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "清空" })).toBeDisabled();
  });

  it("Esc 关闭面板并把焦点还给铃铛", async () => {
    const user = userEvent.setup();
    recordInboxAlert(alert({ id: "a" }));
    render(<Harness />);

    await user.click(bell());
    expect(screen.getByRole("dialog", { name: "提醒中心" })).toBeInTheDocument();

    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog", { name: "提醒中心" })).not.toBeInTheDocument();
    expect(bell()).toHaveFocus();
  });

  it("点击面板外部关闭", async () => {
    const user = userEvent.setup();
    recordInboxAlert(alert({ id: "a" }));
    render(<Harness />);

    await user.click(bell());
    expect(screen.getByRole("dialog", { name: "提醒中心" })).toBeInTheDocument();

    await user.click(document.body);
    expect(screen.queryByRole("dialog", { name: "提醒中心" })).not.toBeInTheDocument();
  });

  it("静音中：标题旁显示「静音中」，铃铛可访问名不变", async () => {
    const user = userEvent.setup();
    setMuteUntil(Date.now() + 60_000);
    render(<Harness />);

    // 铃铛可访问名保持既有契约，不把静音状态混进去。
    expect(bell()).toHaveAccessibleName("提醒中心");
    await user.click(bell());

    const panel = screen.getByRole("dialog", { name: "提醒中心" });
    const badge = panel.querySelector<HTMLElement>('[data-probe="alert-inbox-muted"]');
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent("静音中");
    expect(badge?.getAttribute("title")).toMatch(/静音至/);
  });

  it("未静音或静音已到期时不显示「静音中」", async () => {
    const user = userEvent.setup();
    setMuteUntil(Date.now() - 60_000);
    render(<Harness />);

    await user.click(bell());
    expect(document.querySelector('[data-probe="alert-inbox-muted"]')).toBeNull();
  });
});
