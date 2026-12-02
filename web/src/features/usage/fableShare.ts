import type { SessionRecord } from "../sessions/types";
import { WEEKLY_WINDOW_MS } from "./weeklyWindow";

/**
 * Fable 占周用量的构成比例（Issue #413）。
 *
 * 只报比例，**不**换算成完成度：官方说的是「Fable 每周用量上限为周限额的
 * 50%」，而「周限额」的绝对值没有公开数字。我们唯一能复算的是
 * `Fable token ÷ 本滚动 7 天全部 token`，分母不是官方周限额，所以这个数
 * 不能画成进度条、不能按比例变色，也不能拿使用者自设的周预算当分母。
 *
 * 窗口与 `weeklyWindow` 完全相同：`(now - 7d, now]`，不另取时钟。
 */

/** 低于这个周用量，构成比例会被少数几次调用左右，不给百分比。 */
export const FABLE_MIN_WEEK_TOKENS = 1_000_000;

/** 分子只认 `claude-fable` 前缀，与 `pricingFamilyFor` 的写法同一套。 */
export const FABLE_MODEL_PREFIX = "claude-fable";

export type FableShare =
  | { kind: "insufficient"; windowTokens: number }
  | { kind: "share"; fableTokens: number; windowTokens: number; share: number };

export function isFableModel(model: string | null | undefined): boolean {
  return typeof model === "string" && model.startsWith(FABLE_MODEL_PREFIX);
}

/**
 * 窗口内 Fable token 占全部 token 的比例。
 *
 * - 分子：`model` 以 `claude-fable` 开头的记录的 token 之和。
 * - 分母：窗口内**所有**带 `usage` 的记录（含 `model === null`）的四计数之和。
 *   未知模型仍是被打出来的 token，不能从分母踢掉；但它也不进分子——我们
 *   不知道它是 Fable。
 * - 四计数口径与 `totalsSum` 完全一致：input + output + cacheCreation + cacheRead。
 */
export function fableShareOfWeek(
  records: readonly SessionRecord[],
  now: number
): FableShare {
  const windowStart = now - WEEKLY_WINDOW_MS;
  let fableTokens = 0;
  let windowTokens = 0;

  for (const record of records) {
    const usage = record.usage;
    // 只有带 usage 的记录计量消耗——与计费窗口 / 周窗口同一条规则。
    if (!usage) continue;
    const at = record.timestamp;
    if (!(at > windowStart && at <= now)) continue;
    const tokens =
      (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.cacheCreationTokens ?? 0) +
      (usage.cacheReadTokens ?? 0);
    windowTokens += tokens;
    if (isFableModel(record.model)) fableTokens += tokens;
  }

  if (windowTokens < FABLE_MIN_WEEK_TOKENS) {
    return { kind: "insufficient", windowTokens };
  }
  return { kind: "share", fableTokens, windowTokens, share: fableTokens / windowTokens };
}
