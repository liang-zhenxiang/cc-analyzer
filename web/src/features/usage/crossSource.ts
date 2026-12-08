import type { SessionUsage } from "../sessions/types";
import { estimateCost } from "./pricingSnapshot";
import {
  addLocalDays,
  dayStartOf,
  totalsSum,
  UNKNOWN_MODEL_LABEL,
  type UsageSessionInput,
  type UsageSource,
  type UsageTotals
} from "./usageAggregations";
import { apportionSourcePercents, SOURCE_LABELS } from "./sourceProvenance";

/**
 * 跨来源对比（Issue #463）：把窗口里的 token 按 `source` 拆成 Claude / Codex
 * 两份并排读数。
 *
 * 口径纪律（设计稿 §4.2）：
 * - **只比总量与比例**。两侧四类 token 的分类与缓存映射不同，四类构成不可
 *   跨来源比较，所以模型层不暴露四类数组，只给总量与各自缓存命中率。
 * - **成本分开估算、永不合计**。返回类型刻意没有 `totalTokens` / `totalUsd`：
 *   分母只留在函数内部，渲染层就没有机会画一个「合计」大数字。
 * - 任一模型未收录定价时，该侧 `usd === null`（不是「已知部分之和」），
 *   未定价模型 id 记在 `unpricedModels` 里。
 * - 三个切面（读数 / 日序列 / 模型）走**同一份**窗口过滤，保证
 *   `tokens === Σdaily === Σmodels`。
 * - 纯 Claude 窗口返回 `null`：没有可比来源时整块不渲染，页面不留空槽。
 */

/** 单侧的一个模型读数；`share` 是占**本来源**的比例，不跨来源。 */
export type CrossSourceModel = {
  id: string;
  tokens: number;
  /** 占本来源 token 的比例 0..1。 */
  share: number;
  /** 定价快照是否收录该模型；未收录时为 false，渲染层据此挂「未定价」。 */
  priced: boolean;
  /** 该模型自身可定价时的金额；未定价时为 null。 */
  usd: number | null;
};

export type CrossSourceSide = {
  source: UsageSource;
  label: string;
  tokens: number;
  /** 占两侧 token 合计的比例 0..1；只在面板内部用于份额条宽度。 */
  share: number;
  /** 最大余数法取整，两侧合计恒为 100。 */
  percent: number;
  sessions: number;
  projects: number;
  /** cacheRead ÷ (input + cacheCreation + cacheRead)；分母为 0 时为 null。 */
  cacheHitRate: number | null;
  /** 该侧全部模型都可定价时是金额；任一模型未定价时为 null。 */
  usd: number | null;
  /** 未定价模型 id，供渲染层显示「未定价」（不需要时为空数组）。 */
  unpricedModels: string[];
  /** 全量模型，按 token 降序；渲染层只取前 3 行 + 「等 N 个」。 */
  models: CrossSourceModel[];
  modelCount: number;
  /** 与 `dayStarts` 等长、零填充的每日 token。 */
  daily: number[];
};

export type CrossSourceComparison = {
  /** 窗口内的本地日键，从窗口首日到今天；长度恒为归一后的 `days`。 */
  dayStarts: number[];
  /** 归一后的窗口天数（`Math.max(1, Math.floor(days))`）。 */
  days: number;
  claude: CrossSourceSide;
  codex: CrossSourceSide;
  hasClaude: boolean;
  hasCodex: boolean;
};

/** 与 `sourceProvenance.nonNegative` 同一条防线：缺失 / 负数 / 非有限值按 0。 */
function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function addUsage(target: UsageTotals, usage: SessionUsage): void {
  target.input += nonNegative(usage.inputTokens);
  target.output += nonNegative(usage.outputTokens);
  target.cacheCreation += nonNegative(usage.cacheCreationTokens);
  target.cacheRead += nonNegative(usage.cacheReadTokens);
}

function usageTokens(usage: SessionUsage): number {
  return (
    nonNegative(usage.inputTokens) +
    nonNegative(usage.outputTokens) +
    nonNegative(usage.cacheCreationTokens) +
    nonNegative(usage.cacheReadTokens)
  );
}

function emptySide(source: UsageSource): CrossSourceSide {
  return {
    source,
    label: SOURCE_LABELS[source],
    tokens: 0,
    share: 0,
    percent: 0,
    sessions: 0,
    projects: 0,
    cacheHitRate: null,
    usd: 0,
    unpricedModels: [],
    models: [],
    modelCount: 0,
    daily: []
  };
}

/**
 * 单侧切面。`inputs` 已由外层按来源筛过；这里只按窗口过滤记录，并把同一份
 * 过滤结果同时喂给 token 总量、模型桶与日序列。
 */
function buildSide(
  source: UsageSource,
  inputs: readonly UsageSessionInput[],
  startTs: number,
  dayStarts: readonly number[]
): CrossSourceSide {
  let sessions = 0;
  const projects = new Set<string>();
  const totals = emptyTotals();
  const modelTotals = new Map<string, UsageTotals>();
  const dailyByDay = new Map<number, number>();

  for (const input of inputs) {
    if ((input.source ?? "claude") !== source) continue;
    const inWindow = input.records.filter((record) => record.timestamp >= startTs);
    if (inWindow.length === 0) continue;

    // 会话数：窗口内**有任意记录**的会话（与页面 KPI 的会话口径一致），
    // 不要求该会话有 usage。项目数只认非空 projectLabel——空标签仍算会话，
    // 但不冒充一个项目。
    sessions += 1;
    if (input.projectLabel) projects.add(input.projectLabel);

    for (const record of inWindow) {
      const usage = record.usage;
      if (!usage) continue;
      addUsage(totals, usage);

      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let modelBucket = modelTotals.get(model);
      if (!modelBucket) {
        modelBucket = emptyTotals();
        modelTotals.set(model, modelBucket);
      }
      addUsage(modelBucket, usage);

      const day = dayStartOf(record.timestamp);
      dailyByDay.set(day, (dailyByDay.get(day) ?? 0) + usageTokens(usage));
    }
  }

  const tokens = totalsSum(totals);
  const models: CrossSourceModel[] = [...modelTotals.entries()]
    .map(([id, bucket]) => {
      const modelTokens = totalsSum(bucket);
      const cost = estimateCost(bucket, id);
      return {
        id,
        tokens: modelTokens,
        share: tokens > 0 ? modelTokens / tokens : 0,
        priced: !("unknownModel" in cost),
        usd: "usd" in cost ? cost.usd : null
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));

  // 成本：逐模型定价，任一模型未收录就整侧 `null`——绝不把可定价部分先
  // 加起来当该侧金额（同 `weeklyDigest.usdOf` 的立场）。
  let pricedUsd = 0;
  const unpricedModels: string[] = [];
  for (const model of models) {
    if (model.usd === null) {
      unpricedModels.push(model.id);
      continue;
    }
    pricedUsd += model.usd;
  }

  const cacheDenominator = totals.input + totals.cacheCreation + totals.cacheRead;

  return {
    ...emptySide(source),
    tokens,
    sessions,
    projects: projects.size,
    cacheHitRate: cacheDenominator > 0 ? totals.cacheRead / cacheDenominator : null,
    usd: unpricedModels.length > 0 ? null : pricedUsd,
    unpricedModels,
    models,
    modelCount: models.length,
    daily: dayStarts.map((day) => dailyByDay.get(day) ?? 0)
  };
}

/**
 * 构建跨来源对比。`today` 传 `dayStartOf(now)`——由页面那份唯一的读数时钟
 * 决定，组件自己不取时间。
 *
 * 窗口与 `aggregateRange` 一致：`startTs = addLocalDays(todayStart, -(days - 1))`，
 * 记录按 `timestamp >= startTs` 计入，不做上界。
 */
export function buildCrossSourceComparison(
  inputs: readonly UsageSessionInput[],
  days: number,
  today: number
): CrossSourceComparison | null {
  const windowDays = Math.max(1, Math.floor(days));
  const todayStart = dayStartOf(today);
  const startTs = addLocalDays(todayStart, -(windowDays - 1));

  const dayStarts: number[] = [];
  for (let day = startTs; day <= todayStart; day = addLocalDays(day, 1)) {
    dayStarts.push(day);
  }

  const claude = buildSide("claude", inputs, startTs, dayStarts);
  const codex = buildSide("codex", inputs, startTs, dayStarts);

  // 纯 Claude（含 source 缺省）不渲染这张面板：没有可比来源时，0% 条与空
  // 面板都是噪音。只要 Codex 有 token 就保留面板，哪怕 Claude 为 0。
  if (codex.tokens <= 0) return null;

  const totalTokens = claude.tokens + codex.tokens;
  const percents = apportionSourcePercents({
    claude: claude.tokens,
    codex: codex.tokens
  });
  const shares: Record<UsageSource, number> = {
    claude: totalTokens > 0 ? claude.tokens / totalTokens : 0,
    codex: totalTokens > 0 ? codex.tokens / totalTokens : 0
  };

  return {
    dayStarts,
    days: windowDays,
    claude: { ...claude, share: shares.claude, percent: percents.claude },
    codex: { ...codex, share: shares.codex, percent: percents.codex },
    hasClaude: claude.tokens > 0,
    hasCodex: true
  };
}
