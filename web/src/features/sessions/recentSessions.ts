/**
 * 最近打开的会话（Issue #549）——只存本机 `localStorage`，供命令面板直达。
 *
 * 存储形状：`localStorage["cca-recent-sessions-v1"] = { entries: RecentSessionEntry[] }`
 * - 坏 JSON / 非对象 / 缺 `entries` 一律当空；非法条目逐条丢弃；
 * - 同 path 去重并移到最前，最多保留 5 条；
 * - `path` 是会话的本机文件路径：只用于 key 与打开参数，**绝不渲染进 DOM**；
 * - `title` / `projectLabel` 存显示文案（`projectLabel` 是列表同款显示名，
 *   不是编码目录名），面板直接展示，不回溯原始目录；
 * - 写入失败不抛错：本次会话内读不到新记录，但不影响界面。
 *
 * 纯函数（`parseRecentSessions`）不读时钟、不碰存储；读写与测试钩子在后半段。
 */

/** 一条最近打开的会话。 */
export type RecentSessionEntry = {
  path: string;
  title: string;
  projectLabel: string;
  openedAt: number;
};

/** 全站唯一的持久化键。 */
export const RECENT_SESSIONS_STORAGE_KEY = "cca-recent-sessions-v1";

/** 最近会话条数上限：命令面板只给一小段入口，再多就会淹没其他命令。 */
export const RECENT_SESSIONS_MAX = 5;

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "getItem" | "setItem">;
type ClearStorage = Pick<Storage, "removeItem">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 单条校验：缺字段 / 类型不对 / 空 path / 非法时间一律丢弃。 */
function parseEntry(value: unknown): RecentSessionEntry | null {
  if (!isRecord(value)) return null;
  const { path, title, projectLabel, openedAt } = value;
  if (typeof path !== "string" || path.length === 0) return null;
  if (typeof title !== "string" || typeof projectLabel !== "string") return null;
  if (typeof openedAt !== "number" || !Number.isFinite(openedAt) || openedAt < 0) return null;
  return { path, title, projectLabel, openedAt };
}

/**
 * 把持久化值规范成「已去重、已截断」的条目表（纯函数，不读存储）。
 *
 * 同时接受 `{ entries: [...] }` 与裸数组：前者是当前写入口径，后者留给
 * 手工数据 / 早期版本，坏形状仍回空。去重保留**最先出现**的那条（读取序
 * 即最近序），并截到上限。
 */
export function parseRecentSessions(raw: unknown): RecentSessionEntry[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const list = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.entries)
      ? value.entries
      : null;
  if (list === null) return [];

  const seen = new Set<string>();
  const entries: RecentSessionEntry[] = [];
  for (const item of list) {
    const entry = parseEntry(item);
    if (entry === null || seen.has(entry.path)) continue;
    seen.add(entry.path);
    entries.push(entry);
    if (entries.length >= RECENT_SESSIONS_MAX) break;
  }
  return entries;
}

/** 取本机存储；Node / SSR / 测试收集阶段没有 `localStorage` 时返回 null。 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 读取最近会话；缺失 / 坏 JSON / 存储不可读都回退为空列表。 */
export function loadRecentSessions(
  storage: ReadStorage | null = getLocalStorage()
): RecentSessionEntry[] {
  if (storage === null) return [];
  try {
    return parseRecentSessions(storage.getItem(RECENT_SESSIONS_STORAGE_KEY));
  } catch {
    return [];
  }
}

/**
 * 记录一次打开：同 path 去重并移到最前，按上限截断后写回。
 * 返回写入后的列表（存储不可写时仍返回本次内存结果，便于调用方复用）。
 */
export function recordRecentSession(
  entry: RecentSessionEntry,
  storage: WriteStorage | null = getLocalStorage()
): RecentSessionEntry[] {
  const normalized = parseEntry(entry);
  if (normalized === null) return loadRecentSessions(storage);
  const next = [
    normalized,
    ...loadRecentSessions(storage).filter((item) => item.path !== normalized.path)
  ].slice(0, RECENT_SESSIONS_MAX);
  if (storage !== null) {
    try {
      storage.setItem(RECENT_SESSIONS_STORAGE_KEY, JSON.stringify({ entries: next }));
    } catch {
      // 写入失败不抛错：最近会话只是便利入口，不影响打开会话本身。
    }
  }
  return next;
}

/** 清空最近会话（测试用；生产不调用）。 */
export function clearRecentSessionsForTest(storage: ClearStorage | null = getLocalStorage()): void {
  if (storage === null) return;
  try {
    storage.removeItem(RECENT_SESSIONS_STORAGE_KEY);
  } catch {
    // 忽略存储失败。
  }
}
