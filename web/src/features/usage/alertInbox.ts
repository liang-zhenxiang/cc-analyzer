import { useSyncExternalStore } from "react";

/**
 * 本机提醒收件箱（Issue #501）。
 *
 * 越线提醒与异常日提醒原先「发完即散」：错过应用内 toast / 系统通知之后，
 * 没有任何地方能回看「刚才提醒了什么」。这里只做**留档**——不改任何提醒
 * 是否发出的判定，也不改阈值与统计口径，更不新增通知权限。
 *
 * 存储形状：`localStorage["cca-alert-inbox-v1"] = { alerts: InboxAlert[] }`。
 * - 坏 JSON / 非对象 / 缺 `alerts` 一律当空；
 * - 每个条目独立校验，非法条目逐条丢弃，不牵连其它条目；
 * - 最多 50 条，新的在前；按 `id` 去重，重复入库不新增、也不改变已读状态；
 * - 写入失败不抛错：最坏情况是重启后收件箱回退到上一次成功落盘的副本。
 *
 * 纯函数（`parseInbox` / `recordAlert` / `markRead` / …）不读时钟、不碰存储，
 * 由单测直接喂；读写与订阅在本文件后半段。
 */

export type InboxAlertKind =
  | "limit-official"
  | "limit-local"
  | "anomaly"
  | "monthly-budget"
  | "cost-anomaly";

/** 点击一条提醒后去哪儿：用量总览，或用量总览里展开某一天。 */
export type InboxAlertTarget =
  | { type: "usage" }
  | { type: "day"; dayStart: number };

export type InboxAlert = {
  /** 调用方给的稳定身份（如 `limit-official:<windowKey>`），去重靠它。 */
  id: string;
  /** 提醒时刻（epoch 毫秒）。 */
  at: number;
  kind: InboxAlertKind;
  /** 系统通知标题；前台 toast 不展示，但两个通道同源。 */
  title: string;
  /** 与 toast / 系统通知逐字相同的文案。 */
  message: string;
  read: boolean;
  /** 缺省 = 只标记已读，不跳转。 */
  target?: InboxAlertTarget;
};

export type AlertInboxState = {
  /** 新的在前。 */
  alerts: InboxAlert[];
};

/** 全站唯一的持久化键。 */
export const ALERT_INBOX_STORAGE_KEY = "cca-alert-inbox-v1";

/** 收件箱上限：超过后丢最旧的。 */
export const ALERT_INBOX_MAX_ENTRIES = 50;

const KINDS: ReadonlySet<string> = new Set([
  "limit-official",
  "limit-local",
  "anomaly",
  "monthly-budget",
  "cost-anomaly"
]);

/** 空状态是**新对象**：调用方修改前必须先复制，不能共享引用。 */
export function emptyAlertInbox(): AlertInboxState {
  return { alerts: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTarget(value: unknown): InboxAlertTarget | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  if (value.type === "usage") return { type: "usage" };
  if (value.type === "day") {
    if (typeof value.dayStart !== "number" || !Number.isFinite(value.dayStart)) {
      return null;
    }
    return { type: "day", dayStart: value.dayStart };
  }
  // 未知类型：条目整体丢弃，而不是降级成「只标记已读」——静默改写跳转目标
  // 比少一条提醒更难发现。
  return null;
}

/**
 * 单个条目的校验与规范化。只拷贝已知字段：存储里的未知字段不会跟着进入
 * 内存状态，界面也不会把它们原样带回去。
 */
function parseAlert(value: unknown): InboxAlert | null {
  if (!isRecord(value)) return null;
  const { id, at, kind, title, message, read } = value;
  if (typeof id !== "string" || id.trim() === "") return null;
  if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return null;
  if (typeof kind !== "string" || !KINDS.has(kind)) return null;
  if (typeof title !== "string" || title === "") return null;
  if (typeof message !== "string" || message === "" || typeof read !== "boolean") {
    return null;
  }
  const target = parseTarget(value.target);
  if (target === null) return null;

  const alert: InboxAlert = { id, at, kind: kind as InboxAlertKind, title, message, read };
  if (target !== undefined) alert.target = target;
  return alert;
}

/**
 * 整份持久化结构的校验。`raw` 是**已解析**的 JSON 值（`loadAlertInbox` 负责
 * `JSON.parse`，坏 JSON 在那里就被挡掉）。
 *
 * 排序后再按 id 去重：同一 id 出现多次时保留 `at` 最新的一条，与「新的在前」
 * 一致；然后截到上限。
 */
export function parseInbox(raw: unknown): AlertInboxState {
  if (!isRecord(raw) || !Array.isArray(raw.alerts)) return emptyAlertInbox();

  const seen = new Set<string>();
  const alerts: InboxAlert[] = [];
  for (const candidate of raw.alerts) {
    const alert = parseAlert(candidate);
    if (alert === null) continue;
    alerts.push(alert);
  }
  alerts.sort((a, b) => b.at - a.at);
  const deduped: InboxAlert[] = [];
  for (const alert of alerts) {
    if (seen.has(alert.id)) continue;
    seen.add(alert.id);
    deduped.push(alert);
    if (deduped.length >= ALERT_INBOX_MAX_ENTRIES) break;
  }
  return { alerts: deduped };
}

/**
 * 入库。同一 `id` 已存在时原样返回旧状态（不新增、不改变已读状态）。
 * 否则新条目放最前，并截到上限。
 */
export function recordAlert(state: AlertInboxState, alert: InboxAlert): AlertInboxState {
  if (state.alerts.some((existing) => existing.id === alert.id)) return state;
  return { alerts: [alert, ...state.alerts].slice(0, ALERT_INBOX_MAX_ENTRIES) };
}

/** 标记一条已读；不存在或本就已读时返回同一引用。 */
export function markRead(state: AlertInboxState, id: string): AlertInboxState {
  let changed = false;
  const alerts = state.alerts.map((alert) => {
    if (alert.id !== id || alert.read) return alert;
    changed = true;
    return { ...alert, read: true };
  });
  return changed ? { alerts } : state;
}

/** 全部已读；没有未读时返回同一引用。 */
export function markAllRead(state: AlertInboxState): AlertInboxState {
  if (!state.alerts.some((alert) => !alert.read)) return state;
  return { alerts: state.alerts.map((alert) => (alert.read ? alert : { ...alert, read: true })) };
}

/** 清空。已经为空时返回同一引用。 */
export function clearAlerts(state: AlertInboxState): AlertInboxState {
  return state.alerts.length === 0 ? state : emptyAlertInbox();
}

export function unreadCount(state: AlertInboxState): number {
  return state.alerts.reduce((count, alert) => (alert.read ? count : count + 1), 0);
}

// ---------------------------------------------------------------------------
// 读写与订阅
// ---------------------------------------------------------------------------

/**
 * 取本机存储；Node / SSR / Playwright 收集阶段没有 `localStorage`，此时返回
 * null，调用方把它当作「没有收件箱」。不能在默认参数里直接写 `localStorage`
 * ——默认参数在函数调用时求值，Node 下会抛 `ReferenceError`。
 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

/** 读取持久化状态；缺失 / 坏 JSON / 存储不可读都回退为空。 */
export function loadAlertInbox(
  storage: Pick<Storage, "getItem"> | null = getLocalStorage()
): AlertInboxState {
  if (storage === null) return emptyAlertInbox();
  try {
    const raw = storage.getItem(ALERT_INBOX_STORAGE_KEY);
    if (!raw) return emptyAlertInbox();
    return parseInbox(JSON.parse(raw));
  } catch {
    return emptyAlertInbox();
  }
}

let current: AlertInboxState | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 当前收件箱；同一个状态返回同一个对象引用，直到它变化。 */
export function getAlertInbox(): AlertInboxState {
  current ??= loadAlertInbox();
  return current;
}

export function subscribeAlertInbox(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function commit(next: AlertInboxState): AlertInboxState {
  current = next;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(ALERT_INBOX_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 写入失败不抛错：本次会话内仍可回看，只是重启后可能丢失。
    }
  }
  notify();
  return next;
}

/** 入库一条；重复 id 不新增、不改变已读状态，也不触发订阅广播。 */
export function recordInboxAlert(alert: InboxAlert): AlertInboxState {
  const state = getAlertInbox();
  const next = recordAlert(state, alert);
  return next === state ? state : commit(next);
}

export function markInboxRead(id: string): AlertInboxState {
  const state = getAlertInbox();
  const next = markRead(state, id);
  return next === state ? state : commit(next);
}

export function markAllInboxRead(): AlertInboxState {
  const state = getAlertInbox();
  const next = markAllRead(state);
  return next === state ? state : commit(next);
}

export function clearInbox(): AlertInboxState {
  const state = getAlertInbox();
  const next = clearAlerts(state);
  return next === state ? state : commit(next);
}

/** React 订阅入口：顶栏铃铛与面板共用同一份内存状态。 */
export function useAlertInbox(): AlertInboxState {
  return useSyncExternalStore(subscribeAlertInbox, getAlertInbox, getAlertInbox);
}

// ---------------------------------------------------------------------------
// 测试钩子（只给测试用；生产代码不调用）
// ---------------------------------------------------------------------------

/** 清空内存状态与持久化副本，让下一条用例从「没有提醒」开始。 */
export function resetAlertInboxForTest(): void {
  current = emptyAlertInbox();
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(ALERT_INBOX_STORAGE_KEY);
    } catch {
      // 忽略存储失败。
    }
  }
  notify();
}

/** 直接设置内存状态（可传原始形状，内部照样逐条校验）；不写存储。 */
export function __setAlertInboxForTest(raw: unknown): void {
  current = parseInbox(raw);
  notify();
}

/** 从 localStorage 重新读一次（用于「坏存储回退」用例），不清理存储。 */
export function __reloadAlertInboxForTest(): void {
  current = loadAlertInbox();
  notify();
}
