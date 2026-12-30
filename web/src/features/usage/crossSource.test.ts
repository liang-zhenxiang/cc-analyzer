import { afterEach, describe, expect, it } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import { dayStartOf, UNKNOWN_MODEL_LABEL } from "./usageAggregations";
import type { UsageSessionInput } from "./usageAggregations";
import {
  buildCrossSourceComparison,
  type CrossSourceSide
} from "./crossSource";
import { PRICING_AS_OF, estimateCost } from "./pricingSnapshot";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";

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
  source?: "claude" | "codex",
  projectPath?: string
): UsageSessionInput {
  const base = source ? { records, projectLabel, source } : { records, projectLabel };
  return projectPath ? { ...base, projectPath } : base;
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

describe("buildCrossSourceComparison projects（按项目对照，Issue #565）", () => {
  afterEach(() => {
    resetCustomPricingForTest();
  });

  it("groups tokens, sessions and costs by project identity (label fallback) and source", () => {
    const inputs: UsageSessionInput[] = [
      // 同一 projectLabel 同时出现在两侧。
      input(
        [record("a1", at(0), SONNET, usage({ inputTokens: 1_000 }))],
        "-work-a",
        "claude"
      ),
      input(
        [record("c1", at(0), CODEX, usage({ inputTokens: 500 }))],
        "-work-a",
        "codex"
      ),
      // 两个 Claude 会话，其中一个没有 usage：仍算会话。
      input(
        [record("b1", at(0), SONNET, usage({ inputTokens: 2_000 }))],
        "-work-b",
        "claude"
      ),
      input([record("b2", at(0), undefined)], "-work-b", "claude"),
      // 纯 Codex 项目。
      input(
        [record("c2", at(0), CODEX, usage({ inputTokens: 3_000 }))],
        "-work-c",
        "codex"
      )
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    // 无 projectPath 时回退到 trim 后的 projectLabel 作为内部分组键；
    // 显示名走 formatProjectPath（去掉前导 `-`）。
    expect(comparison.projects.map((row) => row.projectKey)).toEqual([
      "-work-c",
      "-work-b",
      "-work-a"
    ]);
    expect(comparison.projects.map((row) => row.projectLabel)).toEqual([
      "work-c",
      "work-b",
      "work-a"
    ]);

    const [c, b, a] = comparison.projects;
    expect(c.claude).toEqual({
      source: "claude",
      tokens: 0,
      sessions: 0,
      usd: 0,
      unpricedModels: []
    });
    expect(c.codex.tokens).toBe(3_000);
    expect(c.codex.sessions).toBe(1);
    expect(c.codex.usd).toBeNull();
    expect(c.codex.unpricedModels).toEqual([CODEX]);
    expect(c.totalTokens).toBe(3_000);

    expect(b.claude.tokens).toBe(2_000);
    expect(b.claude.sessions).toBe(2);
    expect(b.claude.unpricedModels).toEqual([]);
    const bCost = estimateCost(
      { input: 2_000, output: 0, cacheCreation: 0, cacheRead: 0 },
      SONNET
    );
    expect(b.claude.usd).toBeCloseTo("usd" in bCost ? bCost.usd : NaN, 10);
    expect(b.codex.tokens).toBe(0);
    expect(b.codex.sessions).toBe(0);
    expect(b.totalTokens).toBe(2_000);

    expect(a.claude.tokens).toBe(1_000);
    expect(a.claude.sessions).toBe(1);
    expect(a.claude.usd).not.toBeNull();
    expect(a.codex.tokens).toBe(500);
    expect(a.codex.sessions).toBe(1);
    expect(a.codex.usd).toBeNull();
    expect(a.totalTokens).toBe(1_500);

    // 成本永不合计：行上只有 totalTokens，没有 totalUsd。
    for (const row of comparison.projects) {
      expect(Object.keys(row).sort()).toEqual([
        "claude",
        "codex",
        "projectKey",
        "projectLabel",
        "totalTokens"
      ]);
      expect("totalUsd" in row).toBe(false);
    }
  });

  it("prices each project side from its own model buckets, with custom pricing first", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [
          record("a1", at(0), SONNET, usage({ inputTokens: 1_000_000 })),
          record("a2", at(0), "claude-future-9-2030", usage({ inputTokens: 1_000 }))
        ],
        "-work-a",
        "claude"
      ),
      input(
        [record("c1", at(0), CODEX, usage({ inputTokens: 500_000 }))],
        "-work-a",
        "codex"
      )
    ];
    const unpriced = buildCrossSourceComparison(inputs, 7, TODAY)!.projects[0];
    // Claude 侧一个未定价模型 → 整侧 null，但 Codex 侧不跟着变。
    expect(unpriced.claude.usd).toBeNull();
    expect(unpriced.claude.unpricedModels).toEqual(["claude-future-9-2030"]);
    expect(unpriced.claude.tokens).toBe(1_001_000);
    expect(unpriced.codex.usd).toBeNull();
    expect(unpriced.codex.unpricedModels).toEqual([CODEX]);

    // 自定义价优先：给 Codex 模型定价后，Codex 侧变成金额，Claude 侧仍为 null。
    setCustomPrice(CODEX, {
      input: 2,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const custom = buildCrossSourceComparison(inputs, 7, TODAY)!.projects[0];
    expect(custom.codex.usd).toBeCloseTo(1, 10);
    expect(custom.codex.unpricedModels).toEqual([]);
    expect(custom.claude.usd).toBeNull();
    expect(custom.claude.unpricedModels).toEqual(["claude-future-9-2030"]);
  });

  it("marks a side unpriced when any of its models is unpriced, without touching the other side", () => {
    const inputs: UsageSessionInput[] = [
      input(
        [record("a1", at(0), SONNET, usage({ inputTokens: 100 }))],
        "-work-a",
        "claude"
      ),
      input(
        [
          record("c1", at(0), CODEX, usage({ inputTokens: 200 })),
          record("c2", at(0), "gpt-5-mini", usage({ inputTokens: 300 }))
        ],
        "-work-a",
        "codex"
      )
    ];
    const row = buildCrossSourceComparison(inputs, 7, TODAY)!.projects[0];
    expect(row.claude.usd).not.toBeNull();
    expect(row.codex.usd).toBeNull();
    // 未定价模型按 token 降序（同模型构成排序口径）：gpt-5-mini 300 > gpt-5-codex 200。
    expect(row.codex.unpricedModels).toEqual(["gpt-5-mini", CODEX]);
    expect(row.codex.tokens).toBe(500);
  });

  it("filters project rows and sessions by the same window", () => {
    const inputs: UsageSessionInput[] = [
      // 窗外项目：整行不出现。
      input(
        [record("old1", at(-7), SONNET, usage({ inputTokens: 9_000_000 }))],
        "-work-old",
        "claude"
      ),
      // 同一项目里窗内 + 窗外记录：只算窗内。
      input(
        [
          record("old2", at(-7), SONNET, usage({ inputTokens: 8_000_000 })),
          record("in1", at(-6), SONNET, usage({ inputTokens: 1_000 }))
        ],
        "-work-mixed",
        "claude"
      ),
      // 只有窗外记录的会话不算会话。
      input(
        [record("old3", at(-30), SONNET, usage({ inputTokens: 7_000_000 }))],
        "-work-mixed",
        "claude"
      ),
      input(
        [record("c1", at(0), CODEX, usage({ inputTokens: 200 }))],
        "-work-codex",
        "codex"
      )
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.projects.map((row) => row.projectKey)).toEqual([
      "-work-mixed",
      "-work-codex"
    ]);
    expect(comparison.projects.map((row) => row.projectLabel)).toEqual([
      "work-mixed",
      "work-codex"
    ]);
    const mixed = comparison.projects[0];
    expect(mixed.claude.tokens).toBe(1_000);
    expect(mixed.claude.sessions).toBe(1);
    expect(mixed.totalTokens).toBe(1_000);
  });

  it("keeps an empty projectLabel as an unattributed bucket instead of dropping its tokens", () => {
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), SONNET, usage({ inputTokens: 500 }))], "", "claude"),
      input([record("a2", at(0), SONNET, usage({ inputTokens: 600 }))], "", "claude"),
      // 两侧合计同为 1,100：按 projectLabel 码元序，"" 排在 "-work-a" 之前。
      input([record("b1", at(0), SONNET, usage({ inputTokens: 1_000 }))], "-work-a", "claude"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 100 }))], "-work-a", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    // 空身份（projectPath 与 projectLabel 都空）归入 "" 桶，显示为「未归属项目」。
    expect(comparison.projects.map((row) => row.projectKey)).toEqual(["", "-work-a"]);
    expect(comparison.projects.map((row) => row.projectLabel)).toEqual([
      "未归属项目",
      "work-a"
    ]);
    const empty = comparison.projects[0];
    expect(empty.claude.tokens).toBe(1_100);
    expect(empty.claude.sessions).toBe(2);
    expect(empty.totalTokens).toBe(1_100);
    expect(comparison.projects[1].totalTokens).toBe(1_100);
  });

  it("drops projects whose only sessions carry no usage", () => {
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), undefined)], "-work-nousage", "claude"),
      input([record("c1", at(0), CODEX, usage({ inputTokens: 100 }))], "-work-codex", "codex")
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.projects.map((row) => row.projectKey)).toEqual(["-work-codex"]);
    expect(comparison.projects.map((row) => row.projectLabel)).toEqual(["work-codex"]);
  });

  it("merges the same physical project across sources by normalized projectPath", () => {
    const inputs: UsageSessionInput[] = [
      // Claude：编码目录名 + 真实 cwd。
      input(
        [record("a1", at(0), SONNET, usage({ inputTokens: 1_000 }))],
        "-repo-shared",
        "claude",
        "/repo/shared"
      ),
      input(
        [record("a2", at(-1), SONNET, usage({ inputTokens: 500 }))],
        "-repo-shared",
        "claude",
        "/repo/shared"
      ),
      // Codex：cwd 末段标签 + 同一真实 cwd。
      input(
        [record("c1", at(0), CODEX, usage({ inputTokens: 800 }))],
        "shared",
        "codex",
        "/repo/shared"
      )
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.projects).toHaveLength(1);
    const row = comparison.projects[0];
    expect(row.projectKey).toBe("/repo/shared");
    // 显示名取 basename，不是编码目录名 / 绝对路径。
    expect(row.projectLabel).toBe("shared");

    expect(row.claude.tokens).toBe(1_500);
    expect(row.claude.sessions).toBe(2);
    expect(row.claude.unpricedModels).toEqual([]);
    const claudeCost = estimateCost(
      { input: 1_500, output: 0, cacheCreation: 0, cacheRead: 0 },
      SONNET
    );
    expect(row.claude.usd).toBeCloseTo("usd" in claudeCost ? claudeCost.usd : NaN, 10);

    expect(row.codex.tokens).toBe(800);
    expect(row.codex.sessions).toBe(1);
    expect(row.codex.usd).toBeNull();
    expect(row.codex.unpricedModels).toEqual([CODEX]);

    expect(row.totalTokens).toBe(2_300);
    expect(row.claude.tokens + row.codex.tokens).toBe(
      comparison.claude.tokens + comparison.codex.tokens
    );
  });

  it("trims identity fields, falls back to label, and keeps distinct paths apart", () => {
    const inputs: UsageSessionInput[] = [
      // 同一 trim 后路径合并（前后空白不算身份差异）。
      input(
        [record("a1", at(0), SONNET, usage({ inputTokens: 400 }))],
        "-repo-trimmed",
        "claude",
        "  /repo/trimmed  "
      ),
      input(
        [record("c1", at(0), CODEX, usage({ inputTokens: 200 }))],
        "trimmed",
        "codex",
        "/repo/trimmed"
      ),
      // 没有 projectPath：回退到 trim 后的 label；纯空白 label 等同空。
      input(
        [record("a2", at(0), SONNET, usage({ inputTokens: 300 }))],
        "  -repo-label-only  ",
        "claude"
      ),
      input(
        [record("c2", at(0), CODEX, usage({ inputTokens: 100 }))],
        "   ",
        "codex",
        "   "
      ),
      // 同一 label 但不同真实路径：是两个项目，不合并。
      input(
        [record("a3", at(0), SONNET, usage({ inputTokens: 50 }))],
        "-repo-split",
        "claude",
        "/repo/split-a"
      ),
      input(
        [record("a4", at(0), SONNET, usage({ inputTokens: 60 }))],
        "-repo-split",
        "claude",
        "/repo/split-b"
      )
    ];
    const comparison = buildCrossSourceComparison(inputs, 7, TODAY)!;

    expect(comparison.projects.map((row) => row.projectKey)).toEqual([
      "/repo/trimmed",
      "-repo-label-only",
      "",
      "/repo/split-b",
      "/repo/split-a"
    ]);
    expect(comparison.projects.map((row) => row.projectLabel)).toEqual([
      "trimmed",
      "repo-label-only",
      "未归属项目",
      "split-b",
      "split-a"
    ]);

    const trimmed = comparison.projects[0];
    expect(trimmed.claude.tokens).toBe(400);
    expect(trimmed.codex.tokens).toBe(200);

    const unattributed = comparison.projects[2];
    expect(unattributed.codex.tokens).toBe(100);
    expect(unattributed.claude.tokens).toBe(0);
  });

  it("keeps the Claude-only window returning null (no projects leak out)", () => {
    const inputs: UsageSessionInput[] = [
      input([record("a1", at(0), SONNET, usage({ inputTokens: 1_000 }))], "-work-a", "claude")
    ];
    expect(buildCrossSourceComparison(inputs, 7, TODAY)).toBeNull();
  });
});
