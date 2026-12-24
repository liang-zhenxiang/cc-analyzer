import { useEffect } from "react";
import type { BillingReadouts } from "./billingReadouts";
import type { OfficialLimitsState } from "./useOfficialLimits";
import { useAlertThreshold } from "./alertSettings";
import { useAlertRules } from "./alertRules";
import { useLimitAlertDelivery } from "./limitAlertDelivery";
import { evaluateLocalFallbackLimitAlerts, readAlertedKeys } from "./limitAlerts";

/**
 * 页面级本地兜底提醒（Issue #436，修复后）。
 *
 * 官方层由应用级 `LimitAlertWatcher` 负责（它能在任意标签页读磁盘快照）；
 * 本 hook 只补**本地估算**，并且按层跳过已被新鲜官方读数覆盖的层——
 * 同一个 5 小时层不会既收到「官方读数」又收到「本地估算」两条提醒。
 *
 * 仍然不另起定时器：随用量页已有的 30 秒读数 tick 评估。本地估算依赖页面
 * 的会话扫描结果，离开用量页就没有这份数据，这是刻意取舍。
 */

export function useLimitAlerts({
  official,
  readouts
}: {
  official: OfficialLimitsState;
  readouts: BillingReadouts;
}): void {
  const threshold = useAlertThreshold();
  const rules = useAlertRules();
  const deliver = useLimitAlertDelivery();

  const { now, plan, active, week } = readouts;

  useEffect(() => {
    // 越线提醒关闭：不评估、不投递、也不 mark；阈值与窗口逻辑保持原样。
    if (!rules.limit) return;
    const alerts = evaluateLocalFallbackLimitAlerts(
      official,
      { now, plan, active, week },
      threshold,
      readAlertedKeys()
    );
    // 与官方 watcher 共用同一份投递逻辑与已提醒 key 集合。
    deliver(alerts, now);
  }, [official, now, plan, active, week, threshold, deliver, rules.limit]);
}
