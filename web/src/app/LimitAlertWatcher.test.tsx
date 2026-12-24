import { act } from "react";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../api/bridges";
import type { Bridges, NotifyBridge } from "../api/types";
import { getAlertInbox, resetAlertInboxForTest } from "../features/usage/alertInbox";
import { resetAlertRulesForTest, setAlertRule } from "../features/usage/alertRules";
import { resetLimitAlertDeliveryForTest } from "../features/usage/limitAlertDelivery";
import { resetAlertThresholdForTest } from "../features/usage/alertSettings";
import { readAlertedKeys } from "../features/usage/limitAlerts";
import { NotificationProvider } from "./NotificationProvider";
import { LimitAlertWatcher, OFFICIAL_ALERT_POLL_MS } from "./LimitAlertWatcher";

/**
 * 应用级官方提醒（Issue #436 修复）。
 *
 * 关键断言：watcher 不依赖用量页扫描；60 秒重读能发现新快照；同一窗口 key
 * 只提醒一次；窗口重置后可再次提醒。
 */

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();

function snapshotJson(resetsAt: number, percent = 85, capturedAt = NOW - 60_000): string {
  return JSON.stringify({
    captured_at: capturedAt,
    cc_version: "2.1.0",
    session_id: "watcher-test",
    rate_limits: {
      five_hour: { used_percentage: percent, resets_at: resetsAt },
      seven_day: null
    }
  });
}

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

function createBridges(readText: () => string, notify: NotifyBridge): Bridges {
  return {
    fs: {
      appDataDir: async () => "/app-data",
      readText: async () => readText()
    },
    notify
  } as unknown as Bridges;
}

async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  localStorage.clear();
  resetAlertThresholdForTest();
  resetAlertRulesForTest();
  resetLimitAlertDeliveryForTest();
  resetAlertInboxForTest();
  setVisibility("visible");
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  setVisibility("visible");
  resetAlertRulesForTest();
});

describe("LimitAlertWatcher", () => {
  it("官方快照越线时在应用级触发一次；同一 key 在 60 秒重读后不重复", async () => {
    const notify = createNotify();
    setVisibility("hidden");
    const resetsAt = Math.floor(NOW / 1000) + 3_600;
    const readText = vi.fn(() => snapshotJson(resetsAt));
    const bridges = createBridges(readText, notify);

    render(<LimitAlertWatcher />, { wrapper: wrapperFor(bridges) });
    await flush();

    expect(notify.send).toHaveBeenCalledTimes(1);
    expect(notify.send).toHaveBeenCalledWith(
      "CC Analyzer · 限额提醒",
      "5 小时窗口已用 85%（官方读数）"
    );
    expect(readText).toHaveBeenCalledTimes(1);

    // 60 秒后主动重读，但同一窗口 key 已落盘 → 不重复提醒。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OFFICIAL_ALERT_POLL_MS);
    });
    expect(readText).toHaveBeenCalledTimes(2);
    expect(notify.send).toHaveBeenCalledTimes(1);
    expect([...readAlertedKeys()]).toEqual([
      `official:five_hour:${resetsAt}`
    ]);
  });

  it("60 秒重读发现新窗口（resets_at 变化）→ 再次提醒", async () => {
    const notify = createNotify();
    setVisibility("hidden");
    let resetsAt = Math.floor(NOW / 1000) + 3_600;
    const readText = vi.fn(() => snapshotJson(resetsAt));
    const bridges = createBridges(readText, notify);

    render(<LimitAlertWatcher />, { wrapper: wrapperFor(bridges) });
    await flush();
    expect(notify.send).toHaveBeenCalledTimes(1);

    resetsAt += 5 * 3_600;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(OFFICIAL_ALERT_POLL_MS);
    });
    expect(notify.send).toHaveBeenCalledTimes(2);
  });

  it("前台只 toast，不调用系统通知", async () => {
    const notify = createNotify();
    const resetsAt = Math.floor(NOW / 1000) + 3_600;
    const bridges = createBridges(() => snapshotJson(resetsAt), notify);

    render(<LimitAlertWatcher />, { wrapper: wrapperFor(bridges) });
    await flush();

    expect(screen.getByText("5 小时窗口已用 85%（官方读数）")).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("关闭越线提醒：不评估、不投递、不 mark、不留档；重新打开后按当前窗口评估", async () => {
    setAlertRule("limit", false);
    const notify = createNotify();
    setVisibility("hidden");
    const resetsAt = Math.floor(NOW / 1000) + 3_600;
    const bridges = createBridges(() => snapshotJson(resetsAt), notify);

    render(<LimitAlertWatcher />, { wrapper: wrapperFor(bridges) });
    await flush();

    expect(notify.send).not.toHaveBeenCalled();
    expect(screen.queryByText("5 小时窗口已用 85%（官方读数）")).toBeNull();
    expect(readAlertedKeys().size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);

    await act(async () => {
      setAlertRule("limit", true);
    });
    await flush();

    expect(notify.send).toHaveBeenCalledTimes(1);
    expect([...readAlertedKeys()]).toEqual([`official:five_hour:${resetsAt}`]);
    expect(getAlertInbox().alerts).toHaveLength(1);
  });
});
