import { useCallback } from "react";
import { useNotifyBridge } from "../../api/bridges";
import type { NotifyBridge } from "../../api/types";
import { useNotifications } from "../../app/NotificationProvider";
import { limitAlertMessage, markAlerted, type LimitAlert } from "./limitAlerts";

/**
 * 越线提醒的**投递层**（Issue #436 修复）。
 *
 * 应用级官方 watcher 与页面级本地兜底共用这一份：同一套通道选择、同一套
 * 已提醒 key 落盘、同一套失败降级。两份实现迟早会漂移——例如一处写了
 * `markAlerted` 另一处忘了，就会在页面切进来时补发第二条。
 *
 * 通道选择：
 * - 前台（`document.visibilityState === "visible"`）：只发应用内 toast；
 * - 后台：发系统通知；插件不可用 / 权限被拒时退回 toast，并只解释一次
 *   「如何手动开启」，之后不再尝试（`systemFailureNotified` 是模块级的：
 *   两个投递调用点共享同一次解释）。
 */

const SYSTEM_TITLE = "CC Analyzer · 限额提醒";

/**
 * 模块级而不是每个 hook 实例一份：官方 watcher 与页面 hook 是两个组件，
 * 权限失败的解释只该出现一次。测试用 `resetLimitAlertDeliveryForTest` 清空。
 */
let systemFailureNotified = false;

export function resetLimitAlertDeliveryForTest(): void {
  systemFailureNotified = false;
}

async function sendSystemNotification(
  bridge: NotifyBridge,
  message: string
): Promise<void> {
  if (!(await bridge.ensurePermission())) {
    throw new Error("通知权限被拒绝");
  }
  await bridge.send(SYSTEM_TITLE, message);
}

export function useLimitAlertDelivery(): (
  alerts: readonly LimitAlert[],
  now: number
) => void {
  const notifyBridge = useNotifyBridge();
  const { notify } = useNotifications();

  return useCallback(
    (alerts, now) => {
      if (alerts.length === 0) return;
      const foreground = document.visibilityState === "visible";

      for (const alert of alerts) {
        // 先落盘再去通知：即便通知发送失败，同一个窗口也不该在下一拍重来。
        // 官方 watcher 与页面 hook 读写同一份 key 集合，先写者胜。
        markAlerted(alert.windowKey, now);
        const message = limitAlertMessage(alert);

        if (foreground || !notifyBridge || systemFailureNotified) {
          notify(message, "warning");
          continue;
        }

        void sendSystemNotification(notifyBridge, message).catch(() => {
          if (systemFailureNotified) return;
          systemFailureNotified = true;
          notify(
            `${message}。系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer。`,
            "error"
          );
        });
      }
    },
    [notifyBridge, notify]
  );
}
