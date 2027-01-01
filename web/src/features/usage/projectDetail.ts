import { formatModelId, formatProjectPath } from "../../lib/format";
import { sessionTitle, type SessionMeta } from "../sessions/metadataCache";
import type { SessionNote, SessionNotesState } from "../sessions/sessionNotes";
import { estimateCost } from "./pricingSnapshot";
import { addUsage, emptyTotals, windowDayStarts } from "./projectArena";
import { sessionPathOf } from "./tagCenter";
import { countsAsMessage } from "./usageCalendar";
import {
  dayStartOf,
  isoDayOf,
  totalsSum,
  UNKNOWN_MODEL_LABEL,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";

/**
 * 项目详情（Issue #573）的纯聚合层：只吃参数，不读时钟、不碰存储、不联网。
 *
 * 口径：
 * - 窗口与 `buildProjectCards` 完全相同（本地日、含今天、只算 `timestamp >= 起点`
 *   的记录）——详情面板与项目卡片上同一个项目、同一个区间，读数必须逐位一致；
 * - token / 成本按 `(model)` 分桶后逐模型 `estimateCost`（自定义价优先）；任一模型
 *   未定价时项目与单会话的 `usd` 为 `null` 并给出 `unpricedModels` /
 *   `hasUnknownCost`，绝不把未知价当 0；每日趋势的 `costUsd` 是已定价部分，
 *   同日有未定价模型时用 `hasUnknownCost` 标记；
 * - 消息数走 `countsAsMessage`（user / assistant 且非 compact summary），与项目卡
 *   的 messages 同一口径；活跃天数 = 窗口内出现过任意记录的本地自然日数（含无
 *   usage 的记录日，与年报 `activeDays` 同口径）；
 * - 近期会话只含窗口内有记录的会话，`startedAt` / `lastActiveAt` 取窗口内首末记录，
 *   按最近活跃倒序，最多 `PROJECT_DETAIL_SESSION_LIMIT` 条，另给窗口内会话总数；
 * - 标签只统计窗口内、能按会话路径关联到备注的会话（Claude 走 `session.path`，
 *   Codex 走 `sessionPath`）；`notedSessions` 是有备注条目的会话数（含仅有标签的
 *   条目——存储里「空备注空标签」不落盘）；
 * - `path` / 会话 `path` 只用于内部关联与回调，绝不渲染进 DOM；标题用
 *   `sessionTitle`（等于项目标签时回退「Claude 会话」/ 短 id），Codex 用
 *   「Codex 会话 · 模型」。
 */

export const PROJECT_DETAIL_SESSION_LIMIT = 10;

export type ProjectDetailKpi = {
  tokens: number;
  /** 窗口内有任意记录的会话数（与 buildProjectCards.sessions 同口径）。 */
  sessions: number;
  /** 窗口内 user / assistant（非 compact summary）记录数。 */
  messages: number;
  /** 全部模型可定价时为金额；任一模型未定价时为 null。 */
  usd: number | null;
  /** 未定价模型 id（token 降序、并列按 id 字典序）。 */
  unpricedModels: string[];
  hasUnknownCost: boolean;
  /** 窗口内出现过任意记录的本地自然日数。 */
  activeDays: number;
  /** 窗口内最新记录 timestamp。 */
  lastActive: number;
};

export type ProjectDetailDay = {
  /** 本地自然日 `YYYY-MM-DD`。 */
  date: string;
  tokens: number;
  /** 已定价部分的估算成本（USD）；未定价模型不按 0 计入。 */
  costUsd: number;
  /** 当天有未定价模型参与（costUsd 只是已定价部分）。 */
  hasUnknownCost: boolean;
};

export type ProjectDetailModel = {
  id: string;
  tokens: number;
  /** 可定价时为金额；未定价为 null。 */
  usd: number | null;
  priced: boolean;
};

export type ProjectDetailSession = {
  /** 本机会话路径：只作备注关联 / 打开会话的回调，不渲染。 */
  path?: string;
  source: "claude" | "codex";
  title: string;
  /** 窗口内最早一条记录的 timestamp。 */
  startedAt: number;
  /** 窗口内最新一条记录的 timestamp。 */
  lastActiveAt: number;
  tokens: number;
  /** 全部模型可定价时为金额；任一模型未定价时为 null。 */
  usd: number | null;
  hasUnknownCost: boolean;
  /** 真实扫描输入携带的会话元数据（Claude 可点开会话分析）。 */
  session?: SessionMeta;
};

export type ProjectDetailTag = {
  tag: string;
  /** 窗口内带该标签的会话数。 */
  sessions: number;
};

export type ProjectDetail = {
  /** 编码项目目录名——稳定键，只作内部使用，不渲染。 */
  label: string;
  /** 可读项目名（`formatProjectPath` 口径），不显示编码目录名或绝对路径。 */
  displayName: string;
  /** 内部用真实 cwd，不渲染。 */
  path?: string;
  kpi: ProjectDetailKpi;
  /** 覆盖窗口每一天（连续、补零），最旧在前。 */
  daily: ProjectDetailDay[];
  /** 按 token 降序（并列按 id 字典序）。 */
  models: ProjectDetailModel[];
  /** 近期会话（最多 10 条，按最近活跃倒序）。 */
  sessions: ProjectDetailSession[];
  /** 窗口内该项目的会话总数（`sessions` 可能被截断）。 */
  totalSessions: number;
  /** 标签计数：按会话数降序、标签字典序。 */
  tags: ProjectDetailTag[];
  /** 窗口内该项目有备注条目的会话数。 */
  notedSessions: number;
};

/** 备注状态或裸映射都接受（与 `allSessionTags` 同款宽容度）。 */
export type ProjectDetailNotes =
  | SessionNotesState
  | Readonly<Record<string, SessionNote>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function notesMapOf(
  notes: ProjectDetailNotes | undefined
): Readonly<Record<string, SessionNote>> {
  if (!isRecord(notes)) return {};
  if (Object.prototype.hasOwnProperty.call(notes, "notes")) {
    const inner = (notes as SessionNotesState).notes;
    return isRecord(inner) ? (inner as Readonly<Record<string, SessionNote>>) : {};
  }
  return notes as Readonly<Record<string, SessionNote>>;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sumModelTokens(models: ReadonlyMap<string, UsageTotals>): number {
  let tokens = 0;
  for (const totals of models.values()) tokens += totalsSum(totals);
  return tokens;
}

/** 逐模型 `estimateCost` 求和；任一未定价则整体 `usd` 为 null，并列出未定价模型。 */
function costOfModels(models: ReadonlyMap<string, UsageTotals>): {
  usd: number | null;
  unpricedModels: string[];
  hasUnknownCost: boolean;
} {
  let pricedUsd = 0;
  const unpriced: string[] = [];
  for (const [model, totals] of models) {
    const estimate = estimateCost(totals, model);
    if ("unknownModel" in estimate) unpriced.push(model);
    else pricedUsd += estimate.usd;
  }
  unpriced.sort(compareText);
  return {
    usd: unpriced.length > 0 ? null : pricedUsd,
    unpricedModels: unpriced,
    hasUnknownCost: unpriced.length > 0
  };
}

/** 会话里 token 最多的模型（并列取 id 字典序最小），用于 Codex 会话标题。 */
function dominantModelOf(models: ReadonlyMap<string, UsageTotals>): string | null {
  let best: { id: string; tokens: number } | null = null;
  for (const [id, totals] of models) {
    const tokens = totalsSum(totals);
    if (
      best === null ||
      tokens > best.tokens ||
      (tokens === best.tokens && compareText(id, best.id) < 0)
    ) {
      best = { id, tokens };
    }
  }
  return best?.id ?? null;
}

function sessionTitleFor(
  input: UsageSessionInput,
  source: "claude" | "codex",
  projectLabel: string,
  models: ReadonlyMap<string, UsageTotals>
): string {
  if (source === "codex") {
    const model = dominantModelOf(models);
    return model ? `Codex 会话 · ${formatModelId(model)}` : "Codex 会话";
  }
  const meta = input.session;
  if (!meta) return "Claude 会话";
  const title = sessionTitle(meta).trim();
  if (title !== "" && title !== meta.projectLabel && title !== projectLabel) {
    return title;
  }
  const sessionId = typeof meta.sessionId === "string" ? meta.sessionId.trim() : "";
  const shortId = sessionId.slice(0, 8);
  return shortId ? `Claude 会话 ${shortId}` : "Claude 会话";
}

/**
 * 构建一个项目的详情读数；项目在窗口内没有任何记录（或 label 为空）时返回 null，
 * 由调用方如实显示空态。
 */
export function buildProjectDetail(
  inputs: readonly UsageSessionInput[],
  projectLabel: string,
  days: number,
  now: number = Date.now(),
  notes?: ProjectDetailNotes
): ProjectDetail | null {
  if (typeof projectLabel !== "string" || projectLabel === "") return null;

  const dayStarts = windowDayStarts(days, now);
  const startTs = dayStarts[0] ?? 0;
  const indexOfDay = new Map(dayStarts.map((dayStart, index) => [dayStart, index]));
  const dayModels: Array<Map<string, UsageTotals>> = dayStarts.map(() => new Map());

  let path: string | undefined;
  let sessionCount = 0;
  let messages = 0;
  let lastActive = 0;
  const activeDays = new Set<number>();
  const projectModels = new Map<string, UsageTotals>();
  const sessionRows: ProjectDetailSession[] = [];
  const sessionPaths = new Set<string>();

  for (const input of inputs) {
    if (input.projectLabel !== projectLabel) continue;
    if (!path && input.projectPath) path = input.projectPath;

    const inWindow = input.records.filter((record) => record.timestamp >= startTs);
    if (inWindow.length === 0) continue;
    sessionCount += 1;

    const sessionModels = new Map<string, UsageTotals>();
    let startedAt = inWindow[0]!.timestamp;
    let lastActiveAt = inWindow[0]!.timestamp;

    for (const record of inWindow) {
      if (record.timestamp < startedAt) startedAt = record.timestamp;
      if (record.timestamp > lastActiveAt) lastActiveAt = record.timestamp;
      if (record.timestamp > lastActive) lastActive = record.timestamp;
      activeDays.add(dayStartOf(record.timestamp));
      if (countsAsMessage(record)) messages += 1;

      const usage = record.usage;
      if (!usage) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;

      let projectBucket = projectModels.get(model);
      if (!projectBucket) {
        projectBucket = emptyTotals();
        projectModels.set(model, projectBucket);
      }
      addUsage(projectBucket, usage);

      let sessionBucket = sessionModels.get(model);
      if (!sessionBucket) {
        sessionBucket = emptyTotals();
        sessionModels.set(model, sessionBucket);
      }
      addUsage(sessionBucket, usage);

      const dayIndex = indexOfDay.get(dayStartOf(record.timestamp));
      if (dayIndex !== undefined) {
        const day = dayModels[dayIndex]!;
        let dayBucket = day.get(model);
        if (!dayBucket) {
          dayBucket = emptyTotals();
          day.set(model, dayBucket);
        }
        addUsage(dayBucket, usage);
      }
    }

    const source = input.source ?? "claude";
    const sessionPath = sessionPathOf(input);
    if (sessionPath) sessionPaths.add(sessionPath);
    const cost = costOfModels(sessionModels);
    const row: ProjectDetailSession = {
      source,
      title: sessionTitleFor(input, source, projectLabel, sessionModels),
      startedAt,
      lastActiveAt,
      tokens: sumModelTokens(sessionModels),
      usd: cost.usd,
      hasUnknownCost: cost.hasUnknownCost
    };
    if (sessionPath) row.path = sessionPath;
    if (input.session) row.session = input.session;
    sessionRows.push(row);
  }

  if (sessionCount === 0) return null;

  const projectCost = costOfModels(projectModels);
  const models: ProjectDetailModel[] = [...projectModels.entries()]
    .map(([id, totals]): ProjectDetailModel => {
      const tokens = totalsSum(totals);
      const estimate = estimateCost(totals, id);
      if ("unknownModel" in estimate) return { id, tokens, usd: null, priced: false };
      return { id, tokens, usd: estimate.usd, priced: true };
    })
    .sort((a, b) => b.tokens - a.tokens || compareText(a.id, b.id));

  const daily: ProjectDetailDay[] = dayStarts.map((dayStart, index) => {
    let tokens = 0;
    let costUsd = 0;
    let hasUnknownCost = false;
    for (const [model, totals] of dayModels[index]!) {
      tokens += totalsSum(totals);
      const estimate = estimateCost(totals, model);
      if ("unknownModel" in estimate) hasUnknownCost = true;
      else costUsd += estimate.usd;
    }
    return { date: isoDayOf(dayStart), tokens, costUsd, hasUnknownCost };
  });

  sessionRows.sort(
    (a, b) =>
      b.lastActiveAt - a.lastActiveAt ||
      b.startedAt - a.startedAt ||
      compareText(a.title, b.title) ||
      compareText(a.path ?? "", b.path ?? "")
  );

  const notesMap = notesMapOf(notes);
  const tagCounts = new Map<string, number>();
  let notedSessions = 0;
  for (const sessionPath of sessionPaths) {
    if (!Object.prototype.hasOwnProperty.call(notesMap, sessionPath)) continue;
    const entry = notesMap[sessionPath];
    if (!isRecord(entry)) continue;
    notedSessions += 1;
    if (!Array.isArray(entry.tags)) continue;
    const seen = new Set<string>();
    for (const raw of entry.tags) {
      if (typeof raw !== "string") continue;
      const tag = raw.trim();
      if (tag === "" || seen.has(tag)) continue;
      seen.add(tag);
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const tags: ProjectDetailTag[] = [...tagCounts.entries()]
    .map(([tag, sessions]) => ({ tag, sessions }))
    .sort((a, b) => b.sessions - a.sessions || compareText(a.tag, b.tag));

  const detail: ProjectDetail = {
    label: projectLabel,
    displayName: formatProjectPath(projectLabel, path),
    kpi: {
      tokens: sumModelTokens(projectModels),
      sessions: sessionCount,
      messages,
      usd: projectCost.usd,
      unpricedModels: projectCost.unpricedModels,
      hasUnknownCost: projectCost.hasUnknownCost,
      activeDays: activeDays.size,
      lastActive
    },
    daily,
    models,
    sessions: sessionRows.slice(0, PROJECT_DETAIL_SESSION_LIMIT),
    totalSessions: sessionCount,
    tags,
    notedSessions
  };
  if (path) detail.path = path;
  return detail;
}
