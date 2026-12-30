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
import { formatProjectPath } from "../../lib/format";

/**
 * 跨来源对比（Issue #463）：把窗口里的 token 按 `source` 拆成 Claude / Codex
 * 两份并排读数。
 *
 * 口径纪律（设计稿 §4.2）：
 * - **只比总量与比例**。两侧四类 token 的分类与缓存映射不同，四类构成不可
 *   跨来源比较，所以模型层不暴露四类数组，只给总量与各自缓存命中率。
 * - **成本分开估算、永不合计**。顶层返回类型刻意没有 `totalTokens` /
 *   `totalUsd`（「按项目对照」行只暴露 `totalTokens`，同样没有 `totalUsd`）：
 *   分母只留在函数内部，渲染层就没有机会画一个「合计成本」大数字。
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

/** 单个项目在单个来源下的读数；`usd` 口径与 `CrossSourceSide` 相同。 */
export type CrossSourceProjectSide = {
  source: UsageSource;
  tokens: number;
  /** 该来源该项目在窗口内有任意记录的会话数（与 `CrossSourceSide.sessions` 同口径）。 */
  sessions: number;
  /**
   * 该侧该项目的全部模型都可定价时是金额；任一模型未定价时为 null。
   * tokens 为 0 时是 0（渲染层按 tokens === 0 显示「—」，不印 $0.00 假零）。
   */
  usd: number | null;
  unpricedModels: string[];
};

/**
 * 跨来源「按项目对照」的一行：同一物理项目下 Claude 与 Codex 并排。
 * 刻意没有 `totalUsd`——成本永不合计；`totalTokens` 只是两侧 token 之和。
 */
export type CrossSourceProjectRow = {
  /**
   * 内部分组键：trim 后的 `projectPath`（优先）或 `projectLabel`；`""` 表示
   * 未归属项目。只作 React key / 排序键，**不渲染进 DOM**（可能是本机路径）。
   */
  projectKey: string;
  /** 显示名：`formatProjectPath` 口径（basename / 去掉前导 `-` 的标签 / 「未归属项目」）。 */
  projectLabel: string;
  claude: CrossSourceProjectSide;
  codex: CrossSourceProjectSide;
  totalTokens: number;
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
  /**
   * 按项目对照行（Issue #565）：按规范化项目身份（`projectPath` 优先、
   * 缺失时回退 `projectLabel`）合并同一物理项目的两个来源；只保留至少一侧
   * tokens > 0 的项目，按 totalTokens 降序、同值按 projectKey 码元序；
   * 无 totalUsd。
   */
  projects: CrossSourceProjectRow[];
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
 * 一份窗口过滤后的原始累加（按来源）：会话数、非空项目标签、四类总量、
 * 模型桶与日序列。`buildSide` 与「按项目对照」共用它——两处不写第二套求和。
 */
type SourceAccumulation = {
  sessions: number;
  projectLabels: Set<string>;
  totals: UsageTotals;
  modelTotals: Map<string, UsageTotals>;
  dailyByDay: Map<number, number>;
};

function accumulateSource(
  inputs: readonly UsageSessionInput[],
  source: UsageSource,
  startTs: number
): SourceAccumulation {
  const bucket: SourceAccumulation = {
    sessions: 0,
    projectLabels: new Set(),
    totals: emptyTotals(),
    modelTotals: new Map(),
    dailyByDay: new Map()
  };

  for (const input of inputs) {
    if ((input.source ?? "claude") !== source) continue;
    const inWindow = input.records.filter((record) => record.timestamp >= startTs);
    if (inWindow.length === 0) continue;

    // 会话数：窗口内**有任意记录**的会话（与页面 KPI 的会话口径一致），
    // 不要求该会话有 usage。项目数只认非空 projectLabel——空标签仍算会话，
    // 但不冒充一个项目。
    bucket.sessions += 1;
    if (input.projectLabel) bucket.projectLabels.add(input.projectLabel);

    for (const record of inWindow) {
      const usage = record.usage;
      if (!usage) continue;
      addUsage(bucket.totals, usage);

      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let modelBucket = bucket.modelTotals.get(model);
      if (!modelBucket) {
        modelBucket = emptyTotals();
        bucket.modelTotals.set(model, modelBucket);
      }
      addUsage(modelBucket, usage);

      const day = dayStartOf(record.timestamp);
      bucket.dailyByDay.set(day, (bucket.dailyByDay.get(day) ?? 0) + usageTokens(usage));
    }
  }

  return bucket;
}

type PricedModel = {
  id: string;
  tokens: number;
  priced: boolean;
  usd: number | null;
};

/**
 * 逐模型计价（共享 helper）：每个模型按 `(model)` 桶调用 `estimateCost`
 * （自定义价优先），按 token 降序、同值按 id 码元排序（`localeCompare` 与
 * 既有行为一致）。
 */
function priceModels(modelTotals: ReadonlyMap<string, UsageTotals>): PricedModel[] {
  return [...modelTotals.entries()]
    .map(([id, bucket]) => {
      const cost = estimateCost(bucket, id);
      return {
        id,
        tokens: totalsSum(bucket),
        priced: !("unknownModel" in cost),
        usd: "usd" in cost ? cost.usd : null
      };
    })
    .sort((a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id));
}

/**
 * 成本：逐模型定价，任一模型未收录就整侧 `null`——绝不把可定价部分先
 * 加起来当该侧金额（同 `weeklyDigest.usdOf` 的立场）。
 */
function summarizeCosts(models: readonly PricedModel[]): {
  usd: number | null;
  unpricedModels: string[];
} {
  let pricedUsd = 0;
  const unpricedModels: string[] = [];
  for (const model of models) {
    if (model.usd === null) {
      unpricedModels.push(model.id);
      continue;
    }
    pricedUsd += model.usd;
  }
  return {
    usd: unpricedModels.length > 0 ? null : pricedUsd,
    unpricedModels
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
  const bucket = accumulateSource(inputs, source, startTs);
  const tokens = totalsSum(bucket.totals);
  const priced = priceModels(bucket.modelTotals);
  const models: CrossSourceModel[] = priced.map((model) => ({
    ...model,
    share: tokens > 0 ? model.tokens / tokens : 0
  }));
  const { usd, unpricedModels } = summarizeCosts(priced);

  const cacheDenominator =
    bucket.totals.input + bucket.totals.cacheCreation + bucket.totals.cacheRead;

  return {
    ...emptySide(source),
    tokens,
    sessions: bucket.sessions,
    projects: bucket.projectLabels.size,
    cacheHitRate: cacheDenominator > 0 ? bucket.totals.cacheRead / cacheDenominator : null,
    usd,
    unpricedModels,
    models,
    modelCount: models.length,
    daily: dayStarts.map((day) => bucket.dailyByDay.get(day) ?? 0)
  };
}

function projectSide(
  source: UsageSource,
  inputs: readonly UsageSessionInput[],
  startTs: number
): CrossSourceProjectSide {
  const bucket = accumulateSource(inputs, source, startTs);
  const tokens = totalsSum(bucket.totals);
  const { usd, unpricedModels } = summarizeCosts(priceModels(bucket.modelTotals));
  return { source, tokens, sessions: bucket.sessions, usd, unpricedModels };
}

/** 按 `projectLabel` 的 UTF-16 码元序比较（不依赖 locale）。 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type ProjectGroup = {
  key: string;
  /** 组内第一个非空（trim 后）真实路径 / 标签，只用于生成显示名。 */
  path?: string;
  label?: string;
  inputs: UsageSessionInput[];
};

/**
 * 规范化项目身份：优先 `projectPath`（Claude 与 Codex 输入都带真实 cwd），
 * 缺失时回退 `projectLabel`；两者都空（含纯空白）归入 `""` 桶。
 *
 * 不能只按 `projectLabel` 分组：Claude 的 label 是编码目录名（`-repo-x`），
 * Codex 的是 cwd 末段（`x`），同一物理项目永远对不上。
 */
function projectIdentity(input: UsageSessionInput): { key: string; path: string; label: string } {
  const path = (input.projectPath ?? "").trim();
  const label = (input.projectLabel ?? "").trim();
  return { key: path || label, path, label };
}

/**
 * 组显示名：取组内第一个非空 `projectPath`（basename 口径）；没有路径时
 * 取第一个非空 `projectLabel`（去掉前导 `-`）；两者都空显示「未归属项目」。
 */
function groupDisplayName(group: ProjectGroup): string {
  if (group.path) {
    const fromPath = formatProjectPath(group.label ?? "", group.path);
    if (fromPath) return fromPath;
  }
  if (group.label) {
    const fromLabel = formatProjectPath(group.label, undefined);
    if (fromLabel) return fromLabel;
  }
  return "未归属项目";
}

/**
 * 按项目对照（Issue #565）：按规范化项目身份分桶，每项目每来源走
 * 与 `buildSide` 相同的 `accumulateSource` + `priceModels` 口径。
 *
 * 两个来源都没有可识别身份（`projectPath` 与 `projectLabel` 均空）的输入
 * 保留为一个「未归属项目」桶（`projectKey: ""`），而不是像项目分布那样
 * 静默丢弃——否则这部分 token 会在对照表里凭空消失，读出来的「项目合计」
 * 对不上面板读数。只保留至少一侧 tokens > 0 的项目；两侧成本分开，
 * 行上没有合计金额。
 */
function buildProjects(
  inputs: readonly UsageSessionInput[],
  startTs: number
): CrossSourceProjectRow[] {
  const groups = new Map<string, ProjectGroup>();
  for (const input of inputs) {
    const { key, path, label } = projectIdentity(input);
    let group = groups.get(key);
    if (!group) {
      group = { key, inputs: [] };
      groups.set(key, group);
    }
    if (!group.path && path) group.path = path;
    if (!group.label && label) group.label = label;
    group.inputs.push(input);
  }

  const rows: CrossSourceProjectRow[] = [];
  for (const group of groups.values()) {
    const claude = projectSide("claude", group.inputs, startTs);
    const codex = projectSide("codex", group.inputs, startTs);
    if (claude.tokens <= 0 && codex.tokens <= 0) continue;
    rows.push({
      projectKey: group.key,
      projectLabel: groupDisplayName(group),
      claude,
      codex,
      totalTokens: claude.tokens + codex.tokens
    });
  }

  return rows.sort(
    (a, b) => b.totalTokens - a.totalTokens || compareCodeUnits(a.projectKey, b.projectKey)
  );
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
    hasCodex: true,
    projects: buildProjects(inputs, startTs)
  };
}
