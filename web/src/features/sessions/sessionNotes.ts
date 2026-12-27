import { useSyncExternalStore } from "react";

/**
 * 会话备注与标签（Issue #514）——纯文本，只存本机 `localStorage`。
 *
 * 存储形状：`localStorage["cca-session-notes-v1"] = { notes: { [path]: SessionNote } }`
 * - 键是会话的 `SessionMeta.path`（本机文件路径，只用于本机索引；导出时绝不带出路径）；
 * - 坏 JSON / 非对象 / 缺 `notes` 一律当空；非法条目逐条丢弃；
 * - `note`：字符串，trim 后 ≤ 2000 字；`tags`：字符串数组，trim、去空、超 24 字的
 *   标签丢弃、去重、最多 10 个；备注与标签都空的条目不落盘；
 * - `notes` 映射用 null 原型：路径是外部输入，避免 `__proto__` 之类的键碰到原型；
 * - 写入失败不抛错：本次会话内内存状态仍然生效。
 *
 * 纯函数（`parseSessionNotes` / `normalizeSessionTags` / `validateSessionNoteInput` /
 * `allSessionTags`）不读时钟、不碰存储；读写与订阅在本文件后半段。
 */

export type SessionNote = {
  note: string;
  tags: string[];
  updatedAt: number;
};

export type SessionNotesState = {
  notes: Record<string, SessionNote>;
};

/** 用户输入上限（与 Issue #514 一致）。 */
export const SESSION_NOTE_MAX_LENGTH = 2000;
export const SESSION_TAG_MAX_LENGTH = 24;
export const SESSION_TAG_MAX_COUNT = 10;

/** 全站唯一的持久化键。 */
export const SESSION_NOTES_STORAGE_KEY = "cca-session-notes-v1";

export function emptySessionNotes(): SessionNotesState {
  return { notes: Object.create(null) as Record<string, SessionNote> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function cloneNotes(source: Readonly<Record<string, SessionNote>>): Record<string, SessionNote> {
  const next = Object.create(null) as Record<string, SessionNote>;
  for (const [key, value] of Object.entries(source)) {
    next[key] = value;
  }
  return next;
}

/**
 * 标签规范化（存储解析用，宽容）：只保留字符串，trim、去空、去重、丢弃超长项，
 * 并按出现顺序截到 10 个。
 */
export function normalizeSessionTags(raw: readonly unknown[]): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string") continue;
    const tag = value.trim();
    if (tag === "" || tag.length > SESSION_TAG_MAX_LENGTH) continue;
    if (seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= SESSION_TAG_MAX_COUNT) break;
  }
  return tags;
}

/**
 * 编辑器里「添加一枚 / 一批标签」的即时校验（Issue #514 / #541）：
 * 与存储口径一致（trim、去空、去重、单个 ≤ 24 字、最多 10 个），
 * 但不静默丢弃——把第一条超限原因作为可读中文返回，供表单就地报错。
 */
export function addSessionTagValues(
  base: readonly string[],
  rawValues: readonly string[]
): { tags: string[]; error: string | null } {
  const tags = [...base];
  let error: string | null = null;
  for (const raw of rawValues) {
    const tag = raw.trim();
    if (tag === "") continue;
    if (tag.length > SESSION_TAG_MAX_LENGTH) {
      error = `标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字`;
      continue;
    }
    if (tags.includes(tag)) continue;
    if (tags.length >= SESSION_TAG_MAX_COUNT) {
      error = `最多添加 ${SESSION_TAG_MAX_COUNT} 个标签`;
      break;
    }
    tags.push(tag);
  }
  return { tags, error };
}

export type SessionNoteValidation =
  | { ok: true; note: string; tags: string[] }
  | { ok: false; errors: string[] };

/**
 * 面向编辑器的校验：不静默截断，而是把每条超限原因变成可读中文错误。
 * 空标签（只有空白）被忽略，重复标签只保留一次；长度与数量在去重后判断。
 */
export function validateSessionNoteInput(input: {
  note: string;
  tags: readonly string[];
}): SessionNoteValidation {
  const errors: string[] = [];
  const note = typeof input.note === "string" ? input.note.trim() : "";
  if (note.length > SESSION_NOTE_MAX_LENGTH) {
    errors.push(`备注不能超过 ${SESSION_NOTE_MAX_LENGTH} 字（当前 ${note.length} 字）`);
  }

  const tags: string[] = [];
  const seen = new Set<string>();
  for (const value of input.tags) {
    if (typeof value !== "string") continue;
    const tag = value.trim();
    if (tag === "") continue;
    if (tag.length > SESSION_TAG_MAX_LENGTH) {
      errors.push(`标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字：${tag.slice(0, 12)}…`);
      continue;
    }
    if (seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  if (tags.length > SESSION_TAG_MAX_COUNT) {
    errors.push(`最多添加 ${SESSION_TAG_MAX_COUNT} 个标签（当前 ${tags.length} 个）`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, note, tags };
}

/** 解析单条存储记录；非法返回 null，空记录也返回 null（不占存储）。 */
function parseSessionNoteEntry(value: unknown): SessionNote | null {
  if (!isRecord(value)) return null;
  if (hasOwn(value, "note") && typeof value.note !== "string") return null;
  const note = typeof value.note === "string" ? value.note.trim() : "";
  if (note.length > SESSION_NOTE_MAX_LENGTH) return null;
  if (hasOwn(value, "tags") && !Array.isArray(value.tags)) return null;
  const tags = Array.isArray(value.tags) ? normalizeSessionTags(value.tags) : [];
  if (note === "" && tags.length === 0) return null;
  const updatedAt =
    typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) && value.updatedAt > 0
      ? value.updatedAt
      : 0;
  return { note, tags, updatedAt };
}

/**
 * 整份持久化结构的校验。`raw` 是已解析的 JSON 值；坏形状一律当空。
 * 每个路径条目独立校验，坏一条不影响其余条目。
 */
export function parseSessionNotes(raw: unknown): SessionNotesState {
  if (!isRecord(raw) || !isRecord(raw.notes)) return emptySessionNotes();
  const notes = Object.create(null) as Record<string, SessionNote>;
  for (const [path, rawEntry] of Object.entries(raw.notes)) {
    if (typeof path !== "string" || path.trim() === "") continue;
    const parsed = parseSessionNoteEntry(rawEntry);
    if (parsed === null) continue;
    notes[path] = parsed;
  }
  return { notes };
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
export function loadSessionNotes(
  storage: Pick<Storage, "getItem"> | null = getLocalStorage()
): SessionNotesState {
  if (storage === null) return emptySessionNotes();
  try {
    const raw = storage.getItem(SESSION_NOTES_STORAGE_KEY);
    if (!raw) return emptySessionNotes();
    return parseSessionNotes(JSON.parse(raw));
  } catch {
    return emptySessionNotes();
  }
}

let current: SessionNotesState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 当前全部备注；同一个状态返回同一个对象引用，直到它变化。 */
export function getSessionNotes(): SessionNotesState {
  current ??= loadSessionNotes();
  return current;
}

function commit(next: SessionNotesState): SessionNotesState {
  current = next;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(SESSION_NOTES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 写入失败不抛错：本次会话内仍可看到备注，只是重启后可能丢失。
    }
  }
  notify();
  return next;
}

/** 单条备注；没有返回 undefined。 */
export function getSessionNote(path: string): SessionNote | undefined {
  const { notes } = getSessionNotes();
  return hasOwn(notes, path) ? notes[path] : undefined;
}

export function subscribeSessionNotes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 保存（或覆盖）一条会话备注。备注 trim 后超过上限时状态不变并返回 false；
 * 标签按存储口径规范化（trim、去空、去重、超长项逐条丢弃、最多 10 个），
 * 编辑器的可读错误由 `validateSessionNoteInput` 在提交前给出。
 * 备注与标签都为空时等同于删除该条。成功返回 true。
 */
export function setSessionNote(
  path: string,
  input: { note: string; tags: readonly string[] }
): boolean {
  if (typeof path !== "string" || path.trim() === "") return false;
  if (typeof input.note !== "string") return false;
  const note = input.note.trim();
  if (note.length > SESSION_NOTE_MAX_LENGTH) return false;
  const tags = normalizeSessionTags(input.tags);
  if (note === "" && tags.length === 0) {
    clearSessionNote(path);
    return true;
  }
  const notes = cloneNotes(getSessionNotes().notes);
  notes[path] = {
    note,
    tags,
    updatedAt: Date.now()
  };
  commit({ notes });
  return true;
}

/** 删除一条会话备注；本来就没有时是空操作，不触发订阅。 */
export function clearSessionNote(path: string): SessionNotesState {
  const state = getSessionNotes();
  if (!hasOwn(state.notes, path)) return state;
  const notes = Object.create(null) as Record<string, SessionNote>;
  for (const [key, value] of Object.entries(state.notes)) {
    if (key !== path) notes[key] = value;
  }
  return commit({ notes });
}

/**
 * 批量替换整份备注状态（Issue #551 标签中心）：只写一次 `localStorage`、
 * 只通知一次订阅者。传入与当前状态相同的引用时是空操作（不写、不通知）。
 *
 * 调用方先用纯函数（`renameSessionTag` / `mergeSessionTags` /
 * `deleteSessionTag`）算出下一份状态，再交给这里提交——这样「改哪些条目」
 * 与「如何落盘 / 广播」各自只有一处实现。
 */
export function applySessionNotes(next: SessionNotesState): SessionNotesState {
  const currentState = getSessionNotes();
  if (next === currentState) return currentState;
  return commit(next);
}

/**
 * 从备注状态派生全部标签（用于筛选下拉）。默认去重并按代码单元序排序，
 * 跨机器稳定；可选 `paths` 把统计范围收窄到当前会话列表里的路径。
 * 接受 `SessionNotesState` 或裸的 `Record<path, SessionNote>`。
 */
export function allSessionTags(
  notes: SessionNotesState | Readonly<Record<string, SessionNote>>,
  paths?: Iterable<string>
): string[] {
  const map =
    isRecord(notes) && isRecord((notes as SessionNotesState).notes)
      ? (notes as SessionNotesState).notes
      : (notes as Readonly<Record<string, SessionNote>>);
  const allow = paths === undefined ? null : new Set(paths);
  const tags = new Set<string>();
  for (const [path, entry] of Object.entries(map)) {
    if (allow !== null && !allow.has(path)) continue;
    if (!isRecord(entry) || !Array.isArray(entry.tags)) continue;
    for (const tag of entry.tags) {
      if (typeof tag === "string" && tag !== "") tags.add(tag);
    }
  }
  return [...tags].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 标签批量操作的结果（Issue #551）：新状态、受影响会话数、可读错误。 */
export type SessionTagChange = {
  state: SessionNotesState;
  /** 受影响（含该标签）的会话条目数。 */
  changed: number;
  /** 操作被拒绝时的中文原因；出错时 `state` 原样返回。 */
  error?: string;
};

/** 纯函数不读时钟：改标签保留条目原来的 `updatedAt`（不伪造一次「刚编辑」）。 */
function replaceEntryTags(
  entry: SessionNote,
  nextTags: string[]
): SessionNote {
  return { ...entry, tags: nextTags };
}

/**
 * 重命名标签（Issue #551，纯函数）：把所有含 `from` 的会话标签里的 `from`
 * 原位替换为 `to`，保持标签位置、去重、保留备注与 `updatedAt`。
 *
 * 规则：
 * - `from` 不存在（或为空）→ `changed: 0`、原状态引用、无错误；
 * - `to` trim 后为空 / 超过 24 字 → 可读中文 `error`，状态不变；
 * - `to === from` → `changed: 0`、原状态引用；
 * - `to` 已是另一个已存在的标签 → 报错并提示改用合并（不静默合并）；
 * - 否则返回新状态（未受影响的条目共享原对象引用）与受影响的会话数。
 */
export function renameSessionTag(
  state: SessionNotesState,
  from: string,
  to: string
): SessionTagChange {
  const source = typeof from === "string" ? from.trim() : "";
  if (source === "") return { state, changed: 0 };
  const existing = new Set(allSessionTags(state));
  if (!existing.has(source)) return { state, changed: 0 };

  const target = typeof to === "string" ? to.trim() : "";
  if (target === "") {
    return { state, changed: 0, error: "标签不能为空" };
  }
  if (target.length > SESSION_TAG_MAX_LENGTH) {
    return { state, changed: 0, error: `标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字` };
  }
  if (target === source) return { state, changed: 0 };
  if (existing.has(target)) {
    return {
      state,
      changed: 0,
      error: `已有同名标签「${target}」，可改用合并`
    };
  }

  let changed = 0;
  const notes = Object.create(null) as Record<string, SessionNote>;
  for (const [path, entry] of Object.entries(state.notes)) {
    if (!entry.tags.includes(source)) {
      notes[path] = entry;
      continue;
    }
    changed += 1;
    const tags: string[] = [];
    const seen = new Set<string>();
    for (const tag of entry.tags) {
      const next = tag === source ? target : tag;
      if (seen.has(next)) continue;
      seen.add(next);
      tags.push(next);
    }
    notes[path] = replaceEntryTags(entry, tags);
  }
  if (changed === 0) return { state, changed: 0 };
  return { state: { notes }, changed };
}

/**
 * 合并标签（Issue #551，纯函数）：把 `from` 合并进 `to`。
 *
 * - `to` 可以是已存在的标签，也可以是合法的新名字；合并到新名与重命名等价
 *   （`from` 不存在的校验与重命名相同）；
 * - 条目已有 `to` 时保留 `to` 的既有位置并移除 `from`；没有 `to` 时在
 *   `from` 的位置落位（保持标签顺序）；
 * - 结果去重，备注与 `updatedAt` 保留；`from` 不存在 / `to === from` →
 *   `changed: 0` 原状态引用；`to` 为空 / 超 24 字 → 可读中文 `error`。
 */
export function mergeSessionTags(
  state: SessionNotesState,
  from: string,
  to: string
): SessionTagChange {
  const source = typeof from === "string" ? from.trim() : "";
  if (source === "") return { state, changed: 0 };
  const existing = new Set(allSessionTags(state));
  if (!existing.has(source)) return { state, changed: 0 };

  const target = typeof to === "string" ? to.trim() : "";
  if (target === "") {
    return { state, changed: 0, error: "标签不能为空" };
  }
  if (target.length > SESSION_TAG_MAX_LENGTH) {
    return { state, changed: 0, error: `标签不能超过 ${SESSION_TAG_MAX_LENGTH} 字` };
  }
  if (target === source) return { state, changed: 0 };

  let changed = 0;
  const notes = Object.create(null) as Record<string, SessionNote>;
  for (const [path, entry] of Object.entries(state.notes)) {
    if (!entry.tags.includes(source)) {
      notes[path] = entry;
      continue;
    }
    changed += 1;
    const hasTarget = entry.tags.includes(target);
    const tags: string[] = [];
    const seen = new Set<string>();
    for (const tag of entry.tags) {
      if (tag === source) {
        if (hasTarget) continue;
        if (!seen.has(target)) {
          seen.add(target);
          tags.push(target);
        }
        continue;
      }
      if (seen.has(tag)) continue;
      seen.add(tag);
      tags.push(tag);
    }
    notes[path] = replaceEntryTags(entry, tags);
  }
  if (changed === 0) return { state, changed: 0 };
  return { state: { notes }, changed };
}

/**
 * 删除标签（Issue #551，纯函数）：从所有会话的 tags 里移除该标签，备注保留。
 * 移除后备注与标签都为空的条目直接删除（与「空备注空标签不落盘」一致）；
 * 标签不存在 / 为空 → `changed: 0` 原状态引用。
 */
export function deleteSessionTag(
  state: SessionNotesState,
  tag: string
): SessionTagChange {
  const target = typeof tag === "string" ? tag.trim() : "";
  if (target === "") return { state, changed: 0 };

  let changed = 0;
  const notes = Object.create(null) as Record<string, SessionNote>;
  for (const [path, entry] of Object.entries(state.notes)) {
    if (!entry.tags.includes(target)) {
      notes[path] = entry;
      continue;
    }
    changed += 1;
    const tags = entry.tags.filter((value) => value !== target);
    const note = typeof entry.note === "string" ? entry.note : "";
    if (note.trim() === "" && tags.length === 0) continue;
    notes[path] = { ...entry, note, tags };
  }
  if (changed === 0) return { state, changed: 0 };
  return { state: { notes }, changed };
}

/**
 * 行内指示的标签截断（Issue #514 / #541）：最多两枚；超过两枚时只保留
 * 第一枚与准确余数（如「一 +3」），不把标题挤到只剩一两个字。
 */
export function compactSessionTags(tags: readonly string[]): {
  visible: string[];
  hiddenCount: number;
} {
  const visible = tags.length > 2 ? tags.slice(0, 1) : [...tags];
  return { visible, hiddenCount: tags.length - visible.length };
}

/** 行内备注指示的完整文案（title）：标签全部列出，备注全文换行附后。 */
export function sessionNoteHintTitle(note: SessionNote): string {
  const parts: string[] = [];
  if (note.tags.length > 0) parts.push(`标签：${note.tags.join("、")}`);
  if (note.note !== "") parts.push(`备注：${note.note}`);
  return parts.join("\n");
}

/** React 订阅入口：列表与编辑区共用同一份内存状态。 */
export function useSessionNotes(): SessionNotesState {
  return useSyncExternalStore(subscribeSessionNotes, getSessionNotes, getSessionNotes);
}

/** 单条订阅：只在该 path 的备注变化时（引用变化时）触发重渲染。 */
export function useSessionNote(path: string): SessionNote | undefined {
  return useSyncExternalStore(
    subscribeSessionNotes,
    () => getSessionNote(path),
    () => getSessionNote(path)
  );
}

// ---------------------------------------------------------------------------
// 测试钩子（只给测试用；生产代码不调用）
// ---------------------------------------------------------------------------

/** 清空内存状态与持久化副本，让下一条用例从「没有备注」开始。 */
export function resetSessionNotesForTest(): void {
  current = null;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(SESSION_NOTES_STORAGE_KEY);
    } catch {
      // 忽略存储失败。
    }
  }
  notify();
}

/** 直接设置内存状态（可传原始形状，内部照样逐条校验）；不写存储。 */
export function __setSessionNotesForTest(raw: unknown): void {
  current = parseSessionNotes(raw);
  notify();
}

/** 从 localStorage 重新读一次（用于「坏存储回退」用例），不清理存储。 */
export function __reloadSessionNotesForTest(): void {
  current = loadSessionNotes();
  notify();
}
