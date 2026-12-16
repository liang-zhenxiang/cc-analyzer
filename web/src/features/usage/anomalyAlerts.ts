import { anomalyHeadline, type AnomalyDay } from "./anomalyDays";
import { addLocalDays, dayStartOf, isoDayOf } from "./usageAggregations";

/**
 * 异常日主动提醒的纯函数层（Issue #471）。
 *
 * 输入与 `buildAnomalyDays` 的输出完全一致，不重新算 z 分数。规则只有三条：
 *
 * - **只看已完成的昨天 / 前天**。今天还没过完，拿部分日与前 7 天比会系统性
 *   偏低，误报「陡降」的概率远高于真实异常；窗口固定为 2 天，也避免第一次
 *   打开用量页时把三周前的异常翻出来补发。
 * - **只提醒陡升（spike）**。陡降是安静，不是风险；它仍在趋势图与晨报里显示，
 *   只是不主动打扰。`kind` 已经是 `|z| ≥ 2` 的判定结果，这里不再造一个阈值。
 * - **同一天只提醒一次**。去重键就是日期本身；跨天后再评估时，昨天变成前天
 *   仍会在窗口内，但已提醒过的日期不会再产出。最近一天优先——若昨天是异常
 *   且未提醒，先报昨天，不拿前天的旧异常顶替。
 *
 * 样本不足（`z === null`）的日期永远不会是 spike；这里仍显式挡一次，避免
 * 上游数据形状被手改后把一条没有依据的提醒发出去。
 */

/** 主动提醒只回看已完成的 2 个本地日：昨天、前天。 */
export const ANOMALY_ALERT_WINDOW_DAYS = 2;

export type AnomalyAlert = {
  /** 本地日 `YYYY-MM-DD`，同时是去重键。 */
  date: string;
  z: number;
  tokens: number;
};

export function anomalyAlertMessage(alert: AnomalyAlert): string {
  return anomalyHeadline(alert.date, alert.z);
}

/**
 * 本地日 `YYYY-MM-DD` → 当天 00:00 的 epoch 毫秒（提醒跳转用）。
 * 非法格式或日历上不存在的日期（如 `2026-02-31`）返回 null——宁可只标记
 * 已读，也不跳到一个被 Date 静默滚到三月的日子。
 */
export function anomalyDayStart(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const at = new Date(year, month - 1, day).getTime();
  return Number.isFinite(at) && isoDayOf(at) === date ? at : null;
}

/**
 * 挑出这一刻该提醒的异常日。纯函数：不读时钟、不碰 localStorage。
 *
 * `now` 只需落在「今天」的任意时刻——本地日边界由它推导。`alertedDates`
 * 是已经提醒过的日期集合（不要求排序）。
 */
export function pickAnomalyAlert(
  anomalies: readonly AnomalyDay[],
  now: number,
  alertedDates: ReadonlySet<string> | readonly string[]
): AnomalyAlert | null {
  if (!Number.isFinite(now)) return null;
  const alerted = new Set(alertedDates);
  const todayStart = dayStartOf(now);

  // 从最近一天往外找：昨天优先于前天。
  for (let offset = 1; offset <= ANOMALY_ALERT_WINDOW_DAYS; offset += 1) {
    const date = isoDayOf(addLocalDays(todayStart, -offset));
    if (alerted.has(date)) continue;
    const day = anomalies.find((candidate) => candidate.date === date);
    if (day === undefined || day.kind !== "spike") continue;
    if (day.z === null || !Number.isFinite(day.z) || day.z <= 0) continue;
    return { date: day.date, z: day.z, tokens: day.tokens };
  }
  return null;
}

// --- 已提醒日期的持久化 ---

export const ANOMALY_ALERTED_KEY_PREFIX = "cca-anomaly-alerts:";

/**
 * 保留期：去重只需要 2 天，多留几天覆盖「挂机跨天 / 本机时钟回拨」，
 * 也避免 localStorage 无限增长。上限是兜底，不再按日期额外推导。
 */
const ALERTED_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
const ALERTED_MAX_ENTRIES = 32;

export function readAnomalyAlertedDates(
  storage: Pick<Storage, "length" | "key"> = localStorage
): Set<string> {
  const dates = new Set<string>();
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (name?.startsWith(ANOMALY_ALERTED_KEY_PREFIX)) {
        dates.add(name.slice(ANOMALY_ALERTED_KEY_PREFIX.length));
      }
    }
  } catch {
    // localStorage 不可用：去重失效，本次挂载内同一天可能随 30 秒 tick 再提醒。
    // 不阻断通知本身——提醒的价值高于「绝不重复」。
  }
  return dates;
}

function pruneAlertedDates(storage: Storage, now: number): void {
  const survivors: Array<{ name: string; at: number }> = [];
  // 倒序遍历：`removeItem` 会让后面的下标前移，正序遍历会跳过紧邻的条目。
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const name = storage.key(index);
    if (!name?.startsWith(ANOMALY_ALERTED_KEY_PREFIX)) continue;
    const at = Number(storage.getItem(name));
    if (!Number.isFinite(at) || now - at > ALERTED_RETENTION_MS) {
      storage.removeItem(name);
      continue;
    }
    survivors.push({ name, at });
  }
  if (survivors.length <= ALERTED_MAX_ENTRIES) return;
  survivors.sort((a, b) => a.at - b.at);
  for (const entry of survivors.slice(0, survivors.length - ALERTED_MAX_ENTRIES)) {
    storage.removeItem(entry.name);
  }
}

/** 记住某个异常日已提醒过；写入失败不影响本次通知。 */
export function markAnomalyAlerted(date: string, now: number = Date.now()): void {
  try {
    localStorage.setItem(`${ANOMALY_ALERTED_KEY_PREFIX}${date}`, String(now));
    pruneAlertedDates(localStorage, now);
  } catch {
    // 持久化可选：最坏情况是重启应用后同一天再提醒一次。
  }
}
