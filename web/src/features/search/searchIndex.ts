import type { ParsedSession } from "../sessions/types";
import type { SessionMeta } from "../sessions/metadataCache";
import { stripAnsi } from "../../lib/ansi";
import { formatProjectPath } from "../../lib/format";
import { addLocalDays, dayStartOf } from "../usage/usageAggregations";
import { messageSourceOf, sourcesOfRecord } from "./searchSources";
import type { SearchSource } from "./searchSources";

/**
 * In-memory, case-insensitive substring search over every parsed session.
 *
 * Four sources feed it (see `searchSources.ts` for the extraction rules): the
 * user / assistant message text, tool output, the file paths a tool touched,
 * and the text of a failed tool call. v1 is deliberately plain: no fuzzy
 * matching, no ranking tricks — the problem it solves is "I cannot find that
 * conversation at all", and a substring that finds it beats a ranker that
 * almost does. The index never touches disk: search history is nobody's
 * business but the user's.
 */
export type { SearchSource };

export type SearchEntry = {
  sessionPath: string;
  projectLabel: string;
  recordId: string;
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
    const recordKey = `${entry.sessionPath}\u0000${entry.recordId}`;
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

  get size(): number {
    return this.entries.length;
  }

  /**
   * `size` 的公开别名：浮层的读数说的是「条目」（一条记录可能产出两个），
   * 而进度分数说的是「会话」，两个数各有各的用途，名字必须分得开。
   */
  get entryCount(): number {
    return this.entries.length;
  }

  /** Test isolation: wipes the process-wide singleton between cases. */
  clear(): void {
    this.entries = [];
    this.knownPaths = new Set();
  }

  /** Distinct sessions indexed — the progress numerator. */
  get sessionCount(): number {
    return this.knownPaths.size;
  }

  has(path: string): boolean {
    return this.knownPaths.has(path);
  }

  add(session: SessionMeta, parsed: ParsedSession): void {
    if (this.knownPaths.has(session.path)) return;
    this.knownPaths.add(session.path);
    this.entries.push(...entriesOfSession(session, parsed));
  }

  /** Removes sessions no longer present (refresh/import changed the list). */
  retain(paths: ReadonlySet<string>): void {
    this.entries = this.entries.filter((entry) => paths.has(entry.sessionPath));
    this.knownPaths = new Set([...this.knownPaths].filter((path) => paths.has(path)));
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
