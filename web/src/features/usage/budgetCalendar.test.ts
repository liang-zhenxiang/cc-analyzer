import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import {
  BUDGET_CALENDAR_STORAGE_KEY,
  MONTHLY_BUDGET_STORAGE_KEY,
  __reloadBudgetCalendarForTest,
  budgetCalendarMonthRange,
  buildBudgetCalendar,
  buildBudgetForecast,
  clearMonthlyBudget,
  getBudgetCalendarEnabled,
  getMonthlyBudget,
  loadBudgetCalendarEnabled,
  loadMonthlyBudget,
  monthLabelOf,
  monthStartOf,
  parseMonthlyBudgetInput,
  resetBudgetCalendarForTest,
  sanitizeMonthlyBudget,
  setBudgetCalendarEnabled,
  setMonthlyBudget,
  shiftMonthStart,
  subscribeBudgetCalendarEnabled,
  subscribeMonthlyBudget
} from "./budgetCalendar";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";

function usageOf(
  input: number,
  output = 0,
  cacheCreation = 0,
  cacheRead = 0
): SessionUsage {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheCreationTokens: cacheCreation,
    cacheReadTokens: cacheRead
  };
}

function recordOf(
  id: string,
  timestamp: number,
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
    model: "claude-sonnet-4-5-20250929",
    usage: usageOf(0),
    ...overrides
  };
}

function inputOf(records: SessionRecord[]): UsageSessionInput {
  return { projectLabel: "-repo-budget-calendar", records };
}

const SONNET_INPUT_1M = 3; // $3 / MTok

beforeEach(() => {
  localStorage.clear();
  resetBudgetCalendarForTest();
  resetCustomPricingForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetBudgetCalendarForTest();
  resetCustomPricingForTest();
});

describe("budgetCalendar · 月份天数与日历几何", () => {
  it("2 月 28 / 29 天、4 月 30 天、12 月 31 天都由日历分量枚举", () => {
    const cases: Array<{ year: number; month: number; days: number }> = [
      { year: 2026, month: 1, days: 28 }, // 2026-02 平年
      { year: 2024, month: 1, days: 29 }, // 2024-02 闰年
      { year: 2026, month: 3, days: 30 }, // 2026-04
      { year: 2026, month: 11, days: 31 } // 2026-12
    ];
    for (const { year, month, days } of cases) {
      const monthStart = new Date(year, month, 1).getTime();
      const now = new Date(year, month, Math.min(15, days), 12).getTime();
      const result = buildBudgetCalendar([], monthStart, null, now);
      expect(result.daysInMonth).toBe(days);
      expect(result.days).toHaveLength(days);
      expect(new Date(result.monthStart).getMonth()).toBe(month);
      // 每天 00:00 起点、连续、最后一格在 monthEnd 之前。
      expect(result.days[0].dayStart).toBe(monthStart);
      expect(result.days[days - 1].dayStart).toBeLessThan(result.monthEnd);
    }
  });

  it("跨年：12 月的 monthEnd 是次年 1 月 1 日 00:00，月份标签带年", () => {
    const decStart = new Date(2026, 11, 1).getTime();
    const janStart = new Date(2027, 0, 1).getTime();
    const result = buildBudgetCalendar(
      [],
      decStart,
      null,
      new Date(2026, 11, 20, 12).getTime()
    );
    expect(result.monthStart).toBe(decStart);
    expect(result.monthEnd).toBe(janStart);
    expect(monthLabelOf(decStart)).toBe("2026年12月");
    expect(shiftMonthStart(decStart, 1)).toBe(janStart);
    expect(shiftMonthStart(janStart, -1)).toBe(decStart);
  });

  it("monthStart 传入月中时间会规范化到当月 1 日 00:00", () => {
    const mid = new Date(2026, 5, 18, 9, 30).getTime();
    const result = buildBudgetCalendar([], mid, null, mid);
    expect(result.monthStart).toBe(new Date(2026, 5, 1).getTime());
    expect(monthStartOf(mid)).toBe(result.monthStart);
    expect(budgetCalendarMonthRange(mid)).toEqual({
      current: new Date(2026, 5, 1).getTime(),
      oldest: new Date(2025, 6, 1).getTime()
    });
  });
});

describe("budgetCalendar · 每日成本与累计口径", () => {
  const NOW = new Date(2026, 11, 17, 12).getTime(); // 2026-12-17 本地中午
  const DEC_START = new Date(2026, 11, 1).getTime();
  const NOV_START = new Date(2026, 10, 1).getTime();

  it("当月累计只算到今天；今天之后的日子标 isFuture 且不计入", () => {
    const inputs = [
      inputOf([
        recordOf("dec-5", new Date(2026, 11, 5, 10).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("dec-17", new Date(2026, 11, 17, 9).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("dec-20", new Date(2026, 11, 20, 10).getTime(), {
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, null, NOW);

    expect(result.days[4].costUsd).toBeCloseTo(SONNET_INPUT_1M, 10); // 12-05
    expect(result.days[16].costUsd).toBeCloseTo(SONNET_INPUT_1M, 10); // 12-17 今天
    expect(result.days[16].isToday).toBe(true);
    expect(result.days[19].costUsd).toBeCloseTo(SONNET_INPUT_1M, 10); // 12-20 未来日
    expect(result.days[19].isFuture).toBe(true);
    expect(result.days[18].isFuture).toBe(true);
    // 只算 12-05 + 12-17 = $6，未来日的 $3 不计入。
    expect(result.monthToDateUsd).toBeCloseTo(6, 10);
    // 无预算时每日成本仍然返回，但不产生额度 / 剩余。
    expect(result.dailyAllowance).toBeNull();
    expect(result.remainingUsd).toBeNull();
    expect(result.overBudget).toBe(false);
    expect(result.days.every((day) => !day.overAllowance)).toBe(true);
  });

  it("过去月份算整月（所有天都不是未来日）", () => {
    const inputs = [
      inputOf([
        recordOf("nov-5", new Date(2026, 10, 5, 10).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("nov-28", new Date(2026, 10, 28, 10).getTime(), {
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, NOV_START, 30, NOW);

    expect(result.daysInMonth).toBe(30);
    expect(result.days.every((day) => !day.isFuture)).toBe(true);
    expect(result.days.every((day) => !day.isToday)).toBe(true);
    expect(result.monthToDateUsd).toBeCloseTo(6, 10);
    expect(result.dailyAllowance).toBeCloseTo(1, 10); // 30 / 30
    expect(result.remainingUsd).toBeCloseTo(24, 10);
  });

  it("跨月边界：月初 00:00 含、下月初不含，相邻月份互不串账", () => {
    const decEnd = new Date(2027, 0, 1).getTime();
    const afterBoth = new Date(2027, 0, 2, 12).getTime();
    const inputs = [
      inputOf([
        recordOf("nov-last", new Date(2026, 10, 30, 23, 59).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("dec-start", DEC_START, { usage: usageOf(1_000_000) }),
        recordOf("dec-end-minus", decEnd - 1, { usage: usageOf(1_000_000) }),
        recordOf("jan-start", decEnd, { usage: usageOf(1_000_000) })
      ])
    ];
    const nov = buildBudgetCalendar(inputs, NOV_START, null, afterBoth);
    const dec = buildBudgetCalendar(inputs, DEC_START, null, afterBoth);
    expect(nov.monthToDateUsd).toBeCloseTo(3, 10);
    expect(dec.monthToDateUsd).toBeCloseTo(6, 10); // dec-start + dec-end-minus
    expect(dec.days[0].costUsd).toBeCloseTo(3, 10);
    expect(dec.days[30].costUsd).toBeCloseTo(3, 10);
  });

  it("记录过滤与消耗日历同口径：只数 user / assistant 且非 compactSummary", () => {
    const inputs = [
      inputOf([
        recordOf("user-record", new Date(2026, 11, 5, 9).getTime(), {
          kind: "user",
          usage: usageOf(1_000_000)
        }),
        recordOf("compact", new Date(2026, 11, 5, 10).getTime(), {
          compactSummary: true,
          usage: usageOf(1_000_000)
        }),
        recordOf("assistant-record", new Date(2026, 11, 5, 11).getTime(), {
          kind: "assistant",
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, null, NOW);
    expect(result.monthToDateUsd).toBeCloseTo(6, 10);
    expect(result.days[4].tokens).toBe(2_000_000);
  });
});

describe("budgetCalendar · 每日额度、超额度与未定价", () => {
  const NOW = new Date(2026, 11, 17, 12).getTime();
  const DEC_START = new Date(2026, 11, 1).getTime();
  const BUDGET = 62; // 31 天 → 每日额度 $2.00

  it("每日额度 = 月预算 ÷ 当月天数；严格大于才算超额度", () => {
    const inputs = [
      inputOf([
        recordOf("over", new Date(2026, 11, 5, 10).getTime(), {
          usage: usageOf(1_000_000) // $3 > $2
        }),
        recordOf("equal", new Date(2026, 11, 6, 10).getTime(), {
          usage: usageOf(2_000_000 / 3) // 约 $2.00
        }),
        recordOf("under", new Date(2026, 11, 7, 10).getTime(), {
          usage: usageOf(500_000) // $1.50
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, BUDGET, NOW);
    expect(result.dailyAllowance).toBeCloseTo(2, 10);
    expect(result.days[4].costUsd).toBeCloseTo(3, 10);
    expect(result.days[4].overAllowance).toBe(true);
    expect(result.days[5].costUsd).toBeCloseTo(2, 10);
    expect(result.days[5].overAllowance).toBe(false); // 等于额度不算超
    expect(result.days[6].costUsd).toBeCloseTo(1.5, 10);
    expect(result.days[6].overAllowance).toBe(false);
    // 累计 $6.50 < 预算 $62：当日超额度不等于当月超支。
    expect(result.monthToDateUsd).toBeCloseTo(6.5, 10);
    expect(result.overBudget).toBe(false);
    expect(result.remainingUsd).toBeCloseTo(55.5, 10);
  });

  it("月累计超过预算时 overBudget 为真、remainingUsd 为负", () => {
    const inputs = [
      inputOf([
        recordOf("three", new Date(2026, 11, 5, 10).getTime(), {
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, 2, NOW);
    expect(result.monthToDateUsd).toBeCloseTo(3, 10);
    expect(result.overBudget).toBe(true);
    expect(result.remainingUsd).toBeCloseTo(-1, 10);
  });

  it("未来日即使有记录也不判超额度", () => {
    const inputs = [
      inputOf([
        recordOf("future", new Date(2026, 11, 20, 10).getTime(), {
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, BUDGET, NOW);
    expect(result.days[19].isFuture).toBe(true);
    expect(result.days[19].overAllowance).toBe(false);
    expect(result.monthToDateUsd).toBe(0);
  });

  it("有未定价模型的日子：成本只计已定价部分，不判超额度，月级标 hasUnknownCost", () => {
    const inputs = [
      inputOf([
        recordOf("unknown-only", new Date(2026, 11, 5, 10).getTime(), {
          model: "gpt-unknown-9",
          usage: usageOf(1_000_000)
        }),
        recordOf("mixed", new Date(2026, 11, 6, 10).getTime(), {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000) // $3 > $2
        }),
        recordOf("mixed-unknown", new Date(2026, 11, 6, 11).getTime(), {
          model: "gpt-unknown-9",
          usage: usageOf(500_000)
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, BUDGET, NOW);
    expect(result.days[4].hasUnknownCost).toBe(true);
    expect(result.days[4].costUsd).toBe(0);
    expect(result.days[4].overAllowance).toBe(false);
    expect(result.days[5].hasUnknownCost).toBe(true);
    expect(result.days[5].costUsd).toBeCloseTo(3, 10);
    // 已知部分 $3 > $2，但当天有未定价模型 → 不判超额度。
    expect(result.days[5].overAllowance).toBe(false);
    expect(result.hasUnknownCost).toBe(true);
    expect(result.unknownTokens).toBe(1_500_000);
    expect(result.monthToDateUsd).toBeCloseTo(3, 10);
  });

  it("自定义价优先：第三方模型按填写的单价计费并参与超额度判定", () => {
    setCustomPrice("deepseek-chat", {
      input: 1,
      output: 2,
      cacheCreation: 3,
      cacheRead: 0.5
    });
    const inputs = [
      inputOf([
        recordOf("ds", new Date(2026, 11, 5, 10).getTime(), {
          model: "deepseek-chat",
          usage: usageOf(2_000_000) // $2.00
        })
      ])
    ];
    const result = buildBudgetCalendar(inputs, DEC_START, 31, NOW); // 额度 $1.00
    expect(result.days[4].costUsd).toBeCloseTo(2, 10);
    expect(result.days[4].hasUnknownCost).toBe(false);
    expect(result.days[4].overAllowance).toBe(true);
    expect(result.monthToDateUsd).toBeCloseTo(2, 10);

    // 覆盖内置族价同样生效（sonnet input 改成 $100 / MTok）。
    setCustomPrice("claude-sonnet-4-5-20250929", {
      input: 100,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const overridden = buildBudgetCalendar(
      [
        inputOf([
          recordOf("s", new Date(2026, 11, 7, 10).getTime(), {
            usage: usageOf(1_000_000)
          })
        ])
      ],
      DEC_START,
      null,
      NOW
    );
    expect(overridden.days[6].costUsd).toBeCloseTo(100, 10);
  });

  it("非法 / 非正预算按无预算处理（不产生额度与超支）", () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = buildBudgetCalendar([], DEC_START, bad, NOW);
      expect(result.monthlyUsd).toBeNull();
      expect(result.dailyAllowance).toBeNull();
      expect(result.remainingUsd).toBeNull();
      expect(result.overBudget).toBe(false);
    }
  });
});

describe("budgetCalendar · 月底预测（Issue #533）", () => {
  const DEC_START = new Date(2026, 11, 1).getTime();

  function recordOn(
    monthStart: number,
    day: number,
    overrides: Partial<SessionRecord> = {}
  ): SessionRecord {
    const date = new Date(monthStart);
    return recordOf(
      `forecast-${date.getMonth() + 1}-${day}`,
      new Date(date.getFullYear(), date.getMonth(), day, 10).getTime(),
      overrides
    );
  }

  it("31 天月：已过天数日均 × 当月天数（含今天）", () => {
    const now = new Date(2026, 11, 17, 12).getTime();
    const calendar = buildBudgetCalendar(
      [
        inputOf([
          recordOn(DEC_START, 5, { usage: usageOf(1_000_000) }),
          recordOn(DEC_START, 17, { usage: usageOf(1_000_000) })
        ])
      ],
      DEC_START,
      62,
      now
    );
    const forecast = buildBudgetForecast(calendar, now);
    expect(forecast).not.toBeNull();
    expect(forecast!.elapsedDays).toBe(17);
    expect(forecast!.daysInMonth).toBe(31);
    expect(forecast!.insufficient).toBe(false);
    expect(forecast!.unpricedOnly).toBe(false);
    expect(forecast!.dailyAverageUsd).toBeCloseTo(6 / 17, 10);
    expect(forecast!.projectedUsd).toBeCloseTo((6 / 17) * 31, 10);
    expect(forecast!.projectedRemainingUsd).toBeCloseTo(62 - (6 / 17) * 31, 10);
    expect(forecast!.projectedOver).toBe(false);
  });

  it("闰年 2 月（29 天）、30 天月、DST 切换月都按日历分量算天数与日均", () => {
    const cases: Array<{ year: number; month: number; day: number; days: number }> = [
      { year: 2024, month: 1, day: 10, days: 29 }, // 闰年 2 月
      { year: 2026, month: 3, day: 15, days: 30 }, // 4 月
      { year: 2026, month: 2, day: 15, days: 31 } // 3 月（美国 DST 开始）
    ];
    for (const { year, month, day, days } of cases) {
      const monthStart = new Date(year, month, 1).getTime();
      const now = new Date(year, month, day, 12).getTime();
      const calendar = buildBudgetCalendar(
        [
          inputOf([
            recordOn(monthStart, 1, { usage: usageOf(1_000_000) }),
            recordOn(monthStart, day, { usage: usageOf(1_000_000) })
          ])
        ],
        monthStart,
        null,
        now
      );
      const forecast = buildBudgetForecast(calendar, now);
      expect(forecast).not.toBeNull();
      expect(forecast!.daysInMonth).toBe(days);
      expect(forecast!.elapsedDays).toBe(day);
      expect(forecast!.projectedUsd).toBeCloseTo((6 / day) * days, 10);
    }
  });

  it("月末最后一天：已过天数 = 当月天数，预测等于当月累计", () => {
    const now = new Date(2026, 11, 31, 23, 59).getTime();
    const calendar = buildBudgetCalendar(
      [inputOf([recordOn(DEC_START, 5, { usage: usageOf(1_000_000) })])],
      DEC_START,
      null,
      now
    );
    const forecast = buildBudgetForecast(calendar, now);
    expect(forecast!.elapsedDays).toBe(31);
    expect(forecast!.projectedUsd).toBeCloseTo(3, 10);
  });

  it("第 1 天样本不足不外推；第 2 天起开始外推", () => {
    const day1Now = new Date(2026, 9, 1, 12).getTime();
    const octStart = new Date(2026, 9, 1).getTime();
    const day1Calendar = buildBudgetCalendar(
      [inputOf([recordOn(octStart, 1, { usage: usageOf(1_000_000) })])],
      octStart,
      62,
      day1Now
    );
    const day1 = buildBudgetForecast(day1Calendar, day1Now);
    expect(day1).not.toBeNull();
    expect(day1!.elapsedDays).toBe(1);
    expect(day1!.insufficient).toBe(true);
    expect(day1!.dailyAverageUsd).toBeNull();
    expect(day1!.projectedUsd).toBeNull();
    expect(day1!.projectedRemainingUsd).toBeNull();
    expect(day1!.projectedOver).toBe(false);

    const day2Now = new Date(2026, 9, 2, 12).getTime();
    const day2Calendar = buildBudgetCalendar(
      [
        inputOf([
          recordOn(octStart, 1, { usage: usageOf(1_000_000) }),
          recordOn(octStart, 2, { usage: usageOf(1_000_000) })
        ])
      ],
      octStart,
      62,
      day2Now
    );
    const day2 = buildBudgetForecast(day2Calendar, day2Now);
    expect(day2!.elapsedDays).toBe(2);
    expect(day2!.insufficient).toBe(false);
    expect(day2!.dailyAverageUsd).toBeCloseTo(3, 10);
    expect(day2!.projectedUsd).toBeCloseTo(93, 10); // 31 天 × $3
    expect(day2!.projectedOver).toBe(true);
    expect(day2!.projectedRemainingUsd).toBeCloseTo(-31, 10);
  });

  it("有预算：预计结余 / 预计超出（可为负）；无预算：仍给推算金额但不判结余", () => {
    const now = new Date(2026, 11, 17, 12).getTime();
    const inputs = [
      inputOf([
        recordOn(DEC_START, 5, { usage: usageOf(1_000_000) }),
        recordOn(DEC_START, 17, { usage: usageOf(1_000_000) })
      ])
    ];
    const projected = (6 / 17) * 31; // ≈ $10.94

    const under = buildBudgetForecast(
      buildBudgetCalendar(inputs, DEC_START, 62, now),
      now
    );
    expect(under!.projectedOver).toBe(false);
    expect(under!.projectedRemainingUsd).toBeCloseTo(62 - projected, 10);

    const over = buildBudgetForecast(
      buildBudgetCalendar(inputs, DEC_START, 5, now),
      now
    );
    expect(over!.projectedOver).toBe(true);
    expect(over!.projectedRemainingUsd).toBeCloseTo(5 - projected, 10);
    expect(over!.projectedRemainingUsd!).toBeLessThan(0);

    const noBudget = buildBudgetForecast(
      buildBudgetCalendar(inputs, DEC_START, null, now),
      now
    );
    expect(noBudget!.monthlyUsd).toBeNull();
    expect(noBudget!.projectedUsd).toBeCloseTo(projected, 10);
    expect(noBudget!.projectedRemainingUsd).toBeNull();
    expect(noBudget!.projectedOver).toBe(false);
  });

  it("全部未定价：标 unpricedOnly 且不外推出 $0.00；部分未定价：仅按已定价部分推算", () => {
    const now = new Date(2026, 11, 17, 12).getTime();
    const unknownOnly = buildBudgetForecast(
      buildBudgetCalendar(
        [
          inputOf([
            recordOn(DEC_START, 5, {
              model: "gpt-unknown-9",
              usage: usageOf(1_000_000)
            })
          ])
        ],
        DEC_START,
        62,
        now
      ),
      now
    );
    expect(unknownOnly!.hasUnknownCost).toBe(true);
    expect(unknownOnly!.unpricedOnly).toBe(true);
    expect(unknownOnly!.dailyAverageUsd).toBeNull();
    expect(unknownOnly!.projectedUsd).toBeNull();
    expect(unknownOnly!.projectedRemainingUsd).toBeNull();
    expect(unknownOnly!.projectedOver).toBe(false);

    const partial = buildBudgetForecast(
      buildBudgetCalendar(
        [
          inputOf([
            recordOn(DEC_START, 5, { usage: usageOf(1_000_000) }), // $3 已定价
            recordOn(DEC_START, 6, {
              model: "gpt-unknown-9",
              usage: usageOf(1_000_000)
            })
          ])
        ],
        DEC_START,
        62,
        now
      ),
      now
    );
    expect(partial!.hasUnknownCost).toBe(true);
    expect(partial!.unpricedOnly).toBe(false);
    expect(partial!.projectedUsd).toBeCloseTo((3 / 17) * 31, 10);
  });

  it("过去月与未来月返回 null（不拿整月 / 0 累计冒充当前月预测）", () => {
    const decNow = new Date(2026, 11, 17, 12).getTime();
    const novStart = new Date(2026, 10, 1).getTime();
    const janStart = new Date(2027, 0, 1).getTime();

    const past = buildBudgetCalendar(
      [inputOf([recordOn(novStart, 5, { usage: usageOf(1_000_000) })])],
      novStart,
      62,
      decNow
    );
    expect(past.monthToDateUsd).toBeCloseTo(3, 10);
    expect(buildBudgetForecast(past, decNow)).toBeNull();

    const future = buildBudgetCalendar([], janStart, 62, decNow);
    expect(future.monthToDateUsd).toBe(0);
    expect(buildBudgetForecast(future, decNow)).toBeNull();
  });

  it("自定义价参与预测：第三方模型按填写的单价计入日均与月底金额", () => {
    setCustomPrice("deepseek-chat", {
      input: 1,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const now = new Date(2026, 11, 12, 12).getTime();
    const calendar = buildBudgetCalendar(
      [
        inputOf([
          recordOn(DEC_START, 5, {
            model: "deepseek-chat",
            usage: usageOf(2_000_000) // $2
          })
        ])
      ],
      DEC_START,
      62,
      now
    );
    const forecast = buildBudgetForecast(calendar, now);
    expect(forecast!.elapsedDays).toBe(12);
    expect(forecast!.projectedUsd).toBeCloseTo((2 / 12) * 31, 10);
    expect(forecast!.projectedRemainingUsd).toBeCloseTo(62 - (2 / 12) * 31, 10);
  });
});

describe("budgetCalendar · 存储与开关", () => {
  it("月预算校验：正有限数合法，其余一律 null", () => {
    expect(sanitizeMonthlyBudget({ monthlyUsd: 12.5 })).toEqual({ monthlyUsd: 12.5 });
    for (const bad of [
      null,
      [],
      "12",
      {},
      { monthlyUsd: 0 },
      { monthlyUsd: -3 },
      { monthlyUsd: "12" },
      { monthlyUsd: Number.NaN },
      { monthlyUsd: Number.POSITIVE_INFINITY }
    ]) {
      expect(sanitizeMonthlyBudget(bad).monthlyUsd).toBeNull();
    }
  });

  it("坏 JSON / 非法存储回退为 null；合法值读回原样", () => {
    localStorage.setItem(MONTHLY_BUDGET_STORAGE_KEY, "{not json");
    expect(loadMonthlyBudget()).toEqual({ monthlyUsd: null });
    localStorage.setItem(MONTHLY_BUDGET_STORAGE_KEY, JSON.stringify({ monthlyUsd: -1 }));
    expect(loadMonthlyBudget()).toEqual({ monthlyUsd: null });
    localStorage.setItem(MONTHLY_BUDGET_STORAGE_KEY, JSON.stringify({ monthlyUsd: 42 }));
    expect(loadMonthlyBudget()).toEqual({ monthlyUsd: 42 });
  });

  it("保存 / 清空预算：写回本机存储、通知订阅者，非法金额不改状态", () => {
    const seen: Array<number | null> = [];
    const unsubscribe = subscribeMonthlyBudget(() => seen.push(getMonthlyBudget()));
    expect(setMonthlyBudget(0)).toBe(false);
    expect(setMonthlyBudget(Number.NaN)).toBe(false);
    expect(getMonthlyBudget()).toBeNull();

    expect(setMonthlyBudget(35.5)).toBe(true);
    expect(getMonthlyBudget()).toBe(35.5);
    expect(JSON.parse(localStorage.getItem(MONTHLY_BUDGET_STORAGE_KEY)!)).toEqual({
      monthlyUsd: 35.5
    });

    clearMonthlyBudget();
    expect(getMonthlyBudget()).toBeNull();
    expect(JSON.parse(localStorage.getItem(MONTHLY_BUDGET_STORAGE_KEY)!)).toEqual({
      monthlyUsd: null
    });
    expect(seen).toEqual([35.5, null]);
    unsubscribe();
  });

  it("开关默认关闭：只有明确的 \"true\" 才打开", () => {
    expect(loadBudgetCalendarEnabled()).toBe(false);
    expect(getBudgetCalendarEnabled()).toBe(false);
    localStorage.setItem(BUDGET_CALENDAR_STORAGE_KEY, "false");
    expect(loadBudgetCalendarEnabled()).toBe(false);
    localStorage.setItem(BUDGET_CALENDAR_STORAGE_KEY, "yes");
    expect(loadBudgetCalendarEnabled()).toBe(false);
    localStorage.setItem(BUDGET_CALENDAR_STORAGE_KEY, "TRUE");
    expect(loadBudgetCalendarEnabled()).toBe(false);
    localStorage.setItem(BUDGET_CALENDAR_STORAGE_KEY, "true");
    expect(loadBudgetCalendarEnabled()).toBe(true);
  });

  it("开关持久化：打开 / 关闭都写入存储并通知订阅者", () => {
    const seen: boolean[] = [];
    const unsubscribe = subscribeBudgetCalendarEnabled(() =>
      seen.push(getBudgetCalendarEnabled())
    );
    expect(getBudgetCalendarEnabled()).toBe(false);

    setBudgetCalendarEnabled(true);
    expect(getBudgetCalendarEnabled()).toBe(true);
    expect(localStorage.getItem(BUDGET_CALENDAR_STORAGE_KEY)).toBe("true");

    setBudgetCalendarEnabled(false);
    expect(getBudgetCalendarEnabled()).toBe(false);
    expect(localStorage.getItem(BUDGET_CALENDAR_STORAGE_KEY)).toBe("false");
    expect(seen).toEqual([true, false]);
    unsubscribe();
  });

  it("测试钩子重读坏存储：预算回到 null、开关回到关闭", () => {
    localStorage.setItem(MONTHLY_BUDGET_STORAGE_KEY, "{broken");
    localStorage.setItem(BUDGET_CALENDAR_STORAGE_KEY, "true");
    __reloadBudgetCalendarForTest();
    expect(getMonthlyBudget()).toBeNull();
    expect(getBudgetCalendarEnabled()).toBe(true);

    resetBudgetCalendarForTest();
    expect(getMonthlyBudget()).toBeNull();
    expect(getBudgetCalendarEnabled()).toBe(false);
    expect(localStorage.getItem(MONTHLY_BUDGET_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(BUDGET_CALENDAR_STORAGE_KEY)).toBeNull();
  });

  it("输入校验：正数、最多两位小数，带 $ / 千分位也接受", () => {
    expect(parseMonthlyBudgetInput("12.5")).toEqual({ ok: true, usd: 12.5 });
    expect(parseMonthlyBudgetInput("$1,200.50")).toEqual({ ok: true, usd: 1200.5 });
    expect(parseMonthlyBudgetInput("")).toMatchObject({ ok: false });
    expect(parseMonthlyBudgetInput("abc")).toMatchObject({ ok: false });
    expect(parseMonthlyBudgetInput("0")).toMatchObject({ ok: false });
    expect(parseMonthlyBudgetInput("-1")).toMatchObject({ ok: false });
    expect(parseMonthlyBudgetInput("1.234")).toMatchObject({ ok: false });
  });

  it("没有 localStorage 时退化为「无预算、开关关闭」且不抛错", () => {
    vi.stubGlobal("localStorage", undefined);
    resetBudgetCalendarForTest();
    expect(loadMonthlyBudget()).toEqual({ monthlyUsd: null });
    expect(loadBudgetCalendarEnabled()).toBe(false);
    expect(getMonthlyBudget()).toBeNull();
    expect(getBudgetCalendarEnabled()).toBe(false);
    expect(setMonthlyBudget(10)).toBe(true);
    expect(getMonthlyBudget()).toBe(10);
  });
});
