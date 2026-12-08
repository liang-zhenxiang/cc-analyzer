import { describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { dayStartOf, UNKNOWN_MODEL_LABEL } from "./usageAggregations";
import type { UsageSessionInput } from "./usageAggregations";
import {
  buildCrossSourceComparison,
  type CrossSourceSide
} from "./crossSource";
import { PRICING_AS_OF, estimateCost } from "./pricingSnapshot";

/**
 * 跨来源对比（Issue #463）的口径单测。重点不是「算出了点什么」，而是：
 * - 纯 Claude 必须返回 null；
 * - 每侧 `tokens === Σdaily === Σmodels`（三个切面用同一份窗口过滤）；
 * - 成本不合计：任一侧有未定价模型时该侧金额为 null；
 * - 窗口裁剪：窗外记录不改变任何读数；
 * - 最大余数法：两侧百分比合计恒为 100。
 */

const NOW = new Date(2026, 0, 15, 18, 0).getTime();
const TODAY = dayStartOf(NOW);
const SONNET = "claude-sonnet-4-5-20250929";
const OPUS = "claude-opus-4-1-20250805";
const CODEX = "gpt-5-codex";

function at(dayOffset: number, hour = 12): number {
  return new Date(2026, 0, 15 + dayOffset, hour).getTime();
}

function usage(partial: SessionUsage): SessionUsage {
  return partial;
}

function record(
  id: string,
  timestamp: number,
  model: string | undefined,
  reading?: SessionUsage
): SessionRecord {
  return {
    id,
    fullId: id,
    kind: "assistant",
    timestamp,
    durationMs: 0,
    model,
    text: "",
    isError: false,
    raw: {},
    ...(reading ? { usage: reading } : {})
  };
}

function input(
  records: SessionRecord[],
  projectLabel: string,
  source?: "claude" | "codex"
): UsageSessionInput {
  return source ? { records, projectLabel, source } : { records, projectLabel };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function sumModels(side: CrossSourceSide): number {
  return sum(side.models.map((model) => model.tokens));
}

describe("buildCrossSourceComparison", () => {
  it("returns null for a Claude-only window (including omitted source)", () => {
    const claudeOnly: UsageSessionInput[] = [
      input([record("a1", at(0), SONNET, usage({ inputTokens: 1_000 }))], "-work-a"),
      input([record("a2", at(-1), OPUS, usage({ outputTokens: 500 }))], "-work-b", "claude")
    ];
    expect(buildCrossSourceComparison(claudeOnly, 7, TODAY)).toBeNull();
  });

  it("returns null when Codex sessions carry no usage", () => {
    const inputs: UsageSessionInput[] = [
      input([record("c1", at(0), CODEX)], "-work-codex", "codex")
    ];
    expect(buildCrossSourceComparison(inputs, 7, TODAY)).toBeNull();
  });

  it("keeps tokens === Σdaily === Σmodels on each side", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          record("a1", at(0), SONNET, usage({ inputTokens: 600_000, outputTokens: 200_000 })),
          record("a2", at(-2), OPUS, usage({ cacheCreationTokens: 0, cacheReadTokens: 200_000 }))
        ],
        "-work-a"
      ),
      input([record("c1", at(-1), CODEX, usage({ inputTokens: 250_000 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison).not.toBeNull();
    expect(comparison.hasClaude).toBe(true);
    expect(comparison.hasCodex).toBe(true);
    expect(comparison.days).toBe(7);
    expect(comparison.dayStarts).toHaveLength(7);
    expect(comparison.claude.daily).toHaveLength(7);
    expect(comparison.codex.daily).toHaveLength(7);

    for (const side of [comparison.claude, comparison.codex]) {
      expect(side.tokens).toBe(sum(side.daily));
      expect(side.tokens).toBe(sumModels(side));
    }
    expect(comparison.claude.tokens).toBe(1_000_000);
    expect(comparison.codex.tokens).toBe(250_000);
  });

  it("uses the largest-remainder method so the two shares sum to 100", () => {
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), SONNET, usage({ inputTokens: 1_000 }))], "-work-a"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 500 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.percent + comparison.codex.percent).toBe(100);
    expect(comparison.claude.percent).toBe(67);
    expect(comparison.codex.percent).toBe(33);
    expect(comparison.claude.share + comparison.codex.share).toBeCloseTo(1, 10);
  });

  it("prices each side independently and returns null when any model is unpriced", () => {
    const claudeTotals = { input: 1_000_000, output: 0, cacheCreation: 0, cacheRead: 0 };
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), SONNET, usage({ inputTokens: 1_000_000 }))], "-work-a"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 500_000 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    const claudeCost = estimateCost(claudeTotals, SONNET);
    expect("usd" in claudeCost).toBe(true);
    expect(comparison.claude.usd).toBeCloseTo("usd" in claudeCost ? claudeCost.usd : NaN, 10);
    expect(comparison.claude.unpricedModels).toEqual([]);

    // Codex 不在 Claude 的价目表里：整侧 null，绝不套最相近的族价。
    expect(comparison.codex.usd).toBeNull();
    expect(comparison.codex.unpricedModels).toEqual([CODEX]);
    expect(comparison.codex.models[0].priced).toBe(false);
  });

  it("treats a side with one unpriced model as unpriced even when the rest are priced", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          record("a1", at(0), SONNET, usage({ inputTokens: 1_000_000 })),
          record("a2", at(0), "claude-future-9-2030", usage({ inputTokens: 1_000 }))
        ],
        "-work-a"
      ),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 500 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.usd).toBeNull();
    expect(comparison.claude.unpricedModels).toEqual(["claude-future-9-2030"]);
    // 未定价模型仍计入 token 总量（只影响金额，不影响量）。
    expect(comparison.claude.tokens).toBe(1_001_000);
  });

  it("filters every slice by the same window", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          // 窗外：7 天窗口的首日是 1/9，这条落在 1/8。
          record("old", at(-7), SONNET, usage({ inputTokens: 9_000_000 })),
          record("in", at(-6), SONNET, usage({ inputTokens: 1_000 }))
        ],
        "-work-a"
      ),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 200 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.tokens).toBe(1_000);
    expect(comparison.claude.sessions).toBe(1);
    expect(sum(comparison.claude.daily)).toBe(1_000);
    expect(sumModels(comparison.claude)).toBe(1_000);
  });

  it("does not count a session that only has out-of-window records", () => {
    const inputs: UsageSessionInput[] = [
      input([record("old", at(-30), SONNET, usage({ inputTokens: 5_000_000 }))], "-work-old"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 200 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.sessions).toBe(0);
    expect(comparison.claude.projects).toBe(0);
    expect(comparison.hasClaude).toBe(false);
  });

  it("counts sessions with records but no usage, and only non-empty projects", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          record("a1", at(0), SONNET, usage({ inputTokens: 1_000 })),
          record("a2", at(0), undefined)
        ],
        "-work-a"
      ),
      // 无 usage 的会话仍算会话；空项目标签不冒充一个项目。
      input([record("a3", at(0), undefined)], ""),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 500 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.sessions).toBe(2);
    expect(comparison.claude.projects).toBe(1);
    // 同一项目可以同时出现在两侧，所以项目数各自计数、不可相加。
    expect(comparison.codex.projects).toBe(1);
  });

  it("computes cache hit rate from each source's own counters", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          record(
            "a1",
            at(0),
            SONNET,
            usage({ inputTokens: 50, cacheCreationTokens: 50, cacheReadTokens: 100 })
          )
        ],
        "-work-a"
      ),
      // Codex 这条只有 output：没有输入 / 缓存写入 / 读缓存，分母为 0。
      input([record("c1", at(0), CODEX, usage({ outputTokens: 500 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.cacheHitRate).toBeCloseTo(0.5, 10);
    expect(comparison.codex.cacheHitRate).toBeNull();
  });

  it("falls back to UNKNOWN_MODEL_LABEL for records without a model", () => {
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), undefined, usage({ inputTokens: 1_000 }))], "-work-a"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 500 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.claude.models[0].id).toBe(UNKNOWN_MODEL_LABEL);
    expect(comparison.claude.unpricedModels).toEqual([UNKNOWN_MODEL_LABEL]);
    expect(comparison.claude.usd).toBeNull();
  });

  it("normalizes days and zero-fills the daily series", () => {
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), SONNET, usage({ inputTokens: 1_000 }))], "-work-a"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 500 }))], "-work-codex", "codex")
    ];

    const zero = buildCrossSourceComparison(inputs, 0, TODAY)!;
    expect(zero.days).toBe(1);
    expect(zero.dayStarts).toHaveLength(1);
    expect(zero.claude.daily).toHaveLength(1);

    const fractional = buildCrossSourceComparison(inputs, 3.9, TODAY)!;
    expect(fractional.days).toBe(3);
    expect(fractional.dayStarts).toHaveLength(3);
    // 今天之外没有记录的两天是 0，不是缺失。
    expect(fractional.claude.daily.slice(0, 2)).toEqual([0, 0]);
  });

  it("models shares are within their own source", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          record("a1", at(0), SONNET, usage({ inputTokens: 750 })),
          record("a2", at(0), OPUS, usage({ inputTokens: 250 }))
        ],
        "-work-a"
      ),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 10_000 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    // 模型份额的分母是该侧总量（750/1000、250/1000），不是两侧合计。
    expect(comparison.claude.models.map((model) => model.id)).toEqual([SONNET, OPUS]);
    expect(comparison.claude.models[0].share).toBeCloseTo(0.75, 10);
    expect(comparison.claude.models[1].share).toBeCloseTo(0.25, 10);
    expect(comparison.codex.models[0].share).toBeCloseTo(1, 10);
  });

  it("keeps the pricing snapshot date importable for the footnote", () => {
    // 脚注要写快照日期；这里只钉住常量存在且形状正确，防止它被误改成
    // 另一个格式后在面板里渲染出 `undefined`。
    expect(PRICING_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
