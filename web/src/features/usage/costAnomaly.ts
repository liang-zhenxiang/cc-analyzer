import { formatUsd } from "../../lib/format";
import { ANOMALY_ALERT_WINDOW_DAYS, anomalyDayStart } from "./anomalyAlerts";
import {
  NEIGHBOUR_DAYS,
  MIN_NEIGHBOURS,
  Z_THRESHOLD,
  dayNumberOf,
  mean,
  sampleStandardDeviation,
  type AnomalyKind
} from "./anomalyDays";
import { estimateCost } from "./pricingSnapshot";
import {
  UNKNOWN_MODEL_LABEL,
  addLocalDays,
  dayStartOf,
  isoDayOf,
  totalsSum,
  type UsageSessionInput,
  type UsageTotals
} from "./usageAggregations";
import { countsAsMessage } from "./usageCalendar";

/**
 * 成本异常日提醒的纯函数层（Issue #559）。
 *
 * 与 token 异常日（`anomalyDays.ts` / `anomalyAlerts.ts`）是**两条独立口径**：
 * 前者看全部 token 的陡升，这里看估算成本的陡升——同一天可能只触发其中一条，
 * 也可能两条同时命中（由调用顺序决定只打扰一次，见 `useCostAnomalyAlerts.ts`）。
 *
 * 每日成本口径（与 `budgetCalendar.ts` 完全一致，不另算一套）：
 * - 记录过滤 `countsAsMessage`（用户 / assistant，排除 compact summary）；
 * - 按 `(本地自然日, model)` 分桶后逐模型 `estimateCost` 求和（自定义价优先）；
 * - 任一日存在未定价模型 → `hasUnknownCost: true`，`costUsd` 只是已定价部分；
 * - 日历连续补零：无记录日 `costUsd = 0`、`hasUnknownCost = false`——「那天没
 *   花钱」本身就是真实读数，缺失日不能当空跳过，否则 7 天基线会悄悄缩水；
 * - **只到昨天**：今天还没过完，拿部分日与前 7 天比会系统性偏低；窗口固定为
 *   最近 `COST_ANOMALY_HISTORY_DAYS`（30）个本地日（含昨天），足够覆盖 7 天
 *   邻域 + 2 天提醒窗口，也避免全历史 inputs 每天重复聚合几百天。
 *
 * 异常判定与 token 异常日同口径（常量与 `mean` / `sampleStandardDeviation` /
 * `dayNumberOf` 直接复用 `anomalyDays.ts`，不复制一份 z 实现）：
 *   - 候选日相对**前 7 个日历日**的有效邻居（只取 `!hasUnknownCost` 的点）算
 *     z = (cost − mean) / sd，样本标准差除以 n−1；
 *   - 有效邻居少于 2 个或 sd 为 0 → `z: null`、`kind: "-"`；
 *   - 候选日自身 `hasUnknownCost` → 不判定（`z: null`），它的 `costUsd` 只是
 *     已知部分，不能据此说「成本陡升」；
 *   - `|z| ≥ 2` 且为正 → `"spike"`，为负 → `"dip"`，其余 `"-"`。
 *
 * 提醒规则：只看已完成的昨天 / 前天（与 `ANOMALY_ALERT_WINDOW_DAYS` 同口径）、
 * 只提醒 spike、最近一天优先；自身已提醒日期与 token 异常日已提醒日期
 * （`suppressedDates`）都要跳过，避免同一天被两条提醒重复打扰。
 *
 * 去重存储：`localStorage["cca-cost-anomaly-alerted-v1"] = { alerted: {
 * "<YYYY-MM-DD>": <epoch ms> } }`。坏 JSON / 非法形状当空，非法条目逐条丢弃；
 * 保留 8 天、最多 32 条（去重只需 2 天，多留几天覆盖挂机跨天 / 时钟回拨）。
 */

/** 每日成本点保留的本地日历日数（含昨天，向前连续 30 天）。 */
export const COST_ANOMALY_HISTORY_DAYS = 30;

export type DailyCostPoint = {
  /** 本地自然日 `YYYY-MM-DD`。 */
  date: string;
  /** 已定价部分的估算成本（逐模型 estimateCost 求和）。 */
  costUsd: number;
  /** 当天有未定价模型：costUsd 只是已知部分，不参与异常判定。 */
  hasUnknownCost: boolean;
  /** 当天未定价模型的四类 token 之和。 */
  unknownTokens: number;
};

export type CostAnomalyDay = DailyCostPoint & {
  /** 相对前 7 个有效邻居的 z 分数；样本不足、sd 为 0 或含未定价模型时为 null。 */
  z: number | null;
  kind: AnomalyKind;
};

export type CostAnomalyAlert = {
  /** 本地日 `YYYY-MM-DD`，同时是去重键。 */
  date: string;
  z: number;
  costUsd: number;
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
 * 最近 30 个已完成本地日的每日估算成本（升序、连续、无记录日补零）。
 *
 * `now` 只用来定位「今天」与「昨天」；非法 `now` 返回空数组。自定义价由
 * `estimateCost` 读取，React 调用方把 `useCustomPricing()` 放进 memo 依赖即可
 * 在改价后重算。
 */
export function buildDailyCostPoints(
  inputs: readonly UsageSessionInput[],
  now: number = Date.now()
): DailyCostPoint[] {
  if (!Number.isFinite(now)) return [];
  const todayStart = dayStartOf(now);
  const end = addLocalDays(todayStart, -1);
  const start = addLocalDays(end, -(COST_ANOMALY_HISTORY_DAYS - 1));

  // (day, model) 分桶——与 budgetCalendar.ts 同一口径。
  const tallies = new Map<number, Map<string, UsageTotals>>();
  for (const input of inputs) {
    for (const record of input.records) {
      if (!countsAsMessage(record)) continue;
      if (!record.usage) continue;
      const day = dayStartOf(record.timestamp);
      if (!Number.isFinite(day) || day < start || day > end) continue;
      const model = record.model ?? UNKNOWN_MODEL_LABEL;
      let byModel = tallies.get(day);
      if (!byModel) {
        byModel = new Map();
        tallies.set(day, byModel);
      }
      let totals = byModel.get(model);
      if (!totals) {
        totals = emptyTotals();
        byModel.set(model, totals);
      }
      addUsage(totals, record.usage);
    }
  }

  const points: DailyCostPoint[] = [];
  // 逐日走本地日历分量（DST / 闰年安全），不用毫秒除法。
  for (let day = start; day <= end; day = addLocalDays(day, 1)) {
    const byModel = tallies.get(day);
    let costUsd = 0;
    let hasUnknownCost = false;
    let unknownTokens = 0;
    if (byModel) {
      for (const [model, totals] of byModel) {
        const estimate = estimateCost(totals, model);
        if ("unknownModel" in estimate) {
          hasUnknownCost = true;
          unknownTokens += totalsSum(totals);
        } else {
          costUsd += estimate.usd;
        }
      }
    }
    points.push({ date: isoDayOf(day), costUsd, hasUnknownCost, unknownTokens });
  }
  return points;
}

/**
 * 给每一天计算相对前 7 个有效邻居的成本异常分数。纯函数：不读时钟，输入即范围。
 *
 * 与 `buildAnomalyDays` 同款容错：只要有一行日期解析不了，就退回「数组里前
 * 7 个点」的窗口，保证不因一行坏数据整表变 null。
 */
export function buildCostAnomalyDays(
  points: readonly DailyCostPoint[]
): CostAnomalyDay[] {
  const parsed = points.map((point) => ({
    point,
    day: dayNumberOf(point.date)
  }));
  const useCalendar = parsed.every((entry) => entry.day !== null);
  const ordered = [...parsed].sort((a, b) => {
    if (a.day !== null && b.day !== null) return a.day - b.day;
    return a.point.date < b.point.date ? -1 : a.point.date > b.point.date ? 1 : 0;
  });

  return ordered.map((entry, index) => {
    const { point } = entry;
    let neighbourValues: number[];
    if (useCalendar && entry.day !== null) {
      const day = entry.day;
      neighbourValues = ordered
        .filter(
          (other) =>
            other.day !== null &&
            !other.point.hasUnknownCost &&
            other.day >= day - NEIGHBOUR_DAYS &&
            other.day <= day - 1
        )
        .map((other) => other.point.costUsd);
    } else {
      neighbourValues = ordered
        .slice(Math.max(0, index - NEIGHBOUR_DAYS), index)
        .filter((other) => !other.point.hasUnknownCost)
        .map((other) => other.point.costUsd);
    }

    const measured = neighbourValues.filter((value) => Number.isFinite(value));
    let z: number | null = null;
    if (
      !point.hasUnknownCost &&
      measured.length >= MIN_NEIGHBOURS &&
      Number.isFinite(point.costUsd)
    ) {
      const average = mean(measured);
      const deviation = sampleStandardDeviation(measured, average);
      if (deviation > 0) z = (point.costUsd - average) / deviation;
    }

    const kind: AnomalyKind =
      z !== null && z >= Z_THRESHOLD ? "spike" : z !== null && z <= -Z_THRESHOLD ? "dip" : "-";

    return {
      date: point.date,
      costUsd: point.costUsd,
      hasUnknownCost: point.hasUnknownCost,
      unknownTokens: point.unknownTokens,
      z,
      kind
    };
  });
}

/**
 * 挑出这一刻该提醒的成本异常日。纯函数：不读时钟、不碰 localStorage。
 *
 * 只回看已完成的昨天 / 前天（与 token 异常日同窗口），只挑 spike，最近一天
 * 优先。`alertedDates` 是成本异常自身已提醒的日期；`suppressedDates` 是
 * token 异常日已提醒的日期——同一天已经因为 token 异常打扰过用户，这里就不再
 * 重复提醒（仍会独立去重，不写成本异常的 key）。
 */
export function pickCostAnomalyAlert(
  days: readonly CostAnomalyDay[],
  now: number,
  alertedDates: ReadonlySet<string> | readonly string[],
  suppressedDates: ReadonlySet<string> | readonly string[] = []
): CostAnomalyAlert | null {
  if (!Number.isFinite(now)) return null;
  const alerted = new Set(alertedDates);
  const suppressed = new Set(suppressedDates);
  const todayStart = dayStartOf(now);

  for (let offset = 1; offset <= ANOMALY_ALERT_WINDOW_DAYS; offset += 1) {
    const date = isoDayOf(addLocalDays(todayStart, -offset));
    if (alerted.has(date) || suppressed.has(date)) continue;
    const day = days.find((candidate) => candidate.date === date);
    if (day === undefined || day.kind !== "spike" || day.hasUnknownCost) continue;
    if (day.z === null || !Number.isFinite(day.z) || day.z <= 0) continue;
    if (!Number.isFinite(day.costUsd)) continue;
    return { date: day.date, z: day.z, costUsd: day.costUsd };
  }
  return null;
}

/** 中文短句：「12-07 估算成本异常（+3.2σ，$12.50）」；日期格式与 `anomalyHeadline` 一致。 */
export function costAnomalyAlertMessage(alert: CostAnomalyAlert): string {
  const sign = alert.z >= 0 ? "+" : "";
  return `${alert.date.slice(5)} 估算成本异常（${sign}${alert.z.toFixed(1)}σ，${formatUsd(
    alert.costUsd
  )}）`;
}

// ---------------------------------------------------------------------------
// 去重存储（localStorage）
// ---------------------------------------------------------------------------

export const COST_ANOMALY_ALERTED_STORAGE_KEY = "cca-cost-anomaly-alerted-v1";

/** 保留期：去重只需 2 天，多留几天覆盖挂机跨天 / 本机时钟回拨。 */
export const COST_ANOMALY_ALERTED_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;

/** 兜底上限：即使保留期判断失效，也不让存储无限长。 */
export const COST_ANOMALY_ALERTED_MAX_ENTRIES = 32;

const ALERTED_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidDateKey(date: string): boolean {
  return ALERTED_DATE_PATTERN.test(date) && anomalyDayStart(date) !== null;
}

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
  for (const [date, value] of Object.entries(entries)) {
    if (!isValidDateKey(date)) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    result[date] = value;
  }
  return result;
}

function loadAlertedRecord(storage: Storage): Record<string, number> {
  try {
    const raw = storage.getItem(COST_ANOMALY_ALERTED_STORAGE_KEY);
    if (!raw) return {};
    return parseAlertedRecord(JSON.parse(raw));
  } catch {
    return {};
  }
}

/**
 * 读取尚未过保留期的已提醒日期集合。坏 JSON / 非法形状 / 存储不可读都返回空集。
 * `now` 用于保留期判断；调用方传评估用的时刻，单测不必伪造时钟。
 */
export function readCostAnomalyAlertedDates(now: number = Date.now()): Set<string> {
  const dates = new Set<string>();
  if (!Number.isFinite(now)) return dates;
  const storage = getLocalStorage();
  if (storage === null) return dates;
  const record = loadAlertedRecord(storage);
  for (const [date, at] of Object.entries(record)) {
    if (now - at > COST_ANOMALY_ALERTED_RETENTION_MS) continue;
    dates.add(date);
  }
  return dates;
}

/** 记住某个成本异常日已提醒过；写入失败不影响本次通知。 */
export function markCostAnomalyAlerted(date: string, now: number = Date.now()): void {
  if (!isValidDateKey(date) || !Number.isFinite(now)) return;
  const storage = getLocalStorage();
  if (storage === null) return;
  try {
    const record = loadAlertedRecord(storage);
    record[date] = now;
    const survivors = Object.entries(record)
      .filter(([, at]) => now - at <= COST_ANOMALY_ALERTED_RETENTION_MS)
      .sort((a, b) => a[1] - b[1]);
    const capped = survivors.slice(
      Math.max(0, survivors.length - COST_ANOMALY_ALERTED_MAX_ENTRIES)
    );
    const next: Record<string, number> = {};
    for (const [entryDate, at] of capped) next[entryDate] = at;
    storage.setItem(
      COST_ANOMALY_ALERTED_STORAGE_KEY,
      JSON.stringify({ alerted: next })
    );
  } catch {
    // 持久化可选：最坏情况是重启应用后同一天再提醒一次。
  }
}

/** 测试专用：清掉持久化的去重记录（无模块级缓存，删键即可）。 */
export function resetCostAnomalyAlertsForTest(): void {
  const storage = getLocalStorage();
  if (storage === null) return;
  try {
    storage.removeItem(COST_ANOMALY_ALERTED_STORAGE_KEY);
  } catch {
    // 忽略存储失败。
  }
}
