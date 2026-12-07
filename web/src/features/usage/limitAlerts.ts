import type { OfficialSnapshot, OfficialWindow } from "./officialLimits";
import { freshnessOf, windowStatus } from "./officialLimits";
import type { OfficialLimitsState } from "./useOfficialLimits";
import type { BillingBlock } from "./billingWindow";
import { isWindowClosed } from "./billingWindow";
import type { PlanSelection } from "./planLimits";
import { dayStartOf, totalsSum } from "./usageAggregations";
import type { WeeklyWindow } from "./weeklyWindow";
import { WEEKLY_WINDOW_MS } from "./weeklyWindow";
import { DEFAULT_ALERT_THRESHOLD } from "./alertSettings";

/**
 * 限额越线提醒的纯函数层（Issue #436）。
 *
 * 只回答一个问题：**这一刻，哪些窗口新越过了阈值？** 不碰 DOM、不发通知、
 * 不读时钟——I/O 与编排在 `useLimitAlerts.ts`，设置持久化在 `alertSettings.ts`。
 *
 * 口径纪律：
 * - **官方优先，估算兜底，按层回退**：某个官方窗口 fresh 且有百分比时用它；
 *   该层缺失 / 已重置 / 没有 `resets_at`（拿不到稳定窗口身份）才退回本地估算。
 *   两层各走各的，不会因为周层缺官方读数就把 5 小时层也降级。
 * - **没有分母就不产出**：本地估算的百分比来自用户自设预算；未选计划且未填
 *   周预算时没有 ratio，宁可不提醒也不编一个 0%。
 * - **窗口身份 = 层 + 重置时刻**：官方用 `resets_at`（秒），本地 5 小时用
 *   block 的 `end`。同一个 key 只提醒一次；窗口重置后 key 变化，自然会再提醒。
 * - 滚动 7 天**没有官方重置时刻**（见 weeklyWindow.ts 的说明）。它的边界每
 *   一拍都在移动，直接拿边界当 key 会让 30 秒 tick 每次都触发一遍。这里把身份
 *   钉在「边界所在的本地日」上：同一自然日内最多一次，跨日后可再提醒一次。
 */

export type LimitAlertLayer = "five_hour" | "weekly";
export type LimitAlertSource = "official" | "local";

export type LimitAlert = {
  layer: LimitAlertLayer;
  source: LimitAlertSource;
  /** 0–100 的百分数；超过 100 照实保留。 */
  percent: number;
  /** 稳定的窗口身份，持久化去重靠它。 */
  windowKey: string;
};

/**
 * 本地估算需要的全部输入。刻意只取 `BillingReadouts` 的几个字段：函数不
 * import 页面级 hook，纯函数可以被单测直接喂。
 */
export type LocalAlertReadouts = {
  now: number;
  plan: PlanSelection;
  active: BillingBlock | null;
  week: WeeklyWindow;
};

function normalizeThreshold(threshold: number): number {
  if (!Number.isFinite(threshold)) return DEFAULT_ALERT_THRESHOLD;
  return Math.min(100, Math.max(0, threshold));
}

function percentOf(usedTokens: number, limitTokens: number | null): number | null {
  if (limitTokens === null || limitTokens <= 0) return null;
  return (usedTokens / limitTokens) * 100;
}

function localBlockAlert(local: LocalAlertReadouts): LimitAlert | null {
  if (local.active === null || isWindowClosed(local.active, local.now)) return null;
  const percent = percentOf(totalsSum(local.active.totals), local.plan.limitTokens);
  if (percent === null) return null;
  return {
    layer: "five_hour",
    source: "local",
    percent,
    windowKey: `local:block:${local.active.end}`
  };
}

function localWeekAlert(local: LocalAlertReadouts): LimitAlert | null {
  const percent = percentOf(totalsSum(local.week.consumed), local.week.limitTokens);
  if (percent === null) return null;
  return {
    layer: "weekly",
    source: "local",
    percent,
    windowKey: localWeekWindowKey(local.now)
  };
}

/**
 * 滚动 7 天窗口的稳定身份：边界（`now - 7d`）所在的**本地自然日**。
 *
 * 不直接用 `now - WEEKLY_WINDOW_MS`：那是毫秒级移动的边界，30 秒 tick 每次都
 * 会造出一个新 key，提醒会变成每 30 秒一次。自然日是这类窗口能诚实拥有的
 * 最细粒度身份。
 */
export function localWeekWindowKey(now: number): string {
  return `local:week:${dayStartOf(now - WEEKLY_WINDOW_MS)}`;
}

export function officialWindowKey(
  layer: LimitAlertLayer,
  window: OfficialWindow
): string {
  const name = layer === "five_hour" ? "five_hour" : "seven_day";
  return `official:${name}:${window.resetsAt}`;
}

/**
 * 官方窗口能否产出可去重的提醒：有百分比、有重置时刻、且尚未重置。
 * 三者缺一就退回本地估算——没有 `resets_at` 的读数没有窗口身份，拿它提醒
 * 只会在每次捕获时重复一遍。
 */
function usableOfficialWindow(
  window: OfficialWindow | null,
  now: number
): window is OfficialWindow & { usedPercentage: number; resetsAt: number } {
  return (
    window !== null &&
    window.usedPercentage !== null &&
    window.resetsAt !== null &&
    windowStatus(window, now) === "active"
  );
}

/**
 * 用**当前** `now` 重算新鲜度：hook 里的 freshness 是读到那一刻的判断，
 * 页面开过 5 小时边界后不能继续把过期快照当官方读数。
 */
function freshSnapshotOf(
  official: OfficialLimitsState,
  now: number
): OfficialSnapshot | null {
  return official.status === "ok" && freshnessOf(official.snapshot, now).status === "fresh"
    ? official.snapshot
    : null;
}

function officialAlert(
  layer: LimitAlertLayer,
  window: OfficialWindow | null,
  now: number
): LimitAlert | null {
  if (!usableOfficialWindow(window, now)) return null;
  return {
    layer,
    source: "official",
    percent: window.usedPercentage,
    windowKey: officialWindowKey(layer, window)
  };
}

function collectAlerts(
  candidates: ReadonlyArray<LimitAlert | null>,
  limit: number,
  seen: Set<string>
): LimitAlert[] {
  const alerts: LimitAlert[] = [];
  for (const alert of candidates) {
    if (alert === null || alert.percent < limit || seen.has(alert.windowKey)) continue;
    seen.add(alert.windowKey);
    alerts.push(alert);
  }
  return alerts;
}

/**
 * 只评估**官方层**（Issue #436 修复）。官方快照是磁盘上的一个小 JSON，
 * 任何页面都能读，不依赖用量页的会话扫描——所以应用级 watcher 可以在
 * 任意标签页用它。本地估算不在这里，见 `evaluateLocalFallbackLimitAlerts`。
 */
export function evaluateOfficialLimitAlerts(
  official: OfficialLimitsState,
  now: number,
  threshold: number,
  alertedKeys: ReadonlySet<string> | readonly string[]
): LimitAlert[] {
  const snapshot = freshSnapshotOf(official, now);
  return collectAlerts(
    [
      officialAlert("five_hour", snapshot?.rateLimits?.fiveHour ?? null, now),
      officialAlert("weekly", snapshot?.rateLimits?.sevenDay ?? null, now)
    ],
    normalizeThreshold(threshold),
    new Set(alertedKeys)
  );
}

/**
 * 只评估**本地估算层**，不做官方兜底。页面级 hook 用它：官方层已经由
 * 应用级 watcher 负责，页面只补「官方不可用时的本地估算」。
 */
export function evaluateLocalLimitAlerts(
  local: LocalAlertReadouts,
  threshold: number,
  alertedKeys: ReadonlySet<string> | readonly string[]
): LimitAlert[] {
  return collectAlerts(
    [localBlockAlert(local), localWeekAlert(local)],
    normalizeThreshold(threshold),
    new Set(alertedKeys)
  );
}

/**
 * 页面级评估：只产出**本地估算**，但按层跳过已被新鲜官方读数覆盖的层。
 *
 * 这样官方层不会因为「页面也在评估」而重复提醒；同时保留原来的口径——
 * 某个官方窗口 fresh 且可用时，即使本地估算越线也不拿它当第二来源。
 */
export function evaluateLocalFallbackLimitAlerts(
  official: OfficialLimitsState,
  local: LocalAlertReadouts,
  threshold: number,
  alertedKeys: ReadonlySet<string> | readonly string[]
): LimitAlert[] {
  // 官方读数还在加载时先不评估本地：页面刚挂载的那一拍如果抢先报一条本地估算，
  // 官方读数随后到达（且可能低于阈值）就已经来不及撤回了。等它落定（ok / absent /
  // error）再评估；一次小 JSON 读取通常只需几毫秒。
  if (official.status === "loading") return [];
  const snapshot = freshSnapshotOf(official, local.now);
  const fiveHour = snapshot?.rateLimits?.fiveHour ?? null;
  const sevenDay = snapshot?.rateLimits?.sevenDay ?? null;
  return collectAlerts(
    [
      usableOfficialWindow(fiveHour, local.now) ? null : localBlockAlert(local),
      usableOfficialWindow(sevenDay, local.now) ? null : localWeekAlert(local)
    ],
    normalizeThreshold(threshold),
    new Set(alertedKeys)
  );
}

/**
 * 旧的一体化评估：官方优先、本地兜底，返回本次需要提醒的条目。
 * 生产路径已拆成「应用级官方 watcher + 页面级本地兜底」；保留它作为
 * 纯函数层的完整口径与单测基线，避免两套语义漂移。
 */
export function evaluateLimitAlerts(
  official: OfficialLimitsState,
  local: LocalAlertReadouts,
  threshold: number,
  alertedKeys: ReadonlySet<string> | readonly string[]
): LimitAlert[] {
  const snapshot = freshSnapshotOf(official, local.now);
  const fiveHour = snapshot?.rateLimits?.fiveHour ?? null;
  const sevenDay = snapshot?.rateLimits?.sevenDay ?? null;
  return collectAlerts(
    [
      usableOfficialWindow(fiveHour, local.now)
        ? officialAlert("five_hour", fiveHour, local.now)
        : localBlockAlert(local),
      usableOfficialWindow(sevenDay, local.now)
        ? officialAlert("weekly", sevenDay, local.now)
        : localWeekAlert(local)
    ],
    normalizeThreshold(threshold),
    new Set(alertedKeys)
  );
}

export function limitAlertLayerLabel(layer: LimitAlertLayer): string {
  return layer === "five_hour" ? "5 小时窗口" : "滚动 7 天窗口";
}

export function limitAlertSourceLabel(source: LimitAlertSource): string {
  return source === "official" ? "官方读数" : "本地估算";
}

/**
 * 百分比文本：整数不补 `.0`，小数保留一位。取**向下**取整而不是四舍五入：
 * 99.99% 不该被印成「100%」——提醒要在越过之前给出，不能先宣布已经到顶。
 */
export function formatAlertPercent(percent: number): string {
  const floored = Math.floor(percent * 10) / 10;
  return Number.isInteger(floored) ? `${floored.toFixed(0)}%` : `${floored.toFixed(1)}%`;
}

/** 通知与 toast 共用的唯一文案——两处不许各写一句会漂移的话。 */
export function limitAlertMessage(alert: LimitAlert): string {
  return `${limitAlertLayerLabel(alert.layer)}已用 ${formatAlertPercent(alert.percent)}（${limitAlertSourceLabel(alert.source)}）`;
}

// --- 已提醒 key 的持久化 ---

export const ALERTED_KEY_PREFIX = "cca-limit-alerts:";

/** 已提醒 key 的保留时长：周窗口最长 7 天，多留一天覆盖边界抖动。 */
const ALERTED_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;

/** 兜底上限：即使保留期判断失效，也不让 localStorage 无限长。 */
const ALERTED_MAX_ENTRIES = 64;

export function readAlertedKeys(
  storage: Pick<Storage, "length" | "key" | "getItem"> = localStorage
): Set<string> {
  const keys = new Set<string>();
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (name?.startsWith(ALERTED_KEY_PREFIX)) {
        keys.add(name.slice(ALERTED_KEY_PREFIX.length));
      }
    }
  } catch {
    // localStorage 不可用：本次会话内仍可通过父层的去重结果避免同拍重复。
  }
  return keys;
}

/** 清掉过期条目；值为提醒时刻（epoch 毫秒）。坏值一并清掉，避免永久占位。 */
function pruneAlertedKeys(storage: Storage, now: number): void {
  const survivors: Array<{ name: string; at: number }> = [];
  // 倒序遍历：`removeItem` 会让后面的下标前移，正序遍历会跳过紧邻的条目。
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const name = storage.key(index);
    if (!name?.startsWith(ALERTED_KEY_PREFIX)) continue;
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

/** 记住一个窗口已提醒过；写入失败不影响本次会话内的后续判断。 */
export function markAlerted(windowKey: string, now: number = Date.now()): void {
  try {
    localStorage.setItem(`${ALERTED_KEY_PREFIX}${windowKey}`, String(now));
    pruneAlertedKeys(localStorage, now);
  } catch {
    // 持久化可选：最坏情况是重启应用后同一窗口再提醒一次。
  }
}
