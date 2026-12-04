import { useSyncExternalStore } from "react";

/**
 * 「我使用的是订阅套餐」的全局声明（Issue #422 · 成本口径分层）。
 *
 * 日志里**没有**付费方式，应用也不联网，所以这件事只能由用户自己声明。
 * 数据层只存一个布尔值，并把「未声明 / 已声明 / 无法判断」作为**读出来的
 * 三态**：默认不预设结论——关闭不等于「按量付费」，读到坏数据也不能假装
 * 成未声明。
 *
 * - `undeclared`：键不存在，或存的是 `false`（用户明确取消勾选）。
 * - `subscribed`：键存的是 `true`。
 * - `unknown`：读取失败（`localStorage` 抛错）或持久化值非法（不是布尔）。
 *
 * 订阅声明**不参与任何金额计算**：它只决定是否在数字后面挂一枚文字标签
 * 「订阅内 · 边际成本 $0」，金额本身一个字都不改。
 */
export type SubscriptionState = "undeclared" | "subscribed" | "unknown";

/** 全站唯一的持久化键；值是一个 JSON 布尔。 */
export const SUBSCRIPTION_STORAGE_KEY = "cca-subscription";

export const SUBSCRIPTION_TAG = "订阅内 · 边际成本 $0";

/**
 * 把持久化的原始字符串解析成三态。缺失 = 未声明；非法值 = 无法判断。
 * 不抛错：设置面板不能因为一条坏数据打不开。
 */
export function parseSubscription(raw: string | null): SubscriptionState {
  if (raw === null) return "undeclared";
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "unknown";
  }
  if (value === true) return "subscribed";
  if (value === false) return "undeclared";
  return "unknown";
}

/** 从存储读取；存储本身不可读时是 `unknown`，不是 `undeclared`。 */
export function loadSubscription(
  storage: Pick<Storage, "getItem"> = localStorage
): SubscriptionState {
  try {
    return parseSubscription(storage.getItem(SUBSCRIPTION_STORAGE_KEY));
  } catch {
    return "unknown";
  }
}

let current: SubscriptionState | null = null;
let persisted = true;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** 当前声明；同一个状态返回同一个值直到它变化。 */
export function getSubscription(): SubscriptionState {
  current ??= loadSubscription();
  return current;
}

/** 最近一次写入是否落到了本机存储；`false` 时设置面板应说明「仅本次会话有效」。 */
export function isSubscriptionPersisted(): boolean {
  getSubscription();
  return persisted;
}

export function subscribeSubscription(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * 写入声明。`false` 回到未声明（不是「按量付费」），并把键移除。
 *
 * 存储不可写时**不静默回退**：内存态仍然生效（本次会话内正确），
 * `isSubscriptionPersisted()` 变为 `false`，由设置界面如实说明。
 * 返回新的状态，方便调用方同步读取。
 */
export function setSubscription(subscribed: boolean): SubscriptionState {
  current = subscribed ? "subscribed" : "undeclared";
  try {
    if (subscribed) {
      localStorage.setItem(SUBSCRIPTION_STORAGE_KEY, "true");
    } else {
      localStorage.removeItem(SUBSCRIPTION_STORAGE_KEY);
    }
    persisted = true;
  } catch {
    persisted = false;
  }
  notify();
  return current;
}

export function useSubscription(): SubscriptionState {
  return useSyncExternalStore(subscribeSubscription, getSubscription, getSubscription);
}
