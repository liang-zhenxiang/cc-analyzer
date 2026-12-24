import { useEffect } from "react";
import { useAlertThreshold } from "../features/usage/alertSettings";
import { useAlertRules } from "../features/usage/alertRules";
import { useLimitAlertDelivery } from "../features/usage/limitAlertDelivery";
import {
  evaluateOfficialLimitAlerts,
  readAlertedKeys
} from "../features/usage/limitAlerts";
import { useOfficialLimits } from "../features/usage/useOfficialLimits";

/**
 * 应用级官方越线提醒（Issue #436 修复）。
 *
 * 官方快照是 Claude Code 写入 app data 目录的一个小 JSON，**任何页面都能读**，
 * 不依赖用量页的会话扫描。所以官方层不该跟着 `UsageOverviewPage` 一起被
 * lazy 卸载——用户停在「会话分析」页时也必须能收到「5 小时窗口快到了」。
 *
 * 60 秒主动重读（不是 30 秒、也不是常驻后台进程）：
 * - 写快照的是外部进程（Claude Code 更新 statusline 时），本应用不掌握那个
 *   时刻；只靠窗口重新可见时重读，会让长时间停在同一页的用户错过新读数。
 * - 读的是一个静态小 JSON，成本与托盘 60 秒 tick 同级；30 秒只会把同一次
 *   磁盘读取翻倍而没有可见收益。
 * - 定时器住在应用进程内、随窗口关闭结束，不是 launchd / 服务式的常驻进程。
 *
 * 本地估算不在这里：它依赖会话扫描，仍由用量页的 `useLimitAlerts` 负责。
 */

export const OFFICIAL_ALERT_POLL_MS = 60_000;

export function LimitAlertWatcher(): null {
  const official = useOfficialLimits({ pollIntervalMs: OFFICIAL_ALERT_POLL_MS });
  const threshold = useAlertThreshold();
  const rules = useAlertRules();
  const deliver = useLimitAlertDelivery();

  useEffect(() => {
    // 越线提醒关闭：不评估、不投递、也不 mark。重新打开时只按当前窗口与
    // 既有 readAlertedKeys 判定，不会补发关闭期间错过的旧窗口。
    if (!rules.limit) return;
    const now = Date.now();
    const alerts = evaluateOfficialLimitAlerts(
      official,
      now,
      threshold,
      readAlertedKeys()
    );
    // 与页面级本地兜底共用同一份投递逻辑与已提醒 key 集合。
    deliver(alerts, now);
  }, [official, threshold, deliver, rules.limit]);

  return null;
}
