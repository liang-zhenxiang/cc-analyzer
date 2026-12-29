import { useSyncExternalStore } from "react";

/**
 * 提醒规则与静音（Issue #537）。
 *
 * 它只决定「什么时候、通过哪个通道告知使用者」，不改变任何统计口径、阈值
 * 判定或托盘读数：
 * - `limit` / `anomaly` / `monthlyBudget` / `costAnomaly` 是**领域开关**：关掉后
 *   领域层不评估、不投递、也不 mark（重新打开不补发旧窗口 / 旧日期 / 旧月份）；
 * - `systemNotification` 与 `mutedUntil` 是**投递开关**：静音期间仍照常入库
 *   `recordInboxAlert` 与 mark，只是跳过 toast 与系统通知；到期自然失效，
 *   无需写回存储。
 *
 * 存储形状：`localStorage["cca-alert-rules-v1"] = { limit, anomaly,
 * monthlyBudget, costAnomaly, systemNotification, mutedUntil }`。缺省全开；旧存储缺
 * `monthlyBudget` / `costAnomaly` 时按默认 `true` 补齐；坏 JSON / 非对象整份回退默认；
 * 字段逐条校验——布尔只认 `true` / `false`，`mutedUntil` 只认有限正数或
 * `null`。存储不可写时本次会话内的内存状态仍然生效。
 *
 * 与 `alertSettings.ts` 同款：模块级状态缓存 + `useSyncExternalStore`。
 */

export type AlertRuleKey =
  | "limit"
  | "anomaly"
  | "monthlyBudget"
  | "costAnomaly"
  | "systemNotification";

export type AlertRules = {
  limit: boolean;
  anomaly: boolean;
  monthlyBudget: boolean;
  costAnomaly: boolean;
  systemNotification: boolean;
  mutedUntil: number | null;
};

export const ALERT_RULES_STORAGE_KEY = "cca-alert-rules-v1";

export const DEFAULT_ALERT_RULES: AlertRules = {
  limit: true,
  anomaly: true,
  monthlyBudget: true,
  costAnomaly: true,
  systemNotification: true,
  mutedUntil: null
};

export type MuteDurationValue = "off" | "1h" | "4h" | "24h";

export type MuteDurationOption = {
  value: MuteDurationValue;
  label: string;
  /** `off` 为 null；其余为毫秒数，供 UI 与测试共用。 */
  ms: number | null;
};

export const MUTE_DURATION_OPTIONS: readonly MuteDurationOption[] = [
  { value: "off", label: "关闭", ms: null },
  { value: "1h", label: "1 小时", ms: 60 * 60 * 1000 },
  { value: "4h", label: "4 小时", ms: 4 * 60 * 60 * 1000 },
  { value: "24h", label: "24 小时", ms: 24 * 60 * 60 * 1000 }
];

export function defaultAlertRules(): AlertRules {
  return { ...DEFAULT_ALERT_RULES };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBooleanField(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parseMutedUntil(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** 整份持久化结构的校验：只拷贝已知字段，非法字段各自回退默认。 */
export function parseAlertRules(raw: unknown): AlertRules {
  if (!isRecord(raw)) return defaultAlertRules();
  return {
    limit: parseBooleanField(raw.limit, DEFAULT_ALERT_RULES.limit),
    anomaly: parseBooleanField(raw.anomaly, DEFAULT_ALERT_RULES.anomaly),
    monthlyBudget: parseBooleanField(
      raw.monthlyBudget,
      DEFAULT_ALERT_RULES.monthlyBudget
    ),
    costAnomaly: parseBooleanField(
      raw.costAnomaly,
      DEFAULT_ALERT_RULES.costAnomaly
    ),
    systemNotification: parseBooleanField(
      raw.systemNotification,
      DEFAULT_ALERT_RULES.systemNotification
    ),
    mutedUntil: parseMutedUntil(raw.mutedUntil)
  };
}

/**
 * 取本机存储；Node / SSR / Playwright 收集阶段没有 `localStorage`，此时返回
 * null。不能在默认参数里直接写 `localStorage`——默认参数在函数调用时求值，
 * Node 下会抛 `ReferenceError`。
 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function loadAlertRules(): AlertRules {
  const storage = getLocalStorage();
  if (storage === null) return defaultAlertRules();
  try {
    const raw = storage.getItem(ALERT_RULES_STORAGE_KEY);
    if (raw === null) return defaultAlertRules();
    return parseAlertRules(JSON.parse(raw));
  } catch {
    return defaultAlertRules();
  }
}

let current: AlertRules | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function getAlertRules(): AlertRules {
  current ??= loadAlertRules();
  return current;
}

export function subscribeAlertRules(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAlertRules(): AlertRules {
  return useSyncExternalStore(subscribeAlertRules, getAlertRules, getAlertRules);
}

function commit(next: AlertRules): void {
  current = next;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(ALERT_RULES_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 持久化可选：本次会话内的选择仍然生效。
    }
  }
  notify();
}

/** 开关某一类提醒；布尔只认明确的 true / false。 */
export function setAlertRule(key: AlertRuleKey, enabled: boolean): void {
  commit({ ...getAlertRules(), [key]: enabled === true });
}

/** 直接设置静音截止时刻；非法值（非有限正数）按取消静音处理。 */
export function setMuteUntil(ts: number | null): void {
  const mutedUntil = typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? ts : null;
  commit({ ...getAlertRules(), mutedUntil });
}

/** 从 `now` 起静音 `durationMs`；非法时长按取消静音处理。 */
export function muteFor(durationMs: number, now: number = Date.now()): void {
  const valid =
    Number.isFinite(durationMs) && durationMs > 0 && Number.isFinite(now);
  const until = valid ? now + durationMs : null;
  setMuteUntil(until !== null && Number.isFinite(until) ? until : null);
}

/** 静音是否仍在生效；到期后自然失效，不需要写回存储。 */
export function isMuted(rules: AlertRules, now: number = Date.now()): boolean {
  return rules.mutedUntil !== null && rules.mutedUntil > now;
}

/**
 * 当前生效的静音档位（UI 选中态）：未静音 → `off`；静音中按剩余时长归入
 * 最近一档（> 4 小时 → 24h，> 1 小时 → 4h，否则 1h）。到期后回到 `off`。
 */
export function activeMuteOption(
  rules: AlertRules,
  now: number = Date.now()
): MuteDurationValue {
  if (!isMuted(rules, now) || rules.mutedUntil === null) return "off";
  const remaining = rules.mutedUntil - now;
  if (remaining > 4 * 60 * 60 * 1000) return "24h";
  if (remaining > 60 * 60 * 1000) return "4h";
  return "1h";
}

/** 测试专用：清掉模块级缓存，让每个用例从默认值起步（与 resetAlertThresholdForTest 同款）。 */
export function resetAlertRulesForTest(): void {
  current = null;
}
