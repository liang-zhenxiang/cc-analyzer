import { useEffect, useMemo, useRef } from "react";
import { anomalyDayStart, readAnomalyAlertedDates } from "./anomalyAlerts";
import { useAlertRules } from "./alertRules";
import {
  buildCostAnomalyDays,
  buildDailyCostPoints,
  costAnomalyAlertMessage,
  markCostAnomalyAlerted,
  pickCostAnomalyAlert,
  readCostAnomalyAlertedDates
} from "./costAnomaly";
import { useCustomPricing } from "./customPricing";
import { useAlertDelivery } from "./limitAlertDelivery";
import { dayStartOf, type UsageSessionInput } from "./usageAggregations";

/**
 * 成本异常日主动提醒（Issue #559）。
 *
 * 评估时机与边界：
 * - 依赖用量页的会话扫描输入（每日估算成本来自逐模型 `estimateCost`，应用级
 *   官方读数通道拿不到它），所以只在用量页挂载期间评估——与 token 异常日 /
 *   月预算提醒同一取舍。
 * - `ready` 等扫描落定（`!scanning`）：扫描中途的每日序列缺天，会把「还没
 *   读到」误当成「那天没花钱」，从而造出假 spike。
 * - 设置里的「成本异常日提醒」开关（`rules.costAnomaly`）关闭时不评估、不投递、
 *   不 mark、也不写 `deliveredRef`；重新打开后只按既有两天窗口评估，不补发
 *   更早的日期。
 * - **同日抑制**：token 异常日与成本异常日可能同一天命中。调用方（用量页）
 *   必须先挂 `useAnomalyAlerts` 再挂本 hook——React 按声明顺序执行 effect，
 *   token 异常会先投递并 `markAnomalyAlerted`，本 hook 再把 `readAnomalyAlertedDates()`
 *   作为 `suppressedDates` 传入，同一天就不再重复打扰（也不写成本异常 key）。
 *   反过来成本异常先命中、token 异常后评估时，成本异常已 mark 自己的 key，
 *   token 异常仍按自身规则判断——两条提醒的抑制是单向的「token 优先」，因为
 *   token 异常是更早存在的主提醒。
 * - 投递走通用投递层：静音时仍入库并 mark 但不弹提示，与其它提醒同一语义。
 *
 * 计算时机：每日成本只依赖 `now` 所在的本地日边界（不是 30 秒 tick 本身），
 * 所以 memo 用 `dayStartOf(now)` 作依赖——同一自然日内 tick 不重算；跨天后
 * 日界变化自动重算。`customPricing` 进依赖是因为 `estimateCost` 读取自定义价。
 */

export const COST_ANOMALY_SYSTEM_TITLE = "CC Analyzer · 成本异常提醒";

export function useCostAnomalyAlerts({
  inputs,
  now,
  ready
}: {
  /** 与用量页同一份扫描输入（全部来源）。 */
  inputs: readonly UsageSessionInput[];
  /** 当前时刻；随用量页 30 秒读数 tick 更新，跨天时会重新评估。 */
  now: number;
  /** 扫描是否已落定。false 时不评估，避免用残缺数据判定异常。 */
  ready: boolean;
}): void {
  const deliver = useAlertDelivery();
  const rules = useAlertRules();
  const customPricing = useCustomPricing();
  // 本次挂载内已投递的日期：即便 localStorage 写入失败（去重落盘无效），
  // 也不会随 30 秒 tick 把同一天反复推给用户。
  const deliveredRef = useRef(new Set<string>());

  const todayStart = dayStartOf(now);
  const costDays = useMemo(
    () => buildCostAnomalyDays(buildDailyCostPoints(inputs, todayStart)),
    // customPricing 只作为重算信号：estimateCost 直接读取模块级自定义价。
    [inputs, todayStart, customPricing]
  );

  useEffect(() => {
    // 成本异常日提醒关闭：不评估、不投递、不 mark、不写 deliveredRef。
    if (!ready || !rules.costAnomaly) return;
    const alerted = readCostAnomalyAlertedDates(now);
    for (const date of deliveredRef.current) alerted.add(date);
    const suppressed = readAnomalyAlertedDates();
    const alert = pickCostAnomalyAlert(costDays, now, alerted, suppressed);
    if (alert === null) return;
    deliveredRef.current.add(alert.date);
    const message = costAnomalyAlertMessage(alert);
    const dayStart = anomalyDayStart(alert.date);
    deliver([
      {
        title: COST_ANOMALY_SYSTEM_TITLE,
        message,
        mark: () => markCostAnomalyAlerted(alert.date, now),
        history: {
          id: `cost-anomaly:${alert.date}`,
          kind: "cost-anomaly",
          title: COST_ANOMALY_SYSTEM_TITLE,
          message,
          ...(dayStart === null
            ? {}
            : { target: { type: "day" as const, dayStart } }),
          at: now
        }
      }
    ]);
  }, [costDays, now, ready, deliver, rules.costAnomaly]);
}
