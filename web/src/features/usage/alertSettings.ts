import { useSyncExternalStore } from "react";

/**
 * 越线提醒阈值（Issue #436）。
 *
 * 它不是「统计阈值」——不改变任何数字口径，只决定什么时候告知使用者。
 * 三档固定（70 / 80 / 90），默认 80：与托盘 Issue #150 的既有 `share ≥ 0.8`
 * 逐字一致，升级后行为不变。
 *
 * 存储坏掉一律退回默认：一次写坏 localStorage 不该让提醒永久静音，也不该
 * 变成 0% 那种每拍都提醒的噪音。
 */
export const ALERT_THRESHOLD_OPTIONS = [70, 80, 90] as const;

export type AlertThreshold = (typeof ALERT_THRESHOLD_OPTIONS)[number];

export const DEFAULT_ALERT_THRESHOLD: AlertThreshold = 80;

export const ALERT_THRESHOLD_STORAGE_KEY = "cca-limit-alert-threshold";

export function parseAlertThreshold(raw: unknown): AlertThreshold {
  const value = typeof raw === "number" ? raw : Number(raw);
  return (ALERT_THRESHOLD_OPTIONS as readonly number[]).includes(value)
    ? (value as AlertThreshold)
    : DEFAULT_ALERT_THRESHOLD;
}

function loadAlertThreshold(): AlertThreshold {
  try {
    const raw = localStorage.getItem(ALERT_THRESHOLD_STORAGE_KEY);
    return raw === null ? DEFAULT_ALERT_THRESHOLD : parseAlertThreshold(raw);
  } catch {
    return DEFAULT_ALERT_THRESHOLD;
  }
}

let current: AlertThreshold | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getAlertThreshold(): AlertThreshold {
  current ??= loadAlertThreshold();
  return current;
}

/** 写入设置并向订阅者广播；持久化失败不影响本次会话内的生效。 */
export function setAlertThreshold(next: number): void {
  const parsed = parseAlertThreshold(next);
  current = parsed;
  try {
    localStorage.setItem(ALERT_THRESHOLD_STORAGE_KEY, String(parsed));
  } catch {
    // 持久化可选：本次会话内的选择仍然生效。
  }
  notify();
}

export function subscribeAlertThreshold(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAlertThreshold(): AlertThreshold {
  return useSyncExternalStore(subscribeAlertThreshold, getAlertThreshold);
}

/** 测试专用：清掉模块级缓存，让每个用例从默认值起步（与 resetThresholds 同款）。 */
export function resetAlertThresholdForTest(): void {
  current = null;
}
