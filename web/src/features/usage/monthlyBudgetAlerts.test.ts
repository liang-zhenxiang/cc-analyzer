import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord } from "../sessions/types";
import {
  buildBudgetCalendar,
  monthStartOf,
  resetBudgetCalendarForTest,
  type BudgetCalendar
} from "./budgetCalendar";
import { resetCustomPricingForTest } from "./customPricing";
import {
  MONTHLY_BUDGET_ALERTED_MAX_ENTRIES,
  MONTHLY_BUDGET_ALERTED_RETENTION_MS,
  MONTHLY_BUDGET_ALERTED_STORAGE_KEY,
  evaluateMonthlyBudgetAlerts,
  markMonthlyBudgetAlerted,
  monthKeyOf,
  monthlyBudgetAlertKey,
  monthlyBudgetAlertMessage,
  readMonthlyBudgetAlertedKeys,
  resetMonthlyBudgetAlertsForTest,
  type MonthlyBudgetAlert
} from "./monthlyBudgetAlerts";
import type { UsageSessionInput } from "./usageAggregations";

const NOW = new Date(2026, 11, 17, 12).getTime(); // 2026-12-17 本地中午
const DEC_START = new Date(2026, 11, 1).getTime();
const NOV_START = new Date(2026, 10, 1).getTime();
const JAN_START = new Date(2027, 0, 1).getTime();

function calendarOf(options: {
  spentUsd?: number;
  budgetUsd?: number | null;
  hasUnknownCost?: boolean;
  unknownTokens?: number;
  monthStart?: number;
} = {}): BudgetCalendar {
  const rawStart = options.monthStart ?? DEC_START;
  const date = new Date(rawStart);
  const start = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
  const end = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime();
  const budgetUsd = options.budgetUsd === undefined ? 50 : options.budgetUsd;
  const spentUsd = options.spentUsd ?? 0;
  return {
    monthStart: start,
    monthEnd: end,
    days: [],
    daysInMonth: Math.round((end - start) / 86_400_000) || 30,
    monthlyUsd: budgetUsd,
    dailyAllowance: budgetUsd === null ? null : budgetUsd / 30,
    monthToDateUsd: spentUsd,
    hasUnknownCost: options.hasUnknownCost ?? false,
    unknownTokens: options.unknownTokens ?? 0,
    remainingUsd: budgetUsd === null ? null : budgetUsd - spentUsd,
    overBudget: budgetUsd !== null && spentUsd > budgetUsd
  };
}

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

function inputOf(records: SessionRecord[]): UsageSessionInput {
  return { projectLabel: "-repo-monthly-budget-alerts", records };
}

beforeEach(() => {
  localStorage.clear();
  resetBudgetCalendarForTest();
  resetCustomPricingForTest();
  resetMonthlyBudgetAlertsForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  resetBudgetCalendarForTest();
  resetCustomPricingForTest();
  resetMonthlyBudgetAlertsForTest();
});

describe("evaluateMonthlyBudgetAlerts", () => {
  it("无预算（monthlyUsd === null）不产出提醒", () => {
    expect(
      evaluateMonthlyBudgetAlerts(calendarOf({ budgetUsd: null, spentUsd: 60 }), 80, new Set())
    ).toEqual([]);
  });

  it("低于阈值不产出提醒", () => {
    // 39 / 50 = 78% < 80%
    expect(
      evaluateMonthlyBudgetAlerts(calendarOf({ spentUsd: 39 }), 80, new Set())
    ).toEqual([]);
  });

  it("达到阈值产出 threshold 档，字段与月份键齐全", () => {
    const alerts = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 41 }),
      80,
      new Set()
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      monthKey: "2026-12",
      level: "threshold",
      spentUsd: 41,
      budgetUsd: 50,
      remainingUsd: 9,
      hasUnknownCost: false,
      unknownTokens: 0
    });
    expect(alerts[0].percent).toBeCloseTo(82, 5);
  });

  it("恰好等于预算（100%）仍是 threshold 档，不判超出", () => {
    const alerts = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 50 }),
      80,
      new Set()
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      level: "threshold",
      percent: 100,
      remainingUsd: 0
    });
  });

  it("阈值随设置变化：70 档在 75% 时触发", () => {
    const alerts = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 37.5 }),
      70,
      new Set()
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].level).toBe("threshold");
  });

  it("直接超出且 threshold 从未提醒：只报 over，不补发 threshold", () => {
    const alerts = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 53 }),
      80,
      new Set()
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      monthKey: "2026-12",
      level: "over",
      spentUsd: 53,
      budgetUsd: 50,
      remainingUsd: -3
    });
    expect(alerts[0].percent).toBeCloseTo(106, 5);
    expect(monthlyBudgetAlertKey(alerts[0].monthKey, alerts[0].level)).toBe(
      "2026-12:over"
    );
  });

  it("先达到 threshold 提醒过，后来超出：再提醒 over", () => {
    const alerted = new Set(["2026-12:threshold"]);
    const alerts = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 53 }),
      80,
      alerted
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0].level).toBe("over");
  });

  it("已超出且已含 threshold 键仍只报 over；over 键已存在则不重复", () => {
    expect(
      evaluateMonthlyBudgetAlerts(
        calendarOf({ spentUsd: 53 }),
        80,
        new Set(["2026-12:threshold"])
      ).map((alert) => alert.level)
    ).toEqual(["over"]);

    expect(
      evaluateMonthlyBudgetAlerts(
        calendarOf({ spentUsd: 53 }),
        80,
        new Set(["2026-12:threshold", "2026-12:over"])
      )
    ).toEqual([]);
  });

  it("同月同档去重：threshold 键已存在且未超出时不重复", () => {
    expect(
      evaluateMonthlyBudgetAlerts(
        calendarOf({ spentUsd: 41 }),
        80,
        new Set(["2026-12:threshold"])
      )
    ).toEqual([]);
  });

  it("跨月键不同：上月的键不挡住本月，下月键也不同", () => {
    const november = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 53, monthStart: NOV_START }),
      80,
      new Set(["2026-12:over"])
    );
    expect(november).toHaveLength(1);
    expect(november[0].monthKey).toBe("2026-11");

    const january = evaluateMonthlyBudgetAlerts(
      calendarOf({ spentUsd: 53, monthStart: JAN_START }),
      80,
      new Set(["2026-12:over"])
    );
    expect(january).toHaveLength(1);
    expect(january[0].monthKey).toBe("2027-01");
    expect(monthKeyOf(NOV_START)).toBe("2026-11");
    expect(monthKeyOf(JAN_START)).toBe("2027-01");
  });

  it("全部未定价（已定价累计为 0）不报假警", () => {
    expect(
      evaluateMonthlyBudgetAlerts(
        calendarOf({
          spentUsd: 0,
          hasUnknownCost: true,
          unknownTokens: 12_345
        }),
        80,
        new Set()
      )
    ).toEqual([]);
  });

  it("部分未定价仍按已定价部分评估，并在文案标注「仅计已定价部分」", () => {
    const alerts = evaluateMonthlyBudgetAlerts(
      calendarOf({
        spentUsd: 41,
        hasUnknownCost: true,
        unknownTokens: 500
      }),
      80,
      new Set()
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      level: "threshold",
      hasUnknownCost: true,
      unknownTokens: 500
    });
    expect(monthlyBudgetAlertMessage(alerts[0], 80)).toBe(
      "本月预算已用 82%（$41.00 / $50.00），已达 80% 阈值，仅计已定价部分"
    );
  });

  it("与 buildBudgetCalendar 同一口径：当月已定价成本达到预算即超出", () => {
    const inputs = [
      inputOf([
        recordOf("sonnet", NOW - 60_000, "claude-sonnet-4-5-20250929", 1_000_000)
      ])
    ];
    const calendar = buildBudgetCalendar(inputs, monthStartOf(NOW), 2, NOW);
    expect(calendar.monthToDateUsd).toBeCloseTo(3, 5);
    const alerts = evaluateMonthlyBudgetAlerts(calendar, 80, new Set());
    expect(alerts).toHaveLength(1);
    expect(alerts[0].level).toBe("over");
    expect(alerts[0].spentUsd).toBeCloseTo(3, 5);
    expect(alerts[0].budgetUsd).toBe(2);
  });
});

describe("monthlyBudgetAlertMessage", () => {
  const base: MonthlyBudgetAlert = {
    monthKey: "2026-12",
    level: "threshold",
    percent: 82,
    spentUsd: 41,
    budgetUsd: 50,
    remainingUsd: 9,
    hasUnknownCost: false,
    unknownTokens: 0
  };

  it("达到阈值档文案", () => {
    expect(monthlyBudgetAlertMessage(base, 80)).toBe(
      "本月预算已用 82%（$41.00 / $50.00），已达 80% 阈值"
    );
    expect(
      monthlyBudgetAlertMessage({ ...base, hasUnknownCost: true }, 80)
    ).toContain("仅计已定价部分");
  });

  it("超出档文案给出超出金额与已花 / 预算", () => {
    const over: MonthlyBudgetAlert = {
      ...base,
      level: "over",
      percent: 106,
      spentUsd: 53,
      remainingUsd: -3
    };
    expect(monthlyBudgetAlertMessage(over, 80)).toBe(
      "本月预算已超出 $3.00（$53.00 / $50.00）"
    );
    expect(
      monthlyBudgetAlertMessage({ ...over, hasUnknownCost: true }, 80)
    ).toBe("本月预算已超出 $3.00（$53.00 / $50.00），仅计已定价部分");
  });

  it("文案不含绝对路径", () => {
    const over: MonthlyBudgetAlert = {
      ...base,
      level: "over",
      spentUsd: 53,
      remainingUsd: -3
    };
    expect(monthlyBudgetAlertMessage(base, 80)).not.toMatch(/\/Users\/|\/home\/|\/app-data\//);
    expect(monthlyBudgetAlertMessage(over, 80)).not.toMatch(/\/Users\/|\/home\/|\/app-data\//);
  });
});

describe("月预算去重存储", () => {
  it("未写入时读取为空集；mark 后落盘并能读回", () => {
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());

    markMonthlyBudgetAlerted("2026-12:threshold", NOW);

    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set(["2026-12:threshold"]));
    expect(
      JSON.parse(localStorage.getItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY) ?? "{}")
    ).toEqual({ alerted: { "2026-12:threshold": NOW } });
  });

  it("坏 JSON / 非法形状当空，不抛错", () => {
    localStorage.setItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY, "{not json");
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());

    for (const raw of ["null", "[]", '"text"', "42", JSON.stringify({ alerted: [] })]) {
      localStorage.setItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY, raw);
      expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());
    }
  });

  it("非法条目逐条丢弃：坏键名 / 非数字 / 非正数都忽略，合法条目保留", () => {
    localStorage.setItem(
      MONTHLY_BUDGET_ALERTED_STORAGE_KEY,
      JSON.stringify({
        alerted: {
          "2026-12:threshold": NOW,
          "2026-12:over": NOW + 1,
          "garbage": NOW,
          "2026-13:over": NOW,
          "2026-11:threshold": "yesterday",
          "2026-11:over": 0
        }
      })
    );

    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(
      new Set(["2026-12:threshold", "2026-12:over"])
    );
  });

  it("保留期：过期键读取时忽略，mark 时顺手清理", () => {
    const stale = NOW - MONTHLY_BUDGET_ALERTED_RETENTION_MS - 1;
    localStorage.setItem(
      MONTHLY_BUDGET_ALERTED_STORAGE_KEY,
      JSON.stringify({ alerted: { "2026-09:over": stale } })
    );
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());

    markMonthlyBudgetAlerted("2026-12:threshold", NOW);
    expect(
      JSON.parse(localStorage.getItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY) ?? "{}")
    ).toEqual({ alerted: { "2026-12:threshold": NOW } });
  });

  it("兜底上限：超过上限时丢最旧的条目", () => {
    for (let index = 0; index < MONTHLY_BUDGET_ALERTED_MAX_ENTRIES + 4; index += 1) {
      const year = 2020 + Math.floor(index / 12);
      const month = String((index % 12) + 1).padStart(2, "0");
      markMonthlyBudgetAlerted(`${year}-${month}:over`, NOW + index);
    }
    const stored = JSON.parse(
      localStorage.getItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY) ?? "{}"
    ) as { alerted: Record<string, number> };
    const keys = Object.keys(stored.alerted);
    expect(keys).toHaveLength(MONTHLY_BUDGET_ALERTED_MAX_ENTRIES);
    // 最旧的一条（2020-01）已被挤掉。
    expect(keys).not.toContain("2020-01:over");
    expect(keys).toContain("2021-08:over");
  });

  it("写入失败不抛错", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      expect(() => markMonthlyBudgetAlerted("2026-12:threshold", NOW)).not.toThrow();
      expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());
    } finally {
      spy.mockRestore();
    }
  });

  it("没有 localStorage 时不抛错，读取为空集", () => {
    vi.stubGlobal("localStorage", undefined);
    expect(() => readMonthlyBudgetAlertedKeys(NOW)).not.toThrow();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());
    expect(() => markMonthlyBudgetAlerted("2026-12:threshold", NOW)).not.toThrow();
    expect(() => resetMonthlyBudgetAlertsForTest()).not.toThrow();
  });

  it("resetMonthlyBudgetAlertsForTest 清掉持久化记录", () => {
    markMonthlyBudgetAlerted("2026-12:threshold", NOW);
    expect(readMonthlyBudgetAlertedKeys(NOW).size).toBe(1);

    resetMonthlyBudgetAlertsForTest();

    expect(localStorage.getItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY)).toBeNull();
    expect(readMonthlyBudgetAlertedKeys(NOW)).toEqual(new Set());
  });
});
