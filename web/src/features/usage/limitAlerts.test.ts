import { beforeEach, describe, expect, it } from "vitest";
import {
  ALERTED_KEY_PREFIX,
  formatAlertPercent,
  limitAlertMessage,
  localWeekWindowKey,
  evaluateLimitAlerts,
  evaluateLocalFallbackLimitAlerts,
  evaluateLocalLimitAlerts,
  evaluateOfficialLimitAlerts,
  markAlerted,
  readAlertedKeys,
  type LimitAlert,
  type LocalAlertReadouts
} from "./limitAlerts";
import type { OfficialLimitsState } from "./useOfficialLimits";
import type { OfficialSnapshot } from "./officialLimits";
import { WEEKLY_WINDOW_MS } from "./weeklyWindow";
import type { PlanSelection } from "./planLimits";

const NOW = new Date(2026, 5, 15, 12, 0, 0).getTime();
const HOUR = 3_600_000;

const NO_PLAN: PlanSelection = { id: "none", limitTokens: null, weeklyLimitTokens: null };
const PLAN: PlanSelection = { id: "custom", limitTokens: 10_000, weeklyLimitTokens: null };
const WEEKLY_PLAN: PlanSelection = {
  id: "custom",
  limitTokens: null,
  weeklyLimitTokens: 100_000
};

function emptyTotals() {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function block(end: number, tokens: number) {
  return {
    start: end - 5 * HOUR,
    end,
    totals: { ...emptyTotals(), input: tokens },
    messages: 1
  };
}

function local(overrides: Partial<LocalAlertReadouts> = {}): LocalAlertReadouts {
  return {
    now: NOW,
    plan: NO_PLAN,
    active: null,
    week: {
      consumed: emptyTotals(),
      previousConsumed: emptyTotals(),
      activeDays: 0,
      limitTokens: null
    },
    ...overrides
  };
}

type OfficialSeed = {
  fiveHour?: { percent: number | null; resetsAt: number | null } | null;
  sevenDay?: { percent: number | null; resetsAt: number | null } | null;
  capturedAt?: number;
};

function official(seed: OfficialSeed = {}): OfficialLimitsState {
  const make = (window: OfficialSeed["fiveHour"]) =>
    window === undefined || window === null
      ? null
      : {
          usedPercentage: window.percent,
          resetsAt: window.resetsAt,
          overLimit: (window.percent ?? 0) > 100
        };
  const snapshot: OfficialSnapshot = {
    capturedAt: seed.capturedAt ?? NOW - 60_000,
    ccVersion: "2.1.0",
    sessionId: "s",
    rateLimits: {
      fiveHour: make(seed.fiveHour ?? null),
      sevenDay: make(seed.sevenDay ?? null)
    }
  };
  return { status: "ok", snapshot, freshness: { status: "fresh", ageMs: 60_000 } };
}

function keys(alerts: LimitAlert[]): string[] {
  return alerts.map((alert) => alert.windowKey);
}

describe("evaluateLimitAlerts · 官方 5 小时", () => {
  it("恰好等于阈值也提醒：>= 不是 >", () => {
    const alerts = evaluateLimitAlerts(
      official({ fiveHour: { percent: 80, resetsAt: NOW / 1000 + 3600 } }),
      local(),
      80,
      []
    );
    expect(alerts).toEqual([
      {
        layer: "five_hour",
        source: "official",
        percent: 80,
        windowKey: `official:five_hour:${NOW / 1000 + 3600}`
      }
    ]);
  });

  it("99.99 越线照实提醒，百分比不被裁剪", () => {
    const alerts = evaluateLimitAlerts(
      official({ fiveHour: { percent: 99.99, resetsAt: 2_000_000_000 } }),
      local(),
      80,
      []
    );
    expect(alerts[0]?.percent).toBe(99.99);
    expect(formatAlertPercent(99.99)).toBe("99.9%");
  });

  it("低于阈值不产出", () => {
    const alerts = evaluateLimitAlerts(
      official({ fiveHour: { percent: 79.9, resetsAt: NOW / 1000 + 3600 } }),
      local(),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("key 已在已提醒集合里 → 不再提醒", () => {
    const resets = NOW / 1000 + 3600;
    const alerts = evaluateLimitAlerts(
      official({ fiveHour: { percent: 90, resetsAt: resets } }),
      local(),
      80,
      [`official:five_hour:${resets}`]
    );
    expect(alerts).toEqual([]);
  });

  it("窗口重置（resets_at 变化）后可以再次提醒", () => {
    const first = evaluateLimitAlerts(
      official({ fiveHour: { percent: 85, resetsAt: 2_000_000_000 } }),
      local(),
      80,
      []
    );
    const alerted = keys(first);
    const second = evaluateLimitAlerts(
      official({ fiveHour: { percent: 86, resetsAt: 2_000_000_000 + 5 * 3600 } }),
      local(),
      80,
      alerted
    );
    expect(second).toHaveLength(1);
    expect(second[0].windowKey).toBe(`official:five_hour:${2_000_000_000 + 5 * 3600}`);
  });

  it("已重置的官方窗口不提醒", () => {
    const alerts = evaluateLimitAlerts(
      official({ fiveHour: { percent: 90, resetsAt: NOW / 1000 - 60 } }),
      local(),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });
});

describe("evaluateLimitAlerts · 官方周窗口", () => {
  it("周层同样按 threshold 判断，key 用 seven_day", () => {
    const alerts = evaluateLimitAlerts(
      official({ sevenDay: { percent: 90, resetsAt: 2_000_000_000 } }),
      local(),
      90,
      []
    );
    expect(alerts).toEqual([
      {
        layer: "weekly",
        source: "official",
        percent: 90,
        windowKey: "official:seven_day:2000000000"
      }
    ]);
  });

  it("按层回退：5 小时缺官方、周层有官方，两层各用各的来源", () => {
    const alerts = evaluateLimitAlerts(
      official({ sevenDay: { percent: 90, resetsAt: 2_000_000_000 } }),
      local({
        plan: PLAN,
        active: block(NOW + HOUR, 9_000)
      }),
      80,
      []
    );
    expect(alerts.map((alert) => alert.source).sort()).toEqual(["local", "official"]);
    expect(alerts.find((alert) => alert.layer === "five_hour")?.source).toBe("local");
    expect(alerts.find((alert) => alert.layer === "weekly")?.source).toBe("official");
  });
});

describe("evaluateLimitAlerts · 本地估算兜底", () => {
  it("官方 stale → 用本地 5 小时与周预算", () => {
    // 捕获时间超过 5 小时：即使 hook 里的 freshness 还写着 fresh，评估时也必须
    // 按当前 now 重算并回退本地。
    const stale = official({
      fiveHour: { percent: 99, resetsAt: 2_000_000_000 },
      capturedAt: NOW - 6 * HOUR
    });
    const alerts = evaluateLimitAlerts(
      stale,
      local({
        plan: { id: "custom", limitTokens: 10_000, weeklyLimitTokens: 100_000 },
        active: block(NOW + HOUR, 8_500),
        week: {
          consumed: { ...emptyTotals(), input: 85_000 },
          previousConsumed: emptyTotals(),
          activeDays: 3,
          limitTokens: 100_000
        }
      }),
      80,
      []
    );
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({ layer: "five_hour", source: "local", percent: 85 });
    expect(alerts[0].windowKey).toBe(`local:block:${NOW + HOUR}`);
    expect(alerts[1]).toMatchObject({ layer: "weekly", source: "local", percent: 85 });
  });

  it("已关闭的 5 小时窗口不提醒", () => {
    const alerts = evaluateLimitAlerts(
      { status: "absent" },
      local({ plan: PLAN, active: block(NOW - HOUR, 9_000) }),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("本地周窗口 key 在同一自然日内稳定，跨日后变化", () => {
    const start = new Date(2026, 5, 15, 12, 0, 0).getTime();
    expect(localWeekWindowKey(start)).toBe(localWeekWindowKey(start + 30_000));

    // 同一份 85% 的周读数：第二拍不会再次提醒（key 相同）。
    const readouts = local({
      now: start,
      plan: WEEKLY_PLAN,
      week: {
        consumed: { ...emptyTotals(), input: 85_000 },
        previousConsumed: emptyTotals(),
        activeDays: 3,
        limitTokens: 100_000
      }
    });
    const first = evaluateLimitAlerts({ status: "absent" }, readouts, 80, []);
    expect(first).toHaveLength(1);
    const second = evaluateLimitAlerts(
      { status: "absent" },
      { ...readouts, now: start + 30_000 },
      80,
      keys(first)
    );
    expect(second).toEqual([]);

    const nextDay = start + 24 * HOUR;
    expect(localWeekWindowKey(nextDay)).not.toBe(localWeekWindowKey(start));
  });

  it("滚动 7 天的边界本身每拍移动，但 key 不移动", () => {
    const start = new Date(2026, 5, 15, 12, 0, 0).getTime();
    expect(start - WEEKLY_WINDOW_MS).not.toBe(start + 30_000 - WEEKLY_WINDOW_MS);
    expect(localWeekWindowKey(start)).toBe(localWeekWindowKey(start + 30_000));
  });
});

describe("evaluateLimitAlerts · 没有分母", () => {
  it("官方 absent + 未选计划 → 不提醒", () => {
    const alerts = evaluateLimitAlerts(
      { status: "absent" },
      local({ active: block(NOW + HOUR, 1_000_000) }),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("官方快照没有任何窗口也算没有分母", () => {
    const alerts = evaluateLimitAlerts(
      official(),
      local({ active: block(NOW + HOUR, 1_000_000) }),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("官方窗口缺 resets_at：拿不到稳定 key，退回本地", () => {
    const alerts = evaluateLimitAlerts(
      official({ fiveHour: { percent: 95, resetsAt: null } }),
      local({ plan: PLAN, active: block(NOW + HOUR, 9_000) }),
      80,
      []
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ layer: "five_hour", source: "local", percent: 90 });
  });
});

describe("limitAlertMessage", () => {
  it("标明层与来源：官方读数 / 本地估算", () => {
    expect(
      limitAlertMessage({
        layer: "five_hour",
        source: "official",
        percent: 82,
        windowKey: "k"
      })
    ).toBe("5 小时窗口已用 82%（官方读数）");
    expect(
      limitAlertMessage({
        layer: "weekly",
        source: "local",
        percent: 85.5,
        windowKey: "k"
      })
    ).toBe("滚动 7 天窗口已用 85.5%（本地估算）");
  });
});

describe("已提醒 key 的持久化", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("写入后可读；前缀固定为 cca-limit-alerts:", () => {
    markAlerted("official:five_hour:123", NOW);
    expect([...readAlertedKeys()]).toEqual(["official:five_hour:123"]);
    expect(localStorage.getItem(`${ALERTED_KEY_PREFIX}official:five_hour:123`)).toBe(
      String(NOW)
    );
  });

  it("落盘后同一窗口不再产出；清空后（等价于窗口身份变化）可再次产出", () => {
    const officialState = official({ fiveHour: { percent: 85, resetsAt: 2_000_000_000 } });
    const first = evaluateLimitAlerts(officialState, local(), 80, readAlertedKeys());
    expect(first).toHaveLength(1);
    markAlerted(first[0].windowKey, NOW);

    expect(evaluateLimitAlerts(officialState, local(), 80, readAlertedKeys())).toEqual([]);

    localStorage.clear();
    expect(evaluateLimitAlerts(officialState, local(), 80, readAlertedKeys())).toHaveLength(1);
  });

  it("超过保留期的条目被清理，坏值也不永久占位", () => {
    markAlerted("old", NOW - 9 * 24 * HOUR);
    markAlerted("bad", NOW);
    localStorage.setItem(`${ALERTED_KEY_PREFIX}bad`, "not-a-number");
    markAlerted("fresh", NOW);

    expect([...readAlertedKeys()].sort()).toEqual(["fresh"]);
  });
});

describe("evaluateOfficialLimitAlerts（应用级 watcher 用）", () => {
  it("只靠官方快照就能产出，不需要页面扫描数据", () => {
    const alerts = evaluateOfficialLimitAlerts(
      official({ fiveHour: { percent: 85, resetsAt: 2_000_000_000 } }),
      NOW,
      80,
      []
    );
    expect(alerts).toEqual([
      {
        layer: "five_hour",
        source: "official",
        percent: 85,
        windowKey: "official:five_hour:2000000000"
      }
    ]);
  });

  it("stale 快照不产出（页面会回退本地，这里不做兜底）", () => {
    const alerts = evaluateOfficialLimitAlerts(
      official({
        fiveHour: { percent: 99, resetsAt: 2_000_000_000 },
        capturedAt: NOW - 6 * HOUR
      }),
      NOW,
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("本地估算越线但官方 absent：官方评估器不产出", () => {
    const alerts = evaluateOfficialLimitAlerts({ status: "absent" }, NOW, 80, []);
    expect(alerts).toEqual([]);
  });

  it("官方可用但低于阈值：不产出，也不回退本地", () => {
    const alerts = evaluateOfficialLimitAlerts(
      official({ fiveHour: { percent: 79, resetsAt: 2_000_000_000 } }),
      NOW,
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("已提醒 key 去重", () => {
    const alerts = evaluateOfficialLimitAlerts(
      official({ fiveHour: { percent: 85, resetsAt: 2_000_000_000 } }),
      NOW,
      80,
      ["official:five_hour:2000000000"]
    );
    expect(alerts).toEqual([]);
  });
});

describe("evaluateLocalLimitAlerts / 页面兜底", () => {
  const localHigh = () =>
    local({
      plan: PLAN,
      active: block(NOW + HOUR, 9_000)
    });

  it("官方 absent：页面只产出本地估算", () => {
    const alerts = evaluateLocalLimitAlerts(localHigh(), 80, []);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ layer: "five_hour", source: "local", percent: 90 });
  });

  it("同一层已有新鲜官方读数：兜底跳过该层，避免官方/本地双提醒", () => {
    const alerts = evaluateLocalFallbackLimitAlerts(
      official({ fiveHour: { percent: 85, resetsAt: 2_000_000_000 } }),
      localHigh(),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("官方只覆盖 5 小时：周层仍可由本地预算产出", () => {
    const alerts = evaluateLocalFallbackLimitAlerts(
      official({ fiveHour: { percent: 85, resetsAt: 2_000_000_000 } }),
      local({
        plan: PLAN,
        active: block(NOW + HOUR, 9_000),
        week: {
          consumed: { ...emptyTotals(), input: 85_000 },
          previousConsumed: emptyTotals(),
          activeDays: 3,
          limitTokens: 100_000
        }
      }),
      80,
      []
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ layer: "weekly", source: "local", percent: 85 });
  });

  it("官方还在加载：不抢先报本地，避免随后被官方读数打脸", () => {
    const alerts = evaluateLocalFallbackLimitAlerts(
      { status: "loading" },
      local({
        plan: PLAN,
        active: block(NOW + HOUR, 9_000)
      }),
      80,
      []
    );
    expect(alerts).toEqual([]);
  });

  it("官方 stale：两层都回到本地估算", () => {
    const alerts = evaluateLocalFallbackLimitAlerts(
      official({
        fiveHour: { percent: 99, resetsAt: 2_000_000_000 },
        capturedAt: NOW - 6 * HOUR
      }),
      local({
        plan: PLAN,
        active: block(NOW + HOUR, 9_000)
      }),
      80,
      []
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].source).toBe("local");
  });
});
