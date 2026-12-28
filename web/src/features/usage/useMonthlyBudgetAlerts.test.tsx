import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges, NotifyBridge } from "../../api/types";
import { NotificationProvider } from "../../app/NotificationProvider";
import { getAlertInbox, resetAlertInboxForTest } from "./alertInbox";
import { resetAlertRulesForTest, setAlertRule } from "./alertRules";
import { resetAlertThresholdForTest } from "./alertSettings";
import { resetBudgetCalendarForTest, setMonthlyBudget } from "./budgetCalendar";
import { resetCustomPricingForTest } from "./customPricing";
import { resetLimitAlertDeliveryForTest } from "./limitAlertDelivery";
import {
  MONTHLY_BUDGET_ALERTED_STORAGE_KEY,
  readMonthlyBudgetAlertedKeys,
  resetMonthlyBudgetAlertsForTest
} from "./monthlyBudgetAlerts";
import type { SessionRecord } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { useMonthlyBudgetAlerts } from "./useMonthlyBudgetAlerts";

const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const THRESHOLD_MESSAGE = "本月预算已用 80%（$3.00 / $3.75），已达 80% 阈值";
const OVER_MESSAGE = "本月预算已超出 $1.00（$3.00 / $2.00）";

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

/** 1M sonnet input = $3.00（预算 $3.75 时恰为 80%，预算 $2 时超出 $1）。 */
function inputOf(records: SessionRecord[] = []): UsageSessionInput {
  return {
    projectLabel: "-repo-monthly-budget",
    records:
      records.length > 0
        ? records
        : [recordOf("sonnet", NOW - 60_000, "claude-sonnet-4-5-20250929", 1_000_000)]
  };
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
  resetAlertThresholdForTest();
  resetLimitAlertDeliveryForTest();
  resetAlertInboxForTest();
  resetBudgetCalendarForTest();
  resetCustomPricingForTest();
  resetMonthlyBudgetAlertsForTest();
  setVisibility("visible");
});

afterEach(() => {
  setVisibility("visible");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetAlertRulesForTest();
  resetAlertThresholdForTest();
  resetBudgetCalendarForTest();
  resetCustomPricingForTest();
  resetMonthlyBudgetAlertsForTest();
  resetAlertInboxForTest();
  resetLimitAlertDeliveryForTest();
});

describe("useMonthlyBudgetAlerts", () => {
  it("首次达阈值：投递一次 toast、mark 去重键，并留档一条月预算提醒", async () => {
    setMonthlyBudget(3.75);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () =>
        useMonthlyBudgetAlerts({ inputs: [inputOf()], now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    expect(await screen.findByText(THRESHOLD_MESSAGE)).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set(["2026-12:threshold"]));
    expect(localStorage.getItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY)).not.toBeNull();

    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(1);
    expect(inbox.alerts[0]).toMatchObject({
      id: "monthly-budget:2026-12:threshold",
      kind: "monthly-budget",
      title: "CC Analyzer · 月预算提醒",
      message: THRESHOLD_MESSAGE,
      target: { type: "usage" },
      at: NOW,
      read: false
    });
  });

  it("再次渲染 / 下一拍不重复提醒同月同档", async () => {
    setMonthlyBudget(3.75);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = [inputOf()];

    const { rerender } = renderHook(
      (props: HookProps) => useMonthlyBudgetAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText(THRESHOLD_MESSAGE)).toBeInTheDocument();

    rerender({ inputs, now: NOW + 30_000, ready: true });
    await waitFor(() => expect(readMonthlyBudgetAlertedKeys(NOW + 30_000).size).toBe(1));
    expect(screen.getAllByText(THRESHOLD_MESSAGE)).toHaveLength(1);
    expect(getAlertInbox().alerts).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("先达到阈值、后超出：再提醒一次 over，两条都留档", async () => {
    setMonthlyBudget(3.75);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = [inputOf()];

    renderHook(
      (props: HookProps) => useMonthlyBudgetAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText(THRESHOLD_MESSAGE)).toBeInTheDocument();

    await act(async () => {
      setMonthlyBudget(2);
    });

    expect(await screen.findByText(OVER_MESSAGE)).toBeInTheDocument();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(
      new Set(["2026-12:threshold", "2026-12:over"])
    );
    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(2);
    expect(inbox.alerts.map((entry) => entry.id).sort()).toEqual([
      "monthly-budget:2026-12:over",
      "monthly-budget:2026-12:threshold"
    ]);
  });

  it("直接超出：只报 over 一次，不补发 threshold", async () => {
    setMonthlyBudget(2);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () =>
        useMonthlyBudgetAlerts({ inputs: [inputOf()], now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    expect(await screen.findByText(OVER_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText(THRESHOLD_MESSAGE)).toBeNull();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set(["2026-12:over"]));
    const inbox = getAlertInbox();
    expect(inbox.alerts).toHaveLength(1);
    expect(inbox.alerts[0].id).toBe("monthly-budget:2026-12:over");
    expect(inbox.alerts[0].message).toBe(OVER_MESSAGE);
  });

  it("关闭月预算提醒：不投递、不 mark、不留档；重新打开按当前状态只报 over", async () => {
    setMonthlyBudget(2);
    setAlertRule("monthlyBudget", false);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = [inputOf()];

    renderHook(
      (props: HookProps) => useMonthlyBudgetAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText(OVER_MESSAGE)).toBeNull();
    expect(readMonthlyBudgetAlertedKeys(NOW).size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);

    await act(async () => {
      setAlertRule("monthlyBudget", true);
    });

    expect(await screen.findByText(OVER_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText(THRESHOLD_MESSAGE)).toBeNull();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set(["2026-12:over"]));
    expect(getAlertInbox().alerts).toHaveLength(1);
  });

  it("扫描未落定（ready=false）时不评估，落定后再评估", async () => {
    setMonthlyBudget(3.75);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = [inputOf()];

    const { rerender } = renderHook(
      (props: HookProps) => useMonthlyBudgetAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: false },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(readMonthlyBudgetAlertedKeys(NOW).size).toBe(0));
    expect(screen.queryByText(THRESHOLD_MESSAGE)).toBeNull();
    expect(getAlertInbox().alerts).toHaveLength(0);

    rerender({ inputs, now: NOW, ready: true });
    expect(await screen.findByText(THRESHOLD_MESSAGE)).toBeInTheDocument();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set(["2026-12:threshold"]));
  });

  it("未设月预算不投递、不 mark、不留档", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(
      () =>
        useMonthlyBudgetAlerts({ inputs: [inputOf()], now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText(/本月预算/)).toBeNull();
    expect(readMonthlyBudgetAlertedKeys(NOW).size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);
  });

  it("去重存储写入失败时 deliveredRef 防重复投递", async () => {
    setMonthlyBudget(3.75);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = [inputOf()];
    const originalSetItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === MONTHLY_BUDGET_ALERTED_STORAGE_KEY) {
        throw new Error("QuotaExceededError");
      }
      originalSetItem.call(this, key, value);
    });

    const { rerender } = renderHook(
      (props: HookProps) => useMonthlyBudgetAlerts(props),
      {
        initialProps: { inputs, now: NOW, ready: true },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText(THRESHOLD_MESSAGE)).toBeInTheDocument();
    // 去重键没写进去，但本次挂载内不会随 tick 再提醒一次。
    expect(readMonthlyBudgetAlertedKeys(NOW).size).toBe(0);

    rerender({ inputs, now: NOW + 30_000, ready: true });
    await waitFor(() => expect(getAlertInbox().alerts).toHaveLength(1));
    expect(screen.getAllByText(THRESHOLD_MESSAGE)).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("部分未定价：按已定价部分评估并在文案标注「仅计已定价部分」", async () => {
    setMonthlyBudget(3.75);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;
    const inputs = [
      inputOf([
        recordOf("sonnet", NOW - 60_000, "claude-sonnet-4-5-20250929", 1_000_000),
        recordOf("unknown", NOW - 30_000, "some-unknown-model", 500_000)
      ])
    ];
    const message =
      "本月预算已用 80%（$3.00 / $3.75），已达 80% 阈值，仅计已定价部分";

    renderHook(
      () => useMonthlyBudgetAlerts({ inputs, now: NOW, ready: true }),
      { wrapper: wrapperFor(bridges) }
    );

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(getAlertInbox().alerts[0].message).toBe(message);
  });
});
