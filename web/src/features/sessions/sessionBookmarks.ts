import { useSyncExternalStore } from "react";

/**
 * 会话书签（Issue #561）——记录级标记，只存本机 `localStorage`。
 *
 * 存储形状：`localStorage["cca-session-bookmarks-v1"] = { bookmarks: { [path]: SessionBookmark[] } }`
 * - 键是会话的 `SessionMeta.path`（本机文件路径，只用于本机索引；不进入导出契约）；
 * - 每条 `SessionBookmark = { recordId, label, createdAt }`：
 *   - `recordId` 非空字符串（记录的 `fullId`，压缩边界是事件 id）；
 *   - `label` 字符串，trim 后 ≤ `BOOKMARK_LABEL_MAX_LENGTH`（24）字；空串允许；
 *     读取时超长的条目整条丢弃（非法条目），写入时由 `validateBookmarkLabel`
 *     校验并拒绝（不静默截断）；
 *   - `createdAt` 有限正数（毫秒时间戳）；非法条目丢弃；
 * - 每会话最多 `SESSION_BOOKMARKS_MAX_PER_SESSION`（50）条；同会话同 `recordId`
 *   去重：读取时保留先出现的那条，`addSessionBookmark` 重复时是空操作
 *   （不改 label / createdAt、不写存储、不通知）；标签更新由
 *   `updateSessionBookmarkLabel` 单独负责（保留原 `createdAt`）；
 * - 坏 JSON / 非对象 / 缺 `bookmarks` 一律当空；路径条目逐条校验，空列表不落盘；
 * - `bookmarks` 映射用 null 原型：路径是外部输入，避免 `__proto__` 之类的键碰到原型；
 * - 写入失败不抛错：本次会话内内存状态仍然生效；每次成功变更只通知一次订阅者。
 *
 * 纯函数（`parseSessionBookmarks` / `validateBookmarkLabel`）不读时钟、不碰存储；
 * 读写、订阅与 React 入口在本文件后半段。
 */

export type SessionBookmark = {
  recordId: string;
  label: string;
  createdAt: number;
};

export type SessionBookmarksState = {
  bookmarks: Record<string, SessionBookmark[]>;
};

/** 书签标签上限（trim 后，按 JS 字符串长度计）。 */
export const BOOKMARK_LABEL_MAX_LENGTH = 24;

/** 每个会话最多保存的书签条数。 */
export const SESSION_BOOKMARKS_MAX_PER_SESSION = 50;

/** 全站唯一的持久化键。 */
export const SESSION_BOOKMARKS_STORAGE_KEY = "cca-session-bookmarks-v1";

/** 没有书签时的共享空数组：同一个引用，供 `useSyncExternalStore` 稳定快照。 */
const EMPTY_BOOKMARKS: readonly SessionBookmark[] = Object.freeze([]);

export function emptySessionBookmarks(): SessionBookmarksState {
  return { bookmarks: Object.create(null) as Record<string, SessionBookmark[]> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function isValidPath(path: unknown): path is string {
  return typeof path === "string" && path.trim() !== "";
}

function isValidRecordId(recordId: unknown): recordId is string {
  return typeof recordId === "string" && recordId.trim() !== "";
}

function cloneBookmarks(
  source: Readonly<Record<string, SessionBookmark[]>>
): Record<string, SessionBookmark[]> {
  const next = Object.create(null) as Record<string, SessionBookmark[]>;
  for (const [key, value] of Object.entries(source)) {
    next[key] = value;
  }
  return next;
}

export type BookmarkLabelValidation =
  | { ok: true; label: string }
  | { ok: false; error: string };

/**
 * 标签校验（写入 / 编辑器共用）：trim 后超过 24 字给出可读中文错误，
 * 不静默截断；空串是合法的（表示不加标签）。
 */
export function validateBookmarkLabel(raw: unknown): BookmarkLabelValidation {
  if (typeof raw !== "string") return { ok: false, error: "标签必须是文本" };
  const label = raw.trim();
  if (label.length > BOOKMARK_LABEL_MAX_LENGTH) {
    return {
      ok: false,
      error: `标签不能超过 ${BOOKMARK_LABEL_MAX_LENGTH} 字（当前 ${label.length} 字）`
    };
  }
  return { ok: true, label };
}

/** 解析单条存储记录；非法返回 null（整条丢弃）。 */
function parseBookmarkEntry(value: unknown): SessionBookmark | null {
  if (!isRecord(value)) return null;
  if (!isValidRecordId(value.recordId)) return null;
  if (value.label !== undefined && typeof value.label !== "string") return null;
  const label = typeof value.label === "string" ? value.label.trim() : "";
  if (label.length > BOOKMARK_LABEL_MAX_LENGTH) return null;
  const createdAt = value.createdAt;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || createdAt <= 0) {
    return null;
  }
  return { recordId: value.recordId, label, createdAt };
}

/**
 * 整份持久化结构的校验。`raw` 是已解析的 JSON 值；坏形状一律当空。
 * 每个路径条目独立校验：同会话同 recordId 保留先出现的条目，最多 50 条，
 * 空列表不保留该 path 键；非法条目逐条丢弃，不影响其余条目。
 */
export function parseSessionBookmarks(raw: unknown): SessionBookmarksState {
  if (!isRecord(raw) || !isRecord(raw.bookmarks)) return emptySessionBookmarks();
  const bookmarks = Object.create(null) as Record<string, SessionBookmark[]>;
  for (const [path, rawList] of Object.entries(raw.bookmarks)) {
    if (!isValidPath(path) || !Array.isArray(rawList)) continue;
    const seen = new Set<string>();
    const list: SessionBookmark[] = [];
    for (const item of rawList) {
      const parsed = parseBookmarkEntry(item);
      if (parsed === null || seen.has(parsed.recordId)) continue;
      seen.add(parsed.recordId);
      list.push(parsed);
      if (list.length >= SESSION_BOOKMARKS_MAX_PER_SESSION) break;
    }
    if (list.length > 0) bookmarks[path] = list;
  }
  return { bookmarks };
}

/** 取本机存储；Node / SSR / Playwright 收集阶段没有 `localStorage`，返回 null。 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 读取持久化状态；缺失 / 坏 JSON / 存储不可读都回退为空。 */
export function loadSessionBookmarks(
  storage: Pick<Storage, "getItem"> | null = getLocalStorage()
): SessionBookmarksState {
  if (storage === null) return emptySessionBookmarks();
  try {
    const raw = storage.getItem(SESSION_BOOKMARKS_STORAGE_KEY);
    if (!raw) return emptySessionBookmarks();
    return parseSessionBookmarks(JSON.parse(raw));
  } catch {
    return emptySessionBookmarks();
  }
}

let current: SessionBookmarksState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 当前全部书签；同一个状态返回同一个对象引用，直到它变化。 */
export function getSessionBookmarks(): SessionBookmarksState {
  current ??= loadSessionBookmarks();
  return current;
}

function commit(next: SessionBookmarksState): SessionBookmarksState {
  current = next;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(SESSION_BOOKMARKS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 写入失败不抛错：本次会话内仍可看到书签，只是重启后可能丢失。
    }
  }
  notify();
  return next;
}

/**
 * 某个会话的书签列表。没有书签时返回共享的空数组（稳定引用），
 * 便于 `useSyncExternalStore` 的快照比较。
 */
export function getSessionBookmarkList(path: string): readonly SessionBookmark[] {
  if (!isValidPath(path)) return EMPTY_BOOKMARKS;
  const { bookmarks } = getSessionBookmarks();
  return hasOwn(bookmarks, path) ? bookmarks[path] : EMPTY_BOOKMARKS;
}

/** 某条记录是否已加书签。 */
export function isRecordBookmarked(path: string, recordId: string): boolean {
  if (!isValidRecordId(recordId)) return false;
  return getSessionBookmarkList(path).some((item) => item.recordId === recordId);
}

export function subscribeSessionBookmarks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 添加一条书签。规则：
 * - `path` / `recordId` 非法、`label` 超过 24 字、该会话已有 50 条 → 返回 false，
 *   状态不变、不通知；
 * - 同会话同 `recordId` 已存在 → 空操作（不改 label / createdAt），返回 false；
 * - 成功 → 追加到列表末尾（`createdAt` 取当前时刻）、写存储并通知一次，返回 true。
 *
 * 默认标签是空串（调用方传 `label: ""` 或不传）——不自动用记录摘要填充，
 * 用户可在书签面板里自行编辑。
 */
export function addSessionBookmark(
  path: string,
  input: { recordId: string; label?: string }
): boolean {
  if (!isValidPath(path)) return false;
  if (typeof input !== "object" || input === null) return false;
  if (!isValidRecordId(input.recordId)) return false;
  const labelResult = validateBookmarkLabel(input.label ?? "");
  if (!labelResult.ok) return false;

  const state = getSessionBookmarks();
  const existing = hasOwn(state.bookmarks, path) ? state.bookmarks[path] : null;
  if (existing !== null) {
    if (existing.some((item) => item.recordId === input.recordId)) return false;
    if (existing.length >= SESSION_BOOKMARKS_MAX_PER_SESSION) return false;
  }

  const nextList: SessionBookmark[] = [
    ...(existing ?? []),
    { recordId: input.recordId, label: labelResult.label, createdAt: Date.now() }
  ];
  const bookmarks = cloneBookmarks(state.bookmarks);
  bookmarks[path] = nextList;
  commit({ bookmarks });
  return true;
}

/**
 * 更新一条书签的标签（保留原 `createdAt`）。`label` trim 后超过 24 字、
 * 路径 / 记录不存在、或新标签与旧标签相同 → 返回 false，不写存储、不通知。
 * 空标签合法（等于清空标签，书签本身保留）。成功返回 true 并通知一次。
 */
export function updateSessionBookmarkLabel(
  path: string,
  recordId: string,
  label: string
): boolean {
  if (!isValidPath(path) || !isValidRecordId(recordId)) return false;
  const labelResult = validateBookmarkLabel(label);
  if (!labelResult.ok) return false;

  const state = getSessionBookmarks();
  if (!hasOwn(state.bookmarks, path)) return false;
  const existing = state.bookmarks[path];
  const index = existing.findIndex((item) => item.recordId === recordId);
  if (index < 0) return false;
  if (existing[index].label === labelResult.label) return false;

  const nextList = existing.map((item, itemIndex) =>
    itemIndex === index ? { ...item, label: labelResult.label } : item
  );
  const bookmarks = cloneBookmarks(state.bookmarks);
  bookmarks[path] = nextList;
  commit({ bookmarks });
  return true;
}

/**
 * 删除一条书签；不存在时是空操作（不写存储、不通知）。
 * 删除该会话最后一条书签后一并移除该 path 键。
 */
export function removeSessionBookmark(
  path: string,
  recordId: string
): SessionBookmarksState {
  if (!isValidPath(path) || !isValidRecordId(recordId)) return getSessionBookmarks();
  const state = getSessionBookmarks();
  if (!hasOwn(state.bookmarks, path)) return state;
  const existing = state.bookmarks[path];
  if (!existing.some((item) => item.recordId === recordId)) return state;

  const nextList = existing.filter((item) => item.recordId !== recordId);
  const bookmarks = cloneBookmarks(state.bookmarks);
  if (nextList.length === 0) delete bookmarks[path];
  else bookmarks[path] = nextList;
  return commit({ bookmarks });
}

/** React 订阅入口：整个书签状态。 */
export function useSessionBookmarks(): SessionBookmarksState {
  return useSyncExternalStore(subscribeSessionBookmarks, getSessionBookmarks, getSessionBookmarks);
}

/** 单会话书签列表订阅：只在该 path 的列表引用变化时触发重渲染。 */
export function useSessionBookmarkList(path: string): readonly SessionBookmark[] {
  return useSyncExternalStore(
    subscribeSessionBookmarks,
    () => getSessionBookmarkList(path),
    () => getSessionBookmarkList(path)
  );
}

/** `useSessionBookmarkList` 的别名（与 `useSessionNote` 的命名对齐）。 */
export function useSessionBookmark(path: string): readonly SessionBookmark[] {
  return useSessionBookmarkList(path);
}

// ---------------------------------------------------------------------------
// 测试钩子（只给测试用；生产代码不调用）
// ---------------------------------------------------------------------------

/** 清空内存状态与持久化副本，让下一条用例从「没有书签」开始。 */
export function resetSessionBookmarksForTest(): void {
  current = null;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(SESSION_BOOKMARKS_STORAGE_KEY);
    } catch {
      // 忽略存储失败。
    }
  }
  notify();
}

/** 直接设置内存状态（可传原始形状，内部照样逐条校验）；不写存储。 */
export function __setSessionBookmarksForTest(raw: unknown): void {
  current = parseSessionBookmarks(raw);
  notify();
}

/** 从 localStorage 重新读一次（用于「坏存储回退」用例），不清理存储。 */
export function __reloadSessionBookmarksForTest(): void {
  current = loadSessionBookmarks();
  notify();
}
