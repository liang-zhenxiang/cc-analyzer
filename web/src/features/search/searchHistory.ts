/**
 * 全局搜索历史（Issue #571）：localStorage 里最近搜索过的关键词。
 *
 * 口径：
 * - 键名 `cca-search-history-v1`，值为 SearchHistoryEntry[] 的 JSON（最新在前）。
 * - 模块不 import localStorage 全局——一律参数传入（测试注入 mock storage，
 *   界面层传 window.localStorage），逻辑层零环境依赖。
 * - 读取端防御：坏 JSON / 非数组一律当空列表并 console.warn 一次；条目逐个校验，
 *   非法条目（query 非字符串 / trim 后为空 / 超过 200 字；at 非有限正数）丢弃，
 *   不连坐整表——单条写坏不该抹掉其它历史。
 * - 去重判据：trim 后**区分大小写**完全一致（"Deploy" 与 "deploy" 是两条）；
 *   重复条目保留先出现的那条（列表最新在前，先出现的更新）。
 * - 上限 10 条：按出现顺序取前 10（最新的在前），调用方不用管上限。
 * - 记录：query trim 后为空或超过 200 字不记录、原列表返回；已存在则移到最前
 *   并更新 at；插入头部、截到 10 条。
 * - 清空写回 `[]`（保留键，与保存的搜索清空后一致）；删除 / 清空不存在时不写盘。
 * - 写失败静默（隐私模式 / 配额满）：下次 load 自然读回旧值。
 * - 不读时钟：at 由调用方传入。
 */

/** 一条搜索历史。 */
export type SearchHistoryEntry = {
  query: string;
  at: number;
};

/** localStorage 键（cca- 前缀与既有键同族）。 */
export const SEARCH_HISTORY_KEY = "cca-search-history-v1";

/** 列表上限：超出丢最旧。 */
export const SEARCH_HISTORY_MAX = 10;

/** 单条查询长度上限：超长不记录 / 读取时丢弃。 */
export const SEARCH_HISTORY_QUERY_MAX = 200;

/** 校验并规范化一条查询：非字符串 / 空 / 超长 → null。 */
function normalizeQuery(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > SEARCH_HISTORY_QUERY_MAX) return null;
  return trimmed;
}

/** at 必须是有限正数。 */
function isValidAt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 解析存储里的原始值（JSON 字符串或已解析的数组）。坏 JSON / 非数组当空并
 * console.warn 一次；非法条目逐条丢弃；同 query 保留先出现的；最多 10 条。
 */
export function parseSearchHistory(raw: unknown): SearchHistoryEntry[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      console.warn(`cca-search-history-v1 内容不是合法 JSON，已按空列表处理`);
      return [];
    }
  }
  if (!Array.isArray(value)) {
    console.warn(`cca-search-history-v1 内容不是数组，已按空列表处理`);
    return [];
  }
  const seen = new Set<string>();
  const list: SearchHistoryEntry[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    const query = normalizeQuery(record.query);
    if (query === null || !isValidAt(record.at)) continue;
    if (seen.has(query)) continue;
    seen.add(query);
    list.push({ query, at: record.at });
    if (list.length >= SEARCH_HISTORY_MAX) break;
  }
  return list;
}

export function loadSearchHistory(storage: Storage): SearchHistoryEntry[] {
  let raw: string | null = null;
  try {
    raw = storage.getItem(SEARCH_HISTORY_KEY);
  } catch {
    // 某些环境（隐私模式/禁存储）getItem 会抛——当空列表。
    return [];
  }
  if (raw === null) return [];
  return parseSearchHistory(raw);
}

export function saveSearchHistory(storage: Storage, list: SearchHistoryEntry[]): void {
  // 上限收口在写侧统一做：调用方给多长都只落前 10（列表本身按约定已 ≤10）。
  const capped = list.slice(0, SEARCH_HISTORY_MAX);
  try {
    storage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(capped));
  } catch {
    // 写不进（隐私模式/配额满）不炸界面：下次 load 自然读回旧值。
  }
}

/**
 * 记录一条搜索词：trim 后为空 / 超 200 字不记录、原列表返回；已存在则移到
 * 最前并更新 at；否则插入头部并截到上限。返回写入后的新列表。
 */
export function recordSearchHistory(
  storage: Storage,
  query: string,
  at: number
): SearchHistoryEntry[] {
  const list = loadSearchHistory(storage);
  const trimmed = normalizeQuery(query);
  if (trimmed === null || !isValidAt(at)) return list;
  const next: SearchHistoryEntry[] = [
    { query: trimmed, at },
    ...list.filter((item) => item.query !== trimmed)
  ].slice(0, SEARCH_HISTORY_MAX);
  saveSearchHistory(storage, next);
  return next;
}

/** 按 trim 后完全一致的查询删除；不存在原样返回、不写盘。 */
export function removeSearchHistory(storage: Storage, query: string): SearchHistoryEntry[] {
  const list = loadSearchHistory(storage);
  const trimmed = query.trim();
  const next = list.filter((item) => item.query !== trimmed);
  if (next.length !== list.length) {
    saveSearchHistory(storage, next);
  }
  return next;
}

/** 清空历史：写回 `[]`（保留键），返回空列表；写失败静默。 */
export function clearSearchHistory(storage: Storage): SearchHistoryEntry[] {
  saveSearchHistory(storage, []);
  return [];
}
