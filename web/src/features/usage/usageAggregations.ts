import type { SessionRecord, SessionUsage, CompactEvent, PrLink } from "../sessions/types";
import type { SetupTaxSessionFacts } from "../sessions/requestShape";
import type { SessionMeta } from "../sessions/metadataCache";
import type { CostStateRecord } from "../sessions/costState";
import { tokenTotalsOf } from "../sessions/tokenTotals";
import type { ErrorSessionFacts } from "./errorStats";
import type { ToolCallFact } from "./toolCensus";
import type { FileFact } from "./projectFootprint";
import type { HourlyTokens } from "./cutoffProjection";

/**
 * Pure aggregation over parsed sessions: the usage dashboard's whole data
 * model. Tokens are always the four counters Claude Code records, never one
 * folded number (same stance as `tokenTotals.ts`).
 *
 * Day buckets follow the **local calendar day** of each record's timestamp —
 * the user's "today", not UTC — and a session spanning midnight attributes
 * each record to the day it happened on, per design.md §3.
 */

/** The four token counters the dashboard aggregates. */
export type UsageTotals = {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
};

/** Per local day: token totals plus the messages that landed on that day. */
export type DayBucket = UsageTotals & { messages: number };

/** Per model: token totals plus the priced calls that used it. */
export type ModelBucket = UsageTotals & { messages: number };

/** 数据来源（Issue #445）：缺省一律视为 Claude。 */
export type UsageSource = "claude" | "codex";

/** 一个来源在一个项目（或整个窗口）里的 token 与会话数。 */
export type SourceBucket = UsageTotals & { sessions: number };

/**
 * Per project label: token totals plus the sessions attributed to it.
 *
 * `bySource` 是同一批 token 按来源的拆分（Issue #447）——它只是注释，不是
 * 第二个口径：各来源之和恒等于外层总量。手造 / 旧输入的桶可能没有这一项。
 */
export type ProjectBucket = SourceBucket & {
  bySource?: Map<UsageSource, SourceBucket>;
};

/**
 * Mergeable aggregate. `hourly` is indexed `[getDay()][hour]` — 0 = Sunday,
 * matching `Date.getDay()` — so no conversion happens between parsing and
 * aggregating; the heatmap reorders rows for display only.
 */
export type UsageAggregate = {
  sessionCount: number;
  messages: number;
  totals: UsageTotals;
  daily: Map<number, DayBucket>;
  models: Map<string, ModelBucket>;
  projects: Map<string, ProjectBucket>;
  hourly: number[][];
};

/** One session's contribution; the project label lives at session level. */
export type UsageSessionInput = {
  records: readonly SessionRecord[];
  projectLabel: string;
  /**
   * 数据来源（Issue #445）。缺省视为 `"claude"`：既有扫描输入与测试字面量
   * 都不用改；聚合据此在项目桶里做 `bySource` 拆分（Issue #447），不改变
   * 任何 token 口径。
   */
  source?: UsageSource;
  /**
   * The session's actual working directory, when the log carried one. Buckets
   * stay keyed by `projectLabel` (the encoded directory name); this is carried
   * alongside so the view can print a real project name instead of the
   * identifier — see `formatProjectPath`.
   */
  projectPath?: string;
  /**
   * 会话在本机日志里的文件路径（Issue #551）。Claude 输入已有
   * `session.path`；Codex 输入没有 `SessionMeta`，由扫描器把 rollout 的
   * 文件路径写进这里。备注与标签（`cca-session-notes-v1`）按同一个路径
   * 做键，标签中心靠它把 Codex 会话关联回本机备注。
   *
   * **只作内部关联键**：不参与任何聚合、不渲染进 DOM、不导出。既有聚合
   * 忽略它，统计口径与加入前逐位相同。
   */
  sessionPath?: string;
  /**
   * Compact boundaries from this session's log (J1), carried for the
   * compaction panel (J3) — `aggregateSessionInput` itself ignores them; the
   * windowed `compactionStats` reads them separately.
   */
  compactEvents?: readonly CompactEvent[];
  /**
   * Error events plus per-day denominator facts (N1), extracted in the same
   * scan pass — same precedent as `compactEvents`: this aggregate ignores
   * them; the windowed `mergeErrorStats` reads them separately so the two
   * calibres never mix in one merge.
   */
  errorExtract?: ErrorSessionFacts;
  /**
   * Tool call facts (N3) with sidechain merged in — same precedent as
   * `compactEvents` / `errorExtract`: this aggregate ignores them; the
   * windowed `toolCensus` reads them separately (实测 41.3% 的 tool_use 在
   * sidechain 行，只吃 records 的聚合会低估近一半).
   */
  toolCalls?: readonly ToolCallFact[];
  /**
   * File touch facts (F7) with sidechain merged in — same precedent as
   * `toolCalls`: this aggregate ignores them; the windowed `projectFootprint`
   * reads them separately. 提取走 `extractFileActivities`（与「改动文件」同一
   * 口径），而不是从 `records` 重新推导——否则两处会对「这个项目动过哪些
   * 文件」给出不同答案。
   */
  fileFacts?: readonly FileFact[];
  /**
   * `pr-link` events from this session's log (Issue #415). Same precedent as
   * `compactEvents` / `errorExtract`: the existing aggregates ignore them; the
   * branch-attribution model reads them separately so PR attribution never
   * mixes into the cost calibre of the page KPI.
   */
  prLinks?: readonly PrLink[];
  /**
   * Request-shape facts (Issue #420) measured at parse time — same precedent
   * as `toolCalls`: the existing aggregates ignore them; the windowed
   * `buildSetupTax` reads them separately. Raw shape text is already gone.
   */
  setupTax?: SetupTaxSessionFacts;
  /**
   * 会话级成本事实（Issue #422 · 成本口径分层）：文件顺序里**最后一条有效**
   * 的 `cost-state` 快照。与 `compactEvents` / `prLinks` 同一先例——本文件的
   * 既有聚合忽略它，窗口级的 `buildCostProvenance` 单独读，绝不把记录金额
   * 混进折算口径。
   */
  costState?: CostStateRecord;
  /**
   * 读到但不可用的 `cost-state` 条数。一条有效快照都没有时也要保留这个
   * 证据（汇总级的 caveat 读它），所以单独成字段而不是只塞进 `costState`。
   */
  costStateUnreadable?: number;
  /**
   * The scan's `SessionMeta` for this session, when the input came from a real
   * scan (hand-built fakes in tests omit it). The compaction panel's top-3 rows
   * need it to reopen the session in the analyzer.
   */
  session?: SessionMeta;
};

/**
 * 只保留 Claude 来源的输入（Issue #466）。
 *
 * 5 小时窗口、滚动 7 天、计划限额与越线提醒都是 **Claude 套餐** 的口径：分母
 * 来自 Claude 订阅计划，衡量的是 Claude Code 在本机烧掉的 token。Codex 有自己的
 * 额度体系，混进这条流会把 Claude 套餐的用量抬高（限额虚高、越线提醒误触发）。
 * 缺省 `source` 一律视为 `"claude"`（见 `UsageSessionInput.source`）。
 *
 * **只在 Claude 套餐语义的路径上调用**。总量口径——KPI、项目/模型分布、日历、
 * 跨来源对比、导出——仍然包含两个来源，不要在那里过滤。
 */
export function claudeInputsOf(
  inputs: readonly UsageSessionInput[]
): UsageSessionInput[] {
  return inputs.filter((input) => (input.source ?? "claude") === "claude");
}

/** A day series point, zero-filled when nothing happened that day. */
export type DailyPoint = DayBucket & { dayStart: number };

/** One slice of a Top-N distribution (`其他` folds the tail). */
export type UsageSlice = { label: string; value: number };

/**
 * In-window tokens split by project label and then model id — the flow
 * diagram's (F1) cross-tab. Every record carrying `usage` contributes, which
 * is exactly the set `tokenTotalsOf` sums, so a project's cross sum equals its
 * `projects` bucket total. Records without a model id land under
 * `UNKNOWN_MODEL_LABEL`.
 *
 * Only `aggregateRange` fills it; hand-built ranges in tests may omit it.
 */
export type ProjectModelCross = Map<string, Map<string, UsageTotals>>;

export type UsageKpi = {
  sessions: number;
  messages: number;
  /** Sum of the four counters — the KPI headline figure. */
  tokens: number;
};

export type RangeAggregate = UsageAggregate & {
  dailySeries: DailyPoint[];
  topProjects: UsageSlice[];
  topModels: UsageSlice[];
  kpi: UsageKpi;
  /**
   * Project × model × four-counter split, built in the same windowed pass as
   * the rest of the range. Additive only: no existing field changes meaning.
   */
  cross?: ProjectModelCross;
  /**
   * Tokens by local hour of day across the whole window (H2「收工推演」的输入).
   * Built in the same windowed pass, from records that actually carry `usage`:
   * a record without a usage reading contributes nothing, not a zero — the
   * difference matters, because 「这天没读过这一小时」 与 「这一小时真没花 token」
   * 是两件事，而后者会让推演凭空多出一个「本可以省下」的分母。
   */
  hourlyTokens?: HourlyTokens[];
  /**
   * 窗口内按来源（Claude / Codex）的 token 与会话数（Issue #447）。与
   * `kpi` 同一趟筛选：各来源 token 之和恒等于 `kpi.tokens`，只由
   * `aggregateRange` 填充。
   */
  sourceTotals?: Map<UsageSource, SourceBucket>;
};

export const UNKNOWN_MODEL_LABEL = "未知模型";
export const OTHER_LABEL = "其他";
export const DEFAULT_TOP_N = 6;

/** Local midnight of the given timestamp, used as the canonical day key. */
export function dayStartOf(ts: number): number {
  const date = new Date(ts);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** Adds calendar days to a local day key (DST-safe: via date components). */
export function addLocalDays(dayStart: number, days: number): number {
  const date = new Date(dayStart);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days).getTime();
}

/**
 * `YYYY-MM-DD` label for a **local** calendar day. The trend/anomaly models key
 * days by this label, so it must not go through `toISOString()` (UTC) — a
 * record at 00:30 local would otherwise be attributed to the previous day.
 */
export function isoDayOf(ts: number): string {
  const date = new Date(ts);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate()
  ).padStart(2, "0")}`;
}

/**
 * Short axis label for a day key, e.g. `9/28`. The slash is deliberate: the
 * dashboard's other axis is wall-clock (`18:05`, a billing window's start), and
 * `9-28` next to it reads like a score rather than a date.
 */
export function formatDayLabel(dayStart: number): string {
  const date = new Date(dayStart);
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function totalsSum(totals: UsageTotals): number {
  return totals.input + totals.output + totals.cacheCreation + totals.cacheRead;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function emptyHourly(): number[][] {
  return Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));
}

export function emptyAggregate(): UsageAggregate {
  return {
    sessionCount: 0,
    messages: 0,
    totals: emptyTotals(),
    daily: new Map(),
    models: new Map(),
    projects: new Map(),
    hourly: emptyHourly()
  };
}

function addUsage(target: UsageTotals, usage: SessionUsage): void {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheCreation += usage.cacheCreationTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
}

/** Adds one `UsageTotals` into another — the merge-side counterpart of `addUsage`. */
function addTotals(target: UsageTotals, source: UsageTotals): void {
  target.input += source.input;
  target.output += source.output;
  target.cacheCreation += source.cacheCreation;
  target.cacheRead += source.cacheRead;
}

/**
 * Session-level totals reuse `tokenTotalsOf` — the same battle-tested sum the
 * TokenPanel shows — so the dashboard and the per-session panel can never
 * disagree about what one session consumed.
 */
function sessionTotals(records: readonly SessionRecord[]): UsageTotals {
  const totals = tokenTotalsOf(records);
  return {
    input: totals.input,
    output: totals.output,
    cacheCreation: totals.cacheCreation,
    cacheRead: totals.cacheRead
  };
}

/**
 * Aggregates one session's records. `messages` counts user + assistant
 * records (conversation activity), excluding compact summaries; usage is read
 * from any record carrying a `usage` object — the parser only attaches it to
 * assistant records — and is bucketed by that record's own local day and model.
 */
export function aggregateSession(records: readonly SessionRecord[]): UsageAggregate {
  const aggregate = emptyAggregate();
  aggregate.sessionCount = 1;
  aggregate.totals = sessionTotals(records);

  for (const record of records) {
    if (record.kind !== "user" && record.kind !== "assistant") continue;
    // A compact summary is a continuation artifact, not user speech — it must
    // not count as a message any more than a system event would.
    if (record.compactSummary === true) continue;
    aggregate.messages += 1;

    const dayStart = dayStartOf(record.timestamp);
    let day = aggregate.daily.get(dayStart);
    if (!day) {
      day = { ...emptyTotals(), messages: 0 };
      aggregate.daily.set(dayStart, day);
    }
    day.messages += 1;

    const at = new Date(record.timestamp);
    aggregate.hourly[at.getDay()][at.getHours()] += 1;

    const usage = record.usage;
    if (!usage) continue;
    addUsage(day, usage);

    const model = record.model ?? UNKNOWN_MODEL_LABEL;
    let modelBucket = aggregate.models.get(model);
    if (!modelBucket) {
      modelBucket = { ...emptyTotals(), messages: 0 };
      aggregate.models.set(model, modelBucket);
    }
    addUsage(modelBucket, usage);
    modelBucket.messages += 1;
  }

  return aggregate;
}

/**
 * `aggregateSession` plus project attribution: the one entry point that knows
 * the session's project label, so the progressive scan hook (step 5) merges
 * these one by one.
 */
export function aggregateSessionInput({
  records,
  projectLabel,
  source = "claude"
}: UsageSessionInput): UsageAggregate {
  const aggregate = aggregateSession(records);
  if (projectLabel) {
    // 项目总量与会话数保持原口径；`bySource` 只是把同一批 token 按来源
    // 再登记一次（Issue #447），不参与任何求和。
    const bySource = new Map<UsageSource, SourceBucket>([
      [source, { ...aggregate.totals, sessions: 1 }]
    ]);
    aggregate.projects.set(projectLabel, {
      ...aggregate.totals,
      sessions: 1,
      bySource
    });
  }
  return aggregate;
}

/** Merges `source` into `target` (mutating) — the progressive-aggregation loop. */
export function mergeInto(target: UsageAggregate, source: UsageAggregate): UsageAggregate {
  target.sessionCount += source.sessionCount;
  target.messages += source.messages;
  addTotals(target.totals, source.totals);

  for (const [dayStart, bucket] of source.daily) {
    let day = target.daily.get(dayStart);
    if (!day) {
      day = { ...emptyTotals(), messages: 0 };
      target.daily.set(dayStart, day);
    }
    addTotals(day, bucket);
    day.messages += bucket.messages;
  }

  for (const [model, bucket] of source.models) {
    let merged = target.models.get(model);
    if (!merged) {
      merged = { ...emptyTotals(), messages: 0 };
      target.models.set(model, merged);
    }
    addTotals(merged, bucket);
    merged.messages += bucket.messages;
  }

  for (const [label, bucket] of source.projects) {
    let merged = target.projects.get(label);
    if (!merged) {
      merged = { ...emptyTotals(), sessions: 0 };
      target.projects.set(label, merged);
    }
    addTotals(merged, bucket);
    merged.sessions += bucket.sessions;

    // 来源拆分随项目桶一起合并；外层总量与会话数始终是唯一口径。
    if (!bucket.bySource) continue;
    if (!merged.bySource) merged.bySource = new Map();
    for (const [source, sourceBucket] of bucket.bySource) {
      let mergedSource = merged.bySource.get(source);
      if (!mergedSource) {
        mergedSource = { ...emptyTotals(), sessions: 0 };
        merged.bySource.set(source, mergedSource);
      }
      addTotals(mergedSource, sourceBucket);
      mergedSource.sessions += sourceBucket.sessions;
    }
  }

  for (let day = 0; day < 7; day += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      target.hourly[day][hour] += source.hourly[day][hour];
    }
  }

  return target;
}

/** Pure merge: `mergeAggregate(a, b)` leaves both inputs untouched. */
export function mergeAggregate(a: UsageAggregate, b: UsageAggregate): UsageAggregate {
  const merged = emptyAggregate();
  mergeInto(merged, a);
  mergeInto(merged, b);
  return merged;
}

/** Merges every session with no time-window filtering (whole-history view). */
export function aggregateAll(sessions: readonly UsageSessionInput[]): UsageAggregate {
  const aggregate = emptyAggregate();
  for (const session of sessions) {
    mergeInto(aggregate, aggregateSessionInput(session));
  }
  return aggregate;
}

function buildDailySeries(
  daily: Map<number, DayBucket>,
  startTs: number,
  todayStart: number
): DailyPoint[] {
  const points: DailyPoint[] = [];
  for (let dayStart = startTs; dayStart <= todayStart; dayStart = addLocalDays(dayStart, 1)) {
    const bucket = daily.get(dayStart);
    points.push({ dayStart, ...(bucket ?? { ...emptyTotals(), messages: 0 }) });
  }
  return points;
}

function topSlices(buckets: ReadonlyMap<string, UsageTotals>, topN: number): UsageSlice[] {
  const sorted = [...buckets.entries()]
    .map(([label, totals]) => ({ label, value: totalsSum(totals) }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
  if (sorted.length <= topN) return sorted;
  const tail = sorted.slice(topN).reduce((sum, slice) => sum + slice.value, 0);
  return [...sorted.slice(0, topN), { label: OTHER_LABEL, value: tail }];
}

/**
 * Windowed aggregation for the dashboard: only records whose timestamp falls
 * on one of the last `days` local days (today included) are counted — a
 * session straddling the window edge contributes just its in-window records.
 * Returns view-ready series and Top-N distributions on top of the aggregate.
 */
export function aggregateRange(
  sessions: readonly UsageSessionInput[],
  days: number,
  now: number = Date.now()
): RangeAggregate {
  const windowDays = Math.max(1, Math.floor(days));
  const todayStart = dayStartOf(now);
  const startTs = addLocalDays(todayStart, -(windowDays - 1));

  const aggregate = emptyAggregate();
  const cross: ProjectModelCross = new Map();
  // 窗口级来源拆分（Issue #447）：与 KPI 同一趟筛选，各来源 token 之和
  // 恒等于 `kpi.tokens`。没有 projectLabel 的会话也计入——它仍是窗口里的
  // 一笔消耗，只是没有项目归属。
  const sourceTotals = new Map<UsageSource, SourceBucket>();
  // 24 buckets, filled in the same pass as everything else so the推演 canvas
  // and the cards below it can never disagree about which records were counted.
  const hourlyTokens = new Array<number>(24).fill(0);
  // 窗口里一条带 usage 的记录都没有时，整份分布是「没有读数」而不是「24 个 0」：
  // 后者会让推演卡算出 0.0%，把「不知道」印成「没有」。
  let sawUsage = false;
  for (const session of sessions) {
    const inWindow = session.records.filter((record) => record.timestamp >= startTs);
    if (inWindow.length === 0) continue;
    const source = session.source ?? "claude";
    const sessionAggregate = aggregateSessionInput({
      records: inWindow,
      projectLabel: session.projectLabel,
      source
    });
    mergeInto(aggregate, sessionAggregate);

    let sourceBucket = sourceTotals.get(source);
    if (!sourceBucket) {
      sourceBucket = { ...emptyTotals(), sessions: 0 };
      sourceTotals.set(source, sourceBucket);
    }
    addTotals(sourceBucket, sessionAggregate.totals);
    sourceBucket.sessions += 1;
    for (const record of inWindow) {
      const usage = record.usage;
      if (!usage) continue;
      sawUsage = true;
      const hour = new Date(record.timestamp).getHours();
      hourlyTokens[hour] +=
        (usage.inputTokens ?? 0) +
        (usage.outputTokens ?? 0) +
        (usage.cacheCreationTokens ?? 0) +
        (usage.cacheReadTokens ?? 0);
    }
    // Same records, second split: project → model → four counters. Kept out of
    // `aggregateSession` because the model split needs the project label, which
    // only `aggregateRange` has; merging it separately leaves every existing
    // field (and every existing merge path) untouched.
    if (!session.projectLabel) continue;
    let byModel = cross.get(session.projectLabel);
    if (!byModel) {
      byModel = new Map();
      cross.set(session.projectLabel, byModel);
    }
    for (const record of inWindow) {
      if (!record.usage) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let bucket = byModel.get(model);
      if (!bucket) {
        bucket = emptyTotals();
        byModel.set(model, bucket);
      }
      addUsage(bucket, record.usage);
    }
  }

  return {
    ...aggregate,
    dailySeries: buildDailySeries(aggregate.daily, startTs, todayStart),
    topProjects: topSlices(aggregate.projects, DEFAULT_TOP_N),
    topModels: topSlices(aggregate.models, DEFAULT_TOP_N),
    cross,
    sourceTotals,
    hourlyTokens: sawUsage
      ? hourlyTokens.map((tokens, hour) => ({ hour, tokens }))
      : undefined,
    kpi: {
      sessions: aggregate.sessionCount,
      messages: aggregate.messages,
      tokens: totalsSum(aggregate.totals)
    }
  };
}
