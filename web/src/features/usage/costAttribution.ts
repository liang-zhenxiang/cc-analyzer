import {
  LEDGER_CLASS_ORDER,
  buildCostLedger,
  formatSharePercent,
  type CostLedger,
  type LedgerClassKey
} from "../sessions/costLedger";
import { PRICING_AS_OF } from "./pricingSnapshot";
import type { UsageSessionInput } from "./usageAggregations";
import { sessionTitle } from "../sessions/metadataCache";

/**
 * 成本归因（Issue #429）的纯逻辑层：回答「**这次为什么特别贵**」。
 *
 * 账单（`costLedger.ts`）只给绝对数字与占比；一张占比表说不出「贵」——贵
 * 不贵要有参照物。本模块构造一个「同类会话」组（同项目、token 总量在目标的
 * 0.5×～2× 之间、排除自身），把目标会话的四个计费科目与组内中位数并排，
 * 再指出偏离最远的一项。它不猜任务语义、不给建议、不换一套定价——四个科目
 * 与金额全部来自 `buildCostLedger`，本模块只做「同口径的分组与比较」。
 *
 * 不能抹平的三条：
 *
 * - **不知道就不判断。** 目标会话一次可定价调用都没有（`totalUsd` 为 null 或
 *   0）时，占比没有分母；同类会话不足 5 个时，中位数不是一个基线。两种情形
 *   都返回「不判断」形态并给出原因，绝不把 1～2 个样本的均值冒充基线。
 * - **未定价的会话不进对照。** 与 `buildCostLedger` 的 `unpriced*` 口径一致：
 *   一个会话如果总额算不出来，它的四个占比就是「不知道」，把它当成 0 会凭空
 *   拉低中位数。
 * - **倍数为 null 不是 0。** 组中位占比为 0 时，「它是中位数的几倍」这个问题
 *   没有答案（分母为 0）；返回 `null` 让界面印「—」，而不是编一个 Infinity。
 */

/** 同类组的最小样本数。不足时不做判断（Issue #429 的硬门槛）。 */
export const MIN_COMPARABLE_SESSIONS = 5;

/** 规模可比的下界（含）：候选 token 总量 ≥ 目标 × 0.5。 */
export const MIN_SCALE_RATIO = 0.5;

/** 规模可比的上界（含）：候选 token 总量 ≤ 目标 × 2。 */
export const MAX_SCALE_RATIO = 2;

/** 四个科目的显示名，顺序由 `LEDGER_CLASS_ORDER` 决定。 */
export const ATTRIBUTION_CLASS_LABELS: Record<LedgerClassKey, string> = {
  input: "输入",
  output: "输出",
  cacheWrite: "缓存写入",
  cacheRead: "缓存读取"
};

/** 选择器的一项：一个会话在「成本最高」排序里的位置与读数。 */
export type CostSessionOption = {
  /** 在调用方 `inputs` 数组里的下标——选择器用它做稳定身份。 */
  index: number;
  label: string;
  projectLabel: string;
  /** 与 `buildCostLedger().totalUsd` 同口径：null = 一次可定价调用都没有。 */
  totalUsd: number | null;
  /** 四类 token 之和（含未定价调用的量），只用于规模比较与展示。 */
  totalTokens: number;
};

/** 一个科目的对照行。 */
export type CostAttributionRow = {
  key: LedgerClassKey;
  label: string;
  /** 目标会话该科目的可定价 token；未定价调用的量不进这里。 */
  tokens: number;
  /** 目标会话该科目的估算金额。 */
  usd: number;
  /** 目标会话该科目占其可定价总额的比例（0～1）。 */
  share: number;
  /** 同类组该科目占比的中位数（0～1）；组为空时为 0。 */
  medianShare: number;
  /** 目标 share ÷ 组中位 share；组中位为 0 时为 null（不是 Infinity）。 */
  multiple: number | null;
};

export type CostAttributionTarget = {
  index: number;
  label: string;
  projectLabel: string;
  /** 同类组按这个会话的可定价总额建；「不判断」形态里也可能是 null。 */
  totalUsd: number | null;
  totalTokens: number;
};

/** 判断成立：目标会话有可定价总额，且同类组样本 ≥ 5。 */
export type CostAttributionComparison = {
  status: "ok";
  target: CostAttributionTarget;
  /** 固定四行，顺序同 `LEDGER_CLASS_ORDER`，含 0 行。 */
  rows: CostAttributionRow[];
  /** 同类组里「有可定价总额」的会话数（不含目标自身）。 */
  sampleCount: number;
  /** 按 |log2(倍数)| 选出的最离群科目；全部为 1 或 null 时是 null。 */
  outlier: CostAttributionRow | null;
  /** 直接透传目标会话账单的定价快照日期。 */
  pricingAsOf: string;
  /** 直接透传目标会话账单的未定价口径。 */
  unpricedCalls: number;
  unpricedTokens: number;
  unpricedModels: string[];
};

/**
 * 不做判断：样本不足、目标算不出钱、或根本没有会话。
 *
 * `target` 在「没有会话」时为 null；其余两种情形带回目标读数，让界面仍然
 * 能说清「是哪一个会话、为什么不做判断」。
 */
export type CostAttributionNoJudgement = {
  status: "no-judgement";
  reason: "empty" | "unpriced" | "sample";
  target: CostAttributionTarget | null;
  sampleCount: number;
  required: number;
  pricingAsOf: string;
  unpricedCalls: number;
  unpricedTokens: number;
  unpricedModels: string[];
};

export type CostAttribution = CostAttributionComparison | CostAttributionNoJudgement;

function sessionLabelOf(input: UsageSessionInput): string {
  return input.session ? sessionTitle(input.session) : input.projectLabel;
}

/**
 * 会话的 token 总量：四个科目的可定价 token + 未定价调用的 token。
 *
 * 规模比较要的是「这段会话读写了多少 token」，而不是「其中有多少能算钱」；
 * 未定价模型的量同样占上下文，不能从规模里消失。`costLedger` 恰好把两者
 * 分开存（`classes[].tokens` 与 `unpricedTokens`），相加即可，不需要重读记录。
 */
export function ledgerTokenTotal(ledger: CostLedger): number {
  let total = ledger.unpricedTokens;
  for (const line of ledger.classes) total += line.tokens;
  return total;
}

/**
 * 按可定价总额降序排的会话选项——选择器的数据源，也是「默认选谁」的唯一
 * 裁决处（界面不自己再排一遍）。
 *
 * `totalUsd` 为 null 的会话排最后：它们算不出钱，但仍留在列表里，否则用户
 * 会以为这批会话不存在。金额并列时 token 多的在前，再并列按标签与下标，
 * 保证同一份输入每次渲染的顺序一致。
 */
export function costSessionOptions(
  inputs: readonly UsageSessionInput[]
): CostSessionOption[] {
  const options = inputs.map((input, index) => {
    const ledger = buildCostLedger(input.records);
    return {
      index,
      label: sessionLabelOf(input),
      projectLabel: input.projectLabel,
      totalUsd: ledger.totalUsd,
      totalTokens: ledgerTokenTotal(ledger)
    };
  });

  return options.sort((left, right) => {
    if (left.totalUsd === null && right.totalUsd !== null) return 1;
    if (left.totalUsd !== null && right.totalUsd === null) return -1;
    if (
      left.totalUsd !== null &&
      right.totalUsd !== null &&
      left.totalUsd !== right.totalUsd
    ) {
      return right.totalUsd - left.totalUsd;
    }
    if (left.totalTokens !== right.totalTokens) return right.totalTokens - left.totalTokens;
    return (
      left.label.localeCompare(right.label) ||
      left.projectLabel.localeCompare(right.projectLabel) ||
      left.index - right.index
    );
  });
}

/** 中位数；空数组返回 0（调用方用「组为空」表达不知道，不靠这里编基线）。 */
export function medianOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** 倍数恰好为 1（浮点误差内）时不算「离群」。 */
const MULTIPLE_EPSILON = 1e-9;

/**
 * 最离群科目：按 |log2(倍数)| 取最大。
 *
 * 用 log2 而不是绝对差：2 倍与 0.5 倍是同一个偏离量级，而「占比 61% vs 60%」
 * 的绝对差只有 1 个百分点却可能是一个 1.02 倍的噪声。并列时保留行序（即
 * `LEDGER_CLASS_ORDER`）里的第一个，让同一份数据每次给出同一个结论。
 */
function selectOutlier(rows: readonly CostAttributionRow[]): CostAttributionRow | null {
  let best: CostAttributionRow | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    if (row.multiple === null) continue;
    if (Math.abs(row.multiple - 1) <= MULTIPLE_EPSILON) continue;
    const score = Math.abs(Math.log2(row.multiple));
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  return best;
}

/** 规模可比：0.5× ≤ 候选 token 总量 ≤ 2×（两端都含）。目标为 0 时恒 false。 */
function isComparableScale(targetTokens: number, candidateTokens: number): boolean {
  if (targetTokens <= 0) return false;
  return (
    candidateTokens >= targetTokens * MIN_SCALE_RATIO &&
    candidateTokens <= targetTokens * MAX_SCALE_RATIO
  );
}

function targetOf(input: UsageSessionInput, index: number, ledger: CostLedger): CostAttributionTarget {
  return {
    index,
    label: sessionLabelOf(input),
    projectLabel: input.projectLabel,
    totalUsd: ledger.totalUsd,
    totalTokens: ledgerTokenTotal(ledger)
  };
}

function noJudgement(
  reason: CostAttributionNoJudgement["reason"],
  target: CostAttributionTarget | null,
  sampleCount: number,
  ledger: CostLedger | null
): CostAttributionNoJudgement {
  return {
    status: "no-judgement",
    reason,
    target,
    sampleCount,
    required: MIN_COMPARABLE_SESSIONS,
    pricingAsOf: ledger?.pricingAsOf ?? PRICING_AS_OF,
    unpricedCalls: ledger?.unpricedCalls ?? 0,
    unpricedTokens: ledger?.unpricedTokens ?? 0,
    unpricedModels: ledger?.unpricedModels ?? []
  };
}

/**
 * 构造一次成本归因。
 *
 * `targetIndex` 是目标会话在 `inputs` 里的下标（选择器用 `costSessionOptions`
 * 给出）。越界或 `inputs` 为空时返回「没有会话」的不判断形态，不抛异常。
 */
export function buildCostAttribution(
  inputs: readonly UsageSessionInput[],
  targetIndex: number
): CostAttribution {
  const input = Number.isInteger(targetIndex) ? inputs[targetIndex] : undefined;
  if (!input) return noJudgement("empty", null, 0, null);

  const targetLedger = buildCostLedger(input.records);
  const target = targetOf(input, targetIndex, targetLedger);

  // 没有可定价总额 → 占比没有分母。未定价调用的量与模型仍透传，界面要说清
  // 「为什么算不出来」，而不是画一张四行全 0 的表。
  if (targetLedger.totalUsd === null || targetLedger.totalUsd <= 0) {
    return noJudgement("unpriced", target, 0, targetLedger);
  }

  const targetTokens = target.totalTokens;
  const peerShares: Record<LedgerClassKey, number[]> = {
    input: [],
    output: [],
    cacheWrite: [],
    cacheRead: []
  };
  let sampleCount = 0;

  for (let index = 0; index < inputs.length; index += 1) {
    // 排除自身按**下标**而不是路径：调用方可能传入同一路径的两个读数，
    // 它们仍是两次独立的样本，不该因为共享 path 就被一起抹掉。
    if (index === targetIndex) continue;
    const candidate = inputs[index];
    if (!candidate || candidate.projectLabel !== input.projectLabel) continue;

    const ledger = buildCostLedger(candidate.records);
    // 算不出总额的同类会话不参与占比：把「不知道」当 0 会拉低中位数，
    // 与账单的 unpriced* 口径冲突（见文件头第二条）。
    if (ledger.totalUsd === null || ledger.totalUsd <= 0) continue;
    if (!isComparableScale(targetTokens, ledgerTokenTotal(ledger))) continue;

    sampleCount += 1;
    for (const key of LEDGER_CLASS_ORDER) {
      const line = ledger.classes.find((item) => item.key === key);
      if (line) peerShares[key].push(line.share);
    }
  }

  if (sampleCount < MIN_COMPARABLE_SESSIONS) {
    return noJudgement("sample", target, sampleCount, targetLedger);
  }

  const rows: CostAttributionRow[] = LEDGER_CLASS_ORDER.map((key) => {
    const line = targetLedger.classes.find((item) => item.key === key);
    const share = line?.share ?? 0;
    const medianShare = medianOf(peerShares[key]);
    return {
      key,
      label: ATTRIBUTION_CLASS_LABELS[key],
      tokens: line?.tokens ?? 0,
      usd: line?.usd ?? 0,
      share,
      medianShare,
      // 分母为 0 时「几倍」没有答案；null 让界面印「—」。
      multiple: medianShare > 0 ? share / medianShare : null
    };
  });

  return {
    status: "ok",
    target,
    rows,
    sampleCount,
    outlier: selectOutlier(rows),
    pricingAsOf: targetLedger.pricingAsOf,
    unpricedCalls: targetLedger.unpricedCalls,
    unpricedTokens: targetLedger.unpricedTokens,
    unpricedModels: targetLedger.unpricedModels
  };
}

/**
 * 倍数的显示格式：null 是「算不出」，0 是「真的一点都没有」。
 *
 * 一位小数是常规写法（3.9× / 12.3×）；但小于 0.1 的比值如果也四舍五入到
 * 一位小数，0.04 会印成 `0.0×`——那不是「很小」，是「没有」。所以这条
 * 分支改用两位有效数字（0.04× / 0.004×），让「很小」保持可见。Issue #429
 * 要求极端比值**直接显示**，不折算成百分数。
 */
export function formatMultiple(multiple: number | null): string {
  if (multiple === null || !Number.isFinite(multiple)) return "—";
  if (multiple === 0) return "0×";
  if (multiple > 0 && multiple < 0.1) return `${Number(multiple.toPrecision(2))}×`;
  return `${multiple.toFixed(1)}×`;
}

/**
 * 结论句里的倍数用「倍」而不是表格里的 `×`：表格列是符号位，句子里是
 * 中文的自然读法（「3.9 倍」）。两者共用同一个数值格式化，只是量词不同。
 */
function multipleAsWords(multiple: number): string {
  return `${formatMultiple(multiple).slice(0, -1)} 倍`;
}

/**
 * 最离群项的一句话结论；没有离群项时返回 null。
 *
 * 只陈述读数，不解释原因（Issue #429「明确不做」：不从日志猜任务语义）。
 * 方向必须写清：高于中位数用「是…的 N 倍」，低于中位数用「只有…的 N 倍」
 * ——两者都叫「偏离」，但读者的行动完全不同。
 */
export function attributionConclusion(outlier: CostAttributionRow | null): string | null {
  if (!outlier || outlier.multiple === null) return null;
  const share = formatSharePercent(outlier.share, outlier.tokens);
  const median = formatSharePercent(outlier.medianShare, outlier.medianShare > 0 ? 1 : 0);
  if (outlier.multiple === 0) {
    return `${outlier.label}没有金额，同规模会话中位数占 ${median}。`;
  }
  if (outlier.multiple > 1) {
    return `${outlier.label}占 ${share}，是同规模会话中位数 ${median} 的 ${multipleAsWords(
      outlier.multiple
    )}。`;
  }
  return `${outlier.label}占 ${share}，只有同规模会话中位数 ${median} 的 ${multipleAsWords(
    outlier.multiple
  )}。`;
}

/** 「不判断」原因的一句话说明，界面与测试共用同一份文案。 */
export function noJudgementReason(result: CostAttributionNoJudgement): string {
  if (result.reason === "empty") return "本窗口还没有可用于归因的会话。";
  if (result.reason === "unpriced") {
    return "这个会话没有可定价的调用，算不出占比，不做判断。";
  }
  return `可比的会话只有 ${result.sampleCount} 个（需要至少 ${result.required} 个），不做判断。`;
}
