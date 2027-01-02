import {
  UNKNOWN_MODEL_LABEL,
  addLocalDays,
  dayStartOf,
  totalsSum,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";
import { estimateCost } from "./pricingSnapshot";
import { countsAsMessage } from "./usageCalendar";

/**
 * 模型成本构成趋势（Issue #575）：近 N 天「每日 × 模型」的估算成本堆叠序列。
 *
 * 口径与消耗日历 / 成本热点日历逐字相同：
 * - 只数 `kind === "user" | "assistant"` 且不是压缩摘要的记录（`countsAsMessage`）；
 * - 本地自然日窗口连续补零，最后一天恒为今天，未来没有列；
 * - 按 `(本地日, model)` 分桶后逐模型 `estimateCost` 求和——拿日合计乘「某均价」
 *   会破坏逐模型计价；自定义价由 `estimateCost` 内部优先读取；
 * - 未定价模型的 token 只计入 `unpricedTokens`，**绝不**按 $0 计入金额；
 * - 模型按窗口内已定价成本降序，并列按模型 id 字典序（与成本热点日历同一条
 *   裁决口味）；未定价模型成本为 0，因此排在已定价模型之后，且不会被丢掉。
 *
 * 颜色索引：`colorIndex` 为 0–5，对应 `--chart-1..6`（与 `flameGraph` /
 * `promptRhythm` 的 `colorIndex` 约定一致，也与页面「按模型分布」的
 * `(index % 6) + 1` 同一套循环；仓库里没有独立的 `modelColors` 工具可复用）。
 */

/** 图表分类色板长度（`--chart-1..6`）。 */
export const MODEL_COST_TREND_COLOR_COUNT = 6;

export type ModelCostTrendModel = {
  /** 原始模型 id（展示名由 UI 走 `formatModelId`）。 */
  id: string;
  /** 窗口内已定价成本合计；未定价模型恒为 0。 */
  costUsd: number;
  /** 窗口内四类 token 之和（含未定价 token）。 */
  tokens: number;
  /** 窗口内未定价模型的 token 数；已定价模型为 0。 */
  unpricedTokens: number;
  /** 该模型在定价快照与自定义价里都查不到价格。 */
  unpriced: boolean;
  /** 占窗口已定价成本合计的比例（0..1）；分母为 0 时是 0。 */
  share: number;
  /** 0–5，对应 `--chart-1..6`；按成本排序后分配。 */
  colorIndex: number;
};

export type ModelCostTrendDay = {
  dayStart: number;
  /** 当日已定价成本合计（逐模型折算后求和）。 */
  costUsd: number;
  /** 当日四类 token 之和（含未定价 token）。 */
  tokens: number;
  /** 当日未定价模型的 token 数。 */
  unpricedTokens: number;
  /** 当日存在未定价 token（部分或全部）。 */
  hasUnpriced: boolean;
  /** 当日各已定价模型的成本明细（模型有 token 时才有条目）。 */
  modelCosts: Map<string, number>;
  /** 当日有 token 的未定价模型 id（按 `models` 顺序）。 */
  unpricedModelIds: string[];
  /** 当日是否有带 usage 的记录（即使 token 为 0）。 */
  hasUsage: boolean;
};

export type ModelCostTrendTotals = {
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
  /** 已定价模型的 token 数（= tokens - unpricedTokens）。 */
  pricedTokens: number;
  hasUnpriced: boolean;
};

export type ModelCostTrend = {
  /** 本地自然日，升序，连续补零；最后一天是今天。 */
  dayStarts: number[];
  days: ModelCostTrendDay[];
  /** 窗口内有 token 的模型，按窗口成本降序、并列按 id 字典序。 */
  models: ModelCostTrendModel[];
  totals: ModelCostTrendTotals;
  /** 窗口内有 user/assistant（非压缩摘要）记录。 */
  hasAnyRecords: boolean;
  /** 窗口内有记录携带 usage（即使四类 token 全为 0）。 */
  hasAnyUsage: boolean;
  hasAnyTokens: boolean;
  hasAnyCost: boolean;
  /** 有 token，且全部 token 都来自未定价模型。 */
  allUnpriced: boolean;
  windowStart: number;
  windowEnd: number;
  windowDays: number;
};

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function addUsage(
  target: UsageTotals,
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheCreationTokens?: number;
    cacheReadTokens?: number;
  }
): void {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheCreation += usage.cacheCreationTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
}

type ModelTally = {
  id: string;
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
  unpriced: boolean;
  perDayCost: Map<number, number>;
  perDayTokens: Map<number, number>;
  perDayUnpricedTokens: Map<number, number>;
};

export function buildModelCostTrend(
  inputs: readonly UsageSessionInput[],
  days: number,
  now: number
): ModelCostTrend {
  const windowDays = Math.max(1, Math.floor(days));
  const windowEnd = dayStartOf(now);
  const windowStart = addLocalDays(windowEnd, -(windowDays - 1));
  const dayStarts: number[] = [];
  for (let day = windowStart; day <= windowEnd; day = addLocalDays(day, 1)) {
    dayStarts.push(day);
  }

  // (本地日, model) → 四类 token 合计。只有带 usage 的记录进桶；没有 usage 的
  // 记录仍让 hasAnyRecords 成立——「有记录但没有 token 读数」是另一种空态。
  const byDay = new Map<number, Map<string, UsageTotals>>();
  let hasAnyRecords = false;
  let hasAnyUsage = false;

  for (const source of inputs) {
    for (const record of source.records) {
      if (!countsAsMessage(record)) continue;
      const dayStart = dayStartOf(record.timestamp);
      if (dayStart < windowStart || dayStart > windowEnd) continue;
      hasAnyRecords = true;
      const usage = record.usage;
      if (!usage) continue;
      hasAnyUsage = true;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let dayModels = byDay.get(dayStart);
      if (!dayModels) {
        dayModels = new Map();
        byDay.set(dayStart, dayModels);
      }
      let totals = dayModels.get(model);
      if (!totals) {
        totals = emptyTotals();
        dayModels.set(model, totals);
      }
      addUsage(totals, usage);
    }
  }

  // 逐 (日, 模型) 调 estimateCost（自定义价优先）；再按模型汇总窗口成本。
  const tallies = new Map<string, ModelTally>();
  for (const dayStart of dayStarts) {
    const dayModels = byDay.get(dayStart);
    if (!dayModels) continue;
    for (const [model, totals] of dayModels) {
      const tokens = totalsSum(totals);
      if (tokens <= 0) continue;
      let tally = tallies.get(model);
      if (!tally) {
        tally = {
          id: model,
          costUsd: 0,
          tokens: 0,
          unpricedTokens: 0,
          unpriced: false,
          perDayCost: new Map(),
          perDayTokens: new Map(),
          perDayUnpricedTokens: new Map()
        };
        tallies.set(model, tally);
      }
      tally.tokens += tokens;
      tally.perDayTokens.set(dayStart, tokens);
      const estimate = estimateCost(totals, model);
      if ("unknownModel" in estimate) {
        tally.unpriced = true;
        tally.unpricedTokens += tokens;
        tally.perDayUnpricedTokens.set(dayStart, tokens);
      } else {
        tally.costUsd += estimate.usd;
        tally.perDayCost.set(dayStart, estimate.usd);
      }
    }
  }

  const sorted = [...tallies.values()].sort(
    (a, b) => b.costUsd - a.costUsd || a.id.localeCompare(b.id)
  );
  const totalCost = sorted.reduce((sum, tally) => sum + tally.costUsd, 0);
  const models: ModelCostTrendModel[] = sorted.map((tally, index) => ({
    id: tally.id,
    costUsd: tally.costUsd,
    tokens: tally.tokens,
    unpricedTokens: tally.unpricedTokens,
    unpriced: tally.unpriced,
    share: totalCost > 0 ? tally.costUsd / totalCost : 0,
    colorIndex: index % MODEL_COST_TREND_COLOR_COUNT
  }));

  const daysOut: ModelCostTrendDay[] = dayStarts.map((dayStart) => {
    const modelCosts = new Map<string, number>();
    const unpricedModelIds: string[] = [];
    let costUsd = 0;
    let tokens = 0;
    let unpricedTokens = 0;
    for (const tally of sorted) {
      const dayCost = tally.perDayCost.get(dayStart);
      if (dayCost !== undefined) {
        modelCosts.set(tally.id, dayCost);
        costUsd += dayCost;
      }
      tokens += tally.perDayTokens.get(dayStart) ?? 0;
      const dayUnpriced = tally.perDayUnpricedTokens.get(dayStart) ?? 0;
      if (dayUnpriced > 0) {
        unpricedModelIds.push(tally.id);
        unpricedTokens += dayUnpriced;
      }
    }
    return {
      dayStart,
      costUsd,
      tokens,
      unpricedTokens,
      hasUnpriced: unpricedTokens > 0,
      modelCosts,
      unpricedModelIds,
      hasUsage: byDay.has(dayStart)
    };
  });

  const totalTokens = models.reduce((sum, model) => sum + model.tokens, 0);
  const totalUnpricedTokens = models.reduce(
    (sum, model) => sum + model.unpricedTokens,
    0
  );
  const pricedTokens = totalTokens - totalUnpricedTokens;

  return {
    dayStarts,
    days: daysOut,
    models,
    totals: {
      costUsd: totalCost,
      tokens: totalTokens,
      unpricedTokens: totalUnpricedTokens,
      pricedTokens,
      hasUnpriced: totalUnpricedTokens > 0
    },
    hasAnyRecords,
    hasAnyUsage,
    hasAnyTokens: totalTokens > 0,
    hasAnyCost: totalCost > 0,
    allUnpriced: totalTokens > 0 && pricedTokens === 0,
    windowStart,
    windowEnd,
    windowDays
  };
}
