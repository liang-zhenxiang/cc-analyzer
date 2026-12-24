import { useCallback } from "react";
import { useNotifyBridge } from "../../api/bridges";
import type { NotifyBridge } from "../../api/types";
import { useNotifications } from "../../app/NotificationProvider";
import {
  recordInboxAlert,
  type InboxAlertKind,
  type InboxAlertTarget
} from "./alertInbox";
import { isMuted, useAlertRules } from "./alertRules";
import { limitAlertMessage, markAlerted, type LimitAlert } from "./limitAlerts";

/**
 * 提醒的**投递层**（Issue #436 修复；Issue #471 抽出通用入口；Issue #537
 * 接入静音与后台系统通知开关）。
 *
 * 应用级官方 watcher、页面级本地兜底与异常日提醒共用这一份：同一套通道选择、
 * 同一套「先落盘再通知」、同一套失败降级。几份实现迟早会漂移——例如一处写了
 * 去重落盘另一处忘了，就会在页面切进来时补发第二条。
 *
 * 通道选择：
 * - 静音中（`isMuted(rules, now)`）：仍然入库收件箱并 `alert.mark()`——不丢档、
 *   不重复；只跳过 toast 与系统通知。
 * - 前台（`document.visibilityState === "visible"`）：只发应用内 toast；
 * - 后台：发系统通知；关闭「后台系统通知」、插件不可用或权限被拒时退回 toast，
 *   并只解释一次「如何手动开启」，之后不再尝试（`systemFailureNotified` 是
 *   模块级的：所有投递调用点共享同一次解释）。
 *
 * 规则判定的分工：静音与 `systemNotification` 属于**投递通道**，在这里统一
 * 处理；`limit` / `anomaly` 属于**领域开关**，必须由领域层在评估之前拦截，
 * 否则会误写去重 key / `deliveredRef`，因此不放进投递层、也不给
 * `AlertDeliveryRequest` 加 kind。
 *
 * 通用入口只认「标题 + 文案 + 落盘动作」，不认窗口 / 日期这类领域身份；
 * 领域层自己决定去重键（限额用 `windowKey`，异常日用日期）。
 */

const LIMIT_SYSTEM_TITLE = "CC Analyzer · 限额提醒";

/**
 * 提醒留档（Issue #501）：领域层给出身份与跳转目标，投递层负责在通知之前
 * 入库一次。`at` 缺省取 `Date.now()`；调用方有更准确的时刻（如评估用的
 * `now`）时可以传进来，单测因此不必伪造时钟。
 */
export type AlertHistoryEntry = {
  /** 稳定身份（`limit-official:<windowKey>` / `anomaly:<YYYY-MM-DD>`）。 */
  id: string;
  kind: InboxAlertKind;
  title: string;
  message: string;
  target?: InboxAlertTarget;
  at?: number;
};

export type AlertDeliveryRequest = {
  /** 系统通知标题；前台 toast 不展示标题，但保持两通道同源。 */
  title: string;
  message: string;
  /**
   * 发送前执行去重落盘。同步、不得抛错（领域层的写入函数自己兜住）；
   * 先落盘再去通知：即便通知发送失败，同一件事也不该在下一拍重来。
   */
  mark: () => void;
  /**
   * 可选的收件箱留档。无论前台 / 后台、通知成功 / 失败都会入库——
   * 提醒的价值不取决于通知通道是否可用。
   */
  history?: AlertHistoryEntry;
};

/**
 * 模块级而不是每个 hook 实例一份：多个调用点是不同组件，权限失败的解释
 * 只该出现一次。测试用 `resetLimitAlertDeliveryForTest` 清空。
 */
let systemFailureNotified = false;

export function resetLimitAlertDeliveryForTest(): void {
  systemFailureNotified = false;
}

async function sendSystemNotification(
  bridge: NotifyBridge,
  title: string,
  message: string
): Promise<void> {
  if (!(await bridge.ensurePermission())) {
    throw new Error("通知权限被拒绝");
  }
  await bridge.send(title, message);
}

export function useAlertDelivery(): (alerts: readonly AlertDeliveryRequest[]) => void {
  const notifyBridge = useNotifyBridge();
  const { notify } = useNotifications();
  // 订阅规则：规则变化时回调身份跟着变，领域层 effect 会重跑，下一次投递
  // 立即读到新规则（无需重挂载）。
  const rules = useAlertRules();

  return useCallback(
    (alerts) => {
      if (alerts.length === 0) return;
      const now = Date.now();
      const muted = isMuted(rules, now);
      const foreground = document.visibilityState === "visible";

      for (const alert of alerts) {
        // 先入库、再去重落盘、最后通知。入库与去重彼此独立：收件箱是给人
        // 回看的档案，去重 key 是给提醒判定用的状态，任何一边写失败都不该
        // 阻断另一边。
        if (alert.history) {
          recordInboxAlert({
            id: alert.history.id,
            at: alert.history.at ?? Date.now(),
            kind: alert.history.kind,
            title: alert.history.title,
            message: alert.history.message,
            read: false,
            ...(alert.history.target ? { target: alert.history.target } : {})
          });
        }

        // 先落盘再去通知：即便通知发送失败，同一件事也不该在下一拍重来。
        // 各调用点读写各自的身份集合，先写者胜。
        alert.mark();

        // 静音：留档与去重已完成，只是不打扰使用者。
        if (muted) continue;

        // 关闭后台系统通知与插件缺失 / 权限失败走同一条降级路径：应用内 toast。
        if (
          foreground ||
          !notifyBridge ||
          systemFailureNotified ||
          !rules.systemNotification
        ) {
          notify(alert.message, "warning");
          continue;
        }

        void sendSystemNotification(notifyBridge, alert.title, alert.message).catch(() => {
          if (systemFailureNotified) return;
          systemFailureNotified = true;
          notify(
            `${alert.message}。系统通知不可用，请在系统设置的「通知」中允许 CC Analyzer。`,
            "error"
          );
        });
      }
    },
    [notifyBridge, notify, rules]
  );
}

/** 限额越线提醒的领域入口：保留原有 `(alerts, now)` 契约与文案。 */
export function useLimitAlertDelivery(): (
  alerts: readonly LimitAlert[],
  now: number
) => void {
  const deliver = useAlertDelivery();

  return useCallback(
    (alerts, now) => {
      deliver(
        alerts.map((alert) => {
          const message = limitAlertMessage(alert);
          return {
            title: LIMIT_SYSTEM_TITLE,
            message,
            mark: () => markAlerted(alert.windowKey, now),
            history: {
              id: `limit-${alert.source}:${alert.windowKey}`,
              kind:
                alert.source === "official"
                  ? ("limit-official" as const)
                  : ("limit-local" as const),
              title: LIMIT_SYSTEM_TITLE,
              message,
              target: { type: "usage" as const },
              at: now
            }
          };
        })
      );
    },
    [deliver]
  );
}
