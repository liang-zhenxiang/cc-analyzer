import { useEffect, useMemo, useRef } from "react";
import { useAlertThreshold } from "./alertSettings";
import { useAlertRules } from "./alertRules";
import { buildBudgetCalendar, monthStartOf, useMonthlyBudget } from "./budgetCalendar";
import { useCustomPricing } from "./customPricing";
import { useAlertDelivery } from "./limitAlertDelivery";
import {
  evaluateMonthlyBudgetAlerts,
  markMonthlyBudgetAlerted,
  monthlyBudgetAlertKey,
  monthlyBudgetAlertMessage,
  readMonthlyBudgetAlertedKeys,
  type MonthlyBudgetAlert
} from "./monthlyBudgetAlerts";
import type { UsageSessionInput } from "./usageAggregations";

/**
 * 月预算越线提醒（Issue #557）。
 *
 * 评估时机与边界：
 * - 依赖用量页的会话扫描输入：月累计来自 `buildBudgetCalendar`（与消耗日历
 *   同一口径：`countsAsMessage` + 逐模型 `estimateCost`，自定义价优先），
 *   应用级官方读数通道拿不到它，所以只在用量页挂载期间评估（与异常日提醒
 *   同一取舍）。
 * - `ready` 等扫描第一段落定（与异常提醒一致用 `!scanning`）：第一段投影已含
 *   数值，当月累计不受后台正文回填 / Codex 历史补全影响。
 * - 设置里的「月预算提醒」开关（`rules.monthlyBudget`）关闭时不评估、不投递、
 *   不 mark、也不写 `deliveredRef`；重新打开后按当前状态评估——已超出且该月
 *   未提醒过只报 `over`，不补发过去的月份 / 档位。
 * - 阈值复用「越线提醒」的 70 / 80 / 90 档（`useAlertThreshold`）。
 * - 投递走通用投递层：静音时仍入库并 mark 但不弹提示，与其它提醒同一语义。
 *
 * 计算时机：`buildBudgetCalendar` 依赖 `now`（30 秒读数 tick）而不仅依赖月起点
 * ——跨天 / 跨月的当月累计会随 tick 更新；量级是 O(当月记录数)，与页面其它
 * 随 `readouts.now` 重算的 memo 同级。`customPricing` 进依赖是因为 `estimateCost`
 * 会读取自定义价。
 */

export const MONTHLY_BUDGET_SYSTEM_TITLE = "CC Analyzer · 月预算提醒";

function keyOf(alert: MonthlyBudgetAlert): string {
  return monthlyBudgetAlertKey(alert.monthKey, alert.level);
}

export function useMonthlyBudgetAlerts({
  inputs,
  now,
  ready
}: {
  /** 与用量页同一份扫描输入（全部来源）。 */
  inputs: readonly UsageSessionInput[];
  /** 当前时刻；随用量页 30 秒读数 tick 更新，跨天 / 跨月会重新评估。 */
  now: number;
  /** 扫描是否已落定。false 时不评估，避免用残缺数据算月累计。 */
  ready: boolean;
}): void {
  const deliver = useAlertDelivery();
  const rules = useAlertRules();
  const threshold = useAlertThreshold();
  const monthlyUsd = useMonthlyBudget();
  const customPricing = useCustomPricing();
  // 本次挂载内已投递的键：即便 localStorage 写入失败（去重落盘无效），
  // 也不会随 30 秒 tick 把同月同档反复推给用户。
  const deliveredRef = useRef(new Set<string>());

  const calendar = useMemo(
    () => buildBudgetCalendar(inputs, monthStartOf(now), monthlyUsd, now),
    [inputs, monthlyUsd, now, customPricing]
  );

  useEffect(() => {
    // 月预算提醒关闭：不评估、不投递、不 mark、不写 deliveredRef。
    if (!ready || !rules.monthlyBudget) return;
    const alerted = readMonthlyBudgetAlertedKeys(now);
    for (const key of deliveredRef.current) alerted.add(key);
    const alerts = evaluateMonthlyBudgetAlerts(calendar, threshold, alerted);
    if (alerts.length === 0) return;
    for (const alert of alerts) {
      deliveredRef.current.add(keyOf(alert));
    }
    deliver(
      alerts.map((alert) => {
        const message = monthlyBudgetAlertMessage(alert, threshold);
        const key = keyOf(alert);
        return {
          title: MONTHLY_BUDGET_SYSTEM_TITLE,
          message,
          mark: () => markMonthlyBudgetAlerted(key, now),
          history: {
            id: `monthly-budget:${key}`,
            kind: "monthly-budget" as const,
            title: MONTHLY_BUDGET_SYSTEM_TITLE,
            message,
            target: { type: "usage" as const },
            at: now
          }
        };
      })
    );
  }, [calendar, now, ready, deliver, rules.monthlyBudget, threshold]);
}
