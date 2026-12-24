import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges, NotifyBridge } from "../../api/types";
import { NotificationProvider } from "../../app/NotificationProvider";
import type { AnomalyDay } from "./anomalyDays";
import { anomalyDayStart } from "./anomalyAlerts";
import {
  getAlertInbox,
  markInboxRead,
  resetAlertInboxForTest,
  unreadCount,
  __reloadAlertInboxForTest
} from "./alertInbox";
import {
  muteFor,
  resetAlertRulesForTest,
  setAlertRule,
  setMuteUntil
} from "./alertRules";
import {
  resetLimitAlertDeliveryForTest,
  useLimitAlertDelivery
} from "./limitAlertDelivery";
import { readAlertedKeys } from "./limitAlerts";
import { useAnomalyAlerts } from "./useAnomalyAlerts";

/**
 * 投递层 → 收件箱（Issue #501）。
 *
 * 覆盖四条路径：前台 toast、后台系统通知、通知失败（权限拒绝 / 发送 reject）、
 * 以及重复投递。共同契约只有一条：**通知通道成不成功，收件箱都恰好入库一次**。
 */

const NOW = new Date(2026, 11, 10, 12, 0, 0).getTime();
const YESTERDAY = "2026-12-09";
const ANOMALY_MESSAGE = "12-09 用量异常（+4.8σ）";

function createNotify(): NotifyBridge & {
  ensurePermission: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
} {
  return {
    ensurePermission: vi.fn(async () => true),
    send: vi.fn(async () => undefined)
  };
}

function wrapperFor(bridges: Bridges) {
  return ({ children }: { children: ReactNode }) => (
    <NotificationProvider>
      <BridgesProvider bridges={bridges}>{children}</BridgesProvider>
    </NotificationProvider>
  );
}

function setVisibility(value: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => value
  });
}

const OFFICIAL_ALERT = {
  layer: "five_hour" as const,
  source: "official" as const,
  percent: 85,
  windowKey: "official:five_hour:1800000000"
};

const LOCAL_ALERT = {
  layer: "five_hour" as const,
  source: "local" as const,
  percent: 91,
  windowKey: "local:block:1800003600000"
};

function anomaly(date: string, z = 4.8): AnomalyDay {
  return { date, tokens: 12_345, z, kind: "spike" };
}

beforeEach(() => {
  localStorage.clear();
  resetAlertRulesForTest();
  resetLimitAlertDeliveryForTest();
  resetAlertInboxForTest();
  setVisibility("visible");
});

afterEach(() => {
  setVisibility("visible");
  resetAlertRulesForTest();
  vi.restoreAllMocks();
});

describe("限额提醒入库", () => {
  it("前台：官方越线发 toast，同时入库一条（kind=limit-official，跳用量总览）", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));

    expect(await screen.findByText("5 小时窗口已用 85%（官方读数）")).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();

    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(1);
    expect(inbox.alerts[0]).toMatchObject({
      id: "limit-official:official:five_hour:1800000000",
      kind: "limit-official",
      at: NOW,
      read: false,
      message: "5 小时窗口已用 85%（官方读数）",
      target: { type: "usage" }
    });
    expect(unreadCount(inbox)).toBe(1);
  });

  it("后台：本地越线发系统通知，同时入库一条（kind=limit-local）", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([LOCAL_ALERT], NOW));

    await waitFor(() => expect(notify.send).toHaveBeenCalledTimes(1));
    expect(notify.send).toHaveBeenCalledWith(
      "CC Analyzer · 限额提醒",
      "5 小时窗口已用 91%（本地估算）"
    );

    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(1);
    expect(inbox.alerts[0]).toMatchObject({
      id: "limit-local:local:block:1800003600000",
      kind: "limit-local",
      target: { type: "usage" }
    });
  });

  it("权限被拒（通知失败）仍已入库，且只解释一次", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    notify.ensurePermission.mockResolvedValue(false);
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));

    expect(
      await screen.findByText(
        /系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer/
      )
    ).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();
    expect(getAlertInbox().alerts).toHaveLength(1);
  });

  it("重复投递同一窗口：收件箱不新增，也不把已读改回未读", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));
    const id = getAlertInbox().alerts[0].id;
    markInboxRead(id);
    act(() => result.current([OFFICIAL_ALERT], NOW + 30_000));

    expect(getAlertInbox().alerts).toHaveLength(1);
    expect(getAlertInbox().alerts[0].read).toBe(true);
  });
});

describe("提醒规则与静音（Issue #537）", () => {
  it("静音中：仍入库并 mark，但跳过 toast 与系统通知", () => {
    muteFor(60_000);
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));

    expect(screen.queryByText("5 小时窗口已用 85%（官方读数）")).toBeNull();
    expect(notify.ensurePermission).not.toHaveBeenCalled();
    expect(notify.send).not.toHaveBeenCalled();
    expect(getAlertInbox().alerts).toHaveLength(1);
    expect(getAlertInbox().alerts[0]).toMatchObject({
      id: "limit-official:official:five_hour:1800000000",
      message: "5 小时窗口已用 85%（官方读数）"
    });
    // 静音不丢档、不重复：去重 key 照常落盘。
    expect(readAlertedKeys().has(OFFICIAL_ALERT.windowKey)).toBe(true);
  });

  it("取消静音后下一次投递恢复正常", async () => {
    muteFor(60_000);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));
    expect(screen.queryByText("5 小时窗口已用 85%（官方读数）")).toBeNull();

    act(() => {
      setMuteUntil(null);
    });
    act(() => result.current([LOCAL_ALERT], NOW + 1_000));

    expect(await screen.findByText("5 小时窗口已用 91%（本地估算）")).toBeInTheDocument();
    expect(getAlertInbox().alerts).toHaveLength(2);
    expect(readAlertedKeys().has(LOCAL_ALERT.windowKey)).toBe(true);
  });

  it("关闭后台系统通知：后台投递走应用内 toast，不请求权限也不发系统通知", async () => {
    setAlertRule("systemNotification", false);
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));

    expect(await screen.findByText("5 小时窗口已用 85%（官方读数）")).toBeInTheDocument();
    expect(notify.ensurePermission).not.toHaveBeenCalled();
    expect(notify.send).not.toHaveBeenCalled();
    expect(getAlertInbox().alerts).toHaveLength(1);
    expect(readAlertedKeys().has(OFFICIAL_ALERT.windowKey)).toBe(true);
  });

  it("规则在投递时即时生效，无需重挂载", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => {
      setAlertRule("systemNotification", false);
    });
    act(() => result.current([OFFICIAL_ALERT], NOW));

    expect(await screen.findByText("5 小时窗口已用 85%（官方读数）")).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("静音优先于系统通知开关：两者同时关闭也不弹提示", () => {
    setAlertRule("systemNotification", false);
    muteFor(60_000);
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const { result } = renderHook(() => useLimitAlertDelivery(), {
      wrapper: wrapperFor(bridges)
    });

    act(() => result.current([OFFICIAL_ALERT], NOW));

    expect(screen.queryByText("5 小时窗口已用 85%（官方读数）")).toBeNull();
    expect(notify.ensurePermission).not.toHaveBeenCalled();
    expect(notify.send).not.toHaveBeenCalled();
    expect(getAlertInbox().alerts).toHaveLength(1);
  });
});

describe("异常日提醒入库", () => {
  it("前台：入库一条 kind=anomaly，target 指向那一天的 00:00", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () => useAnomalyAlerts({ anomalies: [anomaly(YESTERDAY)], now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    expect(await screen.findByText(ANOMALY_MESSAGE)).toBeInTheDocument();

    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(1);
    expect(inbox.alerts[0]).toMatchObject({
      id: `anomaly:${YESTERDAY}`,
      kind: "anomaly",
      at: NOW,
      message: ANOMALY_MESSAGE,
      target: { type: "day", dayStart: anomalyDayStart(YESTERDAY) }
    });
  });

  it("系统通知发送失败：异常日仍入库一次", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    notify.send.mockRejectedValue(new Error("notification unavailable"));
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () => useAnomalyAlerts({ anomalies: [anomaly(YESTERDAY)], now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    await waitFor(() => expect(notify.send).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByText(/系统通知不可用/)).toBeInTheDocument()
    );
    expect(getAlertInbox().alerts).toHaveLength(1);
    expect(getAlertInbox().alerts[0].id).toBe(`anomaly:${YESTERDAY}`);
  });

  it("收件箱入库后刷新（重新读存储）也还在", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () => useAnomalyAlerts({ anomalies: [anomaly(YESTERDAY)], now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );
    expect(await screen.findByText(ANOMALY_MESSAGE)).toBeInTheDocument();

    __reloadAlertInboxForTest();
    expect(getAlertInbox().alerts).toHaveLength(1);
  });
});
