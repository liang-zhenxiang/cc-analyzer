import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionRecord } from "../sessions/types";
import { ANOMALY_ALERT_WINDOW_DAYS } from "./anomalyAlerts";
import { MIN_NEIGHBOURS } from "./anomalyDays";
import {
  COST_ANOMALY_ALERTED_RETENTION_MS,
  COST_ANOMALY_ALERTED_STORAGE_KEY,
  COST_ANOMALY_HISTORY_DAYS,
  buildCostAnomalyDays,
  buildDailyCostPoints,
  costAnomalyAlertMessage,
  markCostAnomalyAlerted,
  pickCostAnomalyAlert,
  readCostAnomalyAlertedDates,
  resetCostAnomalyAlertsForTest,
  type CostAnomalyDay,
  type DailyCostPoint
} from "./costAnomaly";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";
import {
  addLocalDays,
  isoDayOf,
  type UsageSessionInput
} from "./usageAggregations";

/** 本地时间 2026-12-09 12:00；昨天 = 12-08，前天 = 12-07。 */
const NOW = new Date(2026, 11, 9, 12, 0, 0).getTime();
const TODAY = "2026-12-09";
const YESTERDAY = "2026-12-08";
const DAY_BEFORE = "2026-12-07";
const THREE_DAYS_AGO = "2026-12-06";
const DAY_MS = 86_400_000;

function recordOf(
  id: string,
  timestamp: number,
  model: string,
  inputTokens: number,
  overrides: Partial<SessionRecord> = {}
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
    },
    ...overrides
  };
}

/** 本地日历日 `daysAgo` 天前的中午（与 NOW 同一基准日）。 */
function noonDaysAgo(daysAgo: number): number {
  const date = new Date(NOW);
  date.setDate(date.getDate() - daysAgo);
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

function inputOf(records: SessionRecord[]): UsageSessionInput {
  return { projectLabel: "-repo-cost-anomaly", records };
}

/** 以 2026-12-08 为最后一天的连续 `values.length` 天成本点。 */
function pointsOf(
  values: readonly number[],
  unknownIndexes: readonly number[] = []
): DailyCostPoint[] {
  const end = new Date(2026, 11, 8).getTime();
  const start = addLocalDays(end, -(values.length - 1));
  return values.map((costUsd, index) => {
    const hasUnknownCost = unknownIndexes.includes(index);
    return {
      date: isoDayOf(addLocalDays(start, index)),
      costUsd,
      hasUnknownCost,
      unknownTokens: hasUnknownCost ? 1_000 : 0
    };
  });
}

function costDay(
  date: string,
  kind: CostAnomalyDay["kind"],
  z: number | null,
  costUsd = 12.5,
  overrides: Partial<CostAnomalyDay> = {}
): CostAnomalyDay {
  return {
    date,
    costUsd,
    hasUnknownCost: false,
    unknownTokens: 0,
    z,
    kind,
    ...overrides
  };
}

beforeEach(() => {
  localStorage.clear();
  resetCustomPricingForTest();
  resetCostAnomalyAlertsForTest();
});

afterEach(() => {
  localStorage.clear();
  resetCustomPricingForTest();
  resetCostAnomalyAlertsForTest();
});

describe("buildDailyCostPoints", () => {
  it("连续输出最近 30 天、只到昨天，今天与窗口外记录不计入，无记录日补零", () => {
    const points = buildDailyCostPoints(
      [
        inputOf([
          recordOf("today", noonDaysAgo(0), "claude-sonnet-4-5-20250929", 1_000_000),
          recordOf("yesterday", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000),
          recordOf("too-old", noonDaysAgo(40), "claude-sonnet-4-5-20250929", 1_000_000)
        ])
      ],
      NOW
    );

    expect(points).toHaveLength(COST_ANOMALY_HISTORY_DAYS);
    expect(points).toHaveLength(30);
    expect(points[0]?.date).toBe("2026-11-09");
    expect(points[points.length - 1]?.date).toBe(YESTERDAY);
    expect(points.map((point) => point.date)).not.toContain(TODAY);

    const yesterday = points.find((point) => point.date === YESTERDAY);
    expect(yesterday).toEqual({
      date: YESTERDAY,
      costUsd: 3,
      hasUnknownCost: false,
      unknownTokens: 0
    });
    const emptyDay = points.find((point) => point.date === "2026-11-20");
    expect(emptyDay).toEqual({
      date: "2026-11-20",
      costUsd: 0,
      hasUnknownCost: false,
      unknownTokens: 0
    });
  });

  it("多模型逐模型计价求和，不混用平均价", () => {
    const points = buildDailyCostPoints(
      [
        inputOf([
          recordOf("sonnet", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000),
          recordOf("opus", noonDaysAgo(1), "claude-opus-4-1-20250805", 1_000_000)
        ])
      ],
      NOW
    );
    // sonnet 1M input = $3；opus 1M input = $15；合计 $18。
    expect(points.find((point) => point.date === YESTERDAY)?.costUsd).toBeCloseTo(18, 10);
  });

  it("自定义价优先于内置快照，也把第三方模型从「未定价」变成可计价", () => {
    setCustomPrice("claude-sonnet-4-5-20250929", {
      input: 10,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    setCustomPrice("deepseek-chat", {
      input: 2,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const points = buildDailyCostPoints(
      [
        inputOf([
          recordOf("sonnet", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000),
          recordOf("deepseek", noonDaysAgo(1), "deepseek-chat", 1_000_000)
        ])
      ],
      NOW
    );
    const yesterday = points.find((point) => point.date === YESTERDAY);
    expect(yesterday).toMatchObject({
      costUsd: 12,
      hasUnknownCost: false,
      unknownTokens: 0
    });
  });

  it("未定价模型：标记 hasUnknownCost 与 unknownTokens，已定价部分照常累计", () => {
    const points = buildDailyCostPoints(
      [
        inputOf([
          recordOf("sonnet", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000),
          recordOf("unknown", noonDaysAgo(1), "some-unknown-model", 500_000)
        ])
      ],
      NOW
    );
    const yesterday = points.find((point) => point.date === YESTERDAY);
    expect(yesterday).toMatchObject({
      costUsd: 3,
      hasUnknownCost: true,
      unknownTokens: 500_000
    });
  });

  it("countsAsMessage 过滤：compact summary 与非消息记录不计入", () => {
    const points = buildDailyCostPoints(
      [
        inputOf([
          recordOf("normal", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000),
          recordOf("compact", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000, {
            compactSummary: true
          }),
          recordOf("system", noonDaysAgo(1), "claude-sonnet-4-5-20250929", 1_000_000, {
            kind: "system"
          })
        ])
      ],
      NOW
    );
    expect(points.find((point) => point.date === YESTERDAY)?.costUsd).toBe(3);
  });

  it("空输入得到 30 天全零日历；非法 now 返回空数组", () => {
    const points = buildDailyCostPoints([], NOW);
    expect(points).toHaveLength(COST_ANOMALY_HISTORY_DAYS);
    expect(points.every((point) => point.costUsd === 0 && !point.hasUnknownCost)).toBe(true);
    expect(buildDailyCostPoints([], Number.NaN)).toEqual([]);
  });
});

describe("buildCostAnomalyDays", () => {
  it("7 天基线 + 昨天尖峰：按样本标准差算出 z 并标 spike", () => {
    // 基线 [400, 500, 600, 500, 500, 500, 500]：均值 500，
    // 平方偏差 10000+0+10000=20000，样本 sd = sqrt(20000/6) = 100/√3。
    const days = buildCostAnomalyDays(pointsOf([400, 500, 600, 500, 500, 500, 500, 800]));
    const yesterday = days[days.length - 1];
    expect(yesterday?.date).toBe(YESTERDAY);
    expect(yesterday?.z).toBeCloseTo(3 * Math.sqrt(3), 10);
    expect(yesterday?.kind).toBe("spike");
    expect(yesterday?.costUsd).toBe(800);
  });

  it("样本不足：不足 2 个有效邻居时 z 为 null", () => {
    const days = buildCostAnomalyDays(pointsOf([400, 500]));
    expect(days.every((day) => day.z === null && day.kind === "-")).toBe(true);
    expect(MIN_NEIGHBOURS).toBe(2);
  });

  it("sd 为 0（每天成本完全一样）时 z 为 null", () => {
    const days = buildCostAnomalyDays(pointsOf(Array.from({ length: 8 }, () => 100)));
    expect(days.every((day) => day.z === null && day.kind === "-")).toBe(true);
  });

  it("候选日含未定价模型：不判定，z 为 null 且不是 spike", () => {
    const days = buildCostAnomalyDays(
      pointsOf([400, 500, 600, 500, 500, 500, 500, 99_999], [7])
    );
    const yesterday = days[days.length - 1];
    expect(yesterday?.hasUnknownCost).toBe(true);
    expect(yesterday?.z).toBeNull();
    expect(yesterday?.kind).toBe("-");
  });

  it("未定价邻居被排除在基线之外，不影响其余 6 天的均值与 sd", () => {
    // 第 6 个基线日未定价（成本 99,999 不参与）：剩余 [400,500,600,500,500,500]，
    // 均值 500、样本 sd = sqrt(20000/5) = sqrt(4000)。
    const days = buildCostAnomalyDays(
      pointsOf([400, 500, 600, 500, 500, 500, 99_999, 800], [6])
    );
    expect(days[6]?.z).toBeNull();
    const yesterday = days[days.length - 1];
    expect(yesterday?.z).toBeCloseTo(300 / Math.sqrt(4000), 10);
    expect(yesterday?.kind).toBe("spike");
  });

  it("陡降记 dip（不主动提醒，但判定口径保留）", () => {
    const days = buildCostAnomalyDays(pointsOf([400, 500, 600, 500, 500, 500, 500, 200]));
    const yesterday = days[days.length - 1];
    expect(yesterday?.z).toBeCloseTo(-3 * Math.sqrt(3), 10);
    expect(yesterday?.kind).toBe("dip");
  });

  it("保持 2σ 边界：1.99 是普通日，2.0 是 spike", () => {
    // 3 个邻居 [400,500,600]：均值 500、sd 100。
    const normal = buildCostAnomalyDays(pointsOf([400, 500, 600, 699])).at(-1);
    expect(normal?.z).toBeCloseTo(1.99, 10);
    expect(normal?.kind).toBe("-");

    const spike = buildCostAnomalyDays(pointsOf([400, 500, 600, 700])).at(-1);
    expect(spike?.z).toBeCloseTo(2, 10);
    expect(spike?.kind).toBe("spike");
  });

  it("按日期升序返回全部日子；日期无法解析时退回前 7 个点窗口", () => {
    const unsorted = [...pointsOf([400, 500, 600, 800])].reverse();
    const sorted = buildCostAnomalyDays(unsorted);
    expect(sorted.map((day) => day.date)).toEqual(
      [...unsorted].map((point) => point.date).sort()
    );

    const fallback = buildCostAnomalyDays([
      { date: "d1", costUsd: 400, hasUnknownCost: false, unknownTokens: 0 },
      { date: "d2", costUsd: 500, hasUnknownCost: false, unknownTokens: 0 },
      { date: "d3", costUsd: 600, hasUnknownCost: false, unknownTokens: 0 },
      { date: "d4", costUsd: 1_000, hasUnknownCost: false, unknownTokens: 0 }
    ]);
    expect(fallback[3]?.z).toBeCloseTo(5, 10);
    expect(fallback[3]?.kind).toBe("spike");
  });
});

describe("pickCostAnomalyAlert", () => {
  it("提醒昨天的 spike，原样带出日期、z 与成本", () => {
    const days = [costDay(YESTERDAY, "spike", 3.2, 12.5)];
    expect(pickCostAnomalyAlert(days, NOW, new Set())).toEqual({
      date: YESTERDAY,
      z: 3.2,
      costUsd: 12.5
    });
  });

  it("今天不参与判定（数据未完成）", () => {
    expect(pickCostAnomalyAlert([costDay(TODAY, "spike", 5)], NOW, new Set())).toBeNull();
  });

  it("只挑 spike：dip、普通日、样本不足与含未定价模型的日期都不提醒", () => {
    const days = [
      costDay(YESTERDAY, "dip", -4.8),
      costDay(DAY_BEFORE, "-", 0.3),
      costDay("2026-12-05", "spike", null),
      costDay("2026-12-04", "spike", 6, 9, { hasUnknownCost: true })
    ];
    expect(pickCostAnomalyAlert(days, NOW, new Set())).toBeNull();
  });

  it("2 天窗口：前天是边界内，三天前不补发", () => {
    expect(
      pickCostAnomalyAlert([costDay(DAY_BEFORE, "spike", 3)], NOW, new Set())
    ).toEqual({ date: DAY_BEFORE, z: 3, costUsd: 12.5 });
    expect(
      pickCostAnomalyAlert([costDay(THREE_DAYS_AGO, "spike", 3)], NOW, new Set())
    ).toBeNull();
    expect(ANOMALY_ALERT_WINDOW_DAYS).toBe(2);
  });

  it("最近一天优先：昨天与前天都是 spike 时只报昨天", () => {
    const days = [costDay(DAY_BEFORE, "spike", 3), costDay(YESTERDAY, "spike", 5)];
    expect(pickCostAnomalyAlert(days, NOW, new Set())?.date).toBe(YESTERDAY);
  });

  it("同一天只提醒一次：昨天已提醒则跳过，仍可补报未提醒的前天", () => {
    const days = [costDay(DAY_BEFORE, "spike", 3), costDay(YESTERDAY, "spike", 5)];
    expect(pickCostAnomalyAlert(days, NOW, new Set([YESTERDAY]))?.date).toBe(DAY_BEFORE);
    expect(pickCostAnomalyAlert(days, NOW, new Set([YESTERDAY, DAY_BEFORE]))).toBeNull();
  });

  it("suppressedDates（token 异常已提醒日期）同日跳过，并可回退到前天", () => {
    const days = [costDay(DAY_BEFORE, "spike", 3), costDay(YESTERDAY, "spike", 5)];
    expect(pickCostAnomalyAlert(days, NOW, new Set(), new Set([YESTERDAY]))?.date).toBe(
      DAY_BEFORE
    );
    expect(
      pickCostAnomalyAlert(days, NOW, new Set(), new Set([YESTERDAY, DAY_BEFORE]))
    ).toBeNull();
    // 不同日期的抑制不影响昨天。
    expect(pickCostAnomalyAlert(days, NOW, new Set(), new Set([DAY_BEFORE]))?.date).toBe(
      YESTERDAY
    );
  });

  it("空序列与非法 now 都安全返回 null", () => {
    expect(pickCostAnomalyAlert([], NOW, new Set())).toBeNull();
    expect(
      pickCostAnomalyAlert([costDay(YESTERDAY, "spike", 3)], Number.NaN, new Set())
    ).toBeNull();
  });
});

describe("costAnomalyAlertMessage", () => {
  it("中文短句：MM-DD + 带符号的一位小数 σ + 美元金额", () => {
    expect(
      costAnomalyAlertMessage({ date: "2026-12-07", z: 3.2, costUsd: 12.5 })
    ).toBe("12-07 估算成本异常（+3.2σ，$12.50）");
  });
});

describe("成本异常日去重存储", () => {
  it("mark 写入单键 JSON，read 只读回日期集合", () => {
    markCostAnomalyAlerted(YESTERDAY, NOW);
    expect(JSON.parse(localStorage.getItem(COST_ANOMALY_ALERTED_STORAGE_KEY) ?? "{}")).toEqual({
      alerted: { [YESTERDAY]: NOW }
    });
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
  });

  it("坏 JSON / 非法形状当空，非法条目逐条丢弃", () => {
    localStorage.setItem(COST_ANOMALY_ALERTED_STORAGE_KEY, "{not json");
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set());

    localStorage.setItem(
      COST_ANOMALY_ALERTED_STORAGE_KEY,
      JSON.stringify({
        alerted: {
          [YESTERDAY]: NOW,
          "2026-02-31": NOW,
          "not-a-date": NOW,
          [DAY_BEFORE]: "yesterday",
          [THREE_DAYS_AGO]: -1
        }
      })
    );
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set([YESTERDAY]));
  });

  it("过期条目在读时忽略、在写入时被清理", () => {
    const expiredAt = NOW - COST_ANOMALY_ALERTED_RETENTION_MS - DAY_MS;
    localStorage.setItem(
      COST_ANOMALY_ALERTED_STORAGE_KEY,
      JSON.stringify({ alerted: { [THREE_DAYS_AGO]: expiredAt } })
    );
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set());

    markCostAnomalyAlerted(YESTERDAY, NOW);
    expect(JSON.parse(localStorage.getItem(COST_ANOMALY_ALERTED_STORAGE_KEY) ?? "{}")).toEqual({
      alerted: { [YESTERDAY]: NOW }
    });
  });

  it("非法日期不写入；reset 清掉持久化记录", () => {
    markCostAnomalyAlerted("2026-02-31", NOW);
    markCostAnomalyAlerted("bad", NOW);
    expect(localStorage.getItem(COST_ANOMALY_ALERTED_STORAGE_KEY)).toBeNull();

    markCostAnomalyAlerted(YESTERDAY, NOW);
    resetCostAnomalyAlertsForTest();
    expect(localStorage.getItem(COST_ANOMALY_ALERTED_STORAGE_KEY)).toBeNull();
    expect(readCostAnomalyAlertedDates(NOW)).toEqual(new Set());
  });
});
