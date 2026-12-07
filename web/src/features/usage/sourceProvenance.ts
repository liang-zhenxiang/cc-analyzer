import { totalsSum, type ProjectBucket, type SourceBucket, type UsageSource } from "./usageAggregations";

/**
 * 来源口径（Issue #447）：窗口与项目里的 token 有多少来自 Codex。
 *
 * 这是一条**注释**，不是新的 token 口径：每个 token 任选其来源，Claude 与
 * Codex 的合计恒等于既有总量。显示取整沿用成本口径带的最大余数法——
 * 两项各自四舍五入会出现 101%，而口径带一旦写着「合计」就必须真的合计得上。
 */

/** 固定行序：Claude 在前（既有来源），Codex 是后加入的那一支。 */
export const SOURCE_ORDER: readonly UsageSource[] = ["claude", "codex"];

/** 来源标签只此一份；UI 与测试读同一个常量。 */
export const SOURCE_LABELS: Record<UsageSource, string> = {
  claude: "Claude",
  codex: "Codex"
};

export type SourceProvenance = {
  totalTokens: number;
  tokens: Record<UsageSource, number>;
  sessions: Record<UsageSource, number>;
  /** 原始占比 0..1，两项之和为 1（totalTokens > 0 时）。 */
  shares: Record<UsageSource, number>;
  /** 显示用整数百分比，最大余数法取整，两项之和恒为 100。 */
  percents: Record<UsageSource, number>;
  /** 「本窗口 X% token 来自 Codex」里的 X；不足 1% 时是 `<1%`。 */
  codexPercentLabel: string;
};

function nonNegative(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 两项的最大余数法：先 floor，剩余名额按小数部分补；并列时 Claude 优先。
 * 同一输入每次得到同一组整数。
 */
export function apportionSourcePercents(tokens: Record<UsageSource, number>): Record<UsageSource, number> {
  const safe: Record<UsageSource, number> = {
    claude: nonNegative(tokens.claude),
    codex: nonNegative(tokens.codex)
  };
  const total = safe.claude + safe.codex;
  const result: Record<UsageSource, number> = { claude: 0, codex: 0 };
  if (total <= 0) return result;

  const remainders: Array<{ source: UsageSource; remainder: number }> = [];
  let assigned = 0;
  for (const source of SOURCE_ORDER) {
    const raw = (safe[source] / total) * 100;
    const floor = Math.floor(raw);
    result[source] = floor;
    assigned += floor;
    remainders.push({ source, remainder: raw - floor });
  }

  let remaining = 100 - assigned;
  remainders.sort(
    (a, b) =>
      b.remainder - a.remainder ||
      SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source)
  );
  for (let index = 0; index < remainders.length && remaining > 0; index += 1) {
    result[remainders[index].source] += 1;
    remaining -= 1;
  }
  return result;
}

/** 与成本口径带同一条显示规则：占比为正但取整为 0 时写 `<1%`，真 0 才是 `0%`。 */
export function sourcePercentLabel(percent: number, share: number): string {
  if (share > 0 && percent === 0) return "<1%";
  return `${percent}%`;
}

function emptySourceRecord(): Record<UsageSource, number> {
  return { claude: 0, codex: 0 };
}

/**
 * 窗口级来源口径。没有任何 Codex token 时返回 `null`——调用方据此整块不
 * 渲染，纯 Claude 用户的页面不出现一行「0%」的噪音。
 */
export function buildSourceProvenance(
  sourceTotals: ReadonlyMap<UsageSource, SourceBucket> | undefined
): SourceProvenance | null {
  const tokens = emptySourceRecord();
  const sessions = emptySourceRecord();
  for (const source of SOURCE_ORDER) {
    const bucket = sourceTotals?.get(source);
    if (!bucket) continue;
    tokens[source] = nonNegative(totalsSum(bucket));
    sessions[source] = nonNegative(bucket.sessions);
  }

  const totalTokens = tokens.claude + tokens.codex;
  if (tokens.codex <= 0) return null;

  const shares: Record<UsageSource, number> = {
    claude: totalTokens > 0 ? tokens.claude / totalTokens : 0,
    codex: totalTokens > 0 ? tokens.codex / totalTokens : 0
  };
  const percents = apportionSourcePercents(tokens);
  return {
    totalTokens,
    tokens,
    sessions,
    shares,
    percents,
    codexPercentLabel: sourcePercentLabel(percents.codex, shares.codex)
  };
}

export type ProjectSourceSplit = {
  hasClaude: boolean;
  hasCodex: boolean;
  tokens: Record<UsageSource, number>;
  percents: Record<UsageSource, number>;
  shares: Record<UsageSource, number>;
  /** 行内小字：`含 Codex 32%`。只给含 Codex 的项目用。 */
  note: string;
};

/**
 * 单个项目的来源拆分。没有 `bySource`（手造 / 旧聚合）或没有 Codex token
 * 时返回 `null`：行内不挂标注，页面行为与 #445 之前一致。
 */
export function projectSourceSplit(bucket: ProjectBucket): ProjectSourceSplit | null {
  if (!bucket.bySource) return null;
  const tokens = emptySourceRecord();
  for (const source of SOURCE_ORDER) {
    const sourceBucket = bucket.bySource.get(source);
    if (sourceBucket) tokens[source] = nonNegative(totalsSum(sourceBucket));
  }
  const totalTokens = tokens.claude + tokens.codex;
  if (tokens.codex <= 0 || totalTokens <= 0) return null;

  const shares: Record<UsageSource, number> = {
    claude: tokens.claude / totalTokens,
    codex: tokens.codex / totalTokens
  };
  const percents = apportionSourcePercents(tokens);
  return {
    hasClaude: tokens.claude > 0,
    hasCodex: true,
    tokens,
    percents,
    shares,
    note: `含 Codex ${sourcePercentLabel(percents.codex, shares.codex)}`
  };
}

/**
 * 项目榜脚注里的一句拆分。两边都有时写两个百分比；只有 Codex 时直说
 * 「全部来自 Codex」——不要让读者从「Claude 0%」里自己推。
 */
export function projectSourceClause(split: ProjectSourceSplit): string {
  if (!split.hasClaude) return "全部来自 Codex";
  return `Claude ${sourcePercentLabel(split.percents.claude, split.shares.claude)} · Codex ${sourcePercentLabel(split.percents.codex, split.shares.codex)}`;
}
