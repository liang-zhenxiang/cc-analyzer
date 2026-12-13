import type { SessionRecord } from "../sessions/types";
import type { CostStateRecord } from "../sessions/costState";
import { PRICING_AS_OF, priceForModel } from "./pricingSnapshot";
import { addLocalDays, dayStartOf } from "./usageAggregations";
import type { SubscriptionState } from "../settings/subscription";

/**
 * 成本口径分层（Issue #422）的聚合层。
 *
 * 这里只回答一个问题：窗口里的每段会话属于**哪一种成本口径**。三种口径
 * （记录 / 计算 / 无法定价）是互斥的登记，不是同一个数的三种精度：
 *
 * - `recorded`：产生会话的工具自己写下了总额（日志里的 `cost-state`）。
 * - `calculated`：没有记录，但模型有可用单价（本机自定义价，或内置定价快照），
 *   可以按四类 token 折算。
 * - `unpriced`：没有记录，模型也没有可用单价，金额未知。
 *
 * 三条不能违反的口径（设计规格 §0.5 / §4 / §12）：
 *
 * 1. **记录金额不跨会话相加。** 单会话的 `totalCostUSD` 是工具给的总额，
 *    但子 agent 的消耗是否已滚进父会话由工具决定、日志里看不出来。汇总级
 *    只给 token 占比与会话数。
 * 2. **占比基数是 token，不是美元。** 记录金额与折算金额是同一批 token 的
 *    两种测法：相加 = 算两遍，相除 = 一个没有定义的比率。每个 token 按
 *    会话互斥归属一个口径，三项合计 100%。
 * 3. **显示取整用最大余数法。** 各自四舍五入会得到 99% 或 101%，而一块
 *    写着「合计 100%」的读数出现 99% 会让整块失去可信度。
 *
 * 纯函数：不读 `Date.now()`（`now` 由调用方传入）、不碰 localStorage、
 * 不碰 DOM。订阅状态只是一个透传字段，不参与任何计算。
 */

/** 一种成本口径。三者互斥，一个会话只进一个桶。 */
export type CostBasis = "recorded" | "calculated" | "unpriced";

/** 固定行序：记录 → 计算 → 无法定价（从最具体到最不具体）。 */
export const COST_BASIS_ORDER: readonly CostBasis[] = ["recorded", "calculated", "unpriced"];

/** 最大余数法的目标总和；测试逐条钉死。 */
export const SHARE_PERCENT_TOTAL = 100;

/** 口径标签只此一份；不在两处各写一遍。 */
export const COST_BASIS_LABELS: Record<CostBasis, string> = {
  recorded: "记录",
  calculated: "计算",
  unpriced: "无法定价"
};

/** 每个会话的成本事实；由 `summarizeSessionCost` 从 records 产出。 */
export type CostSessionFact = {
  /** 解析层的结果；没有 cost-state 时为 null。 */
  recorded: CostStateRecord | null;
  /** 四类 token 之和（input + output + cacheWrite + cacheRead）。 */
  tokens: number;
  /** 模型在快照里的 token 之和。 */
  pricedTokens: number;
  /** 模型不在快照里的 token 之和。 */
  unpricedTokens: number;
  /** 按单价折算的美元（自定义价优先，其次定价快照；只含 pricedTokens）。 */
  calculatedUsd: number;
  /** 其中走本机自定义价的 token 数（已包含在 `pricedTokens` 里）。 */
  customPricedTokens: number;
  /** 无法定价的调用次数（与 `CostLedger.unpricedCalls` 同口径）。 */
  unpricedCalls: number;
  /** 该会话的计价截止日期；直接透传 `PRICING_AS_OF`。 */
  pricingAsOf: string;
};

export type CostProvenance = {
  status: "ok" | "no-usage";
  window: { startTs: number; days: number };
  /** 每个口径的 token 与会话数；三者互斥，合计 = totalTokens / 参与会话数。 */
  basis: Record<CostBasis, { tokens: number; sessions: number }>;
  /** 原始占比 0..1，三者之和为 1（totalTokens > 0 时）。 */
  shares: Record<CostBasis, number>;
  /** 显示用整数百分比，最大余数法取整，三者之和恒为 100。 */
  sharePercents: Record<CostBasis, number>;
  totalTokens: number;
  recorded: { sessions: number; unknownModelSessions: number } | null;
  calculated: { usd: number; sessions: number; pricingAsOf: string };
  unpriced: { tokens: number; calls: number; sessions: number };
  subscription: SubscriptionState;
  caveats: {
    unreadableCostStates: number;
    /** 文件里出现过多条 cost-state 的会话数（诊断用，不渲染）。 */
    sessionsWithMultipleSnapshots: number;
  };
};

/**
 * 聚合层的输入。`UsageSessionInput` 结构上是它的超集，可以直接传入。
 * `costStateUnreadable` 用于「一条有效快照都没有、但读到了坏记录」的会话——
 * 此时 `costState` 是 undefined，证据不能跟着丢。
 */
export type CostProvenanceInput = {
  records: readonly SessionRecord[];
  costState?: CostStateRecord | null;
  costStateUnreadable?: number;
};

const TOKENS_PER_PRICE_UNIT = 1_000_000;

function finiteOrZero(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function emptyBasis(): Record<CostBasis, { tokens: number; sessions: number }> {
  return {
    recorded: { tokens: 0, sessions: 0 },
    calculated: { tokens: 0, sessions: 0 },
    unpriced: { tokens: 0, sessions: 0 }
  };
}

/** 四个计费科目的 token 量（与 `pricingSnapshot` 的四个单价一一对应）。 */
function classTokensOf(usage: NonNullable<SessionRecord["usage"]>): {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
} {
  return {
    input: finiteOrZero(usage.inputTokens),
    output: finiteOrZero(usage.outputTokens),
    cacheWrite: finiteOrZero(usage.cacheCreationTokens),
    cacheRead: finiteOrZero(usage.cacheReadTokens)
  };
}

/**
 * 一段会话（窗口内记录）的成本事实。
 *
 * 口径与 `buildCostLedger` 对齐：缺 usage 的 assistant 调用计入
 * `unpricedCalls`（不是 0 元）；未定价模型的 token 只进 `unpricedTokens`，
 * **不摊进** `calculatedUsd`，也绝不按 0 计。`tokens` 是四类之和，分子分母
 * 都用它，美元不参与占比。
 */
export function summarizeSessionCost(
  records: readonly SessionRecord[],
  recorded: CostStateRecord | null
): CostSessionFact {
  let tokens = 0;
  let pricedTokens = 0;
  let unpricedTokens = 0;
  let calculatedUsd = 0;
  let customPricedTokens = 0;
  let unpricedCalls = 0;

  for (const record of records) {
    const usage = record.usage;
    if (!usage) {
      // 与 CostLedger 同口径：assistant 调用没有 token 读数 = 算不进账，
      // 这一条不是「花了 0 元」。其他 kind 结构上就没有读数，不计数。
      if (record.kind === "assistant") unpricedCalls += 1;
      continue;
    }

    const classTokens = classTokensOf(usage);
    const callTokens =
      classTokens.input + classTokens.output + classTokens.cacheWrite + classTokens.cacheRead;
    tokens += callTokens;

    // 计价优先级与 `estimateCost` 完全一致：自定义价（精确 id）优先，其次
    // 内置快照族价；两者都没有才是「无法定价」，绝不按 0 计。
    const price = priceForModel(record.model ?? "");
    if (!price) {
      unpricedTokens += callTokens;
      unpricedCalls += 1;
      continue;
    }

    pricedTokens += callTokens;
    if (price.source === "custom") customPricedTokens += callTokens;
    calculatedUsd +=
      (classTokens.input / TOKENS_PER_PRICE_UNIT) * price.rates.input +
      (classTokens.output / TOKENS_PER_PRICE_UNIT) * price.rates.output +
      (classTokens.cacheWrite / TOKENS_PER_PRICE_UNIT) * price.rates.cacheWrite +
      (classTokens.cacheRead / TOKENS_PER_PRICE_UNIT) * price.rates.cacheRead;
  }

  return {
    recorded,
    tokens,
    pricedTokens,
    unpricedTokens,
    calculatedUsd,
    customPricedTokens,
    unpricedCalls,
    pricingAsOf: PRICING_AS_OF
  };
}

/**
 * 会话级口径判定（互斥，有优先级）：
 *
 * ```
 * if (recorded !== null)      recorded
 * else if (pricedTokens > 0)  calculated
 * else if (tokens > 0)        unpriced
 * else                        不进分母（返回 null）
 * ```
 *
 * 有记录的会话即使同时有可定价 token 也只算 `recorded`——不重复算 `calculated`。
 * 混合会话（部分可定价、部分不可）归 `calculated`，未定价部分不摊进任何桶。
 */
export function costBasisOf(fact: CostSessionFact): CostBasis | null {
  if (fact.recorded !== null) return "recorded";
  if (fact.pricedTokens > 0) return "calculated";
  if (fact.tokens > 0) return "unpriced";
  return null;
}

/**
 * 最大余数法（Hamilton）：先 `floor`，再把剩余名额按小数部分从大到小补；
 * 并列按 `COST_BASIS_ORDER`。返回值三项之和恒为 `SHARE_PERCENT_TOTAL`
 * （总 token 为 0 时三项都是 0）。
 */
export function apportionSharePercents(
  tokens: Record<CostBasis, number>
): Record<CostBasis, number> {
  const safe: Record<CostBasis, number> = {
    recorded: nonNegative(tokens.recorded),
    calculated: nonNegative(tokens.calculated),
    unpriced: nonNegative(tokens.unpriced)
  };
  const total = safe.recorded + safe.calculated + safe.unpriced;
  const result: Record<CostBasis, number> = { recorded: 0, calculated: 0, unpriced: 0 };
  if (total <= 0) return result;

  const remainders: Array<{ basis: CostBasis; remainder: number }> = [];
  let assigned = 0;
  for (const basis of COST_BASIS_ORDER) {
    const raw = (safe[basis] / total) * SHARE_PERCENT_TOTAL;
    const floor = Math.floor(raw);
    result[basis] = floor;
    assigned += floor;
    remainders.push({ basis, remainder: raw - floor });
  }

  let remaining = SHARE_PERCENT_TOTAL - assigned;
  // 并列时按固定行序补，保证同一输入每次得到同一组整数。
  remainders.sort(
    (a, b) =>
      b.remainder - a.remainder ||
      COST_BASIS_ORDER.indexOf(a.basis) - COST_BASIS_ORDER.indexOf(b.basis)
  );
  for (let index = 0; index < remainders.length && remaining > 0; index += 1) {
    result[remainders[index].basis] += 1;
    remaining -= 1;
  }
  return result;
}

/**
 * 显示用百分比：`share > 0` 但取整为 0 时写 `<1%`，不写 `0%`（会被读成
 * 「没有」）；真 0 才是 `0%`。
 */
export function sharePercentLabel(percent: number, share: number): string {
  if (share > 0 && percent === 0) return "<1%";
  return `${percent}%`;
}

/**
 * 窗口级口径聚合。窗口与 `aggregateRange` 同口径：只计最近 `days` 个本地
 * 日历日（含今天）内的记录；跨窗口边界的会话只贡献窗口内的 token，但它的
 * `cost-state` 仍是**会话级**事实（有记录 → 这些 token 归 recorded）。
 *
 * `subscription` 只是透传，不改变任何数值。
 */
export function buildCostProvenance(
  sessions: readonly CostProvenanceInput[],
  days: number,
  now: number = Date.now(),
  subscription: SubscriptionState = "undeclared"
): CostProvenance {
  const windowDays = Math.max(1, Math.floor(days));
  const todayStart = dayStartOf(now);
  const startTs = addLocalDays(todayStart, -(windowDays - 1));

  const basis = emptyBasis();
  let totalTokens = 0;
  let recordedUnknownModelSessions = 0;
  let calculatedUsd = 0;
  let unpricedCalls = 0;
  let unreadableCostStates = 0;
  let sessionsWithMultipleSnapshots = 0;

  for (const session of sessions) {
    const inWindow = session.records.filter((record) => record.timestamp >= startTs);
    if (inWindow.length === 0) continue;

    const recorded = session.costState ?? null;
    unreadableCostStates += recorded?.unreadable ?? session.costStateUnreadable ?? 0;
    if (recorded !== null && recorded.snapshots > 1) sessionsWithMultipleSnapshots += 1;

    const fact = summarizeSessionCost(inWindow, recorded);
    const sessionBasis = costBasisOf(fact);
    // 没有记录、也没有任何 usage：不进分母、也不进任何会话数。
    if (sessionBasis === null) continue;

    basis[sessionBasis].tokens += fact.tokens;
    basis[sessionBasis].sessions += 1;
    totalTokens += fact.tokens;

    if (sessionBasis === "recorded") {
      if (recorded?.hasUnknownModelCost === true) recordedUnknownModelSessions += 1;
    } else if (sessionBasis === "calculated") {
      // 汇总级只加总**计算口径**的金额；recorded 的总额不跨会话相加，
      // unpriced 根本没有金额。
      calculatedUsd += fact.calculatedUsd;
    } else {
      unpricedCalls += fact.unpricedCalls;
    }
  }

  const shareOf = (tokens: number): number =>
    totalTokens > 0 ? nonNegative(tokens) / totalTokens : 0;

  return {
    status: totalTokens > 0 ? "ok" : "no-usage",
    window: { startTs, days: windowDays },
    basis,
    shares: {
      recorded: shareOf(basis.recorded.tokens),
      calculated: shareOf(basis.calculated.tokens),
      unpriced: shareOf(basis.unpriced.tokens)
    },
    sharePercents: apportionSharePercents({
      recorded: basis.recorded.tokens,
      calculated: basis.calculated.tokens,
      unpriced: basis.unpriced.tokens
    }),
    totalTokens,
    recorded:
      basis.recorded.sessions > 0
        ? {
            sessions: basis.recorded.sessions,
            unknownModelSessions: recordedUnknownModelSessions
          }
        : null,
    calculated: {
      usd: calculatedUsd,
      sessions: basis.calculated.sessions,
      pricingAsOf: PRICING_AS_OF
    },
    unpriced: {
      tokens: basis.unpriced.tokens,
      calls: unpricedCalls,
      sessions: basis.unpriced.sessions
    },
    subscription,
    caveats: { unreadableCostStates, sessionsWithMultipleSnapshots }
  };
}
