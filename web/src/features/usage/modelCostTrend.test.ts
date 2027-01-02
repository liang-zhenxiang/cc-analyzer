import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import { addLocalDays, dayStartOf, isoDayOf } from "./usageAggregations";
import { buildModelCostTrend } from "./modelCostTrend";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";

/**
 * 模型成本构成趋势的数据层：窗口补零、逐 (日, 模型) 计价、排序与配色索引、
 * 未定价隔离、自定义价重算、空态与跨年边界。全部是纯函数断言。
 */

const SONNET = "claude-sonnet-4-5-20250929";
const OPUS = "claude-opus-4-1-20250805";
const HAIKU = "claude-haiku-4-5-20251001";
const UNPRICED = "gpt-5";

/** 本地 2026-12-31 中午：7 天窗口 = 12/25 → 12/31（跨年末）。 */
const NOW = new Date(2026, 11, 31, 12, 0, 0).getTime();

function at(dayOffset: number, hour = 10, minute = 0): number {
  return new Date(2026, 11, 31 + dayOffset, hour, minute, 0).getTime();
}

function usage(partial: Partial<SessionUsage> = {}): SessionUsage {
  return { inputTokens: 0, ...partial };
}

function record(partial: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "r",
    fullId: "r",
    kind: "assistant",
    timestamp: at(0),
    durationMs: 0,
    text: "",
    isError: false,
    raw: null,
    ...partial
  };
}

function input(records: SessionRecord[]): UsageSessionInput {
  return { records, projectLabel: "-repo-trend" };
}

beforeEach(() => {
  resetCustomPricingForTest();
});

afterEach(() => {
  resetCustomPricingForTest();
});

describe("buildModelCostTrend 窗口与计价", () => {
  it("本地自然日窗口连续补零，最后一天是今天；按 (日, 模型) 逐模型计价", () => {
    const trend = buildModelCostTrend(
      [
        input([
          record({ id: "s", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) }),
          record({ id: "o", timestamp: at(-1), model: OPUS, usage: usage({ inputTokens: 500_000 }) }),
          record({ id: "h", timestamp: at(-6), model: HAIKU, usage: usage({ inputTokens: 2_000_000 }) })
        ])
      ],
      7,
      NOW
    );

    expect(trend.windowDays).toBe(7);
    expect(trend.dayStarts).toHaveLength(7);
    expect(trend.dayStarts[0]).toBe(dayStartOf(at(-6)));
    expect(trend.dayStarts[6]).toBe(dayStartOf(NOW));
    // 连续补零：相邻两天恒差一个本地自然日。
    for (let index = 1; index < trend.dayStarts.length; index += 1) {
      expect(trend.dayStarts[index]).toBe(addLocalDays(trend.dayStarts[index - 1]!, 1));
    }

    expect(trend.days.map((day) => day.costUsd)).toEqual([2, 0, 0, 0, 0, 7.5, 3]);
    expect(trend.days[6]!.modelCosts.get(SONNET)).toBe(3);
    expect(trend.days[5]!.modelCosts.get(OPUS)).toBe(7.5);
    expect(trend.days[0]!.modelCosts.get(HAIKU)).toBe(2);

    // 模型按窗口成本降序：opus 7.5 → sonnet 3 → haiku 2。
    expect(trend.models.map((model) => model.id)).toEqual([OPUS, SONNET, HAIKU]);
    expect(trend.models.map((model) => model.colorIndex)).toEqual([0, 1, 2]);
    expect(trend.models.map((model) => model.costUsd)).toEqual([7.5, 3, 2]);
    expect(trend.models[0]!.share).toBeCloseTo(7.5 / 12.5, 10);
    expect(trend.models[1]!.share).toBeCloseTo(3 / 12.5, 10);
    expect(trend.models[2]!.share).toBeCloseTo(2 / 12.5, 10);

    expect(trend.totals.costUsd).toBeCloseTo(12.5, 10);
    expect(trend.totals.tokens).toBe(3_500_000);
    expect(trend.totals.unpricedTokens).toBe(0);
    expect(trend.totals.hasUnpriced).toBe(false);
    expect(trend.hasAnyRecords).toBe(true);
    expect(trend.hasAnyUsage).toBe(true);
    expect(trend.hasAnyTokens).toBe(true);
    expect(trend.hasAnyCost).toBe(true);
    expect(trend.allUnpriced).toBe(false);
  });

  it("同一模型同一天多条记录先合计再计价；四类计数器各按自己的单价折算", () => {
    const trend = buildModelCostTrend(
      [
        input([
          record({
            id: "a",
            timestamp: at(0, 9),
            model: SONNET,
            usage: usage({
              inputTokens: 1_000_000,
              outputTokens: 1_000_000,
              cacheCreationTokens: 1_000_000,
              cacheReadTokens: 1_000_000
            })
          }),
          record({
            id: "b",
            timestamp: at(0, 11),
            model: SONNET,
            usage: usage({ inputTokens: 500_000 })
          })
        ])
      ],
      7,
      NOW
    );

    // sonnet: input 3 + output 15 + cacheWrite 3.75 + cacheRead 0.3 + 额外 input 1.5
    expect(trend.days[6]!.costUsd).toBeCloseTo(23.55, 10);
    expect(trend.days[6]!.tokens).toBe(4_500_000);
    expect(trend.models).toHaveLength(1);
    expect(trend.models[0]!.tokens).toBe(4_500_000);
    expect(trend.models[0]!.share).toBe(1);
  });

  it("窗口成本并列时按模型 id 字典序；颜色索引按排序循环 0–5", () => {
    const sonnetVariants = [
      "claude-sonnet-4-5-20250929",
      "claude-sonnet-4-5-20250929-b",
      "claude-sonnet-4-5-20250929-c",
      "claude-sonnet-4-5-20250929-d",
      "claude-sonnet-4-5-20250929-e"
    ];
    const models = [
      sonnetVariants[2]!,
      HAIKU,
      OPUS,
      sonnetVariants[0]!,
      sonnetVariants[4]!,
      sonnetVariants[1]!,
      sonnetVariants[3]!
    ];
    const trend = buildModelCostTrend(
      [
        input(
          models.map((model, index) =>
            record({
              id: `r-${index}`,
              timestamp: at(0),
              model,
              usage: usage({ inputTokens: 1_000_000 })
            })
          )
        )
      ],
      7,
      NOW
    );
    // opus 1M input = $15；五个 sonnet 变体各 $3（并列按 id 字典序）；haiku $1。
    expect(trend.models.map((model) => model.id)).toEqual([
      OPUS,
      sonnetVariants[0],
      sonnetVariants[1],
      sonnetVariants[2],
      sonnetVariants[3],
      sonnetVariants[4],
      HAIKU
    ]);
    // 颜色索引按整体排序位置循环 0..5。
    expect(trend.models.map((model) => model.colorIndex)).toEqual([0, 1, 2, 3, 4, 5, 0]);
  });

  it("两个同成本模型并列时按 id 字典序稳定排序", () => {
    const trend = buildModelCostTrend(
      [
        input([
          record({ id: "s", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) }),
          record({ id: "h", timestamp: at(0), model: HAIKU, usage: usage({ inputTokens: 3_000_000 }) })
        ])
      ],
      7,
      NOW
    );
    // sonnet 1M input = $3；haiku 3M input = $3 → 并列，haiku 字典序在前。
    expect(trend.models.map((model) => model.id)).toEqual([HAIKU, SONNET]);
    expect(trend.models[0]!.costUsd).toBe(3);
    expect(trend.models[1]!.costUsd).toBe(3);
  });
});

describe("buildModelCostTrend 未定价隔离", () => {
  it("部分未定价：成本只计已定价部分，未定价 token 单列且不进入 modelCosts", () => {
    const trend = buildModelCostTrend(
      [
        input([
          record({ id: "s", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) }),
          record({ id: "u", timestamp: at(0), model: UNPRICED, usage: usage({ inputTokens: 1_000_000 }) })
        ])
      ],
      7,
      NOW
    );

    expect(trend.totals.costUsd).toBe(3);
    expect(trend.totals.tokens).toBe(2_000_000);
    expect(trend.totals.pricedTokens).toBe(1_000_000);
    expect(trend.totals.unpricedTokens).toBe(1_000_000);
    expect(trend.totals.hasUnpriced).toBe(true);
    expect(trend.allUnpriced).toBe(false);

    const today = trend.days[6]!;
    expect(today.costUsd).toBe(3);
    expect(today.tokens).toBe(2_000_000);
    expect(today.unpricedTokens).toBe(1_000_000);
    expect(today.hasUnpriced).toBe(true);
    expect(today.modelCosts.get(SONNET)).toBe(3);
    expect(today.modelCosts.has(UNPRICED)).toBe(false);
    expect(today.unpricedModelIds).toEqual([UNPRICED]);

    // 已定价模型排前，未定价模型排后（成本 0，但仍在清单里）。
    expect(trend.models.map((model) => model.id)).toEqual([SONNET, UNPRICED]);
    const unpriced = trend.models[1]!;
    expect(unpriced.unpriced).toBe(true);
    expect(unpriced.costUsd).toBe(0);
    expect(unpriced.tokens).toBe(1_000_000);
    expect(unpriced.unpricedTokens).toBe(1_000_000);
    expect(unpriced.share).toBe(0);
  });

  it("全部未定价：hasAnyCost 为 false、allUnpriced 为 true，金额恒为 0", () => {
    const trend = buildModelCostTrend(
      [
        input([
          record({ id: "u", timestamp: at(0), model: UNPRICED, usage: usage({ inputTokens: 2_000_000 }) })
        ])
      ],
      7,
      NOW
    );

    expect(trend.hasAnyTokens).toBe(true);
    expect(trend.hasAnyCost).toBe(false);
    expect(trend.allUnpriced).toBe(true);
    expect(trend.totals.costUsd).toBe(0);
    expect(trend.totals.tokens).toBe(2_000_000);
    expect(trend.totals.unpricedTokens).toBe(2_000_000);
    expect(trend.totals.pricedTokens).toBe(0);
    expect(trend.totals.hasUnpriced).toBe(true);
    expect(trend.days[6]!.costUsd).toBe(0);
    expect(trend.days[6]!.hasUnpriced).toBe(true);
    expect(trend.days[6]!.modelCosts.size).toBe(0);
    expect(trend.models).toHaveLength(1);
    expect(trend.models[0]!.unpriced).toBe(true);
    expect(trend.models[0]!.costUsd).toBe(0);
    expect(trend.models[0]!.share).toBe(0);
  });

  it("单模型：只有一条系列，占比 100%，颜色索引 0", () => {
    const trend = buildModelCostTrend(
      [
        input([
          record({ id: "o", timestamp: at(0), model: OPUS, usage: usage({ inputTokens: 1_000_000 }) })
        ])
      ],
      7,
      NOW
    );
    expect(trend.models).toHaveLength(1);
    expect(trend.models[0]!.id).toBe(OPUS);
    expect(trend.models[0]!.colorIndex).toBe(0);
    expect(trend.models[0]!.share).toBe(1);
    expect(trend.totals.costUsd).toBe(15);
  });
});

describe("buildModelCostTrend 空态与记录过滤", () => {
  it("没有任何输入：窗口照样补零，hasAnyRecords / hasAnyTokens 为 false", () => {
    const trend = buildModelCostTrend([], 30, NOW);
    expect(trend.dayStarts).toHaveLength(30);
    expect(trend.days).toHaveLength(30);
    expect(trend.days.every((day) => day.tokens === 0 && day.costUsd === 0)).toBe(true);
    expect(trend.models).toEqual([]);
    expect(trend.hasAnyRecords).toBe(false);
    expect(trend.hasAnyUsage).toBe(false);
    expect(trend.hasAnyTokens).toBe(false);
    expect(trend.hasAnyCost).toBe(false);
    expect(trend.allUnpriced).toBe(false);
    expect(trend.totals).toEqual({
      costUsd: 0,
      tokens: 0,
      unpricedTokens: 0,
      pricedTokens: 0,
      hasUnpriced: false
    });
  });

  it("有记录但没有 usage：hasAnyRecords 为 true，但 hasAnyTokens 为 false", () => {
    const trend = buildModelCostTrend(
      [
        input([record({ id: "u", kind: "user", timestamp: at(0) })])
      ],
      7,
      NOW
    );
    expect(trend.hasAnyRecords).toBe(true);
    expect(trend.hasAnyUsage).toBe(false);
    expect(trend.hasAnyTokens).toBe(false);
    expect(trend.hasAnyCost).toBe(false);
    expect(trend.models).toEqual([]);
  });

  it("usage 四类计数全为 0：算有 usage，但没有 token，不产生模型系列", () => {
    const trend = buildModelCostTrend(
      [input([record({ id: "a", timestamp: at(0), model: SONNET, usage: usage() })])],
      7,
      NOW
    );
    expect(trend.hasAnyRecords).toBe(true);
    expect(trend.hasAnyUsage).toBe(true);
    expect(trend.hasAnyTokens).toBe(false);
    expect(trend.models).toEqual([]);
    expect(trend.days[6]!.hasUsage).toBe(true);
  });

  it("窗口外记录、压缩摘要与 system 记录都不计入", () => {
    const trend = buildModelCostTrend(
      [
        input([
          // 窗口外（近 7 天 = 12/25..12/31；这条在 12/24）
          record({ id: "old", timestamp: at(-7), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) }),
          // 压缩摘要
          record({
            id: "compact",
            kind: "user",
            compactSummary: true,
            timestamp: at(0),
            model: SONNET,
            usage: usage({ inputTokens: 1_000_000 })
          }),
          // system
          record({ id: "sys", kind: "system", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) })
        ])
      ],
      7,
      NOW
    );
    expect(trend.hasAnyRecords).toBe(false);
    expect(trend.hasAnyTokens).toBe(false);
    expect(trend.totals.costUsd).toBe(0);
  });

  it("模型缺失按未知模型归类（未定价），不静默丢掉 token", () => {
    const trend = buildModelCostTrend(
      [input([record({ id: "m", timestamp: at(0), usage: usage({ inputTokens: 100 }) })])],
      7,
      NOW
    );
    expect(trend.models).toHaveLength(1);
    expect(trend.models[0]!.id).toBe("未知模型");
    expect(trend.models[0]!.unpriced).toBe(true);
    expect(trend.totals.unpricedTokens).toBe(100);
  });
});

describe("buildModelCostTrend 自定义价与边界", () => {
  it("自定义价填入后未定价模型转为已定价；清除后回到未定价", () => {
    const inputs = [
      input([record({ id: "u", timestamp: at(0), model: UNPRICED, usage: usage({ inputTokens: 1_000_000 }) })])
    ];
    const before = buildModelCostTrend(inputs, 7, NOW);
    expect(before.models[0]!.unpriced).toBe(true);
    expect(before.allUnpriced).toBe(true);

    setCustomPrice(UNPRICED, { input: 2, output: 0, cacheCreation: 0, cacheRead: 0 });
    const after = buildModelCostTrend(inputs, 7, NOW);
    expect(after.models[0]!.unpriced).toBe(false);
    expect(after.models[0]!.costUsd).toBe(2);
    expect(after.allUnpriced).toBe(false);
    expect(after.totals.unpricedTokens).toBe(0);
    expect(after.days[6]!.costUsd).toBe(2);
    expect(after.days[6]!.hasUnpriced).toBe(false);

    resetCustomPricingForTest();
    const restored = buildModelCostTrend(inputs, 7, NOW);
    expect(restored.models[0]!.unpriced).toBe(true);
    expect(restored.allUnpriced).toBe(true);
  });

  it("自定义价优先于内置快照族价", () => {
    setCustomPrice(SONNET, { input: 100, output: 0, cacheCreation: 0, cacheRead: 0 });
    const trend = buildModelCostTrend(
      [input([record({ id: "s", timestamp: at(0), model: SONNET, usage: usage({ inputTokens: 1_000_000 }) })])],
      7,
      NOW
    );
    expect(trend.totals.costUsd).toBe(100);
  });

  it("跨年窗口连续且归属正确：12/31 23:30 与 1/1 00:30 落在不同天", () => {
    const newYearNow = new Date(2027, 0, 2, 12, 0, 0).getTime();
    const trend = buildModelCostTrend(
      [
        input([
          record({
            id: "dec",
            timestamp: new Date(2026, 11, 31, 23, 30).getTime(),
            model: SONNET,
            usage: usage({ inputTokens: 1_000_000 })
          }),
          record({
            id: "jan",
            timestamp: new Date(2027, 0, 1, 0, 30).getTime(),
            model: OPUS,
            usage: usage({ inputTokens: 1_000_000 })
          })
        ])
      ],
      7,
      newYearNow
    );

    expect(trend.dayStarts).toHaveLength(7);
    expect(isoDayOf(trend.dayStarts[0]!)).toBe("2026-12-27");
    expect(isoDayOf(trend.dayStarts[4]!)).toBe("2026-12-31");
    expect(isoDayOf(trend.dayStarts[5]!)).toBe("2027-01-01");
    expect(isoDayOf(trend.dayStarts[6]!)).toBe("2027-01-02");
    expect(trend.days[4]!.costUsd).toBe(3);
    expect(trend.days[5]!.costUsd).toBe(15);
    expect(trend.days[6]!.costUsd).toBe(0);
  });

  it("30 天与 90 天窗口长度正确；days 小于 1 时钳成 1 天（只有今天）", () => {
    expect(buildModelCostTrend([], 30, NOW).dayStarts).toHaveLength(30);
    expect(buildModelCostTrend([], 90, NOW).dayStarts).toHaveLength(90);
    const single = buildModelCostTrend([], 0, NOW);
    expect(single.windowDays).toBe(1);
    expect(single.dayStarts).toEqual([dayStartOf(NOW)]);
  });

  it("同一天内不同时刻的 now 给出同一个窗口（本地日取整）", () => {
    const morning = new Date(2026, 11, 31, 0, 5, 0).getTime();
    const night = new Date(2026, 11, 31, 23, 55, 0).getTime();
    expect(buildModelCostTrend([], 7, morning).dayStarts).toEqual(
      buildModelCostTrend([], 7, night).dayStarts
    );
  });
});
