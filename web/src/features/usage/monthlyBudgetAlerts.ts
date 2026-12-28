import { formatUsd } from "../../lib/format";
import { DEFAULT_ALERT_THRESHOLD } from "./alertSettings";
import type { BudgetCalendar } from "./budgetCalendar";
import { formatAlertPercent } from "./limitAlerts";

/**
 * 月预算越线提醒的纯函数层（Issue #557）。
 *
 * 只回答一个问题：**这一刻，本月预算是否该提醒，以及提醒哪一档？**
 * 不读时钟、不碰 localStorage、不发通知——存储与投递在 `useMonthlyBudgetAlerts.ts`。
 *
 * 口径与 `budgetCalendar.ts` 完全一致（不另算一套）：
 * - 当月 = 本地自然月；累计只算到今天、只计已定价部分（`monthToDateUsd`）；
 * - 无预算（`monthlyUsd === null`）→ 不提醒；
 * - 全部未定价（`hasUnknownCost && monthToDateUsd <= 0`）→ 不提醒，不报假警；
 *   部分未定价仍按已定价部分评估，文案标「仅计已定价部分」；
 * - 达到阈值（`percent >= threshold` 且未超出）→ `threshold` 档；
 * - 超出（`spentUsd > budgetUsd`，与 `calendar.overBudget` 同口径）→ `over` 档。
 *   直接超出时只提醒 `over` 一次，不补发从未提醒过的 `threshold`；先达到阈值
 *   提醒过、之后才超出，再提醒一次 `over`；
 * - 去重键 = `monthKey:level`（如 `2026-12:threshold` / `2026-12:over`）：同月
 *   同档只提醒一次，跨月键不同自然重新提醒。
 *
 * 存储：`localStorage["cca-monthly-budget-alerted-v1"] = { alerted: { "<monthKey>:<level>": <epoch ms> } }`。
 * 坏 JSON / 非法形状当空，非法条目逐条丢弃；保留 62 天、最多 16 条（旧键按保留期
 * 清理，跨月旧键不会挡住新月份，因为键自带月份）。
 */

export type MonthlyBudgetAlertLevel = "threshold" | "over";

export type MonthlyBudgetAlert = {
  /** 本地自然月 `YYYY-MM`，与 level 一起构成去重键。 */
  monthKey: string;
  level: MonthlyBudgetAlertLevel;
  /** 当月累计 ÷ 月预算 × 100（原始值；文案取整由 `monthlyBudgetAlertMessage` 负责）。 */
  percent: number;
  spentUsd: number;
  budgetUsd: number;
  /** 月预算 − 当月累计，可为负。 */
  remainingUsd: number;
  hasUnknownCost: boolean;
  unknownTokens: number;
};

export const MONTHLY_BUDGET_ALERTED_STORAGE_KEY = "cca-monthly-budget-alerted-v1";

/** 保留期：两个月足够覆盖跨月与时钟回拨，也避免 localStorage 无限增长。 */
export const MONTHLY_BUDGET_ALERTED_RETENTION_MS = 62 * 24 * 60 * 60 * 1000;

/** 兜底上限：即使保留期判断失效，也不让存储无限长。 */
export const MONTHLY_BUDGET_ALERTED_MAX_ENTRIES = 16;

const ALERTED_KEY_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2]):(?:threshold|over)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 本地自然月 `YYYY-MM`（由月初 / 任意时刻推出）。 */
export function monthKeyOf(monthStart: number): string {
  const date = new Date(monthStart);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/** 稳定的去重键：`<YYYY-MM>:<threshold|over>`。 */
export function monthlyBudgetAlertKey(
  monthKey: string,
  level: MonthlyBudgetAlertLevel
): string {
  return `${monthKey}:${level}`;
}

function normalizeThreshold(threshold: number): number {
  if (!Number.isFinite(threshold)) return DEFAULT_ALERT_THRESHOLD;
  return Math.min(100, Math.max(0, threshold));
}

/**
 * 评估这一刻该提醒哪一档（最多一条）。
 *
 * 纯函数：不读时钟、不碰存储。`calendar` 由 `buildBudgetCalendar` 产出，
 * `alertedKeys` 是已提醒过的去重键集合（`readMonthlyBudgetAlertedKeys` 的返回）。
 */
export function evaluateMonthlyBudgetAlerts(
  calendar: BudgetCalendar,
  threshold: number,
  alertedKeys: ReadonlySet<string> | readonly string[]
): MonthlyBudgetAlert[] {
  const budgetUsd = calendar.monthlyUsd;
  if (budgetUsd === null || !Number.isFinite(budgetUsd) || budgetUsd <= 0) return [];

  const spentUsd = calendar.monthToDateUsd;
  if (!Number.isFinite(spentUsd)) return [];

  // 全部未定价：已定价部分为 0，不能把它当成「花了 $0」而报假警。
  if (calendar.hasUnknownCost && spentUsd <= 0) return [];

  const monthKey = monthKeyOf(calendar.monthStart);
  const percent = (spentUsd / budgetUsd) * 100;
  const over = spentUsd > budgetUsd;
  const level: MonthlyBudgetAlertLevel | null = over
    ? "over"
    : percent >= normalizeThreshold(threshold)
      ? "threshold"
      : null;
  if (level === null) return [];

  const alerted = new Set(alertedKeys);
  if (alerted.has(monthlyBudgetAlertKey(monthKey, level))) return [];

  return [
    {
      monthKey,
      level,
      percent,
      spentUsd,
      budgetUsd,
      remainingUsd: budgetUsd - spentUsd,
      hasUnknownCost: calendar.hasUnknownCost,
      unknownTokens: calendar.unknownTokens
    }
  ];
}

/**
 * 通知与 toast 共用的唯一文案（中文、不含任何绝对路径）。
 *
 * `threshold` 只用于达到阈值档的说明；超出档直接报超出金额与已花 / 预算。
 * 部分未定价时在句尾标注「仅计已定价部分」，避免把已知部分说成全部花费。
 */
export function monthlyBudgetAlertMessage(
  alert: MonthlyBudgetAlert,
  threshold: number
): string {
  const spent = formatUsd(alert.spentUsd);
  const budget = formatUsd(alert.budgetUsd);
  const unknown = alert.hasUnknownCost ? "，仅计已定价部分" : "";
  if (alert.level === "over") {
    const over = formatUsd(Math.max(0, alert.spentUsd - alert.budgetUsd));
    return `本月预算已超出 ${over}（${spent} / ${budget}）${unknown}`;
  }
  return `本月预算已用 ${formatAlertPercent(alert.percent)}（${spent} / ${budget}），已达 ${formatAlertPercent(normalizeThreshold(threshold))} 阈值${unknown}`;
}

// ---------------------------------------------------------------------------
// 去重存储（localStorage）
// ---------------------------------------------------------------------------

function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

function parseAlertedRecord(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const entries = raw.alerted;
  if (!isRecord(entries)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(entries)) {
    if (!ALERTED_KEY_PATTERN.test(key)) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    result[key] = value;
  }
  return result;
}

function loadAlertedRecord(storage: Storage): Record<string, number> {
  try {
    const raw = storage.getItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY);
    if (!raw) return {};
    return parseAlertedRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

/**
 * 读取尚未过保留期的已提醒键集合。坏 JSON / 非法形状 / 存储不可读都返回空集。
 * `now` 用于保留期判断；调用方传评估用的时刻，单测不必伪造时钟。
 */
export function readMonthlyBudgetAlertedKeys(
  now: number = Date.now()
): Set<string> {
  const keys = new Set<string>();
  const storage = getLocalStorage();
  if (storage === null) return keys;
  const record = loadAlertedRecord(storage);
  for (const [key, at] of Object.entries(record)) {
    if (now - at > MONTHLY_BUDGET_ALERTED_RETENTION_MS) continue;
    keys.add(key);
  }
  return keys;
}

/** 记住某个月某一档已提醒过；写入失败不影响本次通知。 */
export function markMonthlyBudgetAlerted(
  key: string,
  now: number = Date.now()
): void {
  if (!ALERTED_KEY_PATTERN.test(key) || !Number.isFinite(now)) return;
  const storage = getLocalStorage();
  if (storage === null) return;
  try {
    const record = loadAlertedRecord(storage);
    record[key] = now;
    const survivors = Object.entries(record)
      .filter(([, at]) => now - at <= MONTHLY_BUDGET_ALERTED_RETENTION_MS)
      .sort((a, b) => a[1] - b[1]);
    const capped = survivors.slice(
      Math.max(0, survivors.length - MONTHLY_BUDGET_ALERTED_MAX_ENTRIES)
    );
    const next: Record<string, number> = {};
    for (const [entryKey, at] of capped) next[entryKey] = at;
    storage.setItem(
      MONTHLY_BUDGET_ALERTED_STORAGE_KEY,
      JSON.stringify({ alerted: next })
    );
  } catch {
    // 持久化可选：最坏情况是重启应用后同月同档再提醒一次。
  }
}

/** 测试专用：清掉持久化的去重记录（无模块级缓存，删键即可）。 */
export function resetMonthlyBudgetAlertsForTest(): void {
  const storage = getLocalStorage();
  if (storage === null) return;
  try {
    storage.removeItem(MONTHLY_BUDGET_ALERTED_STORAGE_KEY);
  } catch {
    // 忽略存储失败。
  }
}
