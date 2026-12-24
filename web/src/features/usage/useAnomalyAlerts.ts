import { useEffect, useRef } from "react";
import type { AnomalyDay } from "./anomalyDays";
import {
  anomalyAlertMessage,
  anomalyDayStart,
  markAnomalyAlerted,
  pickAnomalyAlert,
  readAnomalyAlertedDates
} from "./anomalyAlerts";
import { useAlertRules } from "./alertRules";
import { useAlertDelivery } from "./limitAlertDelivery";

/**
 * 异常日主动提醒（Issue #471；Issue #537 接入开关）。
 *
 * 评估时机与边界（见 Issue 与 `anomalyAlerts.ts`）：
 * - **依赖用量页的会话扫描结果**：每日 token 只存在于扫描输入里，应用级官方
 *   读数通道（`LimitAlertWatcher`）拿不到它，所以只在用量页挂载期间评估。
 *   离开用量页就没有这份数据，这是刻意取舍，不是漏掉的后台能力。
 * - 设置里的「异常日提醒」开关（`rules.anomaly`）关闭时不投递、不 mark、
 *   也不写 `deliveredRef`；重新打开后只按 `pickAnomalyAlert` 既有规则（只
 *   回看昨天 / 前天）评估，不补发更早的日期。
 * - `ready` 用来等扫描落定。扫描中途的每日序列缺天，拿它算 z 会把「还没
 *   读到」误当成「那天没用量」，从而造出假 spike。
 */

export const ANOMALY_SYSTEM_TITLE = "CC Analyzer · 异常提醒";

export function useAnomalyAlerts({
  anomalies,
  now,
  ready
}: {
  /** 与晨报同一份按天序列（全部 token 口径）。 */
  anomalies: readonly AnomalyDay[];
  /** 当前时刻；随用量页 30 秒读数 tick 更新，跨天时会重新评估。 */
  now: number;
  /** 扫描是否已落定。false 时不评估，避免用残缺数据判定异常。 */
  ready: boolean;
}): void {
  const deliver = useAlertDelivery();
  const rules = useAlertRules();
  // 本次挂载内已投递的日期：即便 localStorage 写入失败（去重落盘无效），
  // 也不会随 30 秒 tick 把同一天反复推给用户。
  const deliveredRef = useRef(new Set<string>());

  useEffect(() => {
    // 异常日提醒关闭：不投递、不 mark、不写 deliveredRef。
    if (!ready || !rules.anomaly) return;
    const alerted = readAnomalyAlertedDates();
    for (const date of deliveredRef.current) alerted.add(date);
    const alert = pickAnomalyAlert(anomalies, now, alerted);
    if (alert === null) return;
    deliveredRef.current.add(alert.date);
    const message = anomalyAlertMessage(alert);
    const dayStart = anomalyDayStart(alert.date);
    deliver([
      {
        title: ANOMALY_SYSTEM_TITLE,
        message,
        mark: () => markAnomalyAlerted(alert.date, now),
        history: {
          id: `anomaly:${alert.date}`,
          kind: "anomaly",
          title: ANOMALY_SYSTEM_TITLE,
          message,
          ...(dayStart === null
            ? {}
            : { target: { type: "day" as const, dayStart } }),
          at: now
        }
      }
    ]);
  }, [anomalies, now, ready, deliver, rules.anomaly]);
}
