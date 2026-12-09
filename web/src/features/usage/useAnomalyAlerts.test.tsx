import { renderHook, screen, waitFor } from "@testing-library/react";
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
  resetLimitAlertDeliveryForTest();
  setVisibility("visible");
});

afterEach(() => {
  setVisibility("visible");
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
});
