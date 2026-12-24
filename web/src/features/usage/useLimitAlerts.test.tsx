import { act, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgesProvider } from "../../api/bridges";
import type { Bridges, NotifyBridge } from "../../api/types";
import { NotificationProvider } from "../../app/NotificationProvider";
import type { BillingReadouts } from "./billingReadouts";
import type { OfficialLimitsState } from "./useOfficialLimits";
import { getAlertInbox, resetAlertInboxForTest } from "./alertInbox";
import { resetAlertRulesForTest, setAlertRule } from "./alertRules";
import { readAlertedKeys } from "./limitAlerts";
import { resetLimitAlertDeliveryForTest } from "./limitAlertDelivery";
import { useLimitAlerts } from "./useLimitAlerts";

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const HOUR = 3_600_000;

function emptyTotals() {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function blockAt(end: number, tokens: number) {
  return {
    start: end - 5 * HOUR,
    end,
    totals: { ...emptyTotals(), input: tokens },
    messages: 1
  };
}

function readouts(overrides: Partial<BillingReadouts> = {}): BillingReadouts {
  return {
    records: [],
    blocks: [],
    active: null,
    week: {
      consumed: emptyTotals(),
      previousConsumed: emptyTotals(),
      activeDays: 0,
      limitTokens: null
    },
    fable: { kind: "insufficient", windowTokens: 0 },
    attribution: null,
    now: NOW,
    plan: { id: "none", limitTokens: null, weeklyLimitTokens: null },
    ...overrides
  };
}

/** 本地 5 小时窗口 85%（预算 10k / 已用 8.5k）。 */
function localReadouts(overrides: Partial<BillingReadouts> = {}): BillingReadouts {
  return readouts({
    plan: { id: "custom", limitTokens: 10_000, weeklyLimitTokens: null },
    active: blockAt(NOW + HOUR, 8_500),
    ...overrides
  });
}

function officialOk(resetsAt: number, percent = 85): OfficialLimitsState {
  return {
    status: "ok",
    snapshot: {
      capturedAt: NOW - 60_000,
      ccVersion: "2.1.0",
      sessionId: "s",
      rateLimits: {
        fiveHour: { usedPercentage: percent, resetsAt, overLimit: false },
        sevenDay: null
      }
    },
    freshness: { status: "fresh", ageMs: 60_000 }
  };
}

function officialStale(resetsAt: number): OfficialLimitsState {
  return {
    status: "ok",
    snapshot: {
      capturedAt: NOW - 6 * HOUR,
      ccVersion: "2.1.0",
      sessionId: "s",
      rateLimits: {
        fiveHour: { usedPercentage: 99, resetsAt, overLimit: false },
        sevenDay: null
      }
    },
    freshness: { status: "stale", ageMs: 6 * HOUR }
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
  official: OfficialLimitsState;
  readouts: BillingReadouts;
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

describe("useLimitAlerts（页面级本地兜底）", () => {
  it("前台只发 toast，不调用系统通知", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    const { rerender } = renderHook(
      (props: HookProps) => useLimitAlerts(props),
      {
        initialProps: { official: { status: "absent" }, readouts: localReadouts() },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(await screen.findByText("5 小时窗口已用 85%（本地估算）")).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();

    // 下一拍（30 秒后）同一个窗口不重复提醒。
    rerender({
      official: { status: "absent" },
      readouts: localReadouts({ now: NOW + 30_000 })
    });
    await waitFor(() => expect(readAlertedKeys().size).toBe(1));
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("后台发系统通知，同一窗口只发一次", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    const { rerender } = renderHook(
      (props: HookProps) => useLimitAlerts(props),
      {
        initialProps: { official: { status: "absent" }, readouts: localReadouts() },
        wrapper: wrapperFor(bridges)
      }
    );

    await waitFor(() => expect(notify.send).toHaveBeenCalledTimes(1));
    expect(notify.send).toHaveBeenCalledWith(
      "CC Analyzer · 限额提醒",
      "5 小时窗口已用 85%（本地估算）"
    );

    rerender({
      official: { status: "absent" },
      readouts: localReadouts({ now: NOW + 30_000 })
    });
    await waitFor(() => expect(readAlertedKeys().size).toBe(1));
    expect(notify.send).toHaveBeenCalledTimes(1);
  });

  it("同一层已有新鲜官方读数：页面不再补一条本地提醒", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(() => useLimitAlerts({
      official: officialOk(NOW / 1000 + 3_600),
      readouts: localReadouts()
    }), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(readAlertedKeys().size).toBe(0));
    expect(screen.queryByText(/已用/)).toBeNull();
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("官方 stale：本地兜底照常提醒", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(() => useLimitAlerts({
      official: officialStale(NOW / 1000 + 3_600),
      readouts: localReadouts()
    }), { wrapper: wrapperFor(bridges) });

    expect(await screen.findByText("5 小时窗口已用 85%（本地估算）")).toBeInTheDocument();
  });

  it("权限被拒：退回 toast，并只解释一次", async () => {
    setVisibility("hidden");
    const notify = createNotify();
    notify.ensurePermission.mockResolvedValue(false);
    const bridges = { notify } as unknown as Bridges;

    const { rerender } = renderHook(
      (props: HookProps) => useLimitAlerts(props),
      {
        initialProps: { official: { status: "absent" }, readouts: localReadouts() },
        wrapper: wrapperFor(bridges)
      }
    );

    expect(
      await screen.findByText(
        /系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer/
      )
    ).toBeInTheDocument();
    expect(notify.send).not.toHaveBeenCalled();

    // 新窗口（新的 block end）：不再尝试系统通知，也不再重复解释。
    rerender({
      official: { status: "absent" },
      readouts: readouts({
        now: NOW + 5 * HOUR,
        plan: { id: "custom", limitTokens: 10_000, weeklyLimitTokens: null },
        active: blockAt(NOW + 6 * HOUR, 8_500)
      })
    });
    expect(await screen.findByText("5 小时窗口已用 85%（本地估算）")).toBeInTheDocument();
    expect(
      screen.getAllByText(/系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer/)
    ).toHaveLength(1);
    expect(notify.send).not.toHaveBeenCalled();
  });

  it("插件缺失：后台也退回 toast，不崩", async () => {
    setVisibility("hidden");
    const bridges = {} as unknown as Bridges;

    renderHook(() => useLimitAlerts({
      official: { status: "absent" },
      readouts: localReadouts()
    }), { wrapper: wrapperFor(bridges) });

    expect(await screen.findByText("5 小时窗口已用 85%（本地估算）")).toBeInTheDocument();
  });

  it("没有分母：不提醒", async () => {
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(() => useLimitAlerts({
      official: { status: "absent" },
      readouts: readouts()
    }), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(notify.send).not.toHaveBeenCalled());
    expect(screen.queryByText(/已用/)).toBeNull();
    expect(readAlertedKeys().size).toBe(0);
  });

  it("关闭越线提醒：不评估、不投递、不 mark、不留档；重新打开后按当前读数评估", async () => {
    setAlertRule("limit", false);
    const notify = createNotify();
    const bridges = { notify } as unknown as Bridges;

    renderHook(() => useLimitAlerts({
      official: { status: "absent" },
      readouts: localReadouts()
    }), { wrapper: wrapperFor(bridges) });

    await waitFor(() => expect(notify.ensurePermission).not.toHaveBeenCalled());
    expect(screen.queryByText("5 小时窗口已用 85%（本地估算）")).toBeNull();
    expect(notify.send).not.toHaveBeenCalled();
    expect(readAlertedKeys().size).toBe(0);
    expect(getAlertInbox().alerts).toHaveLength(0);

    await act(async () => {
      setAlertRule("limit", true);
    });

    expect(await screen.findByText("5 小时窗口已用 85%（本地估算）")).toBeInTheDocument();
    expect(readAlertedKeys().size).toBe(1);
    expect(getAlertInbox().alerts).toHaveLength(1);
  });
});
