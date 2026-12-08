import { useEffect, useMemo, useState } from "react";
import type { SessionRecord } from "../sessions/types";
import { clusterBillingBlocks, currentBlock, type BillingBlock } from "./billingWindow";
import { fableShareOfWeek, type FableShare } from "./fableShare";
import { usePlan, type PlanSelection } from "./planLimits";
import { attributeQuota, type QuotaAttribution } from "./quotaAttribution";
import { claudeInputsOf, type UsageSessionInput } from "./usageAggregations";
import { weeklyWindow, type WeeklyWindow } from "./weeklyWindow";

/**
 * 倒计时的新鲜度：窗口关闭时刻一直在走，读数必须跟着走。
 *
 * 这枚 tick 原先住在 `BillingWindowCard` 里。Issue #174 把「记录 → 计费窗口 →
 * 5 小时 / 滚动 7 天」这条序列收口到本模块后，卡不再自己起时钟：页面调用一次
 * `useBillingReadouts`，卡与快照导出共用同一份读数，同屏不可能出现两个 `now`。
 */
export const CLOCK_TICK_MS = 30_000;

/**
 * 「记录 → 计费窗口 → 两层限额」这条序列的纯结果：与时钟、与订阅计划都无关，
 * 只由 `(inputs, now, weeklyLimitTokens)` 决定。
 */
export type BillingWindowReadouts = {
  /**
   * **Claude 来源**会话记录按时间交错排序后的同一条流（Issue #466 起不再含
   * Codex——套餐窗口只属于 Claude）。
   */
  records: SessionRecord[];
  /** `clusterBillingBlocks(records)` 的结果。 */
  blocks: BillingBlock[];
  /** `currentBlock(blocks, now)`：覆盖 `now` 的那个窗口；没有就是 `null`。 */
  active: BillingBlock | null;
  /** `weeklyWindow(records, weeklyLimitTokens, now)` 的结果。 */
  week: WeeklyWindow;
  /**
   * Fable 占周用量的构成比例（Issue #413）：与 `week` 使用同一个 `now`、同一条
   * 记录流、同一个窗口边界。卡只读这份结果，不在渲染里另算一遍。
   */
  fable: FableShare;
  /** `attributeQuota(inputs, active)` 的结果；没有窗口时是 `null`。 */
  attribution: QuotaAttribution | null;
};

/** 读数的完整形态：窗口数学 + 生成它用的 `now` 与计划（卡与快照共用同一份）。 */
export type BillingReadouts = BillingWindowReadouts & {
  now: number;
  plan: PlanSelection;
};

/**
 * 5 小时窗口与滚动 7 天共用同一条记录流：两层数字必须出自同一份日志，
 * 否则「本窗口消耗」与「7 天消耗」会在同屏互相打架。这段数学原先整段住在
 * `BillingWindowCard` 的渲染里，Issue #174 原样搬到这里——一行都没改。
 */
export function billingReadoutsOf(
  inputs: readonly UsageSessionInput[],
  now: number,
  weeklyLimitTokens: number | null
): BillingWindowReadouts {
  // 套餐窗口是 Claude 套餐口径：只交错 Claude 来源的记录（Issue #466）。
  // Claude 套餐窗口是 Claude Code 全机的，不是单会话的；Codex 有自己的额度体系，
  // 混进来会把 Claude 的用量抬高（限额虚高、越线提醒误触发）。
  const claudeInputs = claudeInputsOf(inputs);
  const records: SessionRecord[] = [];
  for (const input of claudeInputs) records.push(...input.records);
  records.sort((a, b) => a.timestamp - b.timestamp);

  const blocks = clusterBillingBlocks(records);
  const active = currentBlock(blocks, now);
  return {
    records,
    blocks,
    active,
    week: weeklyWindow(records, weeklyLimitTokens, now),
    // 同一个 `now`、同一条记录流：Fable 比例与周层不可能各用一套窗口边界
    // （测试用 `fable.windowTokens === totalsSum(week.consumed)` 交叉锁定）。
    fable: fableShareOfWeek(records, now),
    // 归因也在这条序列里收口（Issue #174）：面板与快照导出吃同一份 `attribution`，
    // 同屏与文件里的 Top 会话不可能各算一遍。归因只可能是 Claude 会话——它解释的是
    // Claude 套餐窗口是谁在烧，Codex 不该出现在这份榜单里（Issue #466）。
    attribution: active ? attributeQuota(claudeInputs, active) : null
  };
}

/**
 * 页面级的唯一一处读数组装：内部取订阅计划、内部持那枚 30 秒 tick，返回同屏
 * 所有计费读数——表盘、5 小时层、滚动 7 天层、归因面板与快照导出都吃这一份。
 *
 * `nowProp` 仅供测试注入（与重构前 `BillingWindowCard` 的 `now` prop 同款语义）：
 * 给了它就不再走时钟，读数停在这一刻。
 */
export function useBillingReadouts(
  inputs: readonly UsageSessionInput[],
  nowProp?: number
): BillingReadouts {
  const plan = usePlan();
  const [, setTick] = useState(0);
  const now = nowProp ?? Date.now();

  useEffect(() => {
    if (nowProp !== undefined) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), CLOCK_TICK_MS);
    return () => window.clearInterval(timer);
  }, [nowProp]);

  return useMemo(
    () => ({ now, plan, ...billingReadoutsOf(inputs, now, plan.weeklyLimitTokens) }),
    [inputs, now, plan]
  );
}
