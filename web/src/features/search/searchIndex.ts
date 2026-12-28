import type { ParsedSession } from "../sessions/types";
import type { SessionMeta } from "../sessions/metadataCache";
import type { SessionNote } from "../sessions/sessionNotes";
import { stripAnsi } from "../../lib/ansi";
import { formatProjectPath } from "../../lib/format";
import { addLocalDays, dayStartOf } from "../usage/usageAggregations";
import type { CodexSessionSummary } from "../usage/codexSessions";
import { messageSourceOf, noteSourceOf, sourcesOfRecord } from "./searchSources";
import type { SearchSource } from "./searchSources";

/**
 * In-memory, case-insensitive substring search over every parsed session.
 *
 * Five record sources feed it (see `searchSources.ts` for the extraction rules):
 * the user / assistant message text, tool output, the file paths a tool touched,
 * the text of a failed tool call, and — as a session-level sixth source
 * (Issue #523) — the user's own notes and tags. Codex sessions add a seventh
 * session-level source (Issue #555): project / model / session id / notes /
 * tags, never the rollout path or cwd. v1 is deliberately plain: no
 * fuzzy matching, no ranking tricks — the problem it solves is "I cannot find
 * that conversation at all", and a substring that finds it beats a ranker that
 * almost does. The index never touches disk: search history is nobody's
 * business but the user's.
 */
export type { SearchSource };

export type SearchEntry = {
  sessionPath: string;
  projectLabel: string;
  /**
   * 命中落到的那条记录。备注与标签是会话级条目（Issue #523），
   * `null` 表示只落到会话、不定位具体记录——与 reveal 握手的
   * `recordId: null` 同义。
   */
  recordId: string | null;
  timestamp: number;
  /** 这一条来自哪一类来源——结果里的标签与来源筛选器都用它。 */
  source: SearchSource;
  /** Lowercased match target, already stripped of ANSI escapes. */
  haystack: string;
  /** Original casing, for snippets. */
  text: string;
  /** 工具类条目被 `INDEX_TEXT_LIMIT` 截断过（消息类永不截断）。 */
  truncated?: boolean;
};

/**
 * 搜索筛选器：来源 ∩ 时间 ∩ 项目，三者同时给出时取交集。
 *
 * - `sources` 未列出 → 整条不参与匹配（与既有来源筛选同义）；
 * - `sinceMs` 含、`untilMs` **不含**——「收窄到某一天」必须有上界，否则未来的
 *   时间戳会进结果却不进分布，`sum(byDay) ≠ total`；
 * - `projectLabels` 是分组键集合（`SearchEntry.projectLabel`），显示名不参与判断。
 */
export type SearchFilter = {
  sources?: ReadonlySet<SearchSource>;
  sinceMs?: number;
  untilMs?: number;
  projectLabels?: ReadonlySet<string>;
};

export type SearchHit = SearchEntry & {
  /** Character offset of the match in `text`. */
  matchAt: number;
  matchLength: number;
};

export function entryOf(
  session: SessionMeta,
  record: { fullId: string; timestamp: number; text: string; kind: string }
): SearchEntry | null {
  const message = messageSourceOf(record);
  if (message === null) return null;
  return {
    sessionPath: session.path,
    projectLabel: session.projectLabel,
    recordId: record.fullId,
    timestamp: record.timestamp,
    source: message.source,
    haystack: message.haystack,
    text: message.text
  };
}

/**
 * All entries of one parsed session, in record order. A record contributes at
 * most two entries — its message plus one tool-class entry (a failed call
 * indexes its error text, otherwise the file paths it touched, otherwise the
 * raw output) — message first.
 */
export function entriesOfSession(session: SessionMeta, parsed: ParsedSession): SearchEntry[] {
  const entries: SearchEntry[] = [];
  for (const record of parsed.records) {
    for (const source of sourcesOfRecord(record)) {
      const entry: SearchEntry = {
        sessionPath: session.path,
        projectLabel: session.projectLabel,
        recordId: record.fullId,
        timestamp: record.timestamp,
        source: source.source,
        haystack: source.haystack,
        text: source.text
      };
      if (source.truncated === true) entry.truncated = true;
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * 会话级备注与标签条目（Issue #523）：每个有备注或标签的会话产出**一条**，
 * 备注与标签合并在 `text` 里（`标签：a、b` 换行在后），所以同一会话既有备注
 * 又有标签时也只占一行结果。时间戳用会话的 `mtimeMs`——时间筛选与分布统计
 * 描述的是「这个会话发生在什么时候」，而不是「备注什么时候改的」。
 * `recordId` 为 `null`：点击只打开会话，不定位记录。
 */
export function noteEntryOf(session: SessionMeta, note: SessionNote): SearchEntry | null {
  const source = noteSourceOf(note);
  if (source === null) return null;
  const timestamp =
    typeof session.mtimeMs === "number" && Number.isFinite(session.mtimeMs) ? session.mtimeMs : 0;
  return {
    sessionPath: session.path,
    projectLabel: session.projectLabel,
    recordId: null,
    timestamp,
    source: "note",
    haystack: source.haystack,
    text: source.text
  };
}

/**
 * Codex 会话的会话级条目（Issue #555）：每个会话固定产出一条，可按项目 /
 * 模型 / 会话 ID / 备注 / 标签搜到；**不含 rollout 路径与 cwd**（隐私边界，
 * 与 Codex 会话面板的筛选口径一致）。空字段整行省略，项目名兜底「Codex」，
 * 所以即使全部字段为空也不会产生一条空 haystack。时间戳取最后一次调用时刻
 * `endedAt`——时间筛选与分布统计描述的是会话发生在什么时候。`recordId` 为
 * `null`：跳转只落到该会话，不定位记录。
 */
export function codexEntryOf(
  summary: CodexSessionSummary,
  note?: SessionNote
): SearchEntry {
  const projectLabel = stripAnsi(summary.projectLabel).trim() || "Codex";
  const models = summary.models
    .map((model) => stripAnsi(model).trim())
    .filter((model) => model.length > 0);
  const sessionId =
    summary.sessionId === null ? "" : stripAnsi(summary.sessionId).trim();
  const noteText = note === undefined ? "" : stripAnsi(note.note).trim();
  const tags = (note?.tags ?? [])
    .map((tag) => stripAnsi(tag).trim())
    .filter((tag) => tag.length > 0);

  const parts: string[] = [`项目：${projectLabel}`];
  if (models.length > 0) parts.push(`模型：${models.join("、")}`);
  if (sessionId !== "") parts.push(`会话 ID：${sessionId}`);
  if (noteText !== "") parts.push(`备注：${noteText}`);
  if (tags.length > 0) parts.push(`标签：${tags.join("、")}`);

  const text = parts.join("\n");
  return {
    sessionPath: summary.path,
    projectLabel,
    recordId: null,
    timestamp: summary.endedAt,
    source: "codex",
    haystack: text.toLowerCase(),
    text
  };
}

const SNIPPET_RADIUS = 32;

/**
 * A short window around the match, so the eye can verify why it hit.
 *
 * The window is **flattened before it is shown**: assistant text arrives with the
 * tool's SGR bytes still in it (`\u001b[33m构建失败\u001b[0m`), and printing them
 * verbatim made the user read `[33m构建失败[0m` — escape bytes are not text. It
 * goes through the same `stripAnsi` the log table uses (the module already owns
 * "one flat string" conversions), so a crafted transcript still has nowhere to
 * put anything but plain text.
 */
export function snippetOf(hit: SearchHit): string {
  const start = Math.max(0, hit.matchAt - SNIPPET_RADIUS);
  const end = Math.min(hit.text.length, hit.matchAt + hit.matchLength + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < hit.text.length ? "…" : "";
  const body = stripAnsi(hit.text.slice(start, end)).replace(/\s+/g, " ").trim();
  return prefix + body + suffix;
}

export type SearchGroup = {
  projectLabel: string;
  sessions: Array<{
    sessionPath: string;
    /** Newest hit timestamp — the session's sort key within the group. */
    latestAt: number;
    hits: SearchHit[];
  }>;
};

function matchesFilter(entry: SearchEntry, filter: SearchFilter | undefined): boolean {
  if (filter === undefined) return true;
  const { sources, sinceMs, untilMs, projectLabels } = filter;
  if (sources !== undefined && !sources.has(entry.source)) return false;
  if (projectLabels !== undefined && !projectLabels.has(entry.projectLabel)) return false;
  if (sinceMs !== undefined && entry.timestamp < sinceMs) return false;
  if (untilMs !== undefined && entry.timestamp >= untilMs) return false;
  return true;
}

/**
 * Everything the query matches, already filtered and de-duplicated — **not**
 * capped by the result limit. `groupHits` only slices; `searchDistribution`
 * counts all of it, so the status line's "N 条命中" and the distribution band
 * cannot disagree.
 *
 * 判重顺序与旧 `searchEntries` 逐字一致：来源/时间/项目过滤 → `haystack.indexOf`
 * → 记录键判重。**先过滤再判重**：被筛选排除的条目不能占住记录键，否则「只看
 * 文件路径」时，被消息顶掉的记录会连文件路径命中一起消失。
 *
 * 全量扫描是正确性的前提（索引是纯内存短文本，不提前 break）。
 */
export function scanHits(
  entries: readonly SearchEntry[],
  rawQuery: string,
  filter?: SearchFilter
): SearchHit[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  const hits: SearchHit[] = [];
  const seenRecords = new Set<string>();
  // Entries arrive in build order (per session, chronological); a stable scan
  // keeps record order deterministic without a sort.
  for (const entry of entries) {
    if (!matchesFilter(entry, filter)) continue;
    const at = entry.haystack.indexOf(query);
    if (at === -1) continue;
    // 会话级条目（备注 / Codex）共用 `null` 槽位，但各自挂在不同的会话路径下
    // （Claude 的 `.claude/...` 与 Codex 的 `.codex/...`），不会互相顶掉。
    const recordKey = `${entry.sessionPath}\u0000${
      entry.recordId === null ? "\u0000note" : entry.recordId
    }`;
    if (seenRecords.has(recordKey)) continue;
    seenRecords.add(recordKey);
    hits.push({ ...entry, matchAt: at, matchLength: query.length });
  }
  return hits;
}

/**
 * Groups hits for the palette: 项目 → 会话（组内新→旧）→ 记录（时间序），
 * truncated to `limit` hits in scan order. The grouping is the navigation
 * contract — the palette renders it as-is and the reveal path depends on
 * session granularity.
 */
export function groupHits(hits: readonly SearchHit[], limit = 50): SearchGroup[] {
  const groups = new Map<
    string,
    Map<string, { sessionPath: string; latestAt: number; hits: SearchHit[] }>
  >();
  let emitted = 0;
  for (const hit of hits) {
    if (emitted >= limit) break;
    emitted += 1;
    let sessions = groups.get(hit.projectLabel);
    if (!sessions) {
      sessions = new Map();
      groups.set(hit.projectLabel, sessions);
    }
    let bucket = sessions.get(hit.sessionPath);
    if (!bucket) {
      bucket = { sessionPath: hit.sessionPath, latestAt: hit.timestamp, hits: [] };
      sessions.set(hit.sessionPath, bucket);
    }
    bucket.hits.push(hit);
    bucket.latestAt = Math.max(bucket.latestAt, hit.timestamp);
  }
  return [...groups.entries()]
    .map(([projectLabel, sessions]) => ({
      projectLabel,
      sessions: [...sessions.values()].sort((a, b) => b.latestAt - a.latestAt)
    }))
    .sort((a, b) => b.sessions[0].latestAt - a.sessions[0].latestAt);
}

/**
 * Queries the index and groups the hits — kept as the palette's single entry
 * point for the result list. `= groupHits(scanHits(...), limit)`.
 */
export function searchEntries(
  entries: readonly SearchEntry[],
  rawQuery: string,
  limit = 50,
  filter?: SearchFilter
): SearchGroup[] {
  return groupHits(scanHits(entries, rawQuery, filter), limit);
}

export type SearchDaySlot = {
  /** Local midnight of the day (or the day this slot stands for). */
  dayStart: number;
  count: number;
};

export type SearchProjectSlot = {
  /** Grouping key (`SearchEntry.projectLabel`) — display names stay out of it. */
  projectLabel: string;
  count: number;
};

export type SearchDistribution = {
  /** Hits after filtering + de-duplication, before the 50-row cap. */
  total: number;
  /**
   * 按本地自然日聚合，升序；窗口内零命中的天也有槽位（`count: 0`），否则柱的
   * 位置会随命中数漂移。空查询或「全部时间」下没有命中时为空。
   */
  byDay: SearchDaySlot[];
  /** 只含有命中的项目；命中数降序 → 显示名 → `projectLabel`。 */
  byProject: SearchProjectSlot[];
};

/** DST-safe day arithmetic comes from the usage dashboard — one implementation. */
function daySpanOf(
  filter: SearchFilter | undefined,
  hitDays: { firstDay: number; lastDay: number } | null
): { start: number; end: number } | null {
  const since = filter?.sinceMs;
  const until = filter?.untilMs;
  // 有时间筛选时，域就是筛选窗口本身（近 N 天 / 自定义区间），零命中日也占位；
  // 没有时间筛选时退回命中跨度（「全部时间」不把今天硬拉到右端）。
  let start: number;
  if (since !== undefined) start = dayStartOf(since);
  else if (hitDays !== null) start = hitDays.firstDay;
  else if (until !== undefined) start = dayStartOf(until - 1);
  else return null;
  let end: number;
  if (until !== undefined) end = dayStartOf(until - 1);
  else if (hitDays !== null) end = hitDays.lastDay;
  else end = start;
  return end >= start ? { start, end } : null;
}

/** 与 `localeCompare` 不同，不依赖 ICU 数据——同一输入在任何平台都是同一顺序。 */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The distribution band's model: how many hits there are, when they happened and
 * which projects they belong to — from the **same scan** as the result list and
 * deliberately unaffected by the 50-row limit.
 *
 * 空查询返回空分布；给定时间筛选时 `byDay` 覆盖窗口内每一天（含零命中）；
 * 没有时间筛选时覆盖命中的最早日至最晚日。`sum(byDay.count) === total` 与
 * `sum(byProject.count) === total` 恒成立。
 */
export function searchDistribution(
  entries: readonly SearchEntry[],
  rawQuery: string,
  filter?: SearchFilter
): SearchDistribution {
  if (!rawQuery.trim()) return { total: 0, byDay: [], byProject: [] };
  const hits = scanHits(entries, rawQuery, filter);
  const projectCounts = new Map<string, number>();
  const dayCounts = new Map<number, number>();
  let firstDay = Infinity;
  let lastDay = -Infinity;
  for (const hit of hits) {
    projectCounts.set(hit.projectLabel, (projectCounts.get(hit.projectLabel) ?? 0) + 1);
    const day = dayStartOf(hit.timestamp);
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
    if (day < firstDay) firstDay = day;
    if (day > lastDay) lastDay = day;
  }
  const span = daySpanOf(filter, hits.length > 0 ? { firstDay, lastDay } : null);
  const byDay: SearchDaySlot[] = [];
  if (span !== null) {
    for (let day = span.start; day <= span.end; day = addLocalDays(day, 1)) {
      byDay.push({ dayStart: day, count: dayCounts.get(day) ?? 0 });
    }
  }
  const byProject = [...projectCounts.entries()]
    .map(([projectLabel, count]) => ({ projectLabel, count }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        compareText(formatProjectPath(a.projectLabel), formatProjectPath(b.projectLabel)) ||
        compareText(a.projectLabel, b.projectLabel)
    );
  return { total: hits.length, byDay, byProject };
}

/**
 * The progressive index: sessions land one parse at a time (the scan reuses
 * the shared parse cache), so the palette can answer with a partial index and
 * a count of what is still pending.
 */
export class GlobalSearchIndex {
  private entries: SearchEntry[] = [];
  private knownPaths = new Set<string>();
  /** path → SessionMeta：备注条目需要项目名与会话时间（Issue #523）。 */
  private sessionMetas = new Map<string, SessionMeta>();
  /** 当前备注状态（localStorage 的纯内存镜像）；只保留在索引生命周期内。 */
  private notes: Readonly<Record<string, SessionNote>> = {};
  /** Codex 会话摘要（按需扫描写入，Issue #555）；只存内存，不落盘。 */
  private codexSessions: readonly CodexSessionSummary[] = [];

  get size(): number {
    return this.entries.length;
  }

  /**
   * `size` 的公开别名：浮层的读数说的是「条目」（一条记录可能产出两个），
   * 而进度分数说的是「会话」，两个数各有各的用途，名字必须分得开。
   * 条目数含全部来源（含备注与 Codex 会话条目）。
   */
  get entryCount(): number {
    return this.entries.length;
  }

  /** Test isolation: wipes the process-wide singleton between cases. */
  clear(): void {
    this.entries = [];
    this.knownPaths = new Set();
    this.sessionMetas = new Map();
    this.notes = {};
    this.codexSessions = [];
  }

  /**
   * Distinct Claude sessions indexed — the progress numerator. Codex sessions
   * live in their own store and deliberately do not count here, so the
   * 「已索引 N / M 个会话」progress stays a Claude-only reading.
   */
  get sessionCount(): number {
    return this.knownPaths.size;
  }

  has(path: string): boolean {
    return this.knownPaths.has(path);
  }

  /**
   * 备注/标签变化时调用：先摘掉旧的全部 `note` 条目再按当前备注重建，
   * 所以修改与清除都不会残留旧文本；Codex 条目里的备注与标签也同步重建
   * （Issue #555）。备注只对已索引的会话生效——尚未扫描到的会话会在
   * `add` 时按这份状态补上自己的条目。
   */
  setNotes(notes: Readonly<Record<string, SessionNote>>): void {
    this.notes = notes;
    this.rebuildNoteEntries();
    this.rebuildCodexEntries();
  }

  private noteFor(path: string): SessionNote | undefined {
    if (!Object.prototype.hasOwnProperty.call(this.notes, path)) return undefined;
    return this.notes[path];
  }

  private noteEntryFor(session: SessionMeta): SearchEntry | null {
    const note = this.noteFor(session.path);
    return note === undefined ? null : noteEntryOf(session, note);
  }

  private rebuildNoteEntries(): void {
    this.entries = this.entries.filter((entry) => entry.source !== "note");
    for (const session of this.sessionMetas.values()) {
      const entry = this.noteEntryFor(session);
      if (entry !== null) this.entries.push(entry);
    }
  }

  /**
   * 按需索引 Codex 会话（Issue #555）：先摘掉全部旧 `codex` 条目，再按
   * 传入顺序每个会话产出一条；备注 / 标签取当前 `notes`，所以与
   * `setNotes` 的调用先后无关。
   */
  setCodexSessions(sessions: readonly CodexSessionSummary[]): void {
    this.codexSessions = sessions;
    this.rebuildCodexEntries();
  }

  private rebuildCodexEntries(): void {
    this.entries = this.entries.filter((entry) => entry.source !== "codex");
    for (const summary of this.codexSessions) {
      this.entries.push(codexEntryOf(summary, this.noteFor(summary.path)));
    }
  }

  add(session: SessionMeta, parsed: ParsedSession): void {
    if (this.knownPaths.has(session.path)) return;
    this.knownPaths.add(session.path);
    this.sessionMetas.set(session.path, session);
    this.entries.push(...entriesOfSession(session, parsed));
    const noteEntry = this.noteEntryFor(session);
    if (noteEntry !== null) this.entries.push(noteEntry);
  }

  /**
   * Removes Claude sessions no longer present (refresh/import changed the list).
   * Codex entries are kept: they come from their own on-demand scan and their
   * paths never enter `knownPaths` / `sessionMetas`, so retaining them cannot
   * pollute the Claude progress counters.
   */
  retain(paths: ReadonlySet<string>): void {
    this.entries = this.entries.filter(
      (entry) => entry.source === "codex" || paths.has(entry.sessionPath)
    );
    this.knownPaths = new Set([...this.knownPaths].filter((path) => paths.has(path)));
    for (const path of this.sessionMetas.keys()) {
      if (!paths.has(path)) this.sessionMetas.delete(path);
    }
  }

  search(query: string, limit?: number, filter?: SearchFilter): SearchGroup[] {
    return searchEntries(this.entries, query, limit, filter);
  }

  /** 结果与分布必须来自同一次扫描，这里把同一个 `entries` 交给同一个纯函数。 */
  distribution(query: string, filter?: SearchFilter): SearchDistribution {
    return searchDistribution(this.entries, query, filter);
  }

  /**
   * 索引里出现过的全部项目（含当前查询下零命中的），字典序稳定——项目下拉的
   * 选项全集。零命中项目仍可选，选中后走「筛选后零命中」空态。
   */
  projectLabels(): string[] {
    return [...new Set(this.entries.map((entry) => entry.projectLabel))].sort(compareText);
  }
}

/** Process-wide singleton, same lifetime rationale as the parse cache. */
export const sharedSearchIndex = new GlobalSearchIndex();
