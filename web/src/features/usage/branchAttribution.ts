import type { PrLink, SessionRecord } from "../sessions/types";
import {
  addLocalDays,
  dayStartOf,
  UNKNOWN_MODEL_LABEL,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";
import { estimateCost } from "./pricingSnapshot";

/**
 * 分支与 PR 成本归因（Issue #415）的纯函数模型。
 *
 * 三个分母必须分开读（设计规格 §2.2）：
 *
 * - 行内成本条：`costUsd / maxBranchCost` —— 行与行之间的比较；
 * - 占比：`costUsd / total.costUsd` —— 项目内份额；
 * - PR 覆盖：`prLinkedCostUsd / costUsd` —— 本行内部的构成。
 *
 * 守恒关系（都是测试锁死的）：
 *
 * - `Σ 分支行（含特殊行）costUsd === total.costUsd`（定义即如此，按行求和）；
 * - `Σ PrRow.costUsd === total.prLinkedCostUsd`（一个会话 k 个 PR 时成本均分）；
 * - 一个会话跨分支时按**记录**归属，切分后各分支之和 === 该会话成本。
 *
 * 这里不读时钟、不读 `.git`、不发网络请求；`now` 由页面传入，与页头成本
 * KPI 共用同一份 tick。窗口口径与 `aggregateRange` 完全一致：只筛左界
 * `record.timestamp >= startTs`，不设右界。
 */

export type BranchKind = "named" | "detached" | "unlabeled";

const REFS_HEADS_PREFIX = "refs/heads/";
const DETACHED_KEY = "HEAD";
const UNLABELED_KEY = "";
const DETACHED_LABEL = "HEAD（detached）";
const UNLABELED_LABEL = "未标分支";

/** 分支名超过 32 个码位才截断；保留「类型前缀 + … + 末 18 个码位」。 */
const BRANCH_LABEL_MAX = 32;
const BRANCH_PREFIX_MAX = 12;
const BRANCH_TAIL_MAX = 18;

export type BranchRow = {
  /** 归一后的原始分支名 / `"HEAD"` / `""`；仅内存与 React key，不进 DOM。 */
  key: string;
  kind: BranchKind;
  /** 显示名：分支名 / `HEAD（detached）` / `未标分支`。 */
  label: string;
  /** 中段截断后的显示名；特殊行与 label 相同。 */
  shortLabel: string;
  /** 命名分支的稳定别名「分支 1」…；特殊行为 null。 */
  alias: string | null;
  costUsd: number;
  /** false = 该行有未定价记录，`costUsd` 只是已定价子集。 */
  known: boolean;
  unpricedRecords: number;
  unpricedTokens: number;
  tokens: number;
  /** 有记录落在该分支的**去重会话数**（可跨行）。 */
  sessions: number;
  records: number;
  firstTs: number | null;
  lastTs: number | null;
  /** 该分支涉及的 PR 去重键。 */
  prIds: string[];
  /** 该分支中「所属会话有 ≥1 个 PR」的已定价成本。 */
  prLinkedCostUsd: number;
  prLinkedSessions: number;
};

export type PrBranchSplit = {
  branchKey: string;
  costUsd: number;
  /** 本 PR 内部占比，和为 1（PR 成本为 0 时为 0）。 */
  share: number;
};

export type PrRow = {
  /** 内部去重键（**不含**仓库名原文），不渲染。 */
  key: string;
  number: number;
  /** `#397`；同号不同仓库时第二条起写 `#397（2）`。 */
  label: string;
  costUsd: number;
  known: boolean;
  tokens: number;
  sessions: number;
  branches: PrBranchSplit[];
};

export type BranchAttribution = {
  /** 与页面成本读数同窗口（只筛左界）。 */
  window: { startTs: number; days: number };
  project: { key: string } | null;
  total: {
    /** 已定价部分。 */
    costUsd: number;
    /** false = 有未定价记录，`costUsd` 只是已定价子集。 */
    known: boolean;
    unpricedRecords: number;
    unpricedTokens: number;
    tokens: number;
    /** 项目内去重会话数。 */
    sessions: number;
    records: number;
    /** 有 PR 会话的已定价成本。 */
    prLinkedCostUsd: number;
    prLinkedSessions: number;
    prCount: number;
  };
  /** 全部命名分支，成本降序。 */
  branches: BranchRow[];
  /** detached、unlabeled，固定顺序（detached 在前）。 */
  special: BranchRow[];
  /** 全部 PR，成本降序。 */
  prs: PrRow[];
};

export type NormalizedBranch = {
  key: string;
  kind: BranchKind;
  label: string;
};

/**
 * `refs/heads/feat/x` → `feat/x`（只去这一个前缀）；大小写不改（git ref
 * 大小写敏感）。`HEAD` 单独成行，空 / 缺失记「未标分支」。
 */
export function normalizeGitBranch(raw: string | undefined): NormalizedBranch {
  if (raw === undefined) {
    return { key: UNLABELED_KEY, kind: "unlabeled", label: UNLABELED_LABEL };
  }
  const name = raw.startsWith(REFS_HEADS_PREFIX) ? raw.slice(REFS_HEADS_PREFIX.length) : raw;
  if (name.length === 0) {
    return { key: UNLABELED_KEY, kind: "unlabeled", label: UNLABELED_LABEL };
  }
  if (name === "HEAD") {
    return { key: DETACHED_KEY, kind: "detached", label: DETACHED_LABEL };
  }
  return { key: name, kind: "named", label: name };
}

/**
 * 中段截断（码位级，不会切断代理对）：
 *
 * - ≤32 码位原样；
 * - 首个 `/` 之前的前缀（含 `/`）≤ 12 → `前缀…末 18 个码位`；
 * - 否则 `前 12 个码位…末 18 个码位`。
 *
 * 这只是版式措施，不是隐私手段；真正的隐私开关在组件层。
 */
export function formatBranchLabel(name: string): string {
  const chars = Array.from(name);
  if (chars.length <= BRANCH_LABEL_MAX) return name;

  const slash = name.indexOf("/");
  if (slash > 0 && slash + 1 <= BRANCH_PREFIX_MAX) {
    return `${chars.slice(0, slash + 1).join("")}…${chars.slice(-BRANCH_TAIL_MAX).join("")}`;
  }
  return `${chars.slice(0, BRANCH_PREFIX_MAX).join("")}…${chars.slice(-BRANCH_TAIL_MAX).join("")}`;
}

/** 码位字典序，避免 `localeCompare` 随环境变化。 */
function compareCodePoints(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done && y.done) return 0;
    if (x.done) return -1;
    if (y.done) return 1;
    const xc = x.value.codePointAt(0) ?? 0;
    const yc = y.value.codePointAt(0) ?? 0;
    if (xc !== yc) return xc - yc;
  }
}

/** 一条记录的四类 token 之和。 */
function tokensOf(record: SessionRecord): number {
  const usage = record.usage;
  if (!usage) return 0;
  return (
    (usage.inputTokens ?? 0) +
    (usage.outputTokens ?? 0) +
    (usage.cacheCreationTokens ?? 0) +
    (usage.cacheReadTokens ?? 0)
  );
}

function usageTotals(usage: NonNullable<SessionRecord["usage"]>): UsageTotals {
  return {
    input: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    cacheCreation: usage.cacheCreationTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0
  };
}

type RecordCost = {
  /** 已定价金额；未定价记录为 0。 */
  usd: number;
  /** 该记录带 usage 且模型未定价时 token 数；否则 0。 */
  unpricedTokens: number;
  unpriced: boolean;
};

/**
 * 逐记录计价——与页头「按模型汇总后计价」数学等价（计价线性）。一条记录
 * 只落一个分支桶；未定价记录不进金额，但仍计 token / records / 时间窗。
 */
function recordCost(record: SessionRecord): RecordCost {
  const usage = record.usage;
  if (!usage) return { usd: 0, unpricedTokens: 0, unpriced: false };
  const estimate = estimateCost(usageTotals(usage), record.model ?? UNKNOWN_MODEL_LABEL);
  if ("unknownModel" in estimate) {
    return { usd: 0, unpricedTokens: tokensOf(record), unpriced: true };
  }
  return { usd: estimate.usd, unpricedTokens: 0, unpriced: false };
}

type BranchAccumulator = {
  key: string;
  kind: BranchKind;
  label: string;
  costUsd: number;
  unpricedRecords: number;
  unpricedTokens: number;
  tokens: number;
  records: number;
  sessionIds: Set<number>;
  prLinkedSessionIds: Set<number>;
  prLinkedCostUsd: number;
  firstTs: number | null;
  lastTs: number | null;
  /** 内部 PR 去重键（`repository\0number`），收尾时映射为对外的 key。 */
  prInternalIds: Set<string>;
};

type PrAccumulator = {
  internalId: string;
  number: number;
  repository: string | null;
  costUsd: number;
  tokens: number;
  hasUnpriced: boolean;
  sessionIds: Set<number>;
  branches: Map<string, number>;
};

function branchAccumulator(branch: NormalizedBranch): BranchAccumulator {
  return {
    key: branch.key,
    kind: branch.kind,
    label: branch.label,
    costUsd: 0,
    unpricedRecords: 0,
    unpricedTokens: 0,
    tokens: 0,
    records: 0,
    sessionIds: new Set(),
    prLinkedSessionIds: new Set(),
    prLinkedCostUsd: 0,
    firstTs: null,
    lastTs: null,
    prInternalIds: new Set()
  };
}

/** 同 `(repository, number)` 只保留时间最早的一条；无有效编号的链接丢弃。 */
function dedupePrLinks(links: readonly PrLink[]): Map<string, PrLink> {
  const deduped = new Map<string, PrLink>();
  for (const link of links) {
    const number = link.number;
    if (!Number.isFinite(number) || !Number.isInteger(number) || number <= 0) continue;
    const repository =
      typeof link.repository === "string" && link.repository.length > 0 ? link.repository : null;
    const timestamp =
      typeof link.timestamp === "number" && Number.isFinite(link.timestamp) ? link.timestamp : null;
    const internalId = `${repository ?? ""}\u0000${number}`;
    const existing = deduped.get(internalId);
    if (existing) {
      const existingTs = existing.timestamp ?? Number.POSITIVE_INFINITY;
      const nextTs = timestamp ?? Number.POSITIVE_INFINITY;
      if (nextTs < existingTs) deduped.set(internalId, { number, repository, timestamp });
      continue;
    }
    deduped.set(internalId, { number, repository, timestamp });
  }
  return deduped;
}

function toRow(accumulator: BranchAccumulator, alias: string | null): BranchRow {
  return {
    key: accumulator.key,
    kind: accumulator.kind,
    label: accumulator.label,
    shortLabel: accumulator.kind === "named" ? formatBranchLabel(accumulator.label) : accumulator.label,
    alias,
    costUsd: accumulator.costUsd,
    known: accumulator.unpricedRecords === 0,
    unpricedRecords: accumulator.unpricedRecords,
    unpricedTokens: accumulator.unpricedTokens,
    tokens: accumulator.tokens,
    sessions: accumulator.sessionIds.size,
    records: accumulator.records,
    firstTs: accumulator.firstTs,
    lastTs: accumulator.lastTs,
    prIds: [],
    prLinkedCostUsd: accumulator.prLinkedCostUsd,
    prLinkedSessions: accumulator.prLinkedSessionIds.size
  };
}

function compareNamedBranches(a: BranchAccumulator, b: BranchAccumulator): number {
  return (
    b.costUsd - a.costUsd ||
    b.tokens - a.tokens ||
    compareCodePoints(a.label, b.label) ||
    compareCodePoints(a.key, b.key)
  );
}

/**
 * 把某个项目在窗口内的会话折成分支表 + PR 行。
 *
 * @param inputs 逐会话的扫描输入（`useUsageOverview` 的 `inputs`）
 * @param days 页面窗口天数（与页头成本读数同源）
 * @param now 页面 tick 的「现在」；纯函数不读 `Date.now()`
 * @param activeKey 项目分组键（`projectLabel`）；为 null 时返回空模型
 */
export function buildBranchAttribution(
  inputs: readonly UsageSessionInput[],
  days: number,
  now: number,
  activeKey: string | null
): BranchAttribution {
  const windowDays = Math.max(1, Math.floor(days));
  const startTs = addLocalDays(dayStartOf(now), -(windowDays - 1));
  const matchesProject = activeKey !== null && inputs.some((input) => input.projectLabel === activeKey);

  const branches = new Map<string, BranchAccumulator>();
  const prAccumulators = new Map<string, PrAccumulator>();
  const projectSessions = new Set<number>();
  const prLinkedSessions = new Set<number>();
  let totalCostUsd = 0;
  let totalTokens = 0;
  let totalRecords = 0;
  let totalUnpricedRecords = 0;
  let totalUnpricedTokens = 0;
  let totalPrLinkedCostUsd = 0;

  if (activeKey !== null) {
    inputs.forEach((input, sessionIndex) => {
      if (input.projectLabel !== activeKey) return;

      const inWindow = input.records.filter(
        (record) => Number.isFinite(record.timestamp) && record.timestamp >= startTs
      );
      if (inWindow.length === 0) return;

      // PR 归属以会话为单位：会话日志里出现 pr-link，它在窗口内的全部记录
      // 都算这个 PR 的关联成本（日志没有记录级 PR 字段，不猜）。
      const links = dedupePrLinks(input.prLinks ?? []);
      const linkList = [...links.values()];
      const linkCount = linkList.length;
      const isPrLinked = linkCount > 0;

      projectSessions.add(sessionIndex);
      if (isPrLinked) prLinkedSessions.add(sessionIndex);

      for (const link of linkList) {
        const internalId = `${link.repository ?? ""}\u0000${link.number}`;
        if (prAccumulators.has(internalId)) continue;
        prAccumulators.set(internalId, {
          internalId,
          number: link.number,
          repository: link.repository,
          costUsd: 0,
          tokens: 0,
          hasUnpriced: false,
          sessionIds: new Set(),
          branches: new Map()
        });
      }

      for (const record of inWindow) {
        const branch = normalizeGitBranch(record.gitBranch);
        let accumulator = branches.get(branch.key);
        if (!accumulator) {
          accumulator = branchAccumulator(branch);
          branches.set(branch.key, accumulator);
        }

        const tokens = tokensOf(record);
        const cost = recordCost(record);

        accumulator.records += 1;
        accumulator.tokens += tokens;
        accumulator.sessionIds.add(sessionIndex);
        accumulator.firstTs =
          accumulator.firstTs === null ? record.timestamp : Math.min(accumulator.firstTs, record.timestamp);
        accumulator.lastTs =
          accumulator.lastTs === null ? record.timestamp : Math.max(accumulator.lastTs, record.timestamp);
        if (cost.unpriced) {
          accumulator.unpricedRecords += 1;
          accumulator.unpricedTokens += cost.unpricedTokens;
        }
        accumulator.costUsd += cost.usd;

        totalRecords += 1;
        totalTokens += tokens;
        if (cost.unpriced) {
          totalUnpricedRecords += 1;
          totalUnpricedTokens += cost.unpricedTokens;
        }

        if (!isPrLinked) continue;

        accumulator.prLinkedSessionIds.add(sessionIndex);
        accumulator.prLinkedCostUsd += cost.usd;
        totalPrLinkedCostUsd += cost.usd;

        // 一个会话 k 个 PR：每条记录的已定价成本（与 token）均分给各 PR，
        // 因此 Σ PR 成本 = 该会话（及 total.prLinkedCostUsd）的成本。
        const costShare = cost.usd / linkCount;
        const tokenShare = tokens / linkCount;
        for (const link of linkList) {
          const internalId = `${link.repository ?? ""}\u0000${link.number}`;
          const pr = prAccumulators.get(internalId);
          if (!pr) continue;
          pr.costUsd += costShare;
          pr.tokens += tokenShare;
          pr.sessionIds.add(sessionIndex);
          if (cost.unpriced) pr.hasUnpriced = true;
          pr.branches.set(branch.key, (pr.branches.get(branch.key) ?? 0) + costShare);
          accumulator.prInternalIds.add(internalId);
        }
      }
    });
  }

  // PR 编号分配：同号不同仓库按仓库名排序，第一条 `#397`、之后 `#397（2）`。
  // key 使用内部序号派生的不透明串——仓库名不离开模型内部，更不进 DOM。
  const numberGroups = new Map<number, PrAccumulator[]>();
  for (const accumulator of prAccumulators.values()) {
    const group = numberGroups.get(accumulator.number);
    if (group) group.push(accumulator);
    else numberGroups.set(accumulator.number, [accumulator]);
  }

  type PrIdentity = { key: string; label: string; number: number };
  const identityById = new Map<string, PrIdentity>();
  for (const number of [...numberGroups.keys()].sort((a, b) => a - b)) {
    const group = numberGroups.get(number) ?? [];
    group.sort(
      (a, b) =>
        compareCodePoints(a.repository ?? "", b.repository ?? "") ||
        compareCodePoints(a.internalId, b.internalId)
    );
    group.forEach((accumulator, index) => {
      const label = index === 0 ? `#${number}` : `#${number}（${index + 1}）`;
      const key = index === 0 ? `pr:${number}` : `pr:${number}:${index + 1}`;
      identityById.set(accumulator.internalId, { key, label, number });
    });
  }

  const prs: PrRow[] = [...prAccumulators.values()].map((accumulator) => {
    const identity = identityById.get(accumulator.internalId)!;
    const branchesOfPr: PrBranchSplit[] = [...accumulator.branches.entries()]
      .map(([branchKey, costUsd]) => ({ branchKey, costUsd, share: 0 }))
      .sort((a, b) => b.costUsd - a.costUsd || compareCodePoints(a.branchKey, b.branchKey));
    for (const split of branchesOfPr) {
      split.share = accumulator.costUsd === 0 ? 0 : split.costUsd / accumulator.costUsd;
    }
    return {
      key: identity.key,
      number: accumulator.number,
      label: identity.label,
      costUsd: accumulator.costUsd,
      known: !accumulator.hasUnpriced,
      tokens: accumulator.tokens,
      sessions: accumulator.sessionIds.size,
      branches: branchesOfPr
    };
  });

  prs.sort(
    (a, b) =>
      b.costUsd - a.costUsd ||
      b.sessions - a.sessions ||
      a.number - b.number ||
      compareCodePoints(a.key, b.key)
  );

  // 命名分支：成本降序 → token 降序 → label 码位序 → key。别名在这个顺序
  // 上编号（基于**全部**命名分支，展开「显示全部」不会重排）。
  const namedAccumulators = [...branches.values()]
    .filter((accumulator) => accumulator.kind === "named")
    .sort(compareNamedBranches);
  const branchRows = namedAccumulators.map((accumulator, index) =>
    toRow(accumulator, `分支 ${index + 1}`)
  );

  const specialRows: BranchRow[] = [];
  const detached = branches.get(DETACHED_KEY);
  if (detached) specialRows.push(toRow(detached, null));
  const unlabeled = branches.get(UNLABELED_KEY);
  if (unlabeled) specialRows.push(toRow(unlabeled, null));

  // 把内部 PR id 换成对外 key；按编号升序、再按 key 码位序收敛，保证确定性。
  for (const row of [...branchRows, ...specialRows]) {
    const accumulator = [...branches.values()].find((item) => item.key === row.key);
    if (!accumulator) continue;
    row.prIds = [...accumulator.prInternalIds]
      .map((internalId) => identityById.get(internalId))
      .filter((identity): identity is PrIdentity => identity !== undefined)
      .sort((a, b) => a.number - b.number || compareCodePoints(a.key, b.key))
      .map((identity) => identity.key);
  }

  // total.costUsd 按行求和定义——分支切分守恒是恒等式，而不是浮点巧合。
  for (const row of [...branchRows, ...specialRows]) totalCostUsd += row.costUsd;

  return {
    window: { startTs, days: windowDays },
    project: matchesProject && activeKey !== null ? { key: activeKey } : null,
    total: {
      costUsd: totalCostUsd,
      known: totalUnpricedRecords === 0,
      unpricedRecords: totalUnpricedRecords,
      unpricedTokens: totalUnpricedTokens,
      tokens: totalTokens,
      sessions: projectSessions.size,
      records: totalRecords,
      prLinkedCostUsd: totalPrLinkedCostUsd,
      prLinkedSessions: prLinkedSessions.size,
      prCount: prs.length
    },
    branches: branchRows,
    special: specialRows,
    prs
  };
}
