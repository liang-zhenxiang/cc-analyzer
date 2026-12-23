import { useSyncExternalStore } from "react";
import { estimateCost } from "./pricingSnapshot";
import {
  UNKNOWN_MODEL_LABEL,
  dayStartOf,
  totalsSum,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";
import { countsAsMessage } from "./usageCalendar";

/**
 * 预算日历叠加层（Issue #505）：本机月度预算 → 当月每日成本柱 + 每日额度线 +
 * 超额度日标记 + 当月累计 / 剩余。
 *
 * 这是消耗日历上的**可关闭叠加层**，不改 365 天网格的色深口径，也不改任何既有
 * 统计。口径：
 * - 「当月」= 本地自然月（当月 1 日 00:00 至下月 1 日 00:00，左闭右开）；
 * - 每日成本按 `(day, model)` 分桶后逐模型 `estimateCost` 求和（自定义价优先），
 *   记录过滤与 `usageCalendar.ts` 逐字相同（`countsAsMessage`）；
 * - 每日额度 = 月预算 ÷ 当月天数（月预算为空 / 非正 / 非法时为 null）；
 * - 当日成本 > 每日额度且**不是未来日、且不含未定价模型**才算超额度——有未定价
 *   模型的日子成本只是已知部分，不能据此判超支；
 * - 当月累计只算到今天（未来日 `isFuture` 不计入；过去月份整月都已过去，自然算
 *   整月）；`remainingUsd` 可为负，`overBudget = monthToDateUsd > monthlyUsd`。
 * - 月底预测（Issue #533）由 `buildBudgetForecast(calendar, now)` 独立计算：只对
 *   当前月生效，口径为「已过天数日均 × 当月天数」，样本不足 / 未定价不外推。
 *
 * 存储：`localStorage["cca-monthly-budget-usd-v1"] = { monthlyUsd: number | null }`；
 * 开关 `localStorage["cca-budget-calendar-on"]` 只认明确的 `"true"`（默认关闭）。
 * 两者都只存本机，坏 JSON / 非法值一律回退为 null / 关闭。
 */

export type MonthlyBudgetState = {
  /** 本机月度预算（USD）；null = 未设或存储非法。 */
  monthlyUsd: number | null;
};

export const MONTHLY_BUDGET_STORAGE_KEY = "cca-monthly-budget-usd-v1";
export const BUDGET_CALENDAR_STORAGE_KEY = "cca-budget-calendar-on";

/** 可切换的月份窗口：含当月在内近 12 个自然月。 */
export const BUDGET_CALENDAR_MONTH_WINDOW = 12;

export function emptyMonthlyBudget(): MonthlyBudgetState {
  return { monthlyUsd: null };
}

/** 合法月预算：正的有限数（0 / 负数 / NaN / Infinity 都拒）。 */
export function isValidMonthlyBudget(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** 整份持久化结构的校验：任何形状不对 / 非法金额都回退为 null。 */
export function sanitizeMonthlyBudget(raw: unknown): MonthlyBudgetState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return emptyMonthlyBudget();
  }
  const value = (raw as Record<string, unknown>).monthlyUsd;
  return { monthlyUsd: isValidMonthlyBudget(value) ? value : null };
}

/** 输入框校验：正数、最多两位小数。返回规范化后的美元数或就地可读的错误。 */
export function parseMonthlyBudgetInput(
  raw: string
): { ok: true; usd: number } | { ok: false; error: string } {
  const text = raw.trim();
  if (text === "") {
    return { ok: false, error: "请输入大于 0 的预算金额" };
  }
  const cleaned = text.replace(/^\$/, "").replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, error: "预算必须是大于 0 的数字" };
  }
  const fraction = cleaned.split(".")[1] ?? "";
  if (fraction.length > 2) {
    return { ok: false, error: "最多保留两位小数" };
  }
  const usd = Number(cleaned);
  if (!Number.isFinite(usd) || usd <= 0) {
    return { ok: false, error: "预算必须是大于 0 的数字" };
  }
  return { ok: true, usd };
}

/**
 * 取本机存储；Node / SSR / Playwright 收集阶段没有 `localStorage`，此时返回
 * null，调用方把它当作「没有预算 / 开关关闭」。不能在默认参数里直接写
 * `localStorage`——默认参数在函数调用时求值，Node 下会抛 `ReferenceError`。
 */
function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined") return null;
    return localStorage;
  } catch {
    return null;
  }
}

export function loadMonthlyBudget(
  storage?: Pick<Storage, "getItem">
): MonthlyBudgetState {
  const target = storage ?? getLocalStorage();
  if (target === null) return emptyMonthlyBudget();
  try {
    const raw = target.getItem(MONTHLY_BUDGET_STORAGE_KEY);
    if (!raw) return emptyMonthlyBudget();
    return sanitizeMonthlyBudget(JSON.parse(raw));
  } catch {
    return emptyMonthlyBudget();
  }
}

/** 开关默认关闭：只有明确的 `"true"` 才打开（缺省 / 坏值 / 其他字符串都算关）。 */
export function loadBudgetCalendarEnabled(
  storage?: Pick<Storage, "getItem">
): boolean {
  const target = storage ?? getLocalStorage();
  if (target === null) return false;
  try {
    return target.getItem(BUDGET_CALENDAR_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

let currentBudget: MonthlyBudgetState | null = null;
let currentEnabled: boolean | null = null;
const budgetListeners = new Set<() => void>();
const enabledListeners = new Set<() => void>();

function notifyBudget(): void {
  for (const listener of budgetListeners) listener();
}

function notifyEnabled(): void {
  for (const listener of enabledListeners) listener();
}

function getBudgetState(): MonthlyBudgetState {
  currentBudget ??= loadMonthlyBudget();
  return currentBudget;
}

/** 当前月预算（原始值，供 `useSyncExternalStore` 快照比较）。 */
export function getMonthlyBudget(): number | null {
  return getBudgetState().monthlyUsd;
}

export function subscribeMonthlyBudget(listener: () => void): () => void {
  budgetListeners.add(listener);
  return () => {
    budgetListeners.delete(listener);
  };
}

function commitMonthlyBudget(next: MonthlyBudgetState): MonthlyBudgetState {
  currentBudget = next;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(MONTHLY_BUDGET_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // 存储不可写时内存值仍然生效，与其它本机偏好同一条降级路径。
    }
  }
  notifyBudget();
  return next;
}

/** 保存 / 覆盖月度预算；非法金额不改任何状态并返回 false。 */
export function setMonthlyBudget(usd: number): boolean {
  if (!isValidMonthlyBudget(usd)) return false;
  commitMonthlyBudget({ monthlyUsd: usd });
  return true;
}

/** 清空月度预算（写回 `{ monthlyUsd: null }`）。 */
export function clearMonthlyBudget(): MonthlyBudgetState {
  return commitMonthlyBudget(emptyMonthlyBudget());
}

export function getBudgetCalendarEnabled(): boolean {
  currentEnabled ??= loadBudgetCalendarEnabled();
  return currentEnabled;
}

export function subscribeBudgetCalendarEnabled(listener: () => void): () => void {
  enabledListeners.add(listener);
  return () => {
    enabledListeners.delete(listener);
  };
}

/** 打开 / 关闭预算叠加层；状态立即生效并写入本机存储。 */
export function setBudgetCalendarEnabled(enabled: boolean): boolean {
  currentEnabled = enabled;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.setItem(BUDGET_CALENDAR_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // 同上：存储不可写时内存值仍然生效。
    }
  }
  notifyEnabled();
  return enabled;
}

/** React 订阅入口：月预算编辑与面板其它读数共用同一份内存状态。 */
export function useMonthlyBudget(): number | null {
  return useSyncExternalStore(
    subscribeMonthlyBudget,
    getMonthlyBudget,
    getMonthlyBudget
  );
}

/** React 订阅入口：预算叠加层开关（默认关闭）。 */
export function useBudgetCalendarEnabled(): boolean {
  return useSyncExternalStore(
    subscribeBudgetCalendarEnabled,
    getBudgetCalendarEnabled,
    getBudgetCalendarEnabled
  );
}

// ---------------------------------------------------------------------------
// 月份日历几何
// ---------------------------------------------------------------------------

/** 本地自然月起点（当月 1 日 00:00）。与 `dayStartOf` 同一本地日历几何。 */
export function monthStartOf(ts: number): number {
  const date = new Date(ts);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
}

/** 本地自然月平移（走日历分量，跨年 / 闰年安全）。 */
export function shiftMonthStart(monthStart: number, delta: number): number {
  const date = new Date(monthStart);
  return new Date(date.getFullYear(), date.getMonth() + delta, 1).getTime();
}

/** `2026年12月`——月份标签（带年，跨年窗口里不会出现两个「12月」）。 */
export function monthLabelOf(monthStart: number): string {
  const date = new Date(monthStart);
  return `${date.getFullYear()}年${date.getMonth() + 1}月`;
}

/** 近 12 个月窗口：`[oldest, current]`，current 是 now 所在月的月初。 */
export function budgetCalendarMonthRange(now: number): {
  current: number;
  oldest: number;
} {
  const current = monthStartOf(now);
  return {
    current,
    oldest: shiftMonthStart(current, -(BUDGET_CALENDAR_MONTH_WINDOW - 1))
  };
}

// ---------------------------------------------------------------------------
// 纯聚合
// ---------------------------------------------------------------------------

export type BudgetCalendarDay = {
  dayStart: number;
  /** 已定价部分的估算成本（逐模型 estimateCost 求和）。 */
  costUsd: number;
  /** 当天有未定价模型：costUsd 只是已知部分。 */
  hasUnknownCost: boolean;
  /** 当天四类 token 之和（含未定价模型）。 */
  tokens: number;
  /** 今天之后的本地日：不画成本柱，也不计入当月累计 / 不判超额度。 */
  isFuture: boolean;
  isToday: boolean;
  /** 当日已定价成本 > 每日额度（未来日、含未定价模型的日子恒为 false）。 */
  overAllowance: boolean;
};

export type BudgetCalendar = {
  /** 规范化后的本地自然月起点（含）。 */
  monthStart: number;
  /** 下月 1 日 00:00（不含）。 */
  monthEnd: number;
  /** 当月每天的日历事实（自然月整天数齐全，含未来日）。 */
  days: BudgetCalendarDay[];
  /** 当月天数（由日历分量逐日枚举得出，不是毫秒除法）。 */
  daysInMonth: number;
  /** 规范化后的月预算（非法为 null）。 */
  monthlyUsd: number | null;
  /** 每日额度 = 月预算 ÷ 当月天数；无预算为 null。 */
  dailyAllowance: number | null;
  /** 当月累计（只算到 todayStart；过去月份整月）。 */
  monthToDateUsd: number;
  /** 当月累计范围内存在未定价模型。 */
  hasUnknownCost: boolean;
  /** 当月累计范围内未定价模型的 token 数。 */
  unknownTokens: number;
  /** 月预算 − 当月累计；无预算为 null，可为负。 */
  remainingUsd: number | null;
  /** 当月累计（已定价部分）> 月预算。 */
  overBudget: boolean;
};

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
}

function addUsage(
  target: UsageTotals,
  usage: NonNullable<UsageSessionInput["records"][number]["usage"]>
): void {
  target.input += usage.inputTokens ?? 0;
  target.output += usage.outputTokens ?? 0;
  target.cacheCreation += usage.cacheCreationTokens ?? 0;
  target.cacheRead += usage.cacheReadTokens ?? 0;
}

/**
 * 当月每日成本与额度状态。
 *
 * `monthStart` 会被规范化到它所在的本地自然月 1 日 00:00；`now` 决定「今天」
 * 与未来日。无预算（`monthlyUsd` 为 null / 非法）时仍返回每日成本——叠加层
 * 可以先显示成本柱，再提示设预算。
 *
 * 只依赖参数与 `estimateCost` 读取的自定义价（React 调用方把 `useCustomPricing()`
 * 放进 memo 依赖即可重算）。
 */
export function buildBudgetCalendar(
  inputs: readonly UsageSessionInput[],
  monthStart: number,
  monthlyUsd: number | null,
  now: number = Date.now()
): BudgetCalendar {
  const monthDate = new Date(monthStart);
  const year = monthDate.getFullYear();
  const month = monthDate.getMonth();
  const start = new Date(year, month, 1).getTime();
  const end = new Date(year, month + 1, 1).getTime();

  // 天数用日历分量逐日枚举（DST / 闰年都交给 Date 的本地分量），不用毫秒除法。
  const dayStarts: number[] = [];
  for (let day = 1; ; day += 1) {
    const ts = new Date(year, month, day).getTime();
    if (ts >= end) break;
    dayStarts.push(ts);
  }
  const daysInMonth = dayStarts.length;

  const budget = isValidMonthlyBudget(monthlyUsd) ? monthlyUsd : null;
  const dailyAllowance = budget !== null ? budget / daysInMonth : null;
  const todayStart = dayStartOf(now);

  // (day, model) 分桶——与 usageCalendar.ts 同一口径。
  const tallies = new Map<number, Map<string, UsageTotals>>();
  for (const input of inputs) {
    for (const record of input.records) {
      if (!countsAsMessage(record)) continue;
      const timestamp = record.timestamp;
      if (timestamp < start || timestamp >= end) continue;
      const dayStart = dayStartOf(timestamp);
      const usage = record.usage;
      if (!usage) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let byModel = tallies.get(dayStart);
      if (!byModel) {
        byModel = new Map();
        tallies.set(dayStart, byModel);
      }
      let totals = byModel.get(model);
      if (!totals) {
        totals = emptyTotals();
        byModel.set(model, totals);
      }
      addUsage(totals, usage);
    }
  }

  let monthToDateUsd = 0;
  let hasUnknownCost = false;
  let unknownTokens = 0;

  const days: BudgetCalendarDay[] = dayStarts.map((dayStart) => {
    const byModel = tallies.get(dayStart);
    let costUsd = 0;
    let dayUnknownCost = false;
    let dayUnknownTokens = 0;
    let tokens = 0;
    if (byModel) {
      for (const [model, totals] of byModel) {
        const modelTokens = totalsSum(totals);
        tokens += modelTokens;
        const estimate = estimateCost(totals, model);
        if ("unknownModel" in estimate) {
          dayUnknownCost = true;
          dayUnknownTokens += modelTokens;
        } else {
          costUsd += estimate.usd;
        }
      }
    }
    const isFuture = dayStart > todayStart;
    const isToday = dayStart === todayStart;
    const overAllowance =
      dailyAllowance !== null &&
      !isFuture &&
      !dayUnknownCost &&
      costUsd > dailyAllowance;
    if (!isFuture) {
      monthToDateUsd += costUsd;
      if (dayUnknownCost) {
        hasUnknownCost = true;
        unknownTokens += dayUnknownTokens;
      }
    }
    return {
      dayStart,
      costUsd,
      hasUnknownCost: dayUnknownCost,
      tokens,
      isFuture,
      isToday,
      overAllowance
    };
  });

  const remainingUsd = budget !== null ? budget - monthToDateUsd : null;
  return {
    monthStart: start,
    monthEnd: end,
    days,
    daysInMonth,
    monthlyUsd: budget,
    dailyAllowance,
    monthToDateUsd,
    hasUnknownCost,
    unknownTokens,
    remainingUsd,
    overBudget: budget !== null && monthToDateUsd > budget
  };
}

// ---------------------------------------------------------------------------
// 月底预测（Issue #533）
// ---------------------------------------------------------------------------

/** 至少已过这么多天（含今天）才外推：第 1 天的单日样本不足以代表整月。 */
export const BUDGET_FORECAST_MIN_ELAPSED_DAYS = 2;

/** 预测口径说明：可见文案的 aria-label / title 与脚注共用同一句，避免两处漂移。 */
export const BUDGET_FORECAST_METHOD_NOTE =
  "口径：已过天数日均（本月累计 ÷ 已过天数）× 当月天数；这是推算，不是承诺。";

export type BudgetForecast = {
  /** 当月 1 日 00:00。 */
  monthStart: number;
  /** 当月已过天数（含今天，本地日历日计数）。 */
  elapsedDays: number;
  /** 当月天数。 */
  daysInMonth: number;
  /** 样本不足（已过天数 < 2）：不外推，外推字段为 null。 */
  insufficient: boolean;
  /** 全部未定价（hasUnknownCost 且已定价累计 <= 0）：不把预测写成 $0.00。 */
  unpricedOnly: boolean;
  /** 当月累计范围内含未定价模型（预测仅计已定价部分）。 */
  hasUnknownCost: boolean;
  /** 已过天数日均（已定价部分）；不可推算时为 null。 */
  dailyAverageUsd: number | null;
  /** 月底预测金额（已定价部分）；不可推算时为 null。 */
  projectedUsd: number | null;
  /** 月预算；无预算为 null。 */
  monthlyUsd: number | null;
  /** 预计剩余 = 月预算 − 预测；无预算 / 不可推算时为 null，可为负。 */
  projectedRemainingUsd: number | null;
  /** 预计超出：预测 > 月预算；无预算 / 不可推算时为 false。 */
  projectedOver: boolean;
};

/**
 * 当前月的月底预测（Issue #533）。
 *
 * 口径：`已过天数日均（本月累计 ÷ 已过天数）× 当月天数`，只计已定价部分；
 * 这是按已有消耗速度的**推算**，不是承诺。规则：
 * - 只对 `now` 所在的当前月生效；过去月已结束、未来月尚无消耗 → 返回 null；
 * - 已过天数按本地日历日计数（含今天），用日历分量而非毫秒除法，DST / 闰年安全；
 * - 已过不足 2 天 → `insufficient: true`，不外推；
 * - 全部未定价（`hasUnknownCost && monthToDateUsd <= 0`）→ `unpricedOnly: true`，
 *   `projectedUsd` / `dailyAverageUsd` 为 null（UI 不印 `$0.00` 假零）；
 * - 无预算时仍给出推算金额，但 `projectedRemainingUsd` / `projectedOver` 为 null / false。
 *
 * 只依赖传入的 `calendar` 与 `now`；自定义价已体现在 `calendar.monthToDateUsd`
 * 里，React 调用方把 `calendar` 放进 memo 依赖即可随自定义价重算。
 */
export function buildBudgetForecast(
  calendar: BudgetCalendar,
  now: number = Date.now()
): BudgetForecast | null {
  if (calendar.monthStart !== monthStartOf(now)) return null;

  const daysInMonth = calendar.daysInMonth;
  const elapsedDays = Math.min(Math.max(new Date(now).getDate(), 1), daysInMonth);
  const unpricedOnly = calendar.hasUnknownCost && calendar.monthToDateUsd <= 0;
  const insufficient = elapsedDays < BUDGET_FORECAST_MIN_ELAPSED_DAYS;
  const canProject = !insufficient && !unpricedOnly;

  const dailyAverageUsd = canProject ? calendar.monthToDateUsd / elapsedDays : null;
  const projectedUsd = canProject
    ? (calendar.monthToDateUsd / elapsedDays) * daysInMonth
    : null;
  const monthlyUsd = calendar.monthlyUsd;
  const projectedRemainingUsd =
    projectedUsd !== null && monthlyUsd !== null
      ? monthlyUsd - projectedUsd
      : null;
  const projectedOver =
    projectedUsd !== null && monthlyUsd !== null && projectedUsd > monthlyUsd;

  return {
    monthStart: calendar.monthStart,
    elapsedDays,
    daysInMonth,
    insufficient,
    unpricedOnly,
    hasUnknownCost: calendar.hasUnknownCost,
    dailyAverageUsd,
    projectedUsd,
    monthlyUsd,
    projectedRemainingUsd,
    projectedOver
  };
}

// ---------------------------------------------------------------------------
// 测试钩子（只给测试用；生产代码不调用）
// ---------------------------------------------------------------------------

/** 清空内存状态与持久化副本，让下一条用例从「无预算、叠加层关闭」开始。 */
export function resetBudgetCalendarForTest(): void {
  currentBudget = emptyMonthlyBudget();
  currentEnabled = false;
  const storage = getLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(MONTHLY_BUDGET_STORAGE_KEY);
      storage.removeItem(BUDGET_CALENDAR_STORAGE_KEY);
    } catch {
      // 忽略存储失败。
    }
  }
  notifyBudget();
  notifyEnabled();
}

/** 从 localStorage 重新读一次（用于「坏存储回退」用例），不清理存储。 */
export function __reloadBudgetCalendarForTest(): void {
  currentBudget = loadMonthlyBudget();
  currentEnabled = loadBudgetCalendarEnabled();
  notifyBudget();
  notifyEnabled();
}
