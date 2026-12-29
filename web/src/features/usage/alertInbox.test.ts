import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_INBOX_MAX_ENTRIES,
  ALERT_INBOX_STORAGE_KEY,
  __reloadAlertInboxForTest,
  clearAlerts,
  getAlertInbox,
  loadAlertInbox,
  markAllInboxRead,
  markAllRead,
  markInboxRead,
  markRead,
  parseInbox,
  recordAlert,
  recordInboxAlert,
  resetAlertInboxForTest,
  unreadCount,
  type AlertInboxState,
  type InboxAlert
} from "./alertInbox";

const NOW = new Date(2026, 11, 16, 10, 30, 0).getTime();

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

function stateOf(...alerts: InboxAlert[]): AlertInboxState {
  return { alerts };
}

beforeEach(() => {
  resetAlertInboxForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetAlertInboxForTest();
});

describe("parseInbox", () => {
  it("坏形状一律当空：null / 数组 / 缺 alerts", () => {
    expect(parseInbox(null)).toEqual({ alerts: [] });
    expect(parseInbox([])).toEqual({ alerts: [] });
    expect(parseInbox({})).toEqual({ alerts: [] });
    expect(parseInbox({ alerts: "nope" })).toEqual({ alerts: [] });
  });

  it("非法条目逐条丢弃，合法条目照常保留", () => {
    const parsed = parseInbox({
      alerts: [
        alert(),
        { ...alert({ id: "b" }), at: "yesterday" },
        { ...alert({ id: "c" }), kind: "unknown" },
        { ...alert({ id: "d" }), read: "yes" },
        { ...alert({ id: "e" }), message: "" },
        { ...alert({ id: "f" }), target: { type: "elsewhere" } },
        { ...alert({ id: "g" }), target: { type: "day" } }
      ]
    });

    expect(parsed.alerts.map((entry) => entry.id)).toEqual([alert().id]);
  });

  it("接受 monthly-budget（Issue #557）：合法条目保留，旧 kind 仍照常解析", () => {
    const parsed = parseInbox({
      alerts: [
        alert({
          id: "monthly-budget:2026-12:over",
          kind: "monthly-budget",
          title: "CC Analyzer · 月预算提醒",
          message: "本月预算已超出 $1.00（$3.00 / $2.00）",
          target: { type: "usage" }
        }),
        alert({ id: "anomaly:2026-12-09", kind: "anomaly" })
      ]
    });

    expect(parsed.alerts.map((entry) => entry.kind)).toEqual([
      "monthly-budget",
      "anomaly"
    ]);
    expect(parsed.alerts[0]).toMatchObject({
      id: "monthly-budget:2026-12:over",
      kind: "monthly-budget",
      target: { type: "usage" }
    });
  });

  it("接受 cost-anomaly（Issue #559）：合法条目与日期跳转目标保留", () => {
    const parsed = parseInbox({
      alerts: [
        alert({
          id: "cost-anomaly:2026-12-08",
          kind: "cost-anomaly",
          title: "CC Analyzer · 成本异常提醒",
          message: "12-08 估算成本异常（+3.2σ，$12.50）",
          target: { type: "day", dayStart: NOW }
        }),
        alert({ id: "anomaly:2026-12-09", kind: "anomaly" })
      ]
    });

    expect(parsed.alerts.map((entry) => entry.kind)).toEqual([
      "cost-anomaly",
      "anomaly"
    ]);
    expect(parsed.alerts[0]).toMatchObject({
      id: "cost-anomaly:2026-12-08",
      kind: "cost-anomaly",
      target: { type: "day", dayStart: NOW }
    });
  });

  it("只拷贝已知字段：存储里的未知字段不会进入内存状态", () => {
    const parsed = parseInbox({
      alerts: [
        {
          ...alert(),
          extra: "should disappear",
          target: { type: "usage", extra: true }
        }
      ]
    });

    expect(parsed.alerts[0]).toEqual(alert());
    expect(parsed.alerts[0]).not.toHaveProperty("extra");
    expect(parsed.alerts[0].target).toEqual({ type: "usage" });
  });

  it("新的在前；同一 id 保留最新一条；截到 50 条", () => {
    const many = Array.from({ length: ALERT_INBOX_MAX_ENTRIES + 5 }, (_, index) =>
      alert({ id: `alert-${index}`, at: NOW - index * 1_000 })
    );
    const parsed = parseInbox({
      alerts: [...many, alert({ id: "alert-0", at: NOW + 10_000 })]
    });

    expect(parsed.alerts).toHaveLength(ALERT_INBOX_MAX_ENTRIES);
    expect(parsed.alerts[0]).toMatchObject({ id: "alert-0", at: NOW + 10_000 });
    expect(parsed.alerts.at(-1)?.id).toBe(`alert-${ALERT_INBOX_MAX_ENTRIES - 1}`);
  });
});

describe("纯函数状态迁移", () => {
  it("入库：新条目放最前", () => {
    const first = stateOf(alert({ id: "a" }));
    const next = recordAlert(first, alert({ id: "b", at: NOW + 1 }));
    expect(next.alerts.map((entry) => entry.id)).toEqual(["b", "a"]);
  });

  it("同一 id 重复入库：不新增、不改变已读状态，返回同一引用", () => {
    const first = stateOf(alert({ id: "a", read: true }));
    const next = recordAlert(first, alert({ id: "a", read: false, message: "新文案" }));
    expect(next).toBe(first);
    expect(next.alerts[0]).toMatchObject({ read: true, message: alert().message });
  });

  it("上限 50：超出时丢最旧的", () => {
    const full = stateOf(
      ...Array.from({ length: ALERT_INBOX_MAX_ENTRIES }, (_, index) =>
        alert({ id: `old-${index}` })
      )
    );
    const next = recordAlert(full, alert({ id: "newest" }));
    expect(next.alerts).toHaveLength(ALERT_INBOX_MAX_ENTRIES);
    expect(next.alerts[0].id).toBe("newest");
    expect(next.alerts.some((entry) => entry.id === `old-${ALERT_INBOX_MAX_ENTRIES - 1}`)).toBe(
      false
    );
  });

  it("标记已读：只动目标条目；不存在 / 已读时返回同一引用", () => {
    const first = stateOf(alert({ id: "a" }), alert({ id: "b" }));
    const next = markRead(first, "a");
    expect(next.alerts.map((entry) => entry.read)).toEqual([true, false]);
    expect(markRead(next, "a")).toBe(next);
    expect(markRead(next, "missing")).toBe(next);
  });

  it("全部已读与未读计数", () => {
    const first = stateOf(
      alert({ id: "a" }),
      alert({ id: "b", read: true }),
      alert({ id: "c" })
    );
    expect(unreadCount(first)).toBe(2);
    const next = markAllRead(first);
    expect(unreadCount(next)).toBe(0);
    expect(markAllRead(next)).toBe(next);
  });

  it("清空；已经为空时返回同一引用", () => {
    const cleared = clearAlerts(stateOf(alert()));
    expect(cleared).toEqual({ alerts: [] });
    expect(clearAlerts(cleared)).toBe(cleared);
  });
});

describe("持久化与订阅", () => {
  it("坏 JSON 当空，不抛错", () => {
    localStorage.setItem(ALERT_INBOX_STORAGE_KEY, "{not json");
    __reloadAlertInboxForTest();
    expect(getAlertInbox()).toEqual({ alerts: [] });
    expect(loadAlertInbox(localStorage)).toEqual({ alerts: [] });
  });

  it("入库后落盘；重复 id 不触发新的写入", () => {
    const stored = alert();
    recordInboxAlert(stored);
    const raw = localStorage.getItem(ALERT_INBOX_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)).toEqual({ alerts: [stored] });

    const setItem = vi.spyOn(Storage.prototype, "setItem");
    recordInboxAlert(stored);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("已读状态落盘并可通过订阅读到", () => {
    recordInboxAlert(alert({ id: "a" }));
    markInboxRead("a");
    __reloadAlertInboxForTest();
    expect(getAlertInbox().alerts[0].read).toBe(true);
  });

  it("写入失败不抛：本次会话内仍可回看", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    expect(() => recordInboxAlert(alert({ id: "a" }))).not.toThrow();
    expect(unreadCount(getAlertInbox())).toBe(1);

    expect(() => markInboxRead("a")).not.toThrow();
    expect(unreadCount(getAlertInbox())).toBe(0);

    expect(() => markAllInboxRead()).not.toThrow();
  });
});
