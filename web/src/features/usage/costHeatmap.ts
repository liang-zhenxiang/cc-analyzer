import { sessionTitle, type SessionMeta } from "../sessions/metadataCache";
import {
  UNKNOWN_MODEL_LABEL,
  addLocalDays,
  dayStartOf,
  totalsSum,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";
import { estimateCost } from "./pricingSnapshot";
import { countsAsMessage, levelOfCost, sessionKeyOf } from "./usageCalendar";

/**
 * 成本热点日历（Issue #476）：**日 × 项目** 的估算成本网格，回答「钱在哪几天、
 * 集中在哪个项目」。
 *
 * 口径与消耗日历（`usageCalendar.ts`）逐字相同：
 * - 只数 `kind === "user" | "assistant"` 且不是压缩摘要的记录；
 * - 成本按 `(day, project, model)` 分桶后逐模型 `estimateCost` 求和——拿日合计
 *   乘「某均价」会破坏逐模型计价；
 * - token 从记录自带的 `usage` 读（缺失为 0），模型缺失按 `UNKNOWN_MODEL_LABEL`；
 * - 色深档位 = 全部非零格子的四分位（Type 7），未定价格子不进分布。
 *
 * 与 `dayReview.ts` 的关系：下钻只复用它的**数据形状**（逐会话 token / 成本 /
 * 占比），不修改它的公开契约；本模块按同一份 inputs 另建「按 (day, project,
 * session, model) 分桶」的账，因为 `daySessionsOf` 没有项目维度。
 *
 * 窗口跟随页面的 7 / 30 / 90 区间选择器：`dayStarts` 从 `now` 的本地日开始
 * 向前数 `days` 个自然日，最后一列恒为今天，未来没有列。
 */

/** 没有项目标签的记录落在这一行：它是「不知道属于哪个项目」，不是「其他项目」。 */
export const UNKNOWN_PROJECT_LABEL = "未知项目";

/** 「其余项目」折尾行的稳定键；与真实项目标签不会重合。 */
export const OTHER_PROJECTS_KEY = "__other_projects__";

/** 最多展示的项目行数；其余并入一行「其他 N 个项目」。 */
export const DEFAULT_TOP_PROJECTS = 8;

export type CostHeatmapLevel = 0 | 1 | 2 | 3 | 4;

export type CostHeatmapCell = {
  dayStart: number;
  /** 四类 token 之和（与 totalsSum 同口径）。 */
  tokens: number;
  /** 已定价部分的估算成本（逐模型折算后求和）。 */
  costUsd: number;
  /** 存在未收录定价的模型：成本是部分已知，不是 0。 */
  hasUnknownCost: boolean;
  /** 未收录定价的模型的 token 数；用于行合计与图例的「未定价」标记。 */
  unpricedTokens: number;
  /** 有 token、但有模型未收录定价（全部或部分）。 */
  unpriced: boolean;
  /** user / assistant（非压缩摘要）记录条数。 */
  messages: number;
  /** 当天该项目有上述记录的会话数（按会话去重）。 */
  sessions: number;
  /** 四分位色深；0 = 无成本（未定价格也是 0，另由 `unpriced` 区分）。 */
  level: CostHeatmapLevel;
};

export type CostHeatmapFoldedProject = {
  label: string;
  path?: string;
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
  hasUnknownCost: boolean;
};

export type CostHeatmapRow = {
  /** 项目标签；折尾行是 `OTHER_PROJECTS_KEY`。 */
  key: string;
  /** 展示用标签（折尾行是「其他 N 个项目」）；项目名由 UI 走 formatProjectPath。 */
  label: string;
  path?: string;
  isOther: boolean;
  /** 这一行覆盖的真实项目标签；折尾行包含被并入的全部项目。 */
  projectLabels: string[];
  /** 折尾行的构成；普通行为空数组。 */
  foldedProjects: CostHeatmapFoldedProject[];
  cells: CostHeatmapCell[];
  costUsd: number;
  tokens: number;
  unpricedTokens: number;
  hasUnknownCost: boolean;
  messages: number;
};

export type CostHeatmap = {
  /** 列 = 本地自然日，左→右升序；最后一列恒为今天。 */
  dayStarts: number[];
  rows: CostHeatmapRow[];
  /** 非零成本格的四分位（Type 7）；没有非零成本格时为 null。 */
  quartiles: { q1: number; q2: number; q3: number } | null;
  totals: {
    costUsd: number;
    tokens: number;
    unpricedTokens: number;
    hasUnknownCost: boolean;
    sessions: number;
    messages: number;
    /** 窗口内的真实项目数（含被折尾的项目）。 */
    projects: number;
  };
  hasAnySessions: boolean;
  hasAnyTokens: boolean;
  hasAnyCost: boolean;
  windowStart: number;
  windowEnd: number;
  windowDays: number;
};

export type CostHeatmapOptions = {
  /** 最多项目行数；缺省 8。 */
  topProjects?: number;
};

export type CostHeatmapSessionRow = {
  path: string;
  title: string;
  projectLabel: string;
  projectPath?: string;
  /** 当天该会话的 token（四类和）。 */
  tokens: number;
  /** 当天该会话的估算成本（按 (day, session, model) 逐模型折算）。 */
  costUsd: number;
  hasUnknownCost: boolean;
  unpricedTokens: number;
  /** tokens / 该格 token 总量（0..1）；分母为 0 时是 0，不是 NaN。 */
  share: number;
};

export type CostHeatmapCellSessions = {
  rows: CostHeatmapSessionRow[];
  tokens: number;
  costUsd: number;
  unpricedTokens: number;
  hasUnknownCost: boolean;
  sessions: number;
};

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function addUsage(target: UsageTotals, usage: {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}): void {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheCreation += usage.cacheCreationTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
}

type CellTally = {
  messages: number;
  sessions: Set<string>;
  models: Map<string, UsageTotals>;
};

type ProjectTally = {
  label: string;
  path?: string;
  byDay: Map<number, CellTally>;
};

function finalizeCell(dayStart: number, tally: CellTally | undefined): CostHeatmapCell {
  let tokens = 0;
  let costUsd = 0;
  let hasUnknownCost = false;
  let unpricedTokens = 0;
  if (tally) {
    for (const [model, totals] of tally.models) {
      tokens += totalsSum(totals);
      const estimate = estimateCost(totals, model);
      if ("unknownModel" in estimate) {
        hasUnknownCost = true;
        unpricedTokens += totalsSum(totals);
      } else {
        costUsd += estimate.usd;
      }
    }
  }
  return {
    dayStart,
    tokens,
    costUsd,
    hasUnknownCost,
    unpricedTokens,
    unpriced: unpricedTokens > 0,
    messages: tally?.messages ?? 0,
    sessions: tally?.sessions.size ?? 0,
    level: 0
  };
}

/** Type 7 线性插值分位（与消耗日历的 `quartilesOf` 同法）；严格 > 0。 */
function quartilesOf(values: number[]): { q1: number; q2: number; q3: number } | null {
  const positive = values.filter((value) => value > 0).sort((a, b) => a - b);
  if (positive.length === 0) return null;
  const quantile = (p: number): number => {
    const rank = p * (positive.length - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    return positive[lo] + (rank - lo) * (positive[hi] - positive[lo]);
  };
  return { q1: quantile(0.25), q2: quantile(0.5), q3: quantile(0.75) };
}

export function buildCostHeatmap(
  inputs: readonly UsageSessionInput[],
  days: number,
  now: number,
  options: CostHeatmapOptions = {}
): CostHeatmap {
  const windowDays = Math.max(1, Math.floor(days));
  const windowEnd = dayStartOf(now);
  const windowStart = addLocalDays(windowEnd, -(windowDays - 1));
  const dayStarts: number[] = [];
  for (let day = windowStart; day <= windowEnd; day = addLocalDays(day, 1)) {
    dayStarts.push(day);
  }

  const projects = new Map<string, ProjectTally>();
  const windowSessions = new Set<string>();
  let windowMessages = 0;

  inputs.forEach((source, index) => {
    const label = source.projectLabel || UNKNOWN_PROJECT_LABEL;
    const sessionKey = sessionKeyOf(source, index);
    for (const record of source.records) {
      if (!countsAsMessage(record)) continue;
      const dayStart = dayStartOf(record.timestamp);
      if (dayStart < windowStart || dayStart > windowEnd) continue;

      let project = projects.get(label);
      if (!project) {
        project = { label, path: source.projectPath, byDay: new Map() };
        projects.set(label, project);
      } else if (!project.path && source.projectPath) {
        project.path = source.projectPath;
      }

      let cell = project.byDay.get(dayStart);
      if (!cell) {
        cell = { messages: 0, sessions: new Set(), models: new Map() };
        project.byDay.set(dayStart, cell);
      }
      cell.messages += 1;
      cell.sessions.add(sessionKey);
      windowSessions.add(sessionKey);
      windowMessages += 1;

      const usage = record.usage;
      if (!usage) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let totals = cell.models.get(model);
      if (!totals) {
        totals = emptyTotals();
        cell.models.set(model, totals);
      }
      addUsage(totals, usage);
    }
  });

  const rowSummaries: CostHeatmapRow[] = [...projects.values()].map((project) => {
    const cells = dayStarts.map((day) => finalizeCell(day, project.byDay.get(day)));
    return {
      key: project.label,
      label: project.label,
      ...(project.path ? { path: project.path } : {}),
      isOther: false,
      projectLabels: [project.label],
      foldedProjects: [],
      cells,
      costUsd: cells.reduce((sum, cell) => sum + cell.costUsd, 0),
      tokens: cells.reduce((sum, cell) => sum + cell.tokens, 0),
      unpricedTokens: cells.reduce((sum, cell) => sum + cell.unpricedTokens, 0),
      hasUnknownCost: cells.some((cell) => cell.hasUnknownCost),
      messages: cells.reduce((sum, cell) => sum + cell.messages, 0)
    };
  });

  // 行序：窗口内已定价成本降序；并列按标签字典序（稳定、可复现）。
  // 只按 token 排行会把「未定价」项目排到末尾——面板的主题是成本，这是刻意的；
  // 未定价项目仍作为行出现（或在「其他」行的构成里具名），不会被静默丢掉。
  rowSummaries.sort(
    (a, b) => b.costUsd - a.costUsd || a.label.localeCompare(b.label)
  );

  const topN = Math.max(
    1,
    Number.isFinite(options.topProjects ?? DEFAULT_TOP_PROJECTS)
      ? Math.floor(options.topProjects ?? DEFAULT_TOP_PROJECTS)
      : DEFAULT_TOP_PROJECTS
  );
  const top = rowSummaries.slice(0, topN);
  const tail = rowSummaries.slice(topN);

  const rows = [...top];
  if (tail.length > 0) {
    const cells = dayStarts.map((day, index) => {
      const parts = tail.map((row) => row.cells[index]!);
      const tokens = parts.reduce((sum, cell) => sum + cell.tokens, 0);
      const costUsd = parts.reduce((sum, cell) => sum + cell.costUsd, 0);
      const unpricedTokens = parts.reduce((sum, cell) => sum + cell.unpricedTokens, 0);
      return {
        dayStart: day,
        tokens,
        costUsd,
        hasUnknownCost: parts.some((cell) => cell.hasUnknownCost),
        unpricedTokens,
        unpriced: unpricedTokens > 0,
        messages: parts.reduce((sum, cell) => sum + cell.messages, 0),
        sessions: parts.reduce((sum, cell) => sum + cell.sessions, 0),
        level: 0 as CostHeatmapLevel
      };
    });
    rows.push({
      key: OTHER_PROJECTS_KEY,
      label: `其他 ${tail.length} 个项目`,
      isOther: true,
      projectLabels: tail.map((row) => row.label),
      foldedProjects: tail.map((row) => ({
        label: row.label,
        ...(row.path ? { path: row.path } : {}),
        costUsd: row.costUsd,
        tokens: row.tokens,
        unpricedTokens: row.unpricedTokens,
        hasUnknownCost: row.hasUnknownCost
      })),
      cells,
      costUsd: cells.reduce((sum, cell) => sum + cell.costUsd, 0),
      tokens: cells.reduce((sum, cell) => sum + cell.tokens, 0),
      unpricedTokens: cells.reduce((sum, cell) => sum + cell.unpricedTokens, 0),
      hasUnknownCost: cells.some((cell) => cell.hasUnknownCost),
      messages: cells.reduce((sum, cell) => sum + cell.messages, 0)
    });
  }

  // 档位按**显示出来的**全部非零格（含折尾行）计算——图例刻度与实际色块
  // 必须来自同一份分布，否则折尾行的高成本会画出没有档位依据的深色。
  const quartiles = quartilesOf(
    rows.flatMap((row) => row.cells.map((cell) => cell.costUsd))
  );
  for (const row of rows) {
    for (const cell of row.cells) {
      cell.level = levelOfCost(cell.costUsd, quartiles);
    }
  }

  const totals = rowSummaries.reduce(
    (sum, row) => ({
      costUsd: sum.costUsd + row.costUsd,
      tokens: sum.tokens + row.tokens,
      unpricedTokens: sum.unpricedTokens + row.unpricedTokens,
      hasUnknownCost: sum.hasUnknownCost || row.hasUnknownCost,
      sessions: sum.sessions,
      messages: sum.messages + row.messages,
      projects: sum.projects + 1
    }),
    {
      costUsd: 0,
      tokens: 0,
      unpricedTokens: 0,
      hasUnknownCost: false,
      sessions: 0,
      messages: 0,
      projects: 0
    }
  );

  return {
    dayStarts,
    rows,
    quartiles,
    totals: { ...totals, sessions: windowSessions.size, messages: windowMessages },
    hasAnySessions: windowSessions.size > 0,
    hasAnyTokens: totals.tokens > 0,
    hasAnyCost: totals.costUsd > 0,
    windowStart,
    windowEnd,
    windowDays
  };
}

/**
 * 点开一格后的「当天该项目会话清单」。与 `daySessionsOf` 同一份账的形状：
 * 逐会话 tokens / costUsd / hasUnknownCost / share，按 token 降序、并列按标题再
 * 按路径——**不**改 `dayReview` 的契约，只是把项目维度加在筛选条件上。
 *
 * 占比分母 = 该格全部会话的 token 总量（token 完备无缺失；成本有未定价破洞，
 * 不能当分母）。折尾行传入多个项目标签，清单因此跨项目，行内自带项目名。
 */
export function costHeatmapCellSessionsOf(
  inputs: readonly UsageSessionInput[],
  dayStart: number,
  projectLabels: readonly string[]
): CostHeatmapCellSessions {
  const allowed = new Set(projectLabels);
  type Tally = {
    path: string;
    title: string;
    projectLabel: string;
    projectPath?: string;
    models: Map<string, UsageTotals>;
  };
  const tallies = new Map<string, Tally>();

  inputs.forEach((source, index) => {
    const projectLabel = source.projectLabel || UNKNOWN_PROJECT_LABEL;
    if (!allowed.has(projectLabel)) return;
    const key = sessionKeyOf(source, index);
    let tally: Tally | undefined = tallies.get(key);

    for (const record of source.records) {
      if (!countsAsMessage(record)) continue;
      if (dayStartOf(record.timestamp) !== dayStart) continue;

      if (!tally) {
        const session: SessionMeta | undefined = source.session;
        tally = {
          path: session?.path ?? "",
          title: session ? sessionTitle(session) : projectLabel,
          projectLabel,
          ...(source.projectPath ?? session?.cwd
            ? { projectPath: source.projectPath ?? session?.cwd }
            : {}),
          models: new Map()
        };
        tallies.set(key, tally);
      }

      const usage = record.usage;
      if (!usage) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let totals = tally.models.get(model);
      if (!totals) {
        totals = emptyTotals();
        tally.models.set(model, totals);
      }
      addUsage(totals, usage);
    }
  });

  const finalized = [...tallies.values()].map((tally) => {
    let tokens = 0;
    let costUsd = 0;
    let hasUnknownCost = false;
    let unpricedTokens = 0;
    for (const [model, totals] of tally.models) {
      tokens += totalsSum(totals);
      const estimate = estimateCost(totals, model);
      if ("unknownModel" in estimate) {
        hasUnknownCost = true;
        unpricedTokens += totalsSum(totals);
      } else {
        costUsd += estimate.usd;
      }
    }
    return {
      path: tally.path,
      title: tally.title,
      projectLabel: tally.projectLabel,
      ...(tally.projectPath ? { projectPath: tally.projectPath } : {}),
      tokens,
      costUsd,
      hasUnknownCost,
      unpricedTokens,
      share: 0
    };
  });

  const tokens = finalized.reduce((sum, row) => sum + row.tokens, 0);
  const costUsd = finalized.reduce((sum, row) => sum + row.costUsd, 0);
  const unpricedTokens = finalized.reduce((sum, row) => sum + row.unpricedTokens, 0);
  const rows = finalized
    .map((row) => ({ ...row, share: tokens > 0 ? row.tokens / tokens : 0 }))
    .sort(
      (a, b) =>
        b.tokens - a.tokens ||
        a.title.localeCompare(b.title) ||
        a.path.localeCompare(b.path)
    );

  return {
    rows,
    tokens,
    costUsd,
    unpricedTokens,
    hasUnknownCost: rows.some((row) => row.hasUnknownCost),
    sessions: rows.length
  };
}
