import { useEffect, useRef, useState } from "react";
import { IconButton } from "../../components/Button";
import { Icon } from "../../components/Icon";
import { formatDateTime, formatShortStamp } from "../../lib/format";
import {
  clearInbox,
  markAllInboxRead,
  markInboxRead,
  unreadCount,
  useAlertInbox,
  type InboxAlert,
  type InboxAlertKind
} from "./alertInbox";
import { isMuted, useAlertRules } from "./alertRules";
import styles from "./AlertInboxButton.module.css";

/**
 * 顶栏铃铛 + 本机提醒收件箱（Issue #501）。
 *
 * 面板用 header 内的**绝对定位下拉**而不是 `position: fixed`：macOS Tauri
 * 的 WKWebView 在 `createPDF`（长图 / 真机取图）时不会绘制 fixed 元素，
 * 固定浮层会在导出的图里凭空消失。下拉随 header 走，导出与截图都看得见。
 *
 * 交互契约：
 * - 铃铛是可聚焦按钮；有未读时角标（>9 显示 9+），可访问名带上「N 条未读」。
 * - 打开面板不自动全读；点一条才标记已读并跳转。
 * - Esc 关闭并把焦点还给铃铛；点击面板外部关闭。
 * - 「清空」需要二次确认（按钮就地变成「确认清空」）。
 * - 静音中（Issue #537）在标题旁显示小字「静音中」，让使用者知道为什么没弹提示；
 *   不改变铃铛的可访问名与既有探针。
 */

const KIND_LABELS: Record<InboxAlertKind, string> = {
  "limit-official": "官方越线",
  "limit-local": "本地越线",
  anomaly: "异常日",
  "monthly-budget": "月预算",
  "cost-anomaly": "成本异常日"
};

export function AlertInboxButton({
  open,
  onOpenChange,
  onOpenUsage,
  onOpenDay
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 限额提醒的跳转目标：切到「用量总览」。 */
  onOpenUsage: () => void;
  /** 异常日 / 成本异常日提醒的跳转目标：切到「用量总览」并展开那一天。 */
  onOpenDay: (dayStart: number) => void;
}) {
  const inbox = useAlertInbox();
  const rules = useAlertRules();
  const unread = unreadCount(inbox);
  const [confirmClear, setConfirmClear] = useState(false);
  const [, setMuteTick] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 收起时重置二次确认：下次打开又看到干净的「清空」。
  useEffect(() => {
    if (!open) setConfirmClear(false);
  }, [open]);

  // 面板开着跨过静音到期时刻时刷新一次，避免「静音中」残留到下次交互。
  useEffect(() => {
    if (!open || rules.mutedUntil === null) return undefined;
    const remaining = rules.mutedUntil - Date.now();
    if (remaining <= 0) return undefined;
    const timer = window.setTimeout(
      () => setMuteTick((value) => value + 1),
      Math.min(remaining, 2_147_483_647)
    );
    return () => window.clearTimeout(timer);
  }, [open, rules.mutedUntil]);

  // 打开后把焦点放进面板（面板本身，不是第一条按钮）：屏幕阅读器先读标题
  // 与未读计数，键盘用户再按 Tab 进入列表。WKWebView 不显式聚焦会掉到 body。
  useEffect(() => {
    if (open) panelRef.current?.focus();
  }, [open]);

  // 点击面板外部关闭。用 pointerdown 而不是 click：点在滚动条 / 关闭按钮上的
  // 按下动作就该算「离开」，不必等完整 click。
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (rootRef.current?.contains(target)) return;
      onOpenChange(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, onOpenChange]);

  // Esc 归面板：关闭并把焦点还给铃铛（与 SearchPalette / SettingsDrawer 同款
  // 「进来出去是同一个键」）。AppShell 的全局 Esc 会看 open 状态，不会同时退大屏。
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onOpenChange(false);
      buttonRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  const closeAndFocusBell = () => {
    onOpenChange(false);
    buttonRef.current?.focus();
  };

  const openAlert = (alert: InboxAlert) => {
    markInboxRead(alert.id);
    closeAndFocusBell();
    if (alert.target?.type === "day") onOpenDay(alert.target.dayStart);
    else if (
      alert.target?.type === "usage" ||
      alert.kind === "monthly-budget" ||
      alert.kind === "cost-anomaly"
    ) {
      onOpenUsage();
    }
  };

  const label = unread > 0 ? `提醒中心，${unread} 条未读` : "提醒中心";
  const muted = isMuted(rules);

  return (
    <div className={styles.root} ref={rootRef}>
      <IconButton
        ref={buttonRef}
        label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => onOpenChange(!open)}
      >
        <Icon name="bell" size={16} />
        {unread > 0 ? (
          <span className={styles.badge} aria-hidden="true">
            {unread > 9 ? "9+" : unread}
          </span>
        ) : null}
      </IconButton>

      {open ? (
        <div
          className={styles.panel}
          ref={panelRef}
          role="dialog"
          aria-label="提醒中心"
          tabIndex={-1}
        >
          <div className={styles.header}>
            <h2>提醒中心</h2>
            <div className={styles.headerMeta}>
              {muted && rules.mutedUntil !== null ? (
                <span
                  className={styles.muted}
                  data-probe="alert-inbox-muted"
                  title={`静音至 ${formatDateTime(rules.mutedUntil)}`}
                >
                  静音中
                </span>
              ) : null}
              <span className={styles.count} aria-live="polite">
                {unread > 0 ? `${unread} 条未读` : "全部已读"}
              </span>
            </div>
          </div>

          <div className={styles.actions}>
            <button
              type="button"
              className={styles.action}
              disabled={unread === 0}
              onClick={() => markAllInboxRead()}
            >
              全部已读
            </button>
            <button
              type="button"
              className={`${styles.action} ${confirmClear ? styles.actionConfirm : ""}`}
              disabled={inbox.alerts.length === 0}
              onClick={() => {
                if (!confirmClear) {
                  setConfirmClear(true);
                  return;
                }
                clearInbox();
                setConfirmClear(false);
              }}
            >
              {confirmClear ? "确认清空" : "清空"}
            </button>
          </div>

          {inbox.alerts.length === 0 ? (
            <p className={styles.empty}>
              还没有提醒。达到阈值或出现异常日时，会在这里留一条。
            </p>
          ) : (
            <ul className={styles.list}>
              {inbox.alerts.map((alert) => (
                <li key={alert.id}>
                  <button
                    type="button"
                    className={styles.item}
                    data-unread={alert.read ? undefined : "true"}
                    onClick={() => openAlert(alert)}
                  >
                    <span className={styles.meta}>
                      <span className={styles.kind}>{KIND_LABELS[alert.kind]}</span>
                      <time
                        className={styles.time}
                        dateTime={new Date(alert.at).toISOString()}
                        title={formatDateTime(alert.at)}
                      >
                        {formatShortStamp(alert.at)}
                      </time>
                      {alert.read ? null : (
                        <span className={styles.unreadDot} role="img" aria-label="未读" />
                      )}
                    </span>
                    <span className={styles.message}>{alert.message}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
