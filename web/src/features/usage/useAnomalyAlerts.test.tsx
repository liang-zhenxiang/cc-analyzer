import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges, NotifyBridge } from "../../api/types";
import { NotificationProvider } from "../../app/NotificationProvider";
import type { AnomalyDay } from "./anomalyDays";
import {
  ANOMALY_ALERTED_KEY_PREFIX,
  readAnomalyAlertedDates
} from "./anomalyAlerts";
import { getAlertInbox, resetAlertInboxForTest } from "./alertInbox";
import { resetAlertRulesForTest, setAlertRule } from "./alertRules";
import { resetLimitAlertDeliveryForTest } from "./limitAlertDelivery";
import { useAnomalyAlerts } from "./useAnomalyAlerts";

const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const YESTERDAY = "2026-12-08";
const DAY_BEFORE = "2026-12-07";
const MESSAGE = "12-08 用量异常（+4.8σ）";

function anomaly(date: string, z: number, tokens = 12_345): AnomalyDay {
  return { date, tokens, z, kind: "spike" };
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

type HookProps = {
  anomalies: readonly AnomalyDay[];
  now: number;
  ready: boolean;
};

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
});

describe("useAnomalyAlerts", () => {
  it("前台只发 toast，并记下这一天的去重 key", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(() => useAnomalyAlerts({ anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW, ready: true }), {
      wrapper: wrapperFor(bridges)
    });

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();
    expect(readAnomalyAlertedDates()).toEqual(new Set([YESTERDAY]));
    expect(localStorage.getItem(`${ANOMALY_ALERTED_KEY_PREFIX}${YESTERDAY}`)).toBe(String(NOW));
  });

  it("同一拍与下一拍都不重复提醒同一天", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    const { rerender } = renderHook(
      (props: HookProps) => useAnomalyAlerts(props),
      {
        initialProps: { anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();

    // 30 秒 tick 只更新 now，序列不变：已提醒的日期不再产出。
    rerender({ anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW + 30_000, ready: true });
    await waitFor(() => expect(readAnomalyAlertedDates().size).toBe(1));
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("后台走系统通知，标题与文案与晨报同源", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(() => useAnomalyAlerts({ anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW, ready: true }), {
      wrapper: wrapperFor(bridges)
    });

    await waitFor(() => expect(notify.send).toHaveBeenCalledTimes(1));
    expect(notify.send).toHaveBeenCalledWith("CC Analyzer · 异常提醒", MESSAGE);
    expect(screen.queryByText(MESSAGE)).toBeNull();
  });

  it("权限被拒：退回 toast，并且只解释一次", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    notify.ensurePermission.mockResolvedValue(false);
    const bridges = { notify } as unknown as Bridges;

    const { rerender } = renderHook(
      (props: HookProps) => useAnomalyAlerts(props),
      {
        initialProps: { anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(
      await screen.findByText(/系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer/)
    ).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();

    // 新的一天（未提醒）：不再尝试系统通知，也不再重复解释。
    rerender({
      anomalies: [anomaly(YESTERDAY, 4.8), anomaly(DAY_BEFORE, 3.1)],
      now: NOW + 30_000,
      ready: true
    });
    expect(await screen.findByText("12-07 用量异常（+3.1σ）")).toBeInTheDocument();
    expect(
      screen.getAllByText(/系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer/)
    ).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("扫描未落定（ready=false）时不评估", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    const { rerender } = renderHook(
      (props: HookProps) => useAnomalyAlerts(props),
      {
        initialProps: { anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW, ready: false },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(readAnomalyAlertedDates().size).toBe(0));
    expect(screen.queryByText(MESSAGE)).toBeNull();

    rerender({ anomalies: [anomaly(YESTERDAY, 4.8)], now: NOW, ready: true });
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
  });

  it("样本不足的日期不出提醒", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () =>
        useAnomalyAlerts({
          anomalies: [{ date: YESTERDAY, tokens: 1_000, z: null, kind: "spike" }],
          now: NOW,
          ready: true
        }),
      { wrapper: wrapperFor(bridges) }
    );

    await waitFor(() => expect(readAnomalyAlertedDates().size).toBe(0));
    expect(screen.queryByText(/用量异常/)).toBeNull();
  });

  it("关闭异常日提醒：不投递、不 mark、不留档；重新打开只按两天窗口评估，不补发更早的", async () => {
    setAlertRule("anomaly", false);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const THREE_DAYS_AGO = "2026-12-06";
    const anomalies = [
      anomaly(YESTERDAY, 4.8),
      anomaly(DAY_BEFORE, 3.1),
      anomaly(THREE_DAYS_AGO, 6.0)
    ];

    const { rerender } = renderHook(
      (props: HookProps) => useAnomalyAlerts(props),
      {
        initialProps: { anomalies, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText(MESSAGE)).toBeNull();
    expect(readAnomalyAlertedDates().size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);

    await act(async () => {
      setAlertRule("anomaly", true);
    });

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(readAnomalyAlertedDates()).toEqual(new Set([YESTERDAY]));

    // 下一拍提醒前天；更早的 12-06 不在两天窗口内，永远不补发。
    rerender({ anomalies, now: NOW + 30_000, ready: true });
    expect(await screen.findByText("12-07 用量异常（+3.1σ）")).toBeInTheDocument();
    rerender({ anomalies, now: NOW + 60_000, ready: true });
    await waitFor(() => expect(readAnomalyAlertedDates().size).toBe(2));
    expect(screen.queryByText(/12-06/)).toBeNull();
    expect(notify.send).not.toHaveBeenCalled();
  });
});
