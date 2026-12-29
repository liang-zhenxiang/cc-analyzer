import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges, NotifyBridge } from "../../api/types";
import { NotificationProvider } from "../../app/NotificationProvider";
import { markAnomalyAlerted } from "./anomalyAlerts";
import { getAlertInbox, resetAlertInboxForTest } from "./alertInbox";
import { resetAlertRulesForTest, setAlertRule } from "./alertRules";
import {
  COST_ANOMALY_ALERTED_STORAGE_KEY,
  readCostAnomalyAlertedDates,
  resetCostAnomalyAlertsForTest
} from "./costAnomaly";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import { resetLimitAlertDeliveryForTest } from "./limitAlertDelivery";
import type { SessionRecord } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { useCostAnomalyAlerts } from "./useCostAnomalyAlerts";

const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const YESTERDAY = "2026-12-08";
const DAY_BEFORE = "2026-12-07";
const YESTERDAY_START = new Date(2026, 11, 8).getTime();
const MESSAGE = "12-08 估算成本异常（+8.7σ，$3.00）";

function recordOf(
  id: string,
  timestamp: number,
  model: string,
  inputTokens: number
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    text: "",
    isError: false,
    raw: {},
    model,
    usage: {
      inputTokens,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0
    }
  };
}

function noonDaysAgo(daysAgo: number): number {
  const date = new Date(NOW);
  date.setDate(date.getDate() - daysAgo);
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

/**
 * 8 天夹具：7 天基线 sonnet 成本 [1.2, 1.5, 1.8, 1.5, 1.5, 1.5, 1.5]（均值 1.5，
 * 样本 sd = 0.3/√3 ≈ 0.1732），昨天 1M sonnet input = $3.00 → z ≈ +8.66。
 */
function baselineInputs(
  overrides: { yesterdayModel?: string; yesterdayTokens?: number } = {}
): UsageSessionInput[] {
  const tokens = [400_000, 500_000, 600_000, 500_000, 500_000, 500_000, 500_000];
  const records = tokens.map((value, index) =>
    recordOf(
      `baseline-${index}`,
      noonDaysAgo(8 - index),
      "claude-sonnet-4-5-20250929",
      value
    )
  );
  records.push(
    recordOf(
      "yesterday",
      noonDaysAgo(1),
      overrides.yesterdayModel ?? "claude-sonnet-4-5-20250929",
      overrides.yesterdayTokens ?? 1_000_000
    )
  );
  return [{ projectLabel: "-repo-cost-anomaly", records }];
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
  inputs: readonly UsageSessionInput[];
  now: number;
  ready: boolean;
};

beforeEach(() => {
  localStorage.clear();
  resetAlertRulesForTest();
  resetLimitAlertDeliveryForTest();
  resetAlertInboxForTest();
  resetCustomPricingForTest();
  resetCostAnomalyAlertsForTest();
  setVisibility("visible");
});

afterEach(() => {
  setVisibility("visible");
  vi.restoreAllMocks();
  resetAlertRulesForTest();
  resetCustomPricingForTest();
  resetCostAnomalyAlertsForTest();
  resetAlertInboxForTest();
  resetLimitAlertDeliveryForTest();
});

describe("useCostAnomalyAlerts", () => {
  it("首次提醒一次：前台 toast、mark 去重日期，并留档一条成本异常日提醒", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    renderHook(
      () => useCostAnomalyAlerts({ inputs, now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
    expect(localStorage.getItem(COST_ANOMALY_ALERTED_STORAGE_KEY)).not.toBeNull();

    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(1);
    expect(inbox.alerts[0]).toMatchObject({
      id: `cost-anomaly:${YESTERDAY}`,
      kind: "cost-anomaly",
      title: "CC Analyzer · 成本异常提醒",
      message: MESSAGE,
      target: { type: "day", dayStart: YESTERDAY_START },
      at: NOW,
      read: false
    });
  });

  it("再次渲染 / 下一拍不重复提醒同一天", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    const { rerender } = renderHook(
      (props: HookProps) => useCostAnomalyAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();

    rerender({ inputs, now: NOW + 30_000, ready: true });
    await waitFor(() => expect(readCostAnomalyAlertedDates(NOW + 30_000).size).toBe(1));
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1);
    expect(getAlertInbox().alerts).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("后台走系统通知，标题为「CC Analyzer · 成本异常提醒」", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    renderHook(
      () => useCostAnomalyAlerts({ inputs, now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    await waitFor(() => expect(notify.send).toHaveBeenCalledTimes(1));
    expect(notify.send).toHaveBeenCalledWith("CC Analyzer · 成本异常提醒", MESSAGE);
    expect(screen.queryByText(MESSAGE)).toBeNull();
  });

  it("关闭成本异常日提醒：不投递、不 mark、不留档；重新打开后正常评估", async () => {
    setAlertRule("costAnomaly", false);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    renderHook(
      (props: HookProps) => useCostAnomalyAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText(MESSAGE)).toBeNull();
    expect(readCostAnomalyAlertedDates(NOW).size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);

    await act(async () => {
      setAlertRule("costAnomaly", true);
    });

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
    expect(getAlertInbox().alerts).toHaveLength(1);
  });

  it("token 异常同日已提醒时抑制成本异常提醒，不 mark 也不留档", async () => {
    markAnomalyAlerted(YESTERDAY, NOW);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    renderHook(
      () => useCostAnomalyAlerts({ inputs, now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText(MESSAGE)).toBeNull();
    expect(readCostAnomalyAlertedDates(NOW).size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);
  });

  it("token 异常只在前天提醒时，不影响昨天成本异常提醒", async () => {
    markAnomalyAlerted(DAY_BEFORE, NOW);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    renderHook(
      () => useCostAnomalyAlerts({ inputs, now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
  });

  it("扫描未落定（ready=false）时不评估，落定后再评估", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();

    const { rerender } = renderHook(
      (props: HookProps) => useCostAnomalyAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: false },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(readCostAnomalyAlertedDates(NOW).size).toBe(0));
    expect(screen.queryByText(MESSAGE)).toBeNull();
    expect(getAlertInbox().alerts).toHaveLength(0);

    rerender({ inputs, now: NOW, ready: true });
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
  });

  it("去重存储写入失败时 deliveredRef 防重复投递", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs();
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === COST_ANOMALY_ALERTED_STORAGE_KEY) {
        throw new Error("QuotaExceededError");
      }
      originalSetItem.call(this, key, value);
    });

    const { rerender } = renderHook(
      (props: HookProps) => useCostAnomalyAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText(MESSAGE)).toBeInTheDocument();
    expect(readCostAnomalyAlertedDates(NOW).size).toBe(0);

    rerender({ inputs, now: NOW + 30_000, ready: true });
    await waitFor(() => expect(getAlertInbox().alerts).toHaveLength(1));
    expect(screen.getAllByText(MESSAGE)).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("自定义价变化会重算：未定价的昨天补上单价后从「不判定」变成成本异常", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = baselineInputs({ yesterdayModel: "deepseek-chat" });

    renderHook(
      () => useCostAnomalyAlerts({ inputs, now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    // 昨天含未定价模型：不判定、不提醒。
    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText(/估算成本异常/)).toBeNull();
    expect(readCostAnomalyAlertedDates(NOW).size).toBe(0);

    await act(async () => {
      setCustomPrice("deepseek-chat", {
        input: 10,
        output: 0,
        cacheCreation: 0,
        cacheRead: 0
      });
    });

    expect(
      await screen.findByText("12-08 估算成本异常（+49.1σ，$10.00）")
    ).toBeInTheDocument();
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
  });
});
