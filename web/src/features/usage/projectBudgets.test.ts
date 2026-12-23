import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionRecord, SessionUsage } from "../sessions/types";
import type { UsageSessionInput } from "./usageAggregations";
import {
  LEGACY_PROJECT_BUDGETS_STORAGE_KEY,
  PROJECT_BUDGETS_STORAGE_KEY,
  __reloadProjectBudgetsForTest,
  __setProjectBudgetsForTest,
  budgetAmountsText,
  budgetAriaText,
  budgetCompactText,
  budgetHeatmapMark,
  budgetOverText,
  budgetPercentLabel,
  buildProjectBudgetHistory,
  buildProjectBudgetStatus,
  clearProjectBudget,
  effectiveBudgetFor,
  getProjectBudgets,
  isBudgetFullyUnpriced,
  loadProjectBudgets,
  monthKeyOf,
  parseProjectBudgetInput,
  resetProjectBudgetsForTest,
  sanitizeProjectBudgets,
  setProjectBudget,
  subscribeProjectBudgets,
  useProjectBudgets
} from "./projectBudgets";
import { resetCustomPricingForTest, setCustomPrice } from "./customPricing";

const NOW = new Date(2026, 2, 15, 12, 0, 0).getTime();
const MONTH_START = new Date(2026, 2, 1, 0, 0, 0).getTime();
const MONTH_END = new Date(2026, 3, 1, 0, 0, 0).getTime();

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

function inputOf(
  label: string,
  records: SessionRecord[],
  overrides: Partial<UsageSessionInput> = {}
): UsageSessionInput {
  return { projectLabel: label, records, ...overrides };
}

beforeEach(() => {
  localStorage.clear();
  resetProjectBudgetsForTest();
  resetCustomPricingForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  resetProjectBudgetsForTest();
  resetCustomPricingForTest();
});

describe("projectBudgets · 自然月与逐模型计价", () => {
  it("自然月边界：月初 00:00 含、月末不含、跨月记录不算", () => {
    const inputs = [
      inputOf("-repo-alpha", [
        recordOf("prev", MONTH_START - 1, { usage: usageOf(1_000_000) }),
        recordOf("start", MONTH_START, { usage: usageOf(1_000_000) }),
        recordOf("end-minus", MONTH_END - 1, { usage: usageOf(1_000_000) }),
        recordOf("end", MONTH_END, { usage: usageOf(1_000_000) }),
        recordOf("prev-month", new Date(2026, 1, 28, 12).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("next-month", new Date(2026, 3, 2, 12).getTime(), {
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const [status] = buildProjectBudgetStatus(inputs, { "-repo-alpha": 10 }, NOW);
    expect(status).toBeDefined();
    expect(status!.monthStart).toBe(MONTH_START);
    expect(status!.monthEnd).toBe(MONTH_END);
    // 只有 start 与 end-minus 两条落在 [月初, 下月初) 内：2 × $3 = $6。
    expect(status!.spentUsd).toBeCloseTo(6, 10);
  });

  it("跨年：12 月的下月边界是次年 1 月 1 日 00:00", () => {
    const now = new Date(2026, 11, 20, 12).getTime();
    const decStart = new Date(2026, 11, 1).getTime();
    const janStart = new Date(2027, 0, 1).getTime();
    const [status] = buildProjectBudgetStatus(
      [
        inputOf("-repo-dec", [
          recordOf("dec", decStart, { usage: usageOf(1_000_000) }),
          recordOf("jan", janStart, { usage: usageOf(1_000_000) })
        ])
      ],
      { "-repo-dec": 10 },
      now
    );
    expect(status!.monthStart).toBe(decStart);
    expect(status!.monthEnd).toBe(janStart);
    expect(status!.spentUsd).toBeCloseTo(3, 10);
  });

  it("逐模型计价：sonnet input 1M($3) + opus output 1M($75) = $78，不用月合计乘均价", () => {
    const inputs = [
      inputOf("-repo-mix", [
        recordOf("s", MONTH_START + 1_000, {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000)
        }),
        recordOf("o", MONTH_START + 2_000, {
          model: "claude-opus-4-1-20250805",
          usage: usageOf(0, 1_000_000)
        })
      ])
    ];
    const [status] = buildProjectBudgetStatus(inputs, { "-repo-mix": 100 }, NOW);
    expect(status!.spentUsd).toBeCloseTo(78, 10);
    expect(status!.ratio).toBeCloseTo(0.78, 10);
    expect(status!.over).toBe(false);
  });

  it("自定义价优先于内置快照，并在同一个月内即时生效", () => {
    setCustomPrice("deepseek-chat", {
      input: 1,
      output: 2,
      cacheCreation: 3,
      cacheRead: 0.5
    });
    setCustomPrice("claude-sonnet-4-5-20250929", {
      input: 100,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const inputs = [
      inputOf("-repo-custom", [
        recordOf("d", MONTH_START + 1_000, {
          model: "deepseek-chat",
          usage: usageOf(1_000_000)
        }),
        recordOf("s", MONTH_START + 2_000, {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const [status] = buildProjectBudgetStatus(inputs, { "-repo-custom": 200 }, NOW);
    expect(status!.spentUsd).toBeCloseTo(101, 10);
    expect(status!.hasUnknownCost).toBe(false);
    expect(status!.unknownTokens).toBe(0);
  });

  it("未定价模型：已定价部分照常累计，并标记 unknownTokens 与 hasUnknownCost", () => {
    const inputs = [
      inputOf("-repo-mixed", [
        recordOf("known", MONTH_START + 1_000, {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000)
        }),
        recordOf("unknown", MONTH_START + 2_000, {
          model: "gpt-5",
          usage: usageOf(500_000)
        })
      ])
    ];
    const [status] = buildProjectBudgetStatus(inputs, { "-repo-mixed": 10 }, NOW);
    expect(status!.spentUsd).toBeCloseTo(3, 10);
    expect(status!.hasUnknownCost).toBe(true);
    expect(status!.unknownTokens).toBe(500_000);
    expect(status!.over).toBe(false);
    expect(isBudgetFullyUnpriced(status!)).toBe(false);
    expect(budgetAriaText(status!)).toContain("仅计已定价部分");
  });

  it("全部未定价：spentUsd 为 0、hasUnknownCost 为 true，不当作 0% 进度", () => {
    const inputs = [
      inputOf("-repo-unknown", [
        recordOf("u", MONTH_START + 1_000, { model: "gpt-5", usage: usageOf(1_000_000) })
      ])
    ];
    const [status] = buildProjectBudgetStatus(inputs, { "-repo-unknown": 10 }, NOW);
    expect(status!.spentUsd).toBe(0);
    expect(status!.hasUnknownCost).toBe(true);
    expect(status!.unknownTokens).toBe(1_000_000);
    expect(status!.ratio).toBe(0);
    expect(isBudgetFullyUnpriced(status!)).toBe(true);
    expect(budgetAmountsText(status!)).toBe("未定价 / $10.00");
    expect(budgetAmountsText(status!)).not.toContain("$0.00");
    expect(budgetAriaText(status!)).toBe("本月预算 $10.00，未定价，无法计算进度");
    expect(budgetCompactText(status!)).toBe("本月预算 $10.00 · 未定价");
    expect(budgetHeatmapMark(status!)).toBe("预算 未定价");
  });

  it("超预算与未超：over 只在 spent > budget 时为真，remaining 可为负", () => {
    const inputs = [
      inputOf("-repo-over", [
        recordOf("r", MONTH_START + 1_000, { usage: usageOf(1_000_000) })
      ])
    ];
    const [under] = buildProjectBudgetStatus(inputs, { "-repo-over": 3.01 }, NOW);
    expect(under!.spentUsd).toBeCloseTo(3, 10);
    expect(under!.over).toBe(false);
    expect(under!.remainingUsd).toBeCloseTo(0.01, 10);
    expect(under!.ratio).toBeCloseTo(3 / 3.01, 10);
    expect(budgetPercentLabel(under!)).toBe("100%");

    const [exact] = buildProjectBudgetStatus(inputs, { "-repo-over": 3 }, NOW);
    expect(exact!.over).toBe(false);
    expect(exact!.remainingUsd).toBeCloseTo(0, 10);

    const [over] = buildProjectBudgetStatus(inputs, { "-repo-over": 2 }, NOW);
    expect(over!.spentUsd).toBeCloseTo(3, 10);
    expect(over!.over).toBe(true);
    expect(over!.ratio).toBeCloseTo(1.5, 10);
    expect(over!.remainingUsd).toBeCloseTo(-1, 10);
    expect(budgetPercentLabel(over!)).toBe("150%");
    expect(budgetOverText(over!)).toBe("超预算 · 超出 $1.00");
    expect(budgetCompactText(over!)).toBe("超预算 · 超出 $1.00");
    expect(budgetHeatmapMark(over!)).toBe("超预算");
    expect(budgetAriaText(over!)).toContain("超预算，超出 $1.00");
  });

  it("没有预算的项目不进结果；空输入与空预算都有确定结果", () => {
    const inputs = [
      inputOf("-repo-a", [recordOf("a", MONTH_START + 1_000, { usage: usageOf(1_000_000) })]),
      inputOf("-repo-b", [recordOf("b", MONTH_START + 1_000, { usage: usageOf(1_000_000) })])
    ];
    const statuses = buildProjectBudgetStatus(inputs, { "-repo-a": 10 }, NOW);
    expect(statuses.map((status) => status.projectLabel)).toEqual(["-repo-a"]);

    expect(buildProjectBudgetStatus(inputs, {}, NOW)).toEqual([]);
    expect(buildProjectBudgetStatus([], { "-repo-a": 10 }, NOW)).toEqual([
      {
        projectLabel: "-repo-a",
        budgetUsd: 10,
        spentUsd: 0,
        hasUnknownCost: false,
        unknownTokens: 0,
        ratio: 0,
        over: false,
        remainingUsd: 10,
        monthStart: MONTH_START,
        monthEnd: MONTH_END
      }
    ]);
  });

  it("项目来源只认 input.projectLabel：Codex 来源的项目同样计费，sourceTotals 不参与", () => {
    const inputs = [
      inputOf(
        "-repo-codex",
        [recordOf("c", MONTH_START + 1_000, { usage: usageOf(1_000_000) })],
        { source: "codex" }
      )
    ];
    const [status] = buildProjectBudgetStatus(inputs, { "-repo-codex": 10 }, NOW);
    expect(status!.spentUsd).toBeCloseTo(3, 10);
  });

  it("也接受 v2 / 旧版 ProjectBudgetsState 形状，且忽略非法预算条目", () => {
    const inputs = [
      inputOf("-repo-a", [recordOf("a", MONTH_START + 1_000, { usage: usageOf(1_000_000) })])
    ];
    const [fromV2] = buildProjectBudgetStatus(
      inputs,
      {
        version: 2,
        defaults: { "-repo-a": 10, "-repo-bad": 0, "-repo-nan": Number.NaN },
        months: {}
      },
      NOW
    );
    expect(fromV2!.projectLabel).toBe("-repo-a");
    expect(fromV2!.budgetUsd).toBe(10);

    const [fromLegacy] = buildProjectBudgetStatus(
      inputs,
      { budgets: { "-repo-a": 10, "-repo-bad": 0 } },
      NOW
    );
    expect(fromLegacy!.projectLabel).toBe("-repo-a");
    expect(
      buildProjectBudgetStatus(inputs, { budgets: { "-repo-a": -1 } }, NOW)
    ).toEqual([]);
  });
});

describe("projectBudgets · 存储 v2、校验与旧数据迁移", () => {
  it("校验 v2：defaults 只保留有限正数、trim label；months 只保留合法月份键与正数 / null 墓碑", () => {
    const state = sanitizeProjectBudgets({
      version: 2,
      defaults: {
        " -repo-a ": 12.5,
        "-repo-b": 1,
        zero: 0,
        negative: -5,
        nan: Number.NaN,
        infinite: Number.POSITIVE_INFINITY,
        string: "10",
        nullish: null,
        "   ": 10
      },
      months: {
        "2026-01": {
          " -repo-a ": 20,
          "-repo-b": null,
          bad: 0,
          nan: Number.NaN,
          "  ": 5,
          string: "3"
        },
        "2026-13": { "-repo-bad": 5 },
        "2026-00": { "-repo-bad": 5 },
        "2026-1": { "-repo-bad": 5 },
        " 2026-02": { "-repo-bad": 5 },
        "2026-03": "not-an-object",
        "2026-04": { onlyBad: -1 }
      }
    });
    expect(Object.keys(state.defaults).sort()).toEqual(["-repo-a", "-repo-b"]);
    expect(state.defaults["-repo-a"]).toBe(12.5);
    expect(state.defaults["-repo-b"]).toBe(1);
    expect(Object.keys(state.months)).toEqual(["2026-01"]);
    expect(Object.getPrototypeOf(state.defaults)).toBeNull();
    expect(Object.getPrototypeOf(state.months)).toBeNull();
    expect(Object.getPrototypeOf(state.months["2026-01"])).toBeNull();
    expect(state.months["2026-01"]).toMatchObject({ "-repo-a": 20, "-repo-b": null });
    expect(state.months["2026-01"].bad).toBeUndefined();
    expect(state.months["2026-01"].nan).toBeUndefined();
    expect(state.months["2026-01"].string).toBeUndefined();
  });

  it("旧版 { budgets } 形状仍可校验成 defaults（测试钩子兼容）", () => {
    const state = sanitizeProjectBudgets({
      budgets: { " -repo-a ": 12.5, "-repo-b": 1, zero: 0, negative: -5 }
    });
    expect(state.version).toBe(2);
    expect(Object.keys(state.defaults).sort()).toEqual(["-repo-a", "-repo-b"]);
    expect(state.months).toEqual({});
  });

  it("坏 JSON / 非对象 / 缺字段都回退为空；v2 键坏掉时回退旧键", () => {
    expect(loadProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
    expect(loadProjectBudgets({ getItem: () => null })).toEqual({
      version: 2,
      defaults: {},
      months: {}
    });
    expect(loadProjectBudgets({ getItem: () => "{bad" })).toEqual({
      version: 2,
      defaults: {},
      months: {}
    });

    localStorage.setItem(PROJECT_BUDGETS_STORAGE_KEY, "{not json");
    expect(loadProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
    localStorage.setItem(PROJECT_BUDGETS_STORAGE_KEY, JSON.stringify(["x"]));
    expect(loadProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
    localStorage.setItem(PROJECT_BUDGETS_STORAGE_KEY, JSON.stringify({ version: 1 }));
    expect(loadProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });

    // v2 坏掉、v1 有数据 → 回退迁移旧数据。
    localStorage.setItem(
      LEGACY_PROJECT_BUDGETS_STORAGE_KEY,
      JSON.stringify({ budgets: { "-repo-a": 10 } })
    );
    localStorage.setItem(PROJECT_BUDGETS_STORAGE_KEY, "{broken");
    const migrated = loadProjectBudgets();
    expect(migrated.defaults["-repo-a"]).toBe(10);
    expect(migrated.months).toEqual({});
  });

  it("旧版 v1 迁移：没有 v2 时旧 budgets 成为 defaults，旧键保持只读不删除", () => {
    const legacyRaw = JSON.stringify({
      budgets: { "-repo-a": 10, " -repo-b ": 5, bad: -1 }
    });
    localStorage.setItem(LEGACY_PROJECT_BUDGETS_STORAGE_KEY, legacyRaw);

    const state = loadProjectBudgets();
    expect(state.version).toBe(2);
    expect(state.defaults).toEqual({ "-repo-a": 10, "-repo-b": 5 });
    expect(state.months).toEqual({});
    // 旧数据对所有无覆盖月份生效。
    expect(effectiveBudgetFor(state, "-repo-a", "2026-03")).toBe(10);
    expect(effectiveBudgetFor(state, "-repo-a", "2020-01")).toBe(10);
    // 旧键原样保留，不写 v2（读取无副作用）。
    expect(localStorage.getItem(LEGACY_PROJECT_BUDGETS_STORAGE_KEY)).toBe(legacyRaw);
    expect(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY)).toBeNull();
  });

  it("v2 优先于 v1；v2 的空状态不会回退到 v1", () => {
    localStorage.setItem(
      LEGACY_PROJECT_BUDGETS_STORAGE_KEY,
      JSON.stringify({ budgets: { "-repo-old": 99 } })
    );
    localStorage.setItem(
      PROJECT_BUDGETS_STORAGE_KEY,
      JSON.stringify({
        version: 2,
        defaults: { "-repo-new": 5 },
        months: { "2026-03": { "-repo-new": null } }
      })
    );
    const state = loadProjectBudgets();
    expect(state.defaults["-repo-new"]).toBe(5);
    expect(state.defaults["-repo-old"]).toBeUndefined();
    expect(state.months["2026-03"]["-repo-new"]).toBeNull();

    // 用户清空 v2 后不应把旧 v1 复活。
    localStorage.setItem(
      PROJECT_BUDGETS_STORAGE_KEY,
      JSON.stringify({ version: 2, defaults: {}, months: {} })
    );
    expect(loadProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
  });

  it("null 原型防 __proto__ 污染（defaults 与 months 内层）", () => {
    const raw = JSON.parse(
      '{"version":2,"defaults":{"__proto__":5,"-repo-a":10},"months":{"2026-01":{"__proto__":7,"-repo-b":null}}}'
    ) as unknown;
    const state = sanitizeProjectBudgets(raw);
    expect(Object.getPrototypeOf(state.defaults)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(state.defaults, "__proto__")).toBe(true);
    expect(state.defaults["__proto__"]).toBe(5);
    expect(state.defaults["-repo-a"]).toBe(10);
    expect(Object.getPrototypeOf(state.months["2026-01"])).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(state.months["2026-01"], "__proto__")).toBe(true);
    expect(state.months["2026-01"]["__proto__"]).toBe(7);
    expect(state.months["2026-01"]["-repo-b"]).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("set 写入当月 months，不修改 defaults、不追溯过去月份", () => {
    localStorage.setItem(
      LEGACY_PROJECT_BUDGETS_STORAGE_KEY,
      JSON.stringify({ budgets: { "-repo-a": 10 } })
    );
    __reloadProjectBudgetsForTest();
    expect(getProjectBudgets().defaults["-repo-a"]).toBe(10);

    expect(setProjectBudget(" -repo-a ", 20, NOW)).toBe(true);
    const state = getProjectBudgets();
    expect(state.defaults["-repo-a"]).toBe(10);
    expect(state.months["2026-03"]).toMatchObject({ "-repo-a": 20 });
    expect(effectiveBudgetFor(state, "-repo-a", "2026-02")).toBe(10);
    expect(effectiveBudgetFor(state, "-repo-a", "2026-03")).toBe(20);
    expect(effectiveBudgetFor(state, "-repo-a", "2026-04")).toBe(20);
    expect(
      JSON.parse(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY) ?? "{}")
    ).toMatchObject({
      version: 2,
      defaults: { "-repo-a": 10 },
      months: { "2026-03": { "-repo-a": 20 } }
    });
    // 旧键仍保留。
    expect(localStorage.getItem(LEGACY_PROJECT_BUDGETS_STORAGE_KEY)).toContain(
      '"budgets"'
    );
  });

  it("clear 写当月 null 墓碑；过去月份历史不变；本来无预算时保持引用相等", () => {
    setProjectBudget("-repo-a", 10, new Date(2026, 0, 10).getTime());
    setProjectBudget("-repo-b", 5, NOW);
    const beforeClear = getProjectBudgets();
    const cleared = clearProjectBudget("-repo-a", NOW);
    expect(cleared).not.toBe(beforeClear);
    expect(cleared.months["2026-03"]).toMatchObject({ "-repo-a": null, "-repo-b": 5 });
    expect(effectiveBudgetFor(cleared, "-repo-a", "2026-01")).toBe(10);
    expect(effectiveBudgetFor(cleared, "-repo-a", "2026-02")).toBe(10);
    expect(effectiveBudgetFor(cleared, "-repo-a", "2026-03")).toBeNull();
    expect(effectiveBudgetFor(cleared, "-repo-a", "2026-04")).toBeNull();

    // 已经无预算：空操作，引用相等。
    const again = clearProjectBudget("-repo-a", NOW);
    expect(again).toBe(cleared);
    expect(clearProjectBudget("not-there", NOW)).toBe(cleared);
    expect(clearProjectBudget("   ", NOW)).toBe(cleared);
  });

  it("非法 label 或金额不改变状态", () => {
    expect(setProjectBudget("   ", 10, NOW)).toBe(false);
    expect(setProjectBudget("-repo-a", 0, NOW)).toBe(false);
    expect(setProjectBudget("-repo-a", -1, NOW)).toBe(false);
    expect(setProjectBudget("-repo-a", Number.NaN, NOW)).toBe(false);
    expect(setProjectBudget("-repo-a", Number.POSITIVE_INFINITY, NOW)).toBe(false);
    expect(getProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
  });

  it("订阅在保存 / 清除 / 重置时通知，退订后不再收到", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeProjectBudgets(listener);
    setProjectBudget("-repo-a", 10, NOW);
    expect(listener).toHaveBeenCalledTimes(1);
    clearProjectBudget("-repo-a", NOW);
    expect(listener).toHaveBeenCalledTimes(2);
    // 已经无预算的清除是空操作，不再通知。
    clearProjectBudget("-repo-a", NOW);
    expect(listener).toHaveBeenCalledTimes(2);
    resetProjectBudgetsForTest();
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    setProjectBudget("-repo-b", 5, NOW);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("reset 清空内存与存储；坏存储重读后回退为空", () => {
    setProjectBudget("-repo-a", 10, NOW);
    resetProjectBudgetsForTest();
    expect(getProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
    expect(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY)).toBeNull();

    localStorage.setItem(PROJECT_BUDGETS_STORAGE_KEY, "broken");
    __reloadProjectBudgetsForTest();
    expect(getProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
  });

  it("__setProjectBudgetsForTest 只写内存并照样校验", () => {
    __setProjectBudgetsForTest({
      version: 2,
      defaults: { "-repo-a": 10, bad: -1 },
      months: { "2026-03": { "-repo-a": null }, "bad-key": { x: 1 } }
    });
    const state = getProjectBudgets();
    expect(state.defaults["-repo-a"]).toBe(10);
    expect(state.defaults.bad).toBeUndefined();
    expect(state.months["2026-03"]["-repo-a"]).toBeNull();
    expect(state.months["bad-key"]).toBeUndefined();
    expect(localStorage.getItem(PROJECT_BUDGETS_STORAGE_KEY)).toBeNull();
  });

  it("没有 localStorage 时退化为空且不抛错，内存保存仍生效", () => {
    vi.stubGlobal("localStorage", undefined);
    resetProjectBudgetsForTest();
    expect(() => getProjectBudgets()).not.toThrow();
    expect(getProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
    expect(loadProjectBudgets()).toEqual({ version: 2, defaults: {}, months: {} });
    expect(setProjectBudget("-repo-a", 10, NOW)).toBe(true);
    expect(effectiveBudgetFor(getProjectBudgets(), "-repo-a", "2026-03")).toBe(10);
  });

  it("parseProjectBudgetInput：正数、最多两位小数、错误就地可读", () => {
    expect(parseProjectBudgetInput("10")).toEqual({ ok: true, usd: 10 });
    expect(parseProjectBudgetInput(" 12.50 ")).toEqual({ ok: true, usd: 12.5 });
    expect(parseProjectBudgetInput("$1,000.25")).toEqual({ ok: true, usd: 1000.25 });
    for (const bad of ["", "   ", "0", "0.00", "-5", "abc"]) {
      const parsed = parseProjectBudgetInput(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(/大于 0|数字/);
    }
    const tooPrecise = parseProjectBudgetInput("12.345");
    expect(tooPrecise).toEqual({ ok: false, error: "最多保留两位小数" });
  });

  it("useProjectBudgets 指向同一份模块级状态", () => {
    // 模块级订阅入口在客户端渲染时与 getProjectBudgets 是同一份状态；
    // hook 本身由组件测试覆盖，这里确认订阅通道对实时变化可见。
    const seen: number[] = [];
    const unsubscribe = subscribeProjectBudgets(() => {
      seen.push(effectiveBudgetFor(getProjectBudgets(), "-repo-a", "2026-03") ?? 0);
    });
    setProjectBudget("-repo-a", 7, NOW);
    unsubscribe();
    expect(seen).toEqual([7]);
    expect(typeof useProjectBudgets).toBe("function");
  });
});

describe("projectBudgets · 生效规则（结转 / 覆盖 / 墓碑）", () => {
  it("预算从设定月起生效并结转到以后月份；过去月份保留当时预算", () => {
    const state = sanitizeProjectBudgets({
      version: 2,
      defaults: { p: 10 },
      months: {
        "2026-01": { p: 5 },
        "2026-03": { p: 20 }
      }
    });
    expect(effectiveBudgetFor(state, "p", "2025-12")).toBe(10);
    expect(effectiveBudgetFor(state, "p", "2026-01")).toBe(5);
    expect(effectiveBudgetFor(state, "p", "2026-02")).toBe(5);
    expect(effectiveBudgetFor(state, "p", "2026-03")).toBe(20);
    expect(effectiveBudgetFor(state, "p", "2026-04")).toBe(20);
    expect(effectiveBudgetFor(state, "unknown", "2026-03")).toBeNull();
  });

  it("null 墓碑从当月起清除并向后结转，但过去月份仍保留当时预算", () => {
    const state = sanitizeProjectBudgets({
      version: 2,
      defaults: { p: 10, q: 8 },
      months: {
        "2026-02": { p: 4 },
        "2026-03": { p: null, q: null }
      }
    });
    expect(effectiveBudgetFor(state, "p", "2026-01")).toBe(10);
    expect(effectiveBudgetFor(state, "p", "2026-02")).toBe(4);
    expect(effectiveBudgetFor(state, "p", "2026-03")).toBeNull();
    expect(effectiveBudgetFor(state, "p", "2026-12")).toBeNull();
    expect(effectiveBudgetFor(state, "q", "2026-02")).toBe(8);
    expect(effectiveBudgetFor(state, "q", "2026-03")).toBeNull();
    // 清除后再次设定：从新设定月起恢复。
    const restored = sanitizeProjectBudgets({
      ...state,
      months: { ...state.months, "2026-04": { p: 6 } }
    });
    expect(effectiveBudgetFor(restored, "p", "2026-03")).toBeNull();
    expect(effectiveBudgetFor(restored, "p", "2026-04")).toBe(6);
  });

  it("本月状态取 now 所在月的生效预算；无生效预算的项目不进结果", () => {
    const inputs = [
      inputOf("p", [
        recordOf("feb", new Date(2026, 1, 10, 12).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("mar", MONTH_START + 1_000, { usage: usageOf(1_000_000) })
      ])
    ];
    const state = {
      version: 2 as const,
      defaults: {},
      months: {
        "2026-02": { p: 5 },
        "2026-03": { p: 2 }
      }
    };
    expect(
      buildProjectBudgetStatus(inputs, state, new Date(2026, 2, 10).getTime())[0]!.budgetUsd
    ).toBe(2);
    expect(
      buildProjectBudgetStatus(inputs, state, new Date(2026, 1, 10).getTime())[0]!.budgetUsd
    ).toBe(5);
    expect(
      buildProjectBudgetStatus(inputs, state, new Date(2026, 0, 10).getTime())
    ).toEqual([]);
    expect(
      buildProjectBudgetStatus(
        inputs,
        { version: 2, defaults: {}, months: { "2026-03": { p: null } } },
        NOW
      )
    ).toEqual([]);
  });
});

describe("projectBudgets · 按月历史（Issue #531）", () => {
  it("返回最近 6 个本地自然月（含当月、最近月份在前），预算随时间变化", () => {
    const inputs = [
      inputOf("p", [
        recordOf("feb", new Date(2026, 1, 10, 12).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("mar", MONTH_START + 1_000, { usage: usageOf(1_000_000) })
      ])
    ];
    const state = {
      version: 2 as const,
      defaults: { p: 10 },
      months: {
        "2026-02": { p: 4 },
        "2026-03": { p: 2 }
      }
    };
    const [history] = buildProjectBudgetHistory(inputs, state, NOW, 6);
    expect(history!.projectLabel).toBe("p");
    expect(history!.months.map((m) => m.monthKey)).toEqual([
      "2026-03",
      "2026-02",
      "2026-01",
      "2025-12",
      "2025-11",
      "2025-10"
    ]);
    // 2026-03：spent $3，预算 $2 → 超预算 $1。
    const mar = history!.months[0]!;
    expect(mar.monthStart).toBe(MONTH_START);
    expect(mar.monthEnd).toBe(MONTH_END);
    expect(mar.budgetUsd).toBe(2);
    expect(mar.spentUsd).toBeCloseTo(3, 10);
    expect(mar.ratio).toBeCloseTo(1.5, 10);
    expect(mar.over).toBe(true);
    expect(mar.remainingUsd).toBeCloseTo(-1, 10);
    // 2026-02：spent $3，预算 $4 → 75%，不超。
    const feb = history!.months[1]!;
    expect(feb.budgetUsd).toBe(4);
    expect(feb.spentUsd).toBeCloseTo(3, 10);
    expect(feb.ratio).toBeCloseTo(0.75, 10);
    expect(feb.over).toBe(false);
    expect(feb.remainingUsd).toBeCloseTo(1, 10);
    // 2026-01 无记录，defaults $10 生效。
    const jan = history!.months[2]!;
    expect(jan.budgetUsd).toBe(10);
    expect(jan.spentUsd).toBe(0);
    expect(jan.ratio).toBe(0);
    expect(jan.over).toBe(false);
  });

  it("清除墓碑：当月及以后无预算（budgetUsd/ratio 为 null），过去月份保留旧预算", () => {
    const inputs = [
      inputOf("p", [
        recordOf("feb", new Date(2026, 1, 10, 12).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("mar", MONTH_START + 1_000, { usage: usageOf(1_000_000) })
      ])
    ];
    const state = {
      version: 2 as const,
      defaults: {},
      months: {
        "2026-02": { p: 4 },
        "2026-03": { p: null }
      }
    };
    const [history] = buildProjectBudgetHistory(inputs, state, NOW, 3);
    expect(history!.months.map((m) => m.monthKey)).toEqual([
      "2026-03",
      "2026-02",
      "2026-01"
    ]);
    const mar = history!.months[0]!;
    expect(mar.budgetUsd).toBeNull();
    expect(mar.spentUsd).toBeCloseTo(3, 10);
    expect(mar.ratio).toBeNull();
    expect(mar.remainingUsd).toBeNull();
    expect(mar.over).toBe(false);
    const feb = history!.months[1]!;
    expect(feb.budgetUsd).toBe(4);
    expect(feb.over).toBe(false);
    const jan = history!.months[2]!;
    expect(jan.budgetUsd).toBeNull();
    expect(jan.spentUsd).toBe(0);
  });

  it("无预算项目不出历史；只有窗口内至少一个月有生效预算的项目才出现", () => {
    const inputs = [
      inputOf("p", [recordOf("mar", MONTH_START + 1_000, { usage: usageOf(1_000_000) })]),
      inputOf("q", [recordOf("mar2", MONTH_START + 2_000, { usage: usageOf(1_000_000) })])
    ];
    const state = {
      version: 2 as const,
      defaults: {},
      months: { "2026-03": { p: 10 } }
    };
    const history = buildProjectBudgetHistory(inputs, state, NOW, 6);
    expect(history.map((entry) => entry.projectLabel)).toEqual(["p"]);
    // 项目 q 没有预算：不显示假 $0 历史。
    expect(history.some((entry) => entry.projectLabel === "q")).toBe(false);
  });

  it("未定价模型：标记 hasUnknownCost / unknownTokens，已定价部分照常计入", () => {
    const inputs = [
      inputOf("p", [
        recordOf("known", MONTH_START + 1_000, {
          model: "claude-sonnet-4-5-20250929",
          usage: usageOf(1_000_000)
        }),
        recordOf("unknown", MONTH_START + 2_000, {
          model: "gpt-5",
          usage: usageOf(500_000)
        })
      ])
    ];
    const [history] = buildProjectBudgetHistory(
      inputs,
      { version: 2, defaults: { p: 10 }, months: {} },
      NOW,
      1
    );
    const mar = history!.months[0]!;
    expect(mar.spentUsd).toBeCloseTo(3, 10);
    expect(mar.hasUnknownCost).toBe(true);
    expect(mar.unknownTokens).toBe(500_000);
    expect(mar.over).toBe(false);

    const fullyUnknown = buildProjectBudgetHistory(
      [
        inputOf("p", [
          recordOf("u", MONTH_START + 1_000, { model: "gpt-5", usage: usageOf(1_000_000) })
        ])
      ],
      { version: 2, defaults: { p: 10 }, months: {} },
      NOW,
      1
    )[0]!.months[0]!;
    expect(fullyUnknown.spentUsd).toBe(0);
    expect(fullyUnknown.hasUnknownCost).toBe(true);
    expect(fullyUnknown.unknownTokens).toBe(1_000_000);
    expect(fullyUnknown.ratio).toBe(0);
    expect(fullyUnknown.over).toBe(false);
  });

  it("自定义价优先，并立即影响历史各月成本", () => {
    setCustomPrice("claude-sonnet-4-5-20250929", {
      input: 100,
      output: 0,
      cacheCreation: 0,
      cacheRead: 0
    });
    const inputs = [
      inputOf("p", [recordOf("mar", MONTH_START + 1_000, { usage: usageOf(1_000_000) })])
    ];
    const [history] = buildProjectBudgetHistory(
      inputs,
      { version: 2, defaults: { p: 200 }, months: {} },
      NOW,
      1
    );
    const mar = history!.months[0]!;
    expect(mar.spentUsd).toBeCloseTo(100, 10);
    expect(mar.ratio).toBeCloseTo(0.5, 10);
  });

  it("跨年与月份边界：12 月记录归 2025-12，1 月 1 日 00:00 归次年 1 月", () => {
    const now = new Date(2026, 0, 15, 12).getTime();
    const inputs = [
      inputOf("p", [
        recordOf("dec-last", new Date(2025, 11, 31, 23, 59, 59).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("jan-first", new Date(2026, 0, 1, 0, 0, 0).getTime(), {
          usage: usageOf(1_000_000)
        }),
        recordOf("future", new Date(2026, 1, 1, 0, 0, 0).getTime(), {
          usage: usageOf(1_000_000)
        })
      ])
    ];
    const [history] = buildProjectBudgetHistory(
      inputs,
      { version: 2, defaults: { p: 10 }, months: {} },
      now,
      3
    );
    expect(history!.months.map((m) => m.monthKey)).toEqual([
      "2026-01",
      "2025-12",
      "2025-11"
    ]);
    expect(history!.months[0]!.spentUsd).toBeCloseTo(3, 10);
    expect(history!.months[1]!.spentUsd).toBeCloseTo(3, 10);
    expect(history!.months[2]!.spentUsd).toBe(0);
    // 未来月份不参与历史。
    expect(history!.months.some((m) => m.monthKey === "2026-02")).toBe(false);
  });

  it("monthKeyOf 与本地自然月一致", () => {
    expect(monthKeyOf(new Date(2026, 0, 1).getTime())).toBe("2026-01");
    expect(monthKeyOf(new Date(2026, 11, 31, 23, 59).getTime())).toBe("2026-12");
  });
});
