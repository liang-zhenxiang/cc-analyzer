import type { TrayReadout, TraySource, TrayTokenPair } from "../../api/types";
import type { SessionMeta } from "../sessions/metadataCache";
import type { SessionRecord } from "../sessions/types";
import { BILLING_WINDOW_MS, clusterBillingBlocks, currentBlock } from "./billingWindow";
import type { PlanSelection } from "./planLimits";
import { DEFAULT_ALERT_THRESHOLD, type AlertThreshold } from "./alertSettings";
import { totalsSum, claudeInputsOf, type UsageSessionInput } from "./usageAggregations";
import { WEEKLY_WINDOW_MS, weeklyWindow } from "./weeklyWindow";

/**
 * 常驻读数的扫描下界：5 小时窗口需要 `mtimeMs ≥ now − 5h`，周窗口（滚动 7 天
 * + 上一周期对照）需要 `mtimeMs ≥ now − 14d`。前者的集合是后者的子集，所以两段
 * 的并集就是 14 天——按它收窄，**一次列目录、一次解析**，5 小时的读数是这次解析
 * 结果的子集，不额外再扫一遍。
 *
 * 归档副本的 `mtimeMs` 是**原始 mtime**（见 metadataCache.ts 的 `SessionMeta`
 * 注释），所以这条收窄对归档会话同样成立：不会因为会话被归档而漏掉或误收。
 */
export const TRAY_LOOKBACK_MS = Math.max(BILLING_WINDOW_MS, 2 * WEEKLY_WINDOW_MS);

/**
 * 按 mtime 收窄到「可能影响当前读数」的会话。边界**含在内**：正好等于
 * `now − 14d`（上一周期的边界点）的会话也要收进来。
 */
export function recentSessionsFor(
  sessions: readonly SessionMeta[],
  now: number
): SessionMeta[] {
  const cutoff = now - TRAY_LOOKBACK_MS;
  return sessions.filter((session) => session.mtimeMs >= cutoff);
}

/**
 * 比率的唯一算法，与用量页 BillingWindowCard 同一立场：没有分母（没设预算）
 * 就没有比率，返回 `null` 而不是 0——0 会假装「读了但消耗为零」。超预算照实
 * 给 >100，不夹到 100。
 */
function percentOf(usedTokens: number, limitTokens: number | null): number | null {
  if (limitTokens === null || limitTokens <= 0) return null;
  return (usedTokens / limitTokens) * 100;
}

/**
 * 把一批会话输入折成托盘的读数。口径**必须**与用量页一致：records 交错后按
 * timestamp 排序（Claude 套餐窗口是 Claude Code 全机的，不是单会话的；Codex
 * 有自己的额度体系，不参与这条流——Issue #466），再交给同一批纯函数
 * `clusterBillingBlocks` / `currentBlock` / `weeklyWindow`——这里不新写窗口数学。
 *
 * `source`（Issue #478）决定输出哪些字段：
 *
 * - `claude`（缺省）：与 Issue #150 完全一致，`codex` / `combined` 不出现；
 * - `codex`：只算 `codexInputs` 的滚动 5 小时 / 7 天，Claude 字段留空；
 * - `both`：Claude 字段保持原义，另外给出 Codex 与「同一滚动窗口」的合计。
 *
 * `codexInputs` 必须只含 Codex 来源（调用方已经按来源收窄）——本函数不再
 * 二次过滤，免得「传错了数组」被静默吞掉。
 */
export function buildTrayReadout(
  inputs: readonly UsageSessionInput[],
  plan: PlanSelection,
  now: number,
  alertThreshold: AlertThreshold = DEFAULT_ALERT_THRESHOLD,
  source: TraySource = "claude",
  codexInputs: readonly UsageSessionInput[] = []
): TrayReadout {
  const codex = source === "claude" ? undefined : codexTokenPair(codexInputs, now);

  // Codex 模式没有套餐分母：Claude 的 block / weekly 一律留空，绝不把 Codex
  // 的 token 套进一个 Claude 百分比里。
  if (source === "codex") {
    return {
      block: null,
      weekly: { usedTokens: 0, percent: null, days: WEEKLY_WINDOW_MS / 86_400_000 },
      computedAt: now,
      hasEstimate: false,
      alertThreshold,
      source,
      codex
    };
  }

  // 与 BillingWindowCard 的组流顺序逐字一致：先按来源收窄到 Claude，再交错、
  // 再按时间排序。
  const claudeInputs = claudeInputsOf(inputs);
  const records: SessionRecord[] = [];
  for (const input of claudeInputs) records.push(...input.records);
  records.sort((a, b) => a.timestamp - b.timestamp);

  const active = currentBlock(clusterBillingBlocks(records), now);
  const activeUsed = active === null ? 0 : totalsSum(active.totals);
  const block =
    active === null
      ? null
      : {
          usedTokens: activeUsed,
          percent: percentOf(activeUsed, plan.limitTokens),
          startsAt: active.start,
          endsAt: active.end
        };

  const week = weeklyWindow(records, plan.weeklyLimitTokens, now);
  const weeklyUsed = totalsSum(week.consumed);
  const weekly = {
    usedTokens: weeklyUsed,
    percent: percentOf(weeklyUsed, plan.weeklyLimitTokens),
    days: WEEKLY_WINDOW_MS / 86_400_000
  };

  // 保守标注：读数里只要出现比率，分母就不是日志事实——预设限额是社区估算
  // （planLimits.ts 的「估算」provenance），自设预算也只是使用者的假设；两者都
  // 够不上「读自日志」。只有完全没有比率的纯消耗读数才敢说全部来自日志。
  const hasEstimate =
    (block !== null && block.percent !== null) || weekly.percent !== null;

  const readout: TrayReadout = {
    block,
    weekly,
    computedAt: now,
    hasEstimate,
    alertThreshold,
    source
  };

  if (source === "both") {
    readout.codex = codex;
    // 合计与两个来源用**同一套滚动窗口**（5h / 7d），不是 Claude 的计费块：
    // Rust 侧用「合计 − Codex」得到 Claude 的构成，三行数字才加得起来。
    readout.combined = {
      blockTokens:
        rollingTokens(records, now, BILLING_WINDOW_MS) + (codex?.blockTokens ?? 0),
      weeklyTokens:
        rollingTokens(records, now, WEEKLY_WINDOW_MS) + (codex?.weeklyTokens ?? 0)
    };
  }

  return readout;
}

/**
 * 滚动窗口里的 token 合计（Issue #478）。边界与 `weeklyWindow` 一致：`(now −
 * windowMs, now]`，只统计带 usage 的记录。Codex 没有 Claude 的计费块，托盘
 * 的 Codex / 合计模式都走这条滚动口径。
 */
export function rollingTokens(
  records: readonly SessionRecord[],
  now: number,
  windowMs: number
): number {
  const start = now - windowMs;
  let total = 0;
  for (const record of records) {
    const usage = record.usage;
    if (!usage) continue;
    if (record.timestamp <= start || record.timestamp > now) continue;
    total +=
      (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.cacheCreationTokens ?? 0) +
      (usage.cacheReadTokens ?? 0);
  }
  return total;
}

/** Codex 输入折成滚动 5 小时 / 7 天；空输入就是一对 0（不是缺失）。 */
function codexTokenPair(
  inputs: readonly UsageSessionInput[],
  now: number
): TrayTokenPair {
  const records: SessionRecord[] = [];
  for (const input of inputs) records.push(...input.records);
  return {
    blockTokens: rollingTokens(records, now, BILLING_WINDOW_MS),
    weeklyTokens: rollingTokens(records, now, WEEKLY_WINDOW_MS)
  };
}
