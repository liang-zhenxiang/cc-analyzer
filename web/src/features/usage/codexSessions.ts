import { addLocalDays, dayStartOf } from "./usageAggregations";
import { codexProjectLabel } from "./codexInput";
import type { CodexRollout } from "../sessions/parseCodexRollout";
import type { SessionNote } from "../sessions/sessionNotes";

/**
 * Codex 会话只读摘要（Issue #489）。
 *
 * 纯函数：只吃已经解析好的 rollout + 文件路径，不碰文件系统、不联网、不读
 * 消息正文。与 `codexInput.ts` 的用量适配是两件事——那边回答「这个窗口里
 * Codex 用掉多少 token」，这里回答「最近一次 Codex 会话长什么样」：元数据、
 * 逐次调用时间线、模型切换与按天汇总。
 *
 * 窗口口径与用量页一致：`近 N 天` = 从本地 `today - (N-1)` 天 00:00 起。
 * **只保留窗口内的用量事件**——摘要里的调用数、token、按天表与时间线是
 * 同一批事件，跨窗口的会话不会把窗外旧调用混进来。没有窗内事件的 rollout
 * 直接丢弃（空白会话不该冒充一个「0 token 的会话」）。
 */

/** 窗口默认 90 天，与用量页最大档一致。 */
export const CODEX_SESSION_WINDOW_DAYS = 90;

/** 一次打开最多读取 / 列出多少个会话（最近修改时间优先）。 */
export const CODEX_SESSIONS_LIMIT = 200;

/**
 * 时间线最多画多少次调用。超长会话的按天汇总仍覆盖全部窗内调用，只有逐次
 * 柱体会截到最近这一段——SVG 里几千个 `<rect>` 会把展开卡按住。
 */
export const CODEX_TIMELINE_MAX_EVENTS = 240;

export type CodexSessionSource = {
  /** rollout 文件的绝对路径；只做内存里的键，不进入 DOM。 */
  path: string;
  mtimeMs: number;
  rollout: CodexRollout;
};

export type CodexSessionTotals = {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  total: number;
};

export type CodexSessionEventView = {
  timestamp: number;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
};

export type CodexSessionDay = {
  /** 本地日的 00:00（`dayStartOf`）。 */
  dayStart: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  tokens: number;
};

export type CodexModelSwitch = {
  timestamp: number;
  from: string;
  to: string;
};

export type CodexSessionSummary = {
  /** rollout 文件路径；只做 React key / 内部标识。 */
  path: string;
  sessionId: string | null;
  /** cwd 末段；取不到时为「Codex」。 */
  projectLabel: string;
  /** 完整 cwd：只存在内存里，界面不允许展示。 */
  cwd: string | null;
  /** 窗口内首末调用时刻。 */
  startedAt: number;
  endedAt: number;
  /** 窗口内出现过的模型，按首次出现顺序去重。 */
  models: string[];
  calls: number;
  totals: CodexSessionTotals;
  /** 按本地日升序；每天一行。 */
  days: CodexSessionDay[];
  /** 窗口内全部调用，按时间升序（同刻保持文件顺序）。 */
  events: CodexSessionEventView[];
  /** 模型名变化点：只记非空模型之间的真实切换。 */
  modelSwitches: CodexModelSwitch[];
};

function tokensOf(event: CodexRollout["events"][number]): number {
  return (
    event.usage.inputTokens +
    event.usage.outputTokens +
    event.usage.cacheCreationTokens +
    event.usage.cacheReadTokens
  );
}

/** 近 `windowDays` 天的本地窗口起点（含当天）。 */
export function codexSessionWindowStart(
  now: number,
  windowDays: number = CODEX_SESSION_WINDOW_DAYS
): number {
  const days = Math.max(1, Math.floor(windowDays));
  return addLocalDays(dayStartOf(now), -(days - 1));
}

function summarize(
  source: CodexSessionSource,
  windowStart: number
): CodexSessionSummary | null {
  const inWindow = source.rollout.events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.timestamp >= windowStart)
    .sort(
      (a, b) =>
        a.event.timestamp - b.event.timestamp || a.index - b.index
    )
    .map(({ event }) => ({
      timestamp: event.timestamp,
      model: event.model,
      inputTokens: event.usage.inputTokens,
      outputTokens: event.usage.outputTokens,
      cacheCreationTokens: event.usage.cacheCreationTokens,
      cacheReadTokens: event.usage.cacheReadTokens,
      totalTokens: tokensOf(event)
    }));

  if (inWindow.length === 0) return null;

  const totals: CodexSessionTotals = {
    input: 0,
    output: 0,
    cacheCreation: 0,
    cacheRead: 0,
    total: 0
  };
  const dayMap = new Map<number, CodexSessionDay>();
  const models: string[] = [];
  const modelSwitches: CodexModelSwitch[] = [];
  let lastModel: string | null = null;

  for (const event of inWindow) {
    totals.input += event.inputTokens;
    totals.output += event.outputTokens;
    totals.cacheCreation += event.cacheCreationTokens;
    totals.cacheRead += event.cacheReadTokens;
    totals.total += event.totalTokens;

    const dayStart = dayStartOf(event.timestamp);
    const day = dayMap.get(dayStart) ?? {
      dayStart,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      tokens: 0
    };
    day.calls += 1;
    day.inputTokens += event.inputTokens;
    day.outputTokens += event.outputTokens;
    day.cacheCreationTokens += event.cacheCreationTokens;
    day.cacheReadTokens += event.cacheReadTokens;
    day.tokens += event.totalTokens;
    dayMap.set(dayStart, day);

    if (event.model !== null) {
      if (!models.includes(event.model)) models.push(event.model);
      // 先有模型、后换模型才算一次切换；`null`（日志里还没出现
      // turn_context）不代表一个真实模型，不让它制造假切换点。
      if (lastModel !== null && event.model !== lastModel) {
        modelSwitches.push({
          timestamp: event.timestamp,
          from: lastModel,
          to: event.model
        });
      }
      lastModel = event.model;
    }
  }

  return {
    path: source.path,
    sessionId: source.rollout.sessionId,
    projectLabel: codexProjectLabel(source.rollout.cwd),
    cwd: source.rollout.cwd,
    startedAt: inWindow[0]!.timestamp,
    endedAt: inWindow[inWindow.length - 1]!.timestamp,
    // 全部调用都落在 turn_context 之前时事件里没有模型名；退回解析阶段的
    // 模型清单，至少让「这个会话用过什么」不至于空白。
    models: models.length > 0 ? models : [...new Set(source.rollout.models)],
    calls: inWindow.length,
    totals,
    days: [...dayMap.values()].sort((a, b) => a.dayStart - b.dayStart),
    events: inWindow,
    modelSwitches
  };
}

/**
 * 把 rollout 列表折成可渲染的会话摘要。
 *
 * 排序：最近一次调用时间降序；同一时刻按路径码点升序——`readDir` 的返回
 * 次序不稳定，没有这个 tie-break，相同 mtime 的两个会话会在重扫时换位。
 * 上限 `CODEX_SESSIONS_LIMIT`，超出部分（更早的会话）不列。
 */
export function buildCodexSessionSummaries(
  sources: readonly CodexSessionSource[],
  now: number,
  windowDays: number = CODEX_SESSION_WINDOW_DAYS
): CodexSessionSummary[] {
  const windowStart = codexSessionWindowStart(now, windowDays);
  const summaries: CodexSessionSummary[] = [];
  for (const source of sources) {
    const summary = summarize(source, windowStart);
    if (summary) summaries.push(summary);
  }

  summaries.sort((a, b) => {
    if (a.endedAt !== b.endedAt) return b.endedAt - a.endedAt;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  return summaries.slice(0, CODEX_SESSIONS_LIMIT);
}

/** 多维筛选条件（Issue #553）：空字符串 / 空白查询表示不启用该维。 */
export type CodexSessionFilter = {
  query?: string;
  project?: string;
  model?: string;
  tag?: string;
};

function compareCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 当前会话列表里出现过的项目显示名（去重、按码元排序）。 */
export function codexSessionProjects(
  sessions: readonly CodexSessionSummary[]
): string[] {
  const projects = new Set<string>();
  for (const session of sessions) projects.add(session.projectLabel);
  return [...projects].sort(compareCodePoint);
}

/** 当前会话列表里出现过的模型名（去重、按码元排序）。 */
export function codexSessionModels(
  sessions: readonly CodexSessionSummary[]
): string[] {
  const models = new Set<string>();
  for (const session of sessions) {
    for (const model of session.models) {
      if (model !== "") models.add(model);
    }
  }
  return [...models].sort(compareCodePoint);
}

function searchableTexts(
  summary: CodexSessionSummary,
  note: SessionNote | undefined
): string[] {
  const texts = [summary.projectLabel, ...summary.models];
  if (summary.sessionId !== null && summary.sessionId !== "") {
    texts.push(summary.sessionId);
  }
  if (note !== undefined) {
    if (note.note !== "") texts.push(note.note);
    texts.push(...note.tags);
  }
  return texts;
}

/**
 * Codex 会话的多维筛选（Issue #553）：搜索、项目、模型、标签取交集。
 *
 * - 搜索：trim 后大小写不敏感的子串匹配，只查项目显示名、模型名、会话 ID
 *   与对应备注的正文 / 标签；**不查 `path` 与 `cwd`**（隐私边界，路径不进
 *   匹配面）；空查询不筛选。
 * - 项目 / 模型 / 标签：精确相等；空字符串表示「全部」。模型筛选按
 *   `summary.models` 包含判断，多模型会话选任一模型都命中。
 * - 没有任何条件生效时原样返回传入的数组引用。
 */
export function filterCodexSessions(
  sessions: readonly CodexSessionSummary[],
  notes: Readonly<Record<string, SessionNote>>,
  filter: CodexSessionFilter = {}
): readonly CodexSessionSummary[] {
  const query = (filter.query ?? "").trim().toLowerCase();
  const project = filter.project ?? "";
  const model = filter.model ?? "";
  const tag = filter.tag ?? "";
  if (query === "" && project === "" && model === "" && tag === "") {
    return sessions;
  }

  return sessions.filter((summary) => {
    if (project !== "" && summary.projectLabel !== project) return false;
    if (model !== "" && !summary.models.includes(model)) return false;
    const note = notes[summary.path];
    if (tag !== "" && !(note?.tags.includes(tag) ?? false)) return false;
    if (query === "") return true;
    return searchableTexts(summary, note).some((text) =>
      text.toLowerCase().includes(query)
    );
  });
}
