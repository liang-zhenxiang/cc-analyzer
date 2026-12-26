/**
 * 最近使用过的命令（Issue #549）——只存本机 `localStorage`。
 *
 * 存储形状：`localStorage["cca-recent-commands-v1"] = string[]`（命令 id，最近在前）。
 * - 坏 JSON / 非数组 / 非字符串条目一律当空或丢弃；
 * - 只保留非空字符串、去重，最多 5 条；
 * - 写入失败不抛错：排序奖励只是锦上添花，不影响命令执行。
 */

export const RECENT_COMMANDS_STORAGE_KEY = "cca-recent-commands-v1";
export const RECENT_COMMANDS_MAX = 5;

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "getItem" | "setItem">;
type ClearStorage = Pick<Storage, "removeItem">;

function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 纯函数：把持久化值规范成去重后的 id 列表（读取序即最近序，截到上限）。 */
export function parseRecentCommands(raw: unknown): string[] {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= RECENT_COMMANDS_MAX) break;
  }
  return ids;
}

export function loadRecentCommands(
  storage: ReadStorage | null = getLocalStorage()
): string[] {
  if (storage === null) return [];
  try {
    return parseRecentCommands(storage.getItem(RECENT_COMMANDS_STORAGE_KEY));
  } catch {
    return [];
  }
}

/** 记录一次执行：同 id 移到最前并截断，返回写入后的列表。 */
export function recordRecentCommand(
  id: string,
  storage: WriteStorage | null = getLocalStorage()
): string[] {
  const trimmed = id.trim();
  if (trimmed === "") return loadRecentCommands(storage);
  const next = [
    trimmed,
    ...loadRecentCommands(storage).filter((item) => item !== trimmed)
  ].slice(0, RECENT_COMMANDS_MAX);
  if (storage !== null) {
    try {
      storage.setItem(RECENT_COMMANDS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 写入失败不抛错：下一次打开只是没有排序奖励。
    }
  }
  return next;
}

/** 清空最近使用记录（测试用；生产不调用）。 */
export function resetCommandUsageForTest(
  storage: ClearStorage | null = getLocalStorage()
): void {
  if (storage === null) return;
  try {
    storage.removeItem(RECENT_COMMANDS_STORAGE_KEY);
  } catch {
    // 忽略存储失败。
  }
}
